/**
 * load-report with CircleCI job and Azure DevOps build links, against fake
 * servers: where files land, who gets the token, and what is refused.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetchCiRun, findReport, parseCiRunRef, trustedCiOrigins } from '../dist/utils/ci-artifacts.js';
import { planRerun } from '../dist/utils/ci-rerun.js';

const NAMES = ['CIRCLECI_TOKEN', 'AZURE_DEVOPS_TOKEN', 'PW_MCP_CIRCLECI_API', 'PW_MCP_AZURE_API'];
const CIRCLE = 'https://app.circleci.com/pipelines/github/o/r/7/workflows/u-1/jobs/42';
const AZURE = 'https://dev.azure.com/org/proj/_build/results?buildId=9&view=results';
const REPORT = JSON.stringify({ config: {}, suites: [] });
const tmp = () => realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pwmcp-prov-')));
const pick = (ref) => { if (!ref) return ref; const { api: _api, ...rest } = ref; return rest; };

/** A zip with stored entries (no compression). */
function zip(entries) {
  const locals = []; const central = []; let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const data = Buffer.from(text); const file = Buffer.from(name);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(file.length, 26);
    const head = Buffer.alloc(46); head.writeUInt32LE(0x02014b50, 0); head.writeUInt32LE(data.length, 20); head.writeUInt32LE(data.length, 24); head.writeUInt16LE(file.length, 28); head.writeUInt32LE(offset, 42);
    locals.push(local, file, data); central.push(head, file); offset += 30 + file.length + data.length;
  }
  const directory = Buffer.concat(central); const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(entries).length, 8); end.writeUInt16LE(Object.keys(entries).length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

async function serve(handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const token = req.headers['circle-token'] ?? req.headers.authorization;
    seen.push({ url: req.url, token });
    const reply = handler(req.url, origin);
    if (!reply) { res.writeHead(404); return res.end('{}'); }
    if (reply.redirect) { res.writeHead(302, { location: reply.redirect }); return res.end(); }
    if (Buffer.isBuffer(reply)) return res.end(reply);
    if (typeof reply === 'string') return res.end(reply);
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(reply));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, seen, close: () => server.close() };
}

async function withEnv(values, fn) {
  const saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
  for (const n of NAMES) delete process.env[n];
  Object.assign(process.env, values);
  try { return await fn(); } finally {
    for (const n of NAMES) if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n];
  }
}

test('CircleCI and Azure DevOps links are recognised, other hosts are not', () => {
  const circle = { provider: 'circleci', slug: 'gh/o/r', job: '42' };
  assert.deepEqual(pick(parseCiRunRef(CIRCLE)), circle);
  assert.deepEqual(pick(parseCiRunRef(`${CIRCLE}/parallel-runs/1?filterBy=ALL`)), circle);
  assert.deepEqual(pick(parseCiRunRef('https://circleci.com/gh/o/r/42')), circle);
  assert.deepEqual(pick(parseCiRunRef(CIRCLE.replace('/github/', '/bitbucket/'))), { ...circle, slug: 'bb/o/r' });
  assert.deepEqual(pick(parseCiRunRef('https://app.circleci.com/pipelines/circleci/Org1/Proj2/7/workflows/u-1/jobs/42')), { ...circle, slug: 'circleci/Org1/Proj2' });
  const azure = { provider: 'azure', org: 'org', project: 'proj', buildId: '9' };
  assert.deepEqual(pick(parseCiRunRef(AZURE)), azure);
  assert.deepEqual(pick(parseCiRunRef('https://dev.azure.com/org/My%20App/_build/results?view=logs&buildId=9')), { ...azure, project: 'My App' });
  assert.deepEqual(pick(parseCiRunRef('https://org.visualstudio.com/proj/_build/results?buildId=9')), azure);
  for (const url of [CIRCLE.replace('app.circleci.com', 'evil.example'), AZURE.replace('dev.azure.com', 'evil.example'), 'https://org.visualstudio.com.evil.example/proj/_build/results?buildId=9', 'https://dev.azure.com/org/%2e%2e/_build/results?buildId=9', 'https://dev.azure.com/org/%zz/_build/results?buildId=9']) {
    assert.equal(parseCiRunRef(url), undefined, url);
  }
  assert.ok(trustedCiOrigins({}).has('https://circleci.com'));
  assert.ok(trustedCiOrigins({}).has('https://dev.azure.com'));
});

