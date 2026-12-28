/**
 * Read the links and anchors of an HTML page without a browser or a parser
 * dependency. One forward pass that never backtracks, because the pages come
 * from sites we do not control.
 */

export interface PageLinks {
  /** Raw href values of <a> and <area>, entities decoded. */
  hrefs: string[];
  /** The first <base href>, if any. */
  base?: string;
  /** Every id, and the name of every <a>: what a #fragment can point at. */
  anchors: Set<string>;
  hasScript: boolean;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };

/** Elements whose content is text, so a "<a" inside them is not a link. */
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'noscript', 'iframe', 'xmp', 'noembed', 'noframes']);

const SPACE = /\s/;

export function decodeEntities(value: string): string {
  return value.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,4}));/gi, (whole, hex?: string, dec?: string, name?: string) => {
    if (name) return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** Attributes of the tag whose name ends at `from`; `end` is -1 when the tag never closes. */
function readAttributes(html: string, from: number): { attributes: Map<string, string>; end: number } {
  const attributes = new Map<string, string>();
  let i = from;
  while (i < html.length) {
    while (i < html.length && (SPACE.test(html[i]) || html[i] === '/')) i++;
    if (html[i] === '>') return { attributes, end: i + 1 };
    const nameStart = i++;
    while (i < html.length && !SPACE.test(html[i]) && html[i] !== '=' && html[i] !== '>' && html[i] !== '/') i++;
    const name = html.slice(nameStart, i).toLowerCase();
    while (i < html.length && SPACE.test(html[i])) i++;
    let value = '';
    if (html[i] === '=') {
      i++;
      while (i < html.length && SPACE.test(html[i])) i++;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, i + 1);
        if (close === -1) break;
        value = html.slice(i + 1, close);
        i = close + 1;
      } else {
        const valueStart = i;
        while (i < html.length && !SPACE.test(html[i]) && html[i] !== '>') i++;
        value = html.slice(valueStart, i);
      }
    }
    if (!attributes.has(name)) attributes.set(name, decodeEntities(value));
  }
  return { attributes, end: -1 };
}

export function readLinks(html: string): PageLinks {
  const page: PageLinks = { hrefs: [], anchors: new Set(), hasScript: false };
  let i = 0;
  while ((i = html.indexOf('<', i)) !== -1) {
    if (html.startsWith('<!--', i)) {
      const close = html.indexOf('-->', i + 4);
      if (close === -1) break;
      i = close + 3;
      continue;
    }
    let nameEnd = i + 1;
    while (nameEnd < html.length && /[a-z0-9-]/i.test(html[nameEnd])) nameEnd++;
    if (nameEnd === i + 1) {
      i++; // a closing tag, a doctype or a plain "<"
      continue;
    }
    const tag = html.slice(i + 1, nameEnd).toLowerCase();
    const { attributes, end } = readAttributes(html, nameEnd);
    if (end === -1) break;
    i = end;

    const id = attributes.get('id');
    if (id) page.anchors.add(id);
    const href = attributes.get('href');
    if (tag === 'a' || tag === 'area') {
      if (href !== undefined) page.hrefs.push(href.trim());
      const name = attributes.get('name');
      if (tag === 'a' && name) page.anchors.add(name);
    } else if (tag === 'base' && href && page.base === undefined) {
      page.base = href.trim();
    } else if (tag === 'script') {
      page.hasScript = true;
    }
    if (RAW_TEXT.has(tag)) {
      const close = new RegExp(`</${tag}[\\s/>]`, 'gi');
      close.lastIndex = i;
      const match = close.exec(html);
      if (!match) break;
      i = match.index + 1;
    }
  }
  return page;
}
