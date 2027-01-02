/** An issue leaves the machine: no secret, no mention, no unbounded text. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { buildIssue, redact } from '../dist/utils/issue-body.js';

const failure = (over = {}) => ({
  file: 'tests/cart.spec.ts', line: 12, title: 'cart.spec.ts › adds an item', project: 'chromium', status: 'failed', failureKind: 'assertion',
  message: 'expect(locator).toHaveText(expected) failed\nTimeout: 5000ms', expected: '"1 item"', actual: '"0 items"', ...over,
});

test('redact hides secrets and keeps the rest readable', () => {
  const cases = [
    ['GET https://x.io/a?token=abc&id=1', 'GET https://x.io/a?…'],
    ['https://x.io/cb#access_token=abc', 'https://x.io/cb#…'],
    ['https://ann:hunter2@x.io/a', 'https://x.io/a'],
    ['Authorization: Bearer eyJhbGciOi.aaa.bbb', 'Authorization: [redacted]'],
    ['Cookie: sid=1; a=2', 'Cookie: [redacted]'],
    ['set-cookie: sid=1; Path=/\nnext line', 'set-cookie: [redacted]\nnext line'],
    ['{"authorization":"Bearer abc","ok":1}', '{"authorization":"[redacted]","ok":1}'],
    ['{"password": "hunter2", "name": "x"}', '{"password": "[redacted]", "name": "x"}'],
    ['api_key=abc123 rest', 'api_key=[redacted] rest'],
    ['/login?session=abc&x=1 failed', '/login?… failed'],
    ['ping @team', 'ping @\u200bteam'],
    ['mail ann@example.com now', 'mail [email] now'],
    ['expected 3 items, got 4', 'expected 3 items, got 4'],
    ["waiting for getByRole('button', { name: 'Pay' })", "waiting for getByRole('button', { name: 'Pay' })"],
  ];
  for (const [input, expected] of cases) assert.equal(redact(input, {}), expected, input);
});

test('redact recognises well-known token shapes', () => {
  const tokens = [
    'ghp_' + 'a'.repeat(36), 'github_pat_' + 'a1'.repeat(20), 'glpat-' + 'a'.repeat(20), 'xoxb-1234567890-abcdef', 'sk-' + 'a'.repeat(30), 'sk_live_' + 'a'.repeat(24),
    'AKIA' + 'A'.repeat(16), 'AIza' + 'a'.repeat(35), 'lin_api_' + 'a'.repeat(30), 'ATATT3' + 'a'.repeat(30), 'npm_' + 'a'.repeat(36), 'eyJhbGciOi.eyJzdWIi.c2ln', 'aB3'.repeat(16),
  ];
  for (const token of tokens) assert.equal(redact(`key ${token} end`, {}), 'key [redacted] end', token);
  assert.equal(redact('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----', {}), '[redacted]');
});

test("redact hides the values of the server's own secrets and the home folder", () => {
  const env = { E2E_PASSWORD: 'correct horse', JIRA_API_TOKEN: 'plain-looking', NODE_ENV: 'production', E2E_TOKEN: 'abc' };
  assert.equal(redact('typed correct horse in production with plain-looking', env), 'typed [redacted] in production with [redacted]');
  assert.equal(redact('abc', env), 'abc', 'a value too short to be a secret is left alone');
  assert.equal(redact(`${os.homedir()}/app/a.ts`, {}), '~/app/a.ts');
});

test('the fingerprint survives a moved line and changing numbers, not another error', () => {
  const base = buildIssue(failure(), {}).fingerprint;
  assert.match(base, /^[0-9a-f]{12}$/);
  assert.equal(buildIssue(failure({ line: 99 }), {}).fingerprint, base);
  assert.equal(buildIssue(failure({ message: failure().message.replace('5000', '7000') }), {}).fingerprint, base);
  assert.notEqual(buildIssue(failure({ message: 'boom' }), {}).fingerprint, base);
  assert.notEqual(buildIssue(failure({ project: 'webkit' }), {}).fingerprint, base);
});

test('the body has the evidence in order, redacted, without the DOM', () => {
  const { title, body } = buildIssue(failure({ stdout: 'STDOUT-LEAK', stack: 'STACK-LEAK' }), {
    commit: 'feedface1234', branch: 'main', buildUrl: 'https://github.com/o/r/actions/runs/1', note: 'Seen twice. @ann',
    failedRequests: [{ method: 'POST', url: 'https://api.x.io/cart?token=abc', status: 500, statusText: 'Server Error' }, { method: 'GET', url: 'https://api.x.io/me', errorText: 'net::ERR_FAILED' }],
    consoleErrors: ['TypeError: x is undefined', 'cookie: sid=secret1'],
  });
  const order = ['### What failed', '### Expected and actual', '### Failed requests', '### Console errors', '### Where'].map((heading) => body.indexOf(heading));
  assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), body);
  assert.match(body, /POST https:\/\/api\.x\.io\/cart\?… → 500/);
  assert.match(body, /tests\/cart\.spec\.ts:12/);
  assert.match(body, /feedface1234/);
  assert.match(body, /actions\/runs\/1/);
  assert.doesNotMatch(body, /token=abc|secret1|@ann|LEAK/);
  assert.match(title, /adds an item/);
  assert.ok(!title.includes('\n') && title.length <= 200);
});

test('text from the page cannot break out of its code block', () => {
  const { body } = buildIssue(failure({ message: 'a\n```\n# injected\n````\nb' }), {});
  const outside = body.replace(/^```text\n[\s\S]*?^```$/gm, '');
  assert.match(body, /# injected/);
  assert.doesNotMatch(outside, /injected/, 'still inside the block');
});

test('a huge failure still gives a bounded issue that ends whole', () => {
  const huge = 'x y '.repeat(40_000);
  const { title, body } = buildIssue(failure({ title: huge, message: huge, expected: huge, actual: huge }), {
    note: huge, failedRequests: Array.from({ length: 500 }, () => ({ method: 'GET', url: `https://x.io/${'p'.repeat(900)}`, status: 500 })), consoleErrors: Array.from({ length: 500 }, () => huge),
  });
  assert.ok(body.length <= 20_000, String(body.length));
  assert.ok(title.length <= 200);
  assert.match(body, /### Where/);
  assert.equal((body.match(/^`{3,}/gm) ?? []).length % 2, 0, 'every code block is closed');
});

test('long unbroken text from a page does not stall redaction', () => {
  for (const unit of ['a', 'a-', 'a.', 'aB3-', '"token":"']) {
    const start = performance.now();
    redact(unit.repeat(Math.ceil(50_000 / unit.length)), {});
    const ms = performance.now() - start;
    assert.ok(ms < 700, `${unit}: ${Math.round(ms)} ms`);
  }
});

test('titles, branches and paths cannot add markdown or HTML to the issue', () => {
  const evil = '<img src=x> [a](http://e.io) closes #1';
  const { body } = buildIssue(failure({ title: evil, project: evil, file: evil }), { branch: evil, buildUrl: 'https://x.io/) <b>' });
  const outside = body.replace(/^```text\n[\s\S]*?^```$/gm, '');
  assert.doesNotMatch(outside, /<|closes|\[a\]/);
});

/** What Playwright 1.66 really prints; every typed value in it is Hunter2pw or MySecretPw9. */
const REAL = JSON.parse(readFileSync(new URL('./fixtures/playwright-messages.json', import.meta.url), 'utf8'));

