/**
 * Tool 21 — check-links: walk a site from one page and check every link once.
 * Works with plain requests instead of a browser, so a whole site fits in one
 * call; links that only JavaScript adds are not seen, and the report says so
 * when a page looks like that.
 */

import { z } from 'zod';
import type { ToolContext, ToolResponse } from '../types/index.js';
import { assertHttpUrl, guard, toolError, toolText } from './shared.js';
import { assertUrlAllowed } from '../utils/url-policy.js';
import { crawlLinks, MAX_LINKS, StartPageError, type CrawlResult, type LinkFinding, type LinkProblem } from '../utils/link-crawler.js';

/** Many MCP clients drop a call after 60 s. */
const DEFAULT_BUDGET_MS = 45_000;
const DEFAULT_MAX_PAGES = 50;
/** Rows per section of the report, and pages named per link. */
const MAX_ROWS = 50;
const MAX_SOURCES = 3;

export const checkLinksSchema = z.object({
  url: z.string().describe('Page to start from (http/https)'),
  maxPages: z.number().int().min(1).max(500).optional().describe('Same-site pages to read for links (default 50; 1 = only this page)'),
  timeoutMs: z.number().int().min(5_000).max(300_000).optional().describe('Overall limit in ms (default 45000)'),
});

export type CheckLinksInput = z.infer<typeof checkLinksSchema>;

const SECTIONS: ReadonlyArray<{ problem: LinkProblem; title: string; note?: string }> = [
  { problem: 'broken', title: '❌ Broken' },
  { problem: 'missing-section', title: '🔎 Missing section', note: 'The page opens, but its HTML has no element with that id. If JavaScript adds it, the link is fine.' },
  { problem: 'redirected', title: '↪️ Goes somewhere else', note: 'These work, but open another page than the link says. Point them at the final address if that is intended.' },
  { problem: 'unchecked', title: '❔ Could not check', note: 'Not proof of a broken link; open these by hand.' },
];

/** Code span for an address, which comes from the site. */
function code(value: string): string {
  const flat = value.replace(/[`\s]+/g, ' ').trim();
  return `\`${flat.length > 300 ? `${flat.slice(0, 300)}…` : flat}\``;
}

function renderFinding(finding: LinkFinding): string {
  const target = finding.finalUrl ? ` → ${code(finding.finalUrl)}` : '';
  const why = finding.problem === 'broken' || finding.problem === 'unchecked' ? `: ${finding.reason}` : '';
  const pages = finding.foundOn.slice(0, MAX_SOURCES).map(code).join(', ');
  const more = finding.foundOn.length > MAX_SOURCES ? ` and ${finding.foundOn.length - MAX_SOURCES} more` : '';
  return `- ${code(finding.url)}${target}${why}. On ${pages}${more}`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function renderLinkReport(result: CrawlResult, maxPages: number): string {
  const count = (problem: LinkProblem) => result.findings.filter((f) => f.problem === problem).length;
  const bad = [
    count('broken') ? plural(count('broken'), 'broken link') : '',
    count('missing-section') ? plural(count('missing-section'), 'missing section') : '',
  ].filter(Boolean);
  const incomplete = result.notReached > 0 || result.pagesNotRead > 0 || result.tooManyLinks;
  const lines = [
    bad.length ? `## 🔗 ${bad.join(', ')}` : `## ✅ No broken links${incomplete ? ' in what was checked' : ''}`,
    '',
    `**Start:** ${result.startUrl}  |  **Pages read:** ${result.pages.length}  |  **Links checked:** ${result.checked}`,
  ];
  if (result.notReached > 0) lines.push(`> ⏱️ Time ran out with ${plural(result.notReached, 'link')} not checked. Raise \`timeoutMs\` if your client waits longer, or start from a deeper page.`);
  if (result.pagesNotRead > 0) lines.push(`> 📄 ${plural(result.pagesNotRead, 'more page')} opened fine but their own links were not read (\`maxPages\` ${maxPages}). Raise \`maxPages\` to include them.`);
  if (result.tooManyLinks) lines.push(`> 📚 The site has more than ${MAX_LINKS} links; the rest were left out.`);
  if (result.scriptOnlyPages.length > 0) {
    const names = result.scriptOnlyPages.slice(0, MAX_SOURCES).map(code).join(', ');
    const more = result.scriptOnlyPages.length > MAX_SOURCES ? ` and ${result.scriptOnlyPages.length - MAX_SOURCES} more` : '';
    lines.push(`> ⚙️ No links in the HTML of ${names}${more}; JavaScript probably adds them, and this tool cannot see those. Use **inspect-page** there.`);
  }
  lines.push('');
  for (const { problem, title, note } of SECTIONS) {
    const findings = result.findings.filter((f) => f.problem === problem);
    if (findings.length === 0) continue;
    lines.push(`### ${title} (${findings.length})`, '');
    if (note) lines.push(note, '');
    lines.push(...findings.slice(0, MAX_ROWS).map(renderFinding));
    if (findings.length > MAX_ROWS) lines.push(`- …and ${findings.length - MAX_ROWS} more`);
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

export const checkLinksTool = {
  name: 'check-links',
  description:
    'Check every link of a website from one page: reads up to 50 same-site pages and reports broken links, links that open a different page, missing #sections, and links that could not be checked, each with the pages it is on. Plain GET requests, no browser or login; links only JavaScript adds are not seen.',
  inputSchema: checkLinksSchema,
  handler: async (args: CheckLinksInput, ctx: ToolContext): Promise<ToolResponse> =>
    guard('check-links', async () => {
      const url = assertHttpUrl(args.url);
      await assertUrlAllowed(url);
      const maxPages = args.maxPages ?? DEFAULT_MAX_PAGES;
      let result: CrawlResult;
      try {
        result = await crawlLinks(url, {
          maxPages,
          budgetMs: args.timeoutMs ?? DEFAULT_BUDGET_MS,
          signal: ctx.signal,
          progress: (done, total) => ctx.progress?.(done, total, `${done} of ${total} links checked`),
        });
      } catch (err) {
        if (!(err instanceof StartPageError)) throw err;
        const { reason, state, finalUrl } = err.result;
        return toolError(
          'NAVIGATION_FAILED',
          state === 'ok' ? `${finalUrl} is not an HTML page, so it has no links to follow.` : `Could not open ${url}: ${reason}.`,
          state === 'ok' ? 'Start from a web page of the site.' : 'Check the address. If it opens in your browser, the site may refuse automated requests or need a login; use inspect-page instead.',
        );
      }
      const failing = result.findings.filter((f) => f.problem === 'broken' || f.problem === 'missing-section');
      const order = SECTIONS.map((s) => s.problem);
      const sorted = [...result.findings].sort((a, b) => order.indexOf(a.problem) - order.indexOf(b.problem));
      return toolText(renderLinkReport(result, maxPages), {
        ok: failing.length === 0,
        url: result.startUrl,
        pages: result.pages.length,
        total: result.checked,
        truncated: result.notReached > 0 || result.pagesNotRead > 0 || result.tooManyLinks || sorted.length > MAX_ROWS * 2,
        links: sorted.slice(0, MAX_ROWS * 2).map(({ foundOn, ...f }) => ({ ...f, foundOn: foundOn.slice(0, MAX_SOURCES), foundOnCount: foundOn.length })),
      });
    }),
};