test('CircleCI: every page of artifacts lands in its folder, one per parallel container', async () => {
  const storage = await serve((url) => (url.startsWith('/file') ? REPORT : undefined));
  const api = await serve((url, origin) => {
    if (url === '/project/gh/o/r/job/42') return { web_url: CIRCLE, pipeline: { id: 'p-1' } };
    if (url === '/pipeline/p-1') return { vcs: { revision: 'feedface', branch: 'main' } };
    if (url === '/project/gh/o/r/42/artifacts') {
      return { next_page_token: 'two', items: [
        { path: 'results.json', node_index: 0, url: `${origin}/own/results.json` },
        { path: '../../escape.json', node_index: 0, url: `${origin}/own/escape.json` },
        { path: 'playwright-report/trace/assets/app.js', node_index: 0, url: `${origin}/own/app.js` },
      ] };
    }
    if (url === '/project/gh/o/r/42/artifacts?page-token=two') return { next_page_token: null, items: [{ path: 'results.json', node_index: 1, url: `${storage.origin}/file` }] };
    if (url === '/own/results.json') return { redirect: `${storage.origin}/file?signed` };
    if (url.startsWith('/own/')) return REPORT;
    return undefined;
  });
  try {
    await withEnv({ CIRCLECI_TOKEN: 'circle_SECRET', PW_MCP_CIRCLECI_API: api.origin }, async () => {
      const root = tmp();
      const run = await fetchCiRun(parseCiRunRef(CIRCLE), root);
      assert.match(run.dir, /\/ci\/circleci-42$/);
      assert.deepEqual([run.commit, run.branch, run.url], ['feedface', 'main', CIRCLE]);
      assert.deepEqual(readdirSync(run.dir).sort(), ['0', '1']);
      assert.equal(readFileSync(path.join(run.dir, '1/results.json'), 'utf8'), REPORT);
      assert.equal(existsSync(path.join(run.dir, '..', 'escape.json')) || existsSync(path.join(run.dir, 'escape.json')), false);
      assert.ok(await findReport(run.dir));
    });
    assert.ok(api.seen.every((r) => r.token === 'circle_SECRET'));
    assert.equal(api.seen.some((r) => r.url.endsWith('app.js')), false, 'the HTML report viewer is not downloaded');
    assert.equal(storage.seen.length, 2);
    assert.ok(storage.seen.every((r) => r.token === undefined), 'storage never gets the token');
  } finally { api.close(); storage.close(); }
});

