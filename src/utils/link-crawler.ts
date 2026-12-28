/** Walk one site for check-links: read its pages, check every link once. */

import { fetchLink, type FetchedLink } from './link-fetch.js';
import { readLinks } from './html-links.js';

const CONCURRENCY = 8;
/** Gentler on websites that are only linked to. */
const PER_OTHER_HOST = 2;
/** Leaves room for links to other sites while pages are read. */
const PER_OWN_HOST = 6;
/** A calendar or a filter list can produce endless addresses. */
export const MAX_LINKS = 2_000;
const REQUEST_TIMEOUT_MS = 10_000;

export type LinkProblem = 'broken' | 'redirected' | 'missing-section' | 'unchecked';

export interface LinkFinding {
  url: string;
  problem: LinkProblem;
  reason: string;
  httpStatus?: number;
  finalUrl?: string;
  /** Pages that contain the link. */
  foundOn: string[];
}

export interface CrawlResult {
  startUrl: string;
  /** Pages whose links were read. */
  pages: string[];
  /** Distinct links that got an answer. */
  checked: number;
  /** Links found but not looked at before the time ran out. */
  notReached: number;
  /** Same-site pages that were checked but not read, because of maxPages. */
  pagesNotRead: number;
  /** More than MAX_LINKS distinct links were found; the rest were dropped. */
  tooManyLinks: boolean;
  timedOut: boolean;
  /** Pages with scripts but no links, which JavaScript may add. */
  scriptOnlyPages: string[];
  findings: LinkFinding[];
}

export interface CrawlOptions {
  maxPages: number;
  budgetMs: number;
  signal?: AbortSignal;
  progress?: (done: number, total: number) => void;
}

/** The start page could not be opened, so there is nothing to walk. */
export class StartPageError extends Error {
  constructor(readonly result: FetchedLink) {
    super(result.reason ?? 'not an HTML page');
  }
}

function siteKey(url: URL): string {
  return url.host.replace(/^www\./, '');
}

/** The address without its #fragment: what gets requested. */
function withoutFragment(url: URL): string {
  const copy = new URL(url);
  copy.hash = '';
  return copy.href;
}

/** Same page for a visitor: ignores http/https, www., a trailing slash and the query. */
function samePlace(a: string, b: string): boolean {
  const place = (value: string) => {
    const url = new URL(value);
    return siteKey(url) + url.pathname.replace(/\/+$/, '');
  };
  return place(a) === place(b);
}

