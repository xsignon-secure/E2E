/** Screenshots as MCP image blocks, next to the text report. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getFailureTool } from '../dist/tools/get-failure.js';
import { createToolStore, withReport } from '../dist/tools/shared.js';
import { imageBlock, MAX_IMAGE_BYTES, saveScreen } from '../dist/utils/image-content.js';
import { logger } from '../dist/utils/logger.js';
import { parseReportJson } from '../dist/utils/report-parser.js';

const PNG = Buffer.from('89504e470d0a1a0a00000000', 'hex');
const image = { type: 'image', data: 'eA==', mimeType: 'image/jpeg' };
const tempRoot = () => realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pw-image-')));

test('an image within the cap becomes a base64 block', () => {
  assert.deepEqual(imageBlock(Buffer.from('x'), 'image/jpeg'), image);
});

test('an image over the cap is left out', () => {
  assert.equal(imageBlock(Buffer.alloc(MAX_IMAGE_BYTES + 1), 'image/png'), undefined);
});

test('withReport keeps image blocks and puts only text in the report', () => {
  const out = withReport({ content: [{ type: 'text', text: 'a' }, image], structuredContent: { ok: true } });
  assert.equal(out.content.length, 2);
  assert.equal(out.structuredContent.report, 'a');
});

test('saved screens stay out of git and only the newest 20 are kept', async () => {
  const root = tempRoot();
  let last;
  for (let i = 0; i < 23; i += 1) last = await saveScreen(root, Buffer.from(String(i)), new Date(1_800_000_000_000 + i * 1000));
  const dir = path.join(root, '.playwright-e2e-mcp', 'screens');
  assert.equal(readdirSync(dir).length, 20);
  assert.match(last, /^\.playwright-e2e-mcp\/screens\/.+\.jpg$/);
  assert.equal(readFileSync(path.join(root, last), 'utf8'), '22');
  assert.match(readFileSync(path.join(root, '.playwright-e2e-mcp', '.gitignore'), 'utf8'), /^\*$/m);
});

const report = (root, attachments) =>
  JSON.stringify({
    config: { rootDir: root },
    suites: [{ title: 'a.spec.ts', file: 'a.spec.ts', specs: [{ title: 'fails', file: 'a.spec.ts', line: 1, tests: [{ projectName: '', results: [{ status: 'failed', retry: 0, error: { message: 'no' }, attachments }] }] }] }],
    stats: { expected: 0, unexpected: 1, flaky: 0, skipped: 0 },
  });

async function failureWith(root, attachments, args = { screenshot: true }, extra = {}) {
  const parsed = parseReportJson(report(root, attachments), root, 10);
  const store = createToolStore();
  store.setLastRun({ projectRoot: root, result: { ...parsed, ok: false, command: 'x', durationMs: 1, exitCode: 1, stderrTail: '', failures: parsed.failures } });
  return getFailureTool.handler(args, { logger: logger.child({ tool: 'test' }), store, projectRoot: root, ...extra });
}
const png = (root, name = 'test-failed-1.png', data = PNG) => {
  mkdirSync(path.join(root, 'test-results'), { recursive: true });
  const file = path.join(root, 'test-results', name);
  writeFileSync(file, data);
  return file;
};

test('get-failure returns the screenshot of the failure when asked', async () => {
  const root = tempRoot();
  const attachments = [
    { name: 'home-expected', path: png(root, 'expected.png', Buffer.concat([PNG, Buffer.from('expected')])), contentType: 'image/png' },
    { name: 'screenshot', path: png(root), contentType: 'image/png' },
  ];
  const shown = await failureWith(root, attachments);
  assert.deepEqual(shown.content[1], { type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' });
  assert.match(shown.content[0].text, /test-results\/test-failed-1\.png/);
  const quiet = await failureWith(root, attachments, {});
  assert.equal(quiet.content.length, 1, 'no image unless asked');
});

test('get-failure says how to load the page tools it recommends', async () => {
  const root = tempRoot();
  const parsed = JSON.parse(report(root, []));
  parsed.suites[0].specs[0].tests[0].results[0].error.message = "waiting for locator('#x')";
  const { failures } = parseReportJson(JSON.stringify(parsed), root, 10);
  const store = createToolStore();
  store.setLastRun({ projectRoot: root, result: { ok: false, command: 'x', durationMs: 1, exitCode: 1, stderrTail: '', failures } });
  const { content } = await getFailureTool.handler({}, { logger: logger.child({ tool: 'test' }), store, projectRoot: root });
  assert.match(content[0].text, /validate-selector.*load-tools.*\["inspect"\]/);
});

test('get-failure says how to get a screenshot when there is none', async () => {
  const none = await failureWith(tempRoot(), []);
  assert.equal(none.content.length, 1);
  assert.match(none.content[0].text, /No screenshot was saved.*screenshot: 'only-on-failure'/);
});

test('get-failure leaves out a file that is not an image, is too large or is outside the project', async () => {
  const root = tempRoot();
  const outside = path.join(tempRoot(), 'x.png');
  writeFileSync(outside, PNG);
  for (const file of [png(root, 'secret.png', 'E2E_PASSWORD=x'), png(root, 'big.png', Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)])), outside]) {
    const result = await failureWith(root, [{ name: 'screenshot', path: file, contentType: 'image/png' }]);
    assert.equal(result.content.length, 1, file);
  }
  if (process.platform !== 'win32') {
    const link = path.join(root, 'test-results', 'link.png');
    symlinkSync(outside, link);
    assert.ok(existsSync(link));
    assert.equal((await failureWith(root, [{ name: 'screenshot', path: link, contentType: 'image/png' }])).content.length, 1);
  }
});

test('get-failure leaves out a picture too tall for AI services', async () => {
  const sized = (width, height) => {
    const data = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.alloc(16)]);
    data.writeUInt32BE(width, 16);
    data.writeUInt32BE(height, 20);
    return data;
  };
  // SOI, an APP0 segment to skip, then SOF0 with height and width.
  const jpeg = (width, height) => {
    const data = Buffer.from('ffd8ffe00004000affc0001108000000000301', 'hex');
    data.writeUInt16BE(height, 13);
    data.writeUInt16BE(width, 15);
    return data;
  };
  const root = tempRoot();
  for (const [data, blocks] of [[sized(1280, 20466), 1], [sized(1280, 8000), 2], [jpeg(1280, 9000), 1], [jpeg(1280, 720), 2]]) {
    const result = await failureWith(root, [{ name: 'screenshot', path: png(root, 'shot.png', data), contentType: 'image/png' }]);
    assert.equal(result.content.length, blocks);
    if (blocks === 1) assert.match(result.content[0].text, /over 8000 pixels/);
  }
});

test('an endpoint without a token does not hand out screenshots', async () => {
  const root = tempRoot();
  const result = await failureWith(root, [{ name: 'screenshot', path: png(root), contentType: 'image/png' }], { screenshot: true }, { restricted: true });
  assert.equal(result.content.length, 1);
  assert.match(result.content[0].text, /not available on this server/);
});
