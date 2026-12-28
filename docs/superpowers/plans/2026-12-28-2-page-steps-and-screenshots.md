# Page Steps and Screenshots (0.19.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let page tools upload files, drag and answer dialogs, let the AI see the page, and start with a small tool set.

**Architecture:** Three step types join `ACTION_TYPES` and flow through the existing path: `resolvePageState` validates, `runActions` in the probe executes, `stepCode` / `pythonStepCode` write them into specs. Screenshots become MCP image blocks next to the text.

**Tech Stack:** TypeScript, zod 4, Playwright, node:test.

**Spec:** [gap roadmap](2026-12-28-gap-roadmap.md)

## Global Constraints

- Node 22+. No new runtime dependency (today: MCP SDK, zod, axe-core, playwright-core).
- `npm test` passes after every task. Unit tests go in `test/*.test.mjs`, import from `../dist/`, and need no browser; browser behaviour is asserted in `e2e/run.mjs`.
- User paths go through `sanitizeUserPath` and `assertRealPathInside`. Failures throw `PlaywrightMcpError` with a `hint`.
- Nothing is sent anywhere unless the user asked for that call. No telemetry.
- A change to a tool updates `docs/tools.md`, `skill/playwright-e2e-mcp/` and that release's `release-notes/v<version>.md` in the same commit.
- Commit messages follow the existing style: one plain sentence, no prefix.

## Review Focus

- A prompt-injected page asks the agent to upload `.env` or `playwright/.auth/user.json`: refused before a browser opens. (Task 2)
- The dialog step placed after the click that opens the dialog: Playwright has already dismissed it, so the error must say to put the step first. (Task 3)
- A client that ignores tool list changes after the default becomes `auto`: `load-tools` already explains `--tools=all`; the release notes must too. (Task 1)
- A very large page or 4K viewport: the image stays under the cap or is left out with a note, and the call still succeeds. (Task 4)
- A screenshot of a page with typed passwords: password fields are masked. (Task 4)

---

### Task 1: Start with the small tool set

**Files:**
- Modify: `src/server.ts` (`createServer` selection), `src/cli/doctor.ts`, `src/index.ts` (help), `e2e/run.mjs` (set `PW_MCP_TOOLS: 'all'` in the main env)
- Modify: `README.md`, `docs/tools.md`, `ARCHITECTURE.md`, `skill/playwright-e2e-mcp/references/setup.md`
- Test: `test/token-savings.test.mjs`, `test/cli-doctor.test.mjs`, `test/protocol-2026.test.mjs`

**Interfaces:**
- Produces: with no `--tools` and no `PW_MCP_TOOLS`, a server created with `lazyTools: true` behaves as `auto`. `--tools=all` restores the old list. Without `lazyTools` (the HTTP bridge) nothing changes.

- [ ] **Step 1: Write the failing tests.**

```js
test('a stdio server with no tool setting starts with the core loop and load-tools', async () =>
  assert.deepEqual(new Set(await listed({ lazyTools: true })), new Set([...TOOL_PROFILES.core, 'load-tools'])));
test('--tools=all still lists every tool', async () =>
  assert.deepEqual(new Set(await listed({ lazyTools: true, env: 'all' })), new Set(TOOL_PROFILES.all)));
test('the HTTP bridge still lists every tool by default', async () =>
  assert.deepEqual(new Set(await listed({})), new Set(TOOL_PROFILES.all)));
```

- [ ] **Step 2:** Run `npm run build && node --test test/token-savings.test.mjs`. Expected: the first test FAILS with every tool listed.
- [ ] **Step 3:** Implement. Existing tests that expect 21 tools from a stdio server set `PW_MCP_TOOLS=all`.
- [ ] **Step 4:** Make `doctor` report "8 tools, auto (default)" when nothing is set, and drop its advice to choose `auto`.
- [ ] **Step 5:** Run `npm test` and `npm run e2e`. Expected: PASS.
- [ ] **Step 6:** Commit: `Start with the core tools and load the rest on request`

### Task 2: Upload step

**Files:**
- Create: `src/utils/upload-files.ts`, `test/page-steps.test.mjs`
- Modify: `src/tools/shared.ts`, `src/tools/probe-script.ts`, `src/tools/generate-e2e-test.ts`, `e2e/run.mjs`

**Interfaces:**
- Input: `{ type: 'upload', locator, files: string[] }`; `files` has 1 to 10 paths inside the project.
- Produces: `resolveUploadFiles(files: string[], root: string): Promise<string[]>` (absolute paths). The resolved action gains `files?: string[]` and `fileLabels?: string[]` (project-relative, used in labels and generated code).

- [ ] **Step 1: Write the failing tests** in a temp project holding `fixtures/cv.pdf` and `.env`.

```js
test('files inside the project resolve', async () =>
  assert.deepEqual(await resolveUploadFiles(['fixtures/cv.pdf'], root), [abs('fixtures/cv.pdf')]));
for (const bad of ['../x.pdf', '.env', 'playwright/.auth/user.json', '.git/config', 'server.pem', 'id_rsa'])
  test(`refuses to upload ${bad}`, () => assert.rejects(resolveUploadFiles([bad], root)));
test('a missing file is named in the error', () => assert.rejects(resolveUploadFiles(['no.pdf'], root), /no\.pdf/));
test('upload is written into specs', () => {
  assert.equal(stepCode(upload), "await page.getByLabel('CV').setInputFiles(['fixtures/cv.pdf']);");
  assert.equal(pythonStepCode(upload), 'page.get_by_label("CV").set_input_files(["fixtures/cv.pdf"])');
});
```

