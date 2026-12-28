import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { decodeEntities, readLinks } from '../dist/utils/html-links.js';
import { judgeStatus } from '../dist/utils/link-fetch.js';
import { checkLinksTool } from '../dist/tools/check-links.js';
import { toolOutputSchema } from '../dist/tools/structured.js';
import { setBlockPrivateUrls } from '../dist/utils/url-policy.js';

const hits = [];
let origin;
let server;
let other;
let otherOrigin;

const html = (res, body, headers = {}) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers });
  res.end(body);
};

/** path → handler; anything else is a 404. */
const routes = {
  '/': (_q, res) => html(res, `
    <a href="/about">About</a> <a href="/about#team">Team</a> <a href="/about#nobody">Nobody</a>
    <a href="/gone">Gone</a> <a href='/old-product'>Old</a> <a href=/slash>Slash</a>
    <a href="/no-head">No HEAD</a> <a href="/members">Members</a> <a href="/file.pdf">PDF</a>
    <a href="mailto:a@b.c">Mail</a> <a href="tel:1">Call</a> <a href="javascript:void(0)">JS</a> <a href="#top">Top</a>
    <a href="http://">Bad</a> <a href="/search?a=1&amp;b=2">Search</a>
    <a href="${otherOrigin}/fine">Fine</a> <a href="${otherOrigin}/missing">Missing</a> <a href="${otherOrigin}/blocked">Blocked</a>
    <a href="${otherOrigin}/moved-home">Moved home</a> <a href="${otherOrigin}/renamed">Renamed</a>
    <!-- <a href="/commented-out">x</a> --><script>const s = '<a href="/in-script">x</a>';</script>`),
  '/about': (_q, res) => {
    res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
    res.end(gzipSync('<h2 id="team">Team</h2><a href="/gone">Gone</a><a href="/deep">Deep</a><a href="/">Home</a>'));
  },
  '/deep': (_q, res) => html(res, '<a href="/deep-missing">x</a>'),
  '/old-product': (_q, res) => { res.writeHead(301, { location: '/about' }); res.end(); },
  '/slash': (_q, res) => { res.writeHead(308, { location: '/slash/' }); res.end(); },
  '/slash/': (_q, res) => html(res, '<a href="/">Home</a>'),
  '/no-head': (req, res) => { if (req.method === 'HEAD') { res.writeHead(404); res.end(); } else html(res, 'ok'); },
  '/members': (_q, res) => { res.writeHead(401); res.end(); },
  '/file.pdf': (_q, res) => { res.writeHead(200, { 'content-type': 'application/pdf' }); res.end('%PDF'); },
  '/search': (_q, res) => html(res, 'results'),
  '/loop': (_q, res) => { res.writeHead(302, { location: '/loop' }); res.end(); },
  '/start-loop': (_q, res) => html(res, '<a href="/loop">Loop</a>'),
  '/spa': (_q, res) => html(res, '<div id="root"></div><script src="/app.js"></script>'),
  '/slow': (_q, res) => html(res, '<a href="/never">Never</a><a href="/about">About</a>'),
  '/never': () => undefined,
  // Stands in for a public page: the guard comes on once it has answered.
  '/to-private': (_q, res) => { setBlockPrivateUrls(true); res.writeHead(302, { location: `${origin}/secret` }); res.end(); },
};

const listen = (handler) => new Promise((resolve) => {
  const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s));
});

before(async () => {
  other = await listen((req, res) => {
    hits.push(`other ${req.method} ${req.url}`);
    if (req.url === '/moved-home') { res.writeHead(301, { location: '/' }); res.end(); return; }
    if (req.url === '/renamed') { res.writeHead(301, { location: '/fine' }); res.end(); return; }
    if (req.url === '/blocked') { res.writeHead(403); res.end(); return; }
    if (req.url === '/' || req.url === '/fine') return html(res, '<a href="/never-followed">x</a>');
    res.writeHead(404);
    res.end();
  });
  otherOrigin = `http://127.0.0.1:${other.address().port}`;
  server = await listen((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    const route = routes[new URL(req.url, 'http://x').pathname];
    if (route) return route(req, res);
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('not found');
  });
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  for (const s of [server, other]) { s.closeAllConnections(); s.close(); }
});

const ctx = { logger: { debug() {}, info() {}, warn() {}, error() {} }, projectRoot: process.cwd(), store: {} };
const run = async (path, args = {}, extra = {}) => {
  const result = await checkLinksTool.handler({ url: origin + path, ...args }, { ...ctx, ...extra });
  return { data: result.structuredContent, text: result.content[0].text, isError: result.isError };
};
const urls = (data, problem) => data.links.filter((l) => l.problem === problem).map((l) => l.url.replace(origin, '').replace(otherOrigin, 'other:')).sort();

