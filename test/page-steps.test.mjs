/** Page steps that reach past a click: uploads, drag and drop, dialogs. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pythonStepCode, stepCode } from '../dist/tools/generate-e2e-test.js';
import { createToolStore, resolvePageState } from '../dist/tools/shared.js';
import { logger } from '../dist/utils/logger.js';
import { MAX_UPLOAD_BYTES, resolveUploadFiles } from '../dist/utils/upload-files.js';

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pw-steps-')));
const abs = (rel) => path.join(root, ...rel.split('/'));
const put = (rel, data = 'x') => {
  mkdirSync(path.dirname(abs(rel)), { recursive: true });
  writeFileSync(abs(rel), data);
};
for (const file of ['fixtures/cv.pdf', 'fixtures/data.json', '.env', 'playwright/.auth/user.json', '.git/config', 'server.pem', 'id_rsa']) put(file);
put('auth/state.json', JSON.stringify({ cookies: [], origins: [] }));
put('big.bin', Buffer.alloc(MAX_UPLOAD_BYTES + 1));

const ctx = (extra = {}) => ({ logger: logger.child({ tool: 'test' }), store: createToolStore(), projectRoot: root, ...extra });
const resolve = async (actions, extra) => (await resolvePageState({ actions }, root, 'http://example.test/', ctx(extra))).actions;

test('files inside the project resolve', async () => {
  assert.deepEqual(await resolveUploadFiles(['fixtures/cv.pdf', 'fixtures/data.json'], root), [abs('fixtures/cv.pdf'), abs('fixtures/data.json')]);
});

for (const bad of ['../x.pdf', '.env', 'playwright/.auth/user.json', '.git/config', 'server.pem', 'id_rsa', 'auth/state.json', 'big.bin', 'fixtures']) {
  test(`refuses to upload ${bad}`, () => assert.rejects(resolveUploadFiles([bad], root)));
}

test('a missing file is named in the error', () => assert.rejects(resolveUploadFiles(['no.pdf'], root), /no\.pdf/));

test('one to ten files', async () => {
  await assert.rejects(resolveUploadFiles([], root), /1 to 10/);
  await assert.rejects(resolveUploadFiles(Array(11).fill('fixtures/cv.pdf'), root), /1 to 10/);
});

test('a harmless name that links to a secret is refused', { skip: process.platform === 'win32' && 'file symlinks need admin rights' }, async () => {
  symlinkSync(abs('.env'), abs('fixtures/notes.txt'));
  await assert.rejects(resolveUploadFiles(['fixtures/notes.txt'], root), /Not uploading/);
});

test('an upload step is validated and labelled with project paths', async () => {
  const [step] = await resolve([{ type: 'upload', locator: "getByLabel('CV')", files: ['fixtures/cv.pdf'] }]);
  assert.deepEqual(step.files, [abs('fixtures/cv.pdf')]);
  assert.deepEqual(step.fileLabels, ['fixtures/cv.pdf']);
  assert.equal(step.label, "upload getByLabel('CV') fixtures/cv.pdf");
  await assert.rejects(resolve([{ type: 'upload', locator: '#cv' }]), /needs files/);
  await assert.rejects(resolve([{ type: 'upload', files: ['fixtures/cv.pdf'] }]), /needs a locator/);
  await assert.rejects(resolve([{ type: 'upload', locator: '#cv', files: ['.env'] }]), /Not uploading/);
});

test('uploads are off where the server does not read project files', async () => {
  const upload = [{ type: 'upload', locator: '#cv', files: ['fixtures/cv.pdf'] }];
  await assert.rejects(resolve(upload, { restricted: true }), /not available on this server/);
  const previous = process.env.PW_MCP_SERVERLESS_CHROMIUM;
  process.env.PW_MCP_SERVERLESS_CHROMIUM = '1';
  try {
    await assert.rejects(resolve(upload), /not available on this server/);
  } finally {
    if (previous === undefined) delete process.env.PW_MCP_SERVERLESS_CHROMIUM;
    else process.env.PW_MCP_SERVERLESS_CHROMIUM = previous;
  }
});

test('upload is written into specs', async () => {
  const [upload] = await resolve([{ type: 'upload', locator: "getByLabel('CV')", files: ['fixtures/cv.pdf'] }]);
  assert.equal(stepCode(upload), "await page.getByLabel('CV').setInputFiles(['fixtures/cv.pdf']);");
  assert.equal(pythonStepCode(upload), 'page.get_by_label("CV").set_input_files(["fixtures/cv.pdf"])');
});

test('an upload that went through a file chooser is written as one', async () => {
  const [upload] = await resolve([{ type: 'upload', locator: "getByText('Attach')", files: ['fixtures/cv.pdf'] }]);
  const viaChooser = { ...upload, viaChooser: true };
  assert.equal(
    stepCode(viaChooser),
    "await Promise.all([page.waitForEvent('filechooser').then((chooser) => chooser.setFiles(['fixtures/cv.pdf'])), page.getByText('Attach').click()]);",
  );
  assert.equal(
    pythonStepCode(viaChooser),
    'with page.expect_file_chooser() as chooser:\n        page.get_by_text("Attach").click()\n    chooser.value.set_files(["fixtures/cv.pdf"])',
  );
});