test('a value typed into or read from a field never reaches the issue', () => {
  for (const [name, message] of Object.entries(REAL)) {
    const typed = /value|attr/.test(name) ? { expected: '"MySecretPw9"', actual: '"Hunter2pw"' } : {};
    const { title, body } = buildIssue(failure({ message, ...typed }), {});
    assert.doesNotMatch(title + body, /Hunter2pw|MySecretPw9/, name);
  }
  const fill = buildIssue(failure({ message: REAL['fill disabled'] }), {}).body;
  assert.match(fill, /waiting for locator\('#q'\)/);
  assert.match(fill, /element is not enabled/, 'the useful part stays');
  const visible = buildIssue(failure({ message: REAL.visible, expected: 'visible', actual: undefined }), {}).body;
  assert.match(visible, /getByText\('Checkout'\)/);
  assert.match(visible, /Expected: visible/);
});

test('redact knows the other ways a secret is written', () => {
  const leaks = [
    '{\\"access_token\\":\\"SEKRET1x\\"}', '{"otp": 7741239}', '"set-cookie": ["remember_me=SEKRET1x; Path=/", "b=SEKRET1x"]', "{ name: 'session', value: 'SEKRET1x' }", 'postgres://user:SEKRET1x@db:5432/x',
    'password: `SEKRET1x`', 'https://hooks.slack.com/services/T000/B000/SEKRET1x', 'ya29.SEKRET1xabcdefghijk', 'card 4242 4242 7741 2395', 'https://x.io/reset/SEKRET1x', '/invite/SEKRET1x now', 'https://hooks.slack.com/services/T00000000/B00000000/SEKRET1xabcdefghijklmn', 'Password: SEKRET1x', 'token="SEKRET1x unclosed',
    '- textbox "Card: no": SEKRET1x', "page.fill('#p', 'SEKRET1x')", 'password: "a\\"SEKRET1x"', 'x-api-key: SEKRET1x',
  ];
  for (const text of leaks) assert.doesNotMatch(redact(text, {}), /SEKRET1x|7741 ?239/, text);
  assert.equal(redact('user sekret-pass and sekret-pwd in /work/app', { E2E_USER_PASS: 'sekret-pass', DB_PWD: 'sekret-pwd', PWD: '/work/app', PW_MCP_PASSTHROUGH_ENV: 'in /work' }), 'user [redacted] and [redacted] in /work/app');
});