- [ ] **Step 2:** Run `npm run build && node --test test/page-steps.test.mjs`. Expected: FAIL, module not found.
- [ ] **Step 3:** Implement. Refuse any path with a segment starting with `.`, and names matching `/\.(pem|key|p12|pfx)$|^id_(rsa|ed25519|ecdsa)/i`. Check after resolving symlinks too. Limit 10 MB a file. Refuse the step when `ctx.restricted` or `serverlessChromiumEnabled()`.
- [ ] **Step 4:** In `runActions`, use `setInputFiles` when the target is an `input[type=file]`; otherwise click it while waiting for `filechooser` and set the files there.
- [ ] **Step 5:** e2e: a page with a file input and one with a button that opens a chooser. Both show the chosen file's name.
- [ ] **Step 6:** Run `npm test` and `npm run e2e`. Expected: PASS. Commit: `Let page steps upload project files`

### Task 3: Drag and dialog steps

**Files:**
- Modify: `src/tools/shared.ts`, `src/tools/probe-script.ts`, `src/tools/generate-e2e-test.ts`, `e2e/run.mjs`
- Test: `test/page-steps.test.mjs`

**Interfaces:**
- Input: `{ type: 'drag', locator, to }`; `to` is a locator string parsed with `parseLocator`.
- Input: `{ type: 'dialog', value }`; `value` is `accept`, `dismiss` or `accept:<prompt text>`. It arms the answer for the next dialog, so it goes **before** the step that opens it.
- The resolved action gains `to?: LocatorCall[]`.

- [ ] **Step 1: Write the failing tests.**

```js
assert.equal(stepCode(drag), "await page.getByText('Card').dragTo(page.getByTestId('done'));");
assert.equal(pythonStepCode(drag), 'page.get_by_text("Card").drag_to(page.get_by_test_id("done"))');
assert.equal(stepCode(dialog('accept')), "page.once('dialog', (dialog) => dialog.accept());");
assert.equal(stepCode(dialog('accept:Ann')), "page.once('dialog', (dialog) => dialog.accept('Ann'));");
assert.equal(pythonStepCode(dialog('dismiss')), 'page.once("dialog", lambda dialog: dialog.dismiss())');
await assert.rejects(resolve([{ type: 'drag', locator: "getByText('Card')" }]), /needs "to"/);
await assert.rejects(resolve([{ type: 'dialog', value: 'maybe' }]), /accept, dismiss or accept:/);
```

- [ ] **Step 2:** Run the file. Expected: FAIL.
- [ ] **Step 3:** Implement. If steps end and an armed dialog never opened, add the warning `dialog step: no dialog opened`. If a dialog opens with nothing armed, dismiss it (Playwright's default) and warn `A dialog ("<message>") was dismissed; put a dialog step before the step that opens it`.
- [ ] **Step 4:** e2e: drag a card between columns; accept a `confirm`; answer a `prompt`; check the unarmed warning.
- [ ] **Step 5:** Run `npm test` and `npm run e2e`. Expected: PASS. Commit: `Add drag and dialog steps`

### Task 4: Show the AI the page

**Files:**
- Create: `src/utils/image-content.ts`, `test/image-content.test.mjs`
- Modify: `src/types/index.ts`, `src/tools/shared.ts`, `src/tools/probe-script.ts`, `src/tools/inspect-page.ts`, `src/tools/get-failure.ts`, `e2e/run.mjs`

**Interfaces:**
- `ToolResponse.content` becomes `Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: 'image/jpeg' | 'image/png' }>`.
- Produces: `imageBlock(bytes: Buffer, mimeType): ImageBlock | undefined`; undefined over `MAX_IMAGE_BYTES = 1_000_000`.
- Input: `screenshot?: boolean` on `inspect-page` and `get-failure`, default false so token use does not change.

- [ ] **Step 1: Write the failing tests.**

```js
test('an image within the cap becomes a base64 block', () =>
  assert.deepEqual(imageBlock(Buffer.from('x'), 'image/jpeg'), { type: 'image', data: 'eA==', mimeType: 'image/jpeg' }));
test('an image over the cap is left out', () => assert.equal(imageBlock(Buffer.alloc(1_000_001), 'image/png'), undefined));
test('withReport keeps image blocks and puts only text in the report', () => {
  const out = withReport({ content: [{ type: 'text', text: 'a' }, image], structuredContent: { ok: true } });
  assert.equal(out.content.length, 2);
  assert.equal(out.structuredContent.report, 'a');
});
```

- [ ] **Step 2:** Run `npm run build && node --test test/image-content.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** `inspect-page`: after the steps, capture the viewport as JPEG quality 70, masking `input[type=password]`. Over the cap, retry once at quality 40, then leave it out with a note.
- [ ] **Step 4:** `get-failure`: return the failure's own `image/*` attachment from the report. With none, say `No screenshot was saved; set use: { screenshot: 'only-on-failure' }`.
- [ ] **Step 5:** Some clients pass the model only `structuredContent`. Outside the hosted endpoint, also write the image to `.playwright-e2e-mcp/screens/` (keep the newest 20) and name that path in the report.
- [ ] **Step 6:** e2e: the `inspect-page` image block starts with the JPEG bytes `ff d8`; `get-failure` returns the fixture's failure screenshot.
- [ ] **Step 7:** Run `npm test` and `npm run e2e`. Expected: PASS. Commit: `Return a screenshot from inspect-page and get-failure on request`