test('Azure DevOps: zips land in their folder and signed links get no token', async () => {
  const storage = await serve(() => zip({ 'report/results.json': REPORT, '../../escape.json': '{}' }));
  const api = await serve((url, origin) => {
    const at = '/org/My%20App/_apis';
    if (url.startsWith(`${at}/build/builds/9?`)) return { sourceVersion: 'feedface', sourceBranch: 'refs/heads/main', definition: { id: 3 }, _links: { web: { href: AZURE } } };
    if (url.startsWith(`${at}/build/builds/9/artifacts?`)) {
      return { value: [
        { name: 'playwright-report', resource: { type: 'PipelineArtifact', downloadUrl: `${storage.origin}/direct` } },
        { name: 'test-results', resource: { type: 'Container', downloadUrl: `${origin}/container.zip` } },
        { name: 'share', resource: { type: 'FilePath', downloadUrl: 'file:///etc' } },
      ] };
    }
    if (url.startsWith(`${at}/pipelines/3/runs/9/artifacts?`)) {
      const query = new URL(url, origin).searchParams;
      return query.get('artifactName') === 'playwright-report' && query.get('$expand') === 'signedContent' ? { signedContent: { url: `${storage.origin}/signed` } } : undefined;
    }
    if (url === '/container.zip') return zip({ 'a/trace.zip': 'x' });
    return undefined;
  });
  try {
    await withEnv({ AZURE_DEVOPS_TOKEN: 'pat_SECRET', PW_MCP_AZURE_API: api.origin }, async () => {
      const run = await fetchCiRun(parseCiRunRef(AZURE.replace('/proj/', '/My%20App/')), tmp());
      assert.match(run.dir, /\/ci\/azure-9$/);
      assert.deepEqual([run.commit, run.branch], ['feedface', 'main']);
      assert.deepEqual(run.artifacts, ['playwright-report', 'test-results']);
      assert.ok(existsSync(path.join(run.dir, 'playwright-report/report/results.json')));
      assert.ok(existsSync(path.join(run.dir, 'test-results/a/trace.zip')));
      assert.equal(existsSync(path.join(run.dir, '../escape.json')), false);
    });
    assert.ok(api.seen.every((r) => r.token === `Basic ${Buffer.from(':pat_SECRET').toString('base64')}`));
    assert.deepEqual(storage.seen, [{ url: '/signed', token: undefined }]);
  } finally { api.close(); storage.close(); }
});

test('a missing token, a sign-in page instead of JSON, and no artifacts are explained', async () => {
  await withEnv({}, async () => {
    await assert.rejects(fetchCiRun(parseCiRunRef(CIRCLE), tmp()), (e) => /CIRCLECI_TOKEN/.test(e.hint));
    await assert.rejects(fetchCiRun(parseCiRunRef(AZURE), tmp()), (e) => /AZURE_DEVOPS_TOKEN/.test(e.hint));
  });
  const signIn = await serve(() => '<html>Sign in</html>');
  await withEnv({ AZURE_DEVOPS_TOKEN: 'old', PW_MCP_AZURE_API: signIn.origin }, () =>
    assert.rejects(fetchCiRun(parseCiRunRef(AZURE), tmp()), (e) => e.kind === 'REPORT_MISSING' && /token/.test(e.hint)));
  signIn.close();
  const empty = await serve((url) => (url.includes('artifacts') ? { items: [], value: [] } : {}));
  await withEnv({ CIRCLECI_TOKEN: 'a', AZURE_DEVOPS_TOKEN: 'b', PW_MCP_CIRCLECI_API: empty.origin, PW_MCP_AZURE_API: empty.origin }, async () => {
    await assert.rejects(fetchCiRun(parseCiRunRef(CIRCLE), tmp()), (e) => /no artifacts/.test(e.message) && /store_artifacts/.test(e.hint));
    await assert.rejects(fetchCiRun(parseCiRunRef(AZURE), tmp()), (e) => /no artifacts/.test(e.message) && /Publish/.test(e.hint));
  });
  empty.close();
});

test('rerun-ci says it does not support them yet', async () => {
  for (const url of [CIRCLE, AZURE]) await assert.rejects(planRerun(parseCiRunRef(url)), /not supported for this CI yet/);
});

test('blob reports of several shards are loaded together, not only the first', async () => {
  const dir = path.join(tmp(), 'run');
  for (const [folder, file] of [['blob-1', 'report-1.zip'], ['blob-2', 'report-2.zip'], ['other', 'report-1.zip']]) {
    mkdirSync(path.join(dir, folder), { recursive: true });
    writeFileSync(path.join(dir, folder, file), `${folder}`);
  }
  const found = await findReport(dir);
  const contents = readdirSync(found).map((name) => { assert.match(name, /\.zip$/); return readFileSync(path.join(found, name), 'utf8'); });
  assert.deepEqual(contents.sort(), ['blob-1', 'blob-2', 'other']);
  assert.equal(readdirSync(await findReport(dir)).length, 3, 'looking again adds nothing');
});