/** The section a link points at, or undefined when there is none to look for. */
function sectionOf(hash: string): string | undefined {
  const raw = hash.slice(1).split(':~:')[0];
  // "#/route" and "#!route" are single-page-app addresses, not sections.
  if (!raw || /^[/!]/.test(raw)) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

interface Link {
  url: string;
  host: string;
  foundOn: Set<string>;
  /** Section name → the pages that link to it. */
  sections: Map<string, Set<string>>;
  result?: FetchedLink;
}

export async function crawlLinks(startUrl: string, options: CrawlOptions): Promise<CrawlResult> {
  const deadline = Date.now() + options.budgetMs;
  const stop = AbortSignal.any([AbortSignal.timeout(options.budgetMs), ...(options.signal ? [options.signal] : [])]);
  const links = new Map<string, Link>();
  const queue: Link[] = [];
  const invalid = new Map<string, Set<string>>();
  /** Final address of every page read → its anchors (undefined when cut short). */
  const anchors = new Map<string, Set<string> | undefined>();
  const scriptOnlyPages: string[] = [];
  let site = '';
  let tooManyLinks = false;
  /** Final addresses of same-site pages that opened but were not read. */
  const unread = new Set<string>();

  const addLink = (href: string, base: string, page: string): void => {
    let url: URL;
    try {
      url = new URL(href, base);
    } catch {
      invalid.set(href, (invalid.get(href) ?? new Set()).add(page));
      return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
    url.username = '';
    url.password = '';
    const key = withoutFragment(url);
    let link = links.get(key);
    if (!link) {
      if (links.size >= MAX_LINKS) {
        tooManyLinks = true;
        return;
      }
      link = { url: key, host: siteKey(url), foundOn: new Set(), sections: new Map() };
      links.set(key, link);
      queue.push(link);
    }
    link.foundOn.add(page);
    const section = sectionOf(url.hash);
    if (section) link.sections.set(section, (link.sections.get(section) ?? new Set()).add(page));
  };

  const readPage = (result: FetchedLink): void => {
    const page = withoutFragment(new URL(result.finalUrl));
    if (result.html === undefined || anchors.has(page)) return;
    const found = readLinks(result.html);
    anchors.set(page, result.truncated ? undefined : found.anchors);
    if (found.hrefs.length === 0 && found.hasScript) scriptOnlyPages.push(page);
    let base = page;
    try {
      if (found.base) base = new URL(found.base, page).href;
    } catch {
      // An invalid <base> is ignored, as browsers do.
    }
    for (const href of found.hrefs) addLink(href, base, page);
  };

  const start = withoutFragment(new URL(startUrl));
  const first = await fetchLink(start, { wantBody: true, timeoutMs: Math.min(20_000, options.budgetMs), signal: stop });
  if (first.state !== 'ok' || first.html === undefined) throw new StartPageError(first);
  // The start address may redirect (example.com → www.example.com).
  site = siteKey(new URL(first.finalUrl));
  links.set(start, { url: start, host: site, foundOn: new Set(), sections: new Map(), result: first });
  readPage(first);

  const active = new Set<Promise<void>>();
  const perHost = new Map<string, number>();
  let readingPages = 0;
  let done = 1;

  const launch = (link: Link): void => {
    const own = link.host === site;
    const read = own && anchors.size + readingPages < options.maxPages;
    if (read) readingPages++;
    perHost.set(link.host, (perHost.get(link.host) ?? 0) + 1);
    const work = fetchLink(link.url, { wantBody: read, timeoutMs: REQUEST_TIMEOUT_MS, signal: stop }).then((result) => {
      perHost.set(link.host, perHost.get(link.host)! - 1);
      if (read) readingPages--;
      // Cut off by the time limit: it was not reached, not "no answer".
      if (stop.aborted && result.state !== 'ok') return;
      const { html: _html, ...rest } = result;
      link.result = rest;
      done++;
      const onSite = own && siteKey(new URL(result.finalUrl)) === site;
      if (onSite && read) readPage(result);
      else if (onSite && result.state === 'ok' && result.isPage) unread.add(withoutFragment(new URL(result.finalUrl)));
      options.progress?.(done, links.size);
    });
    active.add(work);
    void work.finally(() => active.delete(work));
  };

  const mayStart = (link: Link): boolean => {
    if (link.host !== site) return (perHost.get(link.host) ?? 0) < PER_OTHER_HOST;
    if ((perHost.get(link.host) ?? 0) >= PER_OWN_HOST) return false;
    // The last page slots are taken but may come free (a PDF, a redirect to a
    // page already read), so wait before settling for a check without reading.
    return anchors.size >= options.maxPages || anchors.size + readingPages < options.maxPages;
  };

  while (!stop.aborted) {
    for (let i = 0; i < queue.length && active.size < CONCURRENCY; ) {
      const link = queue[i];
      if (mayStart(link)) {
        queue.splice(i, 1);
        launch(link);
      } else i++;
    }
    if (active.size === 0) break;
    await Promise.race(active);
  }
  await Promise.all(active);
  options.signal?.throwIfAborted();

  const findings: LinkFinding[] = [...invalid].map(([href, pages]) => ({ url: href, problem: 'broken', reason: 'not a valid address', foundOn: [...pages] }));
  let checked = invalid.size;
  let notReached = 0;
  for (const link of links.values()) {
    const { result } = link;
    if (!result) {
      notReached++;
      continue;
    }
    checked++;
    if (link.foundOn.size === 0) continue;
    const foundOn = [...link.foundOn];
    const status = result.httpStatus === undefined ? {} : { httpStatus: result.httpStatus };
    const moved = !samePlace(link.url, result.finalUrl);
    if (result.state !== 'ok') {
      findings.push({ url: link.url, problem: result.state, reason: result.reason ?? '', ...status, ...(moved ? { finalUrl: result.finalUrl } : {}), foundOn });
      continue;
    }
    // Other sites redirect all the time; only a deep link that now opens
    // their home page means the content is gone.
    const lostElsewhere = link.host !== site && new URL(result.finalUrl).pathname === '/' && new URL(link.url).pathname !== '/';
    if (moved && (link.host === site || lostElsewhere)) {
      findings.push({ url: link.url, problem: 'redirected', reason: 'opens a different page', ...status, finalUrl: result.finalUrl, foundOn });
    }
    const target = anchors.get(withoutFragment(new URL(result.finalUrl)));
    if (!target) continue;
    for (const [section, pages] of link.sections) {
      if (target.has(section) || section.toLowerCase() === 'top') continue;
      findings.push({ url: `${link.url}#${section}`, problem: 'missing-section', reason: 'the page has no such section', foundOn: [...pages] });
    }
  }
  return {
    startUrl: withoutFragment(new URL(first.finalUrl)),
    pages: [...anchors.keys()],
    checked,
    notReached,
    pagesNotRead: [...unread].filter((page) => !anchors.has(page)).length,
    tooManyLinks,
    timedOut: Date.now() >= deadline && notReached > 0,
    scriptOnlyPages,
    findings,
  };
}