test('readLinks finds real links only', () => {
  const page = readLinks('<BASE href="/docs/"><a class=x href=one>1</a><a data-x="a>b" HREF = "two?a=1&amp;b=2">2</a><area href="three"><a name="old"></a><p id=\'here\'><!-- <a href="no"> --><textarea><a href="no"></textarea><a href="unfinished');
  assert.deepEqual(page.hrefs, ['one', 'two?a=1&b=2', 'three']);
  assert.equal(page.base, '/docs/');
  assert.deepEqual([...page.anchors], ['old', 'here']);
  assert.equal(decodeEntities('&#x2F;&#47;&amp;&bogus;&#0;'), '//&&bogus;&#0;');
});

test('readLinks stays fast on hostile pages', () => {
  const started = Date.now();
  for (const piece of ['<a href="', '<a ', '<script>', '<!--', '<', '<a =', "<a href='x' "]) readLinks(piece.repeat(200_000));
  assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
});

test('a refusal is not reported as a broken link', () => {
  for (const status of [401, 403, 405, 429, 999]) assert.equal(judgeStatus(status).state, 'unchecked', String(status));
  for (const status of [400, 404, 410, 500, 503]) assert.equal(judgeStatus(status).state, 'broken', String(status));
  assert.equal(judgeStatus(200).state, 'ok');
});

test('check-links sorts every link of a site', async () => {
  hits.length = 0;
  const { data, text } = await run('/');
  assert.equal(data.ok, false);
  assert.deepEqual(urls(data, 'broken'), ['/deep-missing', '/gone', 'http://', 'other:/missing']);
  assert.deepEqual(urls(data, 'missing-section'), ['/about#nobody']);
  assert.deepEqual(urls(data, 'redirected'), ['/old-product', 'other:/moved-home']);
  assert.deepEqual(urls(data, 'unchecked'), ['/members', 'other:/blocked']);
  assert.equal(data.pages, 6);
  const gone = data.links.find((l) => l.url.endsWith('/gone'));
  assert.deepEqual(gone.foundOn, [`${origin}/`, `${origin}/about`]);
  assert.equal(gone.httpStatus, 404);
  assert.match(text, /## 🔗 4 broken links, 1 missing section/);
  assert.match(text, /`[^`]*\/old-product` → `[^`]*\/about`/);
  assert.equal(data.truncated, false);
  assert.ok(toolOutputSchema.safeParse(data).success);
  assert.ok(!hits.some((h) => /commented-out|in-script|never-followed/.test(h)), hits.join('\n'));
  assert.ok(hits.includes('GET /search?a=1&b=2'));
  assert.equal(hits.filter((h) => h === 'GET /gone').length, 1, 'each link is requested once');
});

test('maxPages limits reading, not checking', async () => {
  const { data, text } = await run('/', { maxPages: 1 });
  assert.equal(data.pages, 1);
  assert.equal(data.truncated, true);
  assert.ok(urls(data, 'broken').includes('/gone'));
  assert.ok(!urls(data, 'broken').includes('/no-head'), 'a wrong HEAD answer is confirmed with GET');
  assert.ok(!urls(data, 'broken').includes('/deep-missing'));
  assert.match(text, /4 more pages opened fine but their own links were not read/);
});

test('a time limit gives a partial answer', async () => {
  const started = Date.now();
  const { data, text } = await run('/slow', { timeoutMs: 1_500 });
  assert.ok(Date.now() - started < 4_000);
  assert.equal(data.truncated, true);
  assert.match(text, /Time ran out with 1 link not checked/);
  assert.ok(!data.links.some((l) => l.url.endsWith('/never')));
});

test('a cancelled call stops', async () => {
  const { isError } = await run('/slow', {}, { signal: AbortSignal.timeout(300) });
  assert.equal(isError, true);
});

test('redirect loops and script-only pages are explained', async () => {
  const loop = await run('/start-loop');
  assert.match(loop.text, /more than 10 redirects/);
  const spa = await run('/spa');
  assert.equal(spa.data.ok, true);
  assert.match(spa.text, /JavaScript probably adds them/);
});

test('a start page that does not open is an error', async () => {
  const missing = await run('/nope');
  assert.equal(missing.isError, true);
  assert.match(missing.text, /page not found \(HTTP 404\)/);
  assert.match((await run('/file.pdf')).text, /is not an HTML page/);
});

test('the private-address guard covers names, literal addresses and redirects', async () => {
  const { fetchLink } = await import('../dist/utils/link-fetch.js');
  const options = { wantBody: true, timeoutMs: 3_000, signal: new AbortController().signal };
  // Warm an unguarded connection first: it must not be reused.
  assert.equal((await fetchLink(`${origin}/`, options)).state, 'ok');
  try {
    const redirected = await fetchLink(`${origin}/to-private`, options);
    assert.match(redirected.reason ?? '', /private or reserved/);
    assert.ok(!hits.includes('GET /secret'));
    hits.length = 0;
    const port = server.address().port;
    for (const url of [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://[::1]:${port}/`, `http://[::ffff:127.0.0.1]:${port}/`, `http://0x7f.1:${port}/`]) {
      const result = await fetchLink(url, options);
      assert.match(result.reason ?? '', /private or reserved/, url);
    }
    assert.deepEqual(hits, []);
    assert.equal((await run('/')).isError, true);
  } finally {
    setBlockPrivateUrls(false);
  }
});
