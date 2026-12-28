# Debugging, Untested Pages, Benchmark (0.21.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Point agents to live debugging, show which pages no test opens, and measure honestly against Playwright CLI.

**Architecture:** Live debugging reuses Playwright's own `--debug=cli`. The untested-pages tool joins the existing `crawlLinks` with a small scanner for URLs in specs. The benchmark gains a third route.

**Tech Stack:** TypeScript, node:test, Playwright CLI (benchmark only).

**Spec:** [gap roadmap](2026-12-28-gap-roadmap.md)

## Global Constraints

- Node 22+. No new runtime dependency (today: MCP SDK, zod, axe-core, playwright-core).
- `npm test` passes after every task. Unit tests go in `test/*.test.mjs`, import from `../dist/`, and need no browser; browser behaviour is asserted in `e2e/run.mjs`.
- User paths go through `sanitizeUserPath` and `assertRealPathInside`. Failures throw `PlaywrightMcpError` with a `hint`.
- Nothing is sent anywhere unless the user asked for that call. No telemetry.
- A change to a tool updates `docs/tools.md`, `skill/playwright-e2e-mcp/` and that release's `release-notes/v<version>.md` in the same commit.
- Commit messages follow the existing style: one plain sentence, no prefix.
- `@playwright/cli` is used by the benchmark through a pinned `npx` version, never as a dependency.

## Review Focus

- A project on an older Playwright without `--debug=cli`, or a pytest project: keep today's advice. (Task 1)
- Specs that build URLs from variables or page objects: counted as "could not read", and the result says the list may include tested pages. (Task 2)
- A site with thousands of product pages: `/products/1` and `/products/2` become one entry. (Task 2)
- A single-page app whose links only JavaScript adds: say so instead of "everything is tested". (Task 2)
- The CLI beats us in the benchmark: publish it anyway. (Task 3)

---

### Task 1: Live debugging hand-off

**Files:**
- Modify: `src/tools/get-failure.ts` (`nextSteps`), `skill/playwright-e2e-mcp/SKILL.md`
- Create: `skill/playwright-e2e-mcp/references/live-debugging.md`, `test/live-debug.test.mjs`

**Interfaces:**
- Produces: `liveDebugStep(failure: TestFailure, playwrightVersion: string | undefined): string | undefined`, exported from `get-failure.ts`.

- [ ] **Step 1:** Find the first Playwright release that accepts `--debug=cli` in its release notes, and store it as `MIN_DEBUG_CLI`.
- [ ] **Step 2: Write the failing tests.**

```js
assert.match(liveDebugStep(tsFailure, '1.66.1'), /npx playwright test tests\/cart\.spec\.ts:12 --debug=cli/);
assert.match(liveDebugStep(tsFailure, '1.66.1'), /playwright-cli attach/);
assert.equal(liveDebugStep(tsFailure, '1.40.0'), undefined);
assert.equal(liveDebugStep(pyFailure, '1.66.1'), undefined);
assert.equal(liveDebugStep(tsFailure, undefined), undefined);
```

- [ ] **Step 3:** Run `npm run build && node --test test/live-debug.test.mjs`. Expected: FAIL. **Step 4:** Implement and add it to `nextSteps` for `assertion` and `timeout` failures. The guide says to run it in the background, attach with the printed session name, and stop the run afterwards.
- [ ] **Step 5:** Run `npm test`. Expected: PASS. Commit: `Point agents to Playwright's live debugging when a trace is not enough`

### Task 2: `find-untested-pages`

**Files:**
- Create: `src/tools/find-untested-pages.ts`, `src/utils/spec-urls.ts`, `test/find-untested-pages.test.mjs`
- Modify: `src/server.ts` (register; `author` profile), `src/utils/link-crawler.ts`, `e2e/run.mjs`

**Interfaces:**
- Consumes: `crawlLinks(startUrl, options): Promise<CrawlResult>`. `CrawlResult` gains `inboundLinks: Record<string, number>`.
- Produces: `specUrls(code: string, language: 'ts' | 'py'): { paths: string[]; unreadable: number }`, reading `goto`, `toHaveURL` and `waitForURL` (and their Python forms).
- Produces: `routePattern(path: string): string`.
- Input: `{ url: string; maxPages?: number; projectRoot?: string }`. Annotations: read-only.

- [ ] **Step 1: Write the failing tests.**

```js
assert.deepEqual(specUrls("await page.goto('/cart'); await page.goto(url)", 'ts'), { paths: ['/cart'], unreadable: 1 });
assert.deepEqual(specUrls("// await page.goto('/old')", 'ts'), { paths: [], unreadable: 0 });
assert.deepEqual(specUrls('page.goto("/cart")', 'py').paths, ['/cart']);
assert.equal(routePattern('/products/123'), '/products/:id');
assert.equal(routePattern('/orders/3f2b8c1e-0000-4000-8000-000000000000'), '/orders/:id');
assert.equal(routePattern('/about'), '/about');
```

- [ ] **Step 2:** Run them. Expected: FAIL. **Step 3:** Implement. Mask comments with `maskCode` from `test-change-guard.ts`. Sort untested routes by inbound links, most first. Each entry suggests a `generate-e2e-test` call.
- [ ] **Step 4:** The result always states that a page counts as tested when a spec opens it, not when its features are checked, and that pages reached only by clicking can be listed wrongly.
- [ ] **Step 5:** e2e: on the fixture app, a page a spec opens is not listed and one no spec opens is.
- [ ] **Step 6:** Raise the tool count to 24. Run `npm test` and `npm run e2e`. Expected: PASS. Commit: `Add find-untested-pages`

### Task 3: Benchmark against Playwright CLI

**Files:**
- Modify: `bench/token-benchmark.mjs`, `bench/RESULTS.md`, `README.md` (Benchmark and "Works alongside")

**Interfaces:**
- Route C, for both existing scenarios: the CLI's `SKILL.md` as the fixed cost, then `playwright test` output, `playwright-cli open` and `snapshot` output including any snapshot file the agent must read, and the passing re-run. Same rule: characters ÷ 4.

- [ ] **Step 1:** Add the route with `npx -y @playwright/cli@0.1.27`, and a column in both tables.
- [ ] **Step 2:** Run `npm run build && node bench/token-benchmark.mjs`. Expected: `RESULTS.md` has three routes for two scenarios.
- [ ] **Step 3:** Update the README with the measured numbers, and add when to choose the CLI: driving a page step by step from an agent that has a shell.
- [ ] **Step 4:** Commit: `Compare with Playwright CLI in the token benchmark`

### Task 4: Slack example

**Files:**
- Create: `examples/github-actions/slack-alert.yml`
- Modify: `README.md` (CI section)

- [ ] **Step 1:** Write a workflow that runs `xsignon-secure/E2E` with `id: e2e` and, on `failure()`, posts the first 2,500 characters of `${{ steps.e2e.outputs.report }}` to `${{ secrets.SLACK_WEBHOOK_URL }}` using `curl` with a JSON body built by `jq --rawfile`, so report text cannot break out of the JSON or the shell.
- [ ] **Step 2:** Check that it parses: `python3 -c "import yaml; yaml.safe_load(open('examples/github-actions/slack-alert.yml'))"`. Expected: no output.
- [ ] **Step 3:** Commit: `Show how to post failures to Slack`