test('the build link stays usable', () => {
  const link = (buildUrl) => buildIssue(failure(), { buildUrl }).body;
  assert.match(link('https://dev.azure.com/o/p/_build/results?buildId=9&view=x'), /results\?buildId=9\n/);
  assert.match(link('https://app.circleci.com/pipelines/gh/o/r/1/workflows/0a1b2c3d-1111-4222-8333-444455556666/jobs/4'), /0a1b2c3d-1111-4222-8333-444455556666\/jobs\/4/);
  assert.doesNotMatch(link('https://u:SEKRET@x.io/b?token=SEKRET'), /SEKRET/);
});

test('two different elements that fail the same way are two failures', () => {
  const at = (message) => buildIssue(failure({ message }), {}).fingerprint;
  assert.notEqual(at(REAL.visible), at(REAL.visible.replaceAll('Checkout', 'Cart')));
  assert.notEqual(at(REAL.click), at(REAL.click.replaceAll('Pay', 'Save')));
  assert.equal(at(REAL['have value']), at(REAL['have value'].replaceAll('Hunter2pw', 'other').replaceAll('400ms', '900ms')));
});

test('a crafted page cannot stall redaction or a whole issue', () => {
  for (const unit of ['(/', 'eyJ-', '\\', 'token:"', "value='", '- textbox "', 'a://', '/a1-', 'fill(', 'x@', '[', 'cookie: [']) {
    const start = performance.now();
    buildIssue(failure({ message: unit.repeat(50_000 / unit.length) }), { consoleErrors: Array(10).fill(unit.repeat(50_000 / unit.length)) });
    const ms = performance.now() - start;
    assert.ok(ms < 1_000, `${unit}: ${Math.round(ms)} ms`);
  }
});
