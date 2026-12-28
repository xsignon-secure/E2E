# Safety and Releases (0.18.1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Label tools truthfully and stop a release from publishing before CI has passed.

**Architecture:** Correct the static annotations in `src/server.ts`. Add one script that waits for a commit's required checks, and run it as a `gate` job in all four publish workflows.

**Tech Stack:** TypeScript, node:test, GitHub Actions, c8.

**Spec:** [gap roadmap](2026-12-28-gap-roadmap.md)

## Global Constraints

- Node 22+. No new runtime dependency (today: MCP SDK, zod, axe-core, playwright-core).
- `npm test` passes after every task. Unit tests go in `test/*.test.mjs`, import from `../dist/`, and need no browser; browser behaviour is asserted in `e2e/run.mjs`.
- User paths go through `sanitizeUserPath` and `assertRealPathInside`. Failures throw `PlaywrightMcpError` with a `hint`.
- Nothing is sent anywhere unless the user asked for that call. No telemetry.
- A change to a tool updates `docs/tools.md`, `skill/playwright-e2e-mcp/` and that release's `release-notes/v<version>.md` in the same commit.
- Commit messages follow the existing style: one plain sentence, no prefix.

## Review Focus

- A client that auto-approves read-only tools now asks for `inspect-page`: expected, and the release notes must say so. (Task 1)
- macOS runner never assigned (seen twice on 2026-12-28), check ends `cancelled`: the gate fails and names the check, it does not wait out its timeout. (Task 2)
- A check re-run after a failure: only the newest run per name counts. (Task 2)
- A tag on a commit CI never ran on: fails with "no CI run found", not a silent pass. (Task 2)
- GitHub API answers 502 once while polling: retry on the next poll. (Task 2)

---

### Task 1: Truthful tool annotations

**Files:**
- Modify: `src/server.ts` (annotations of the four tools below)
- Create: `test/tool-annotations.test.mjs`
- Modify: `docs/tools.md`, `SECURITY.md`

**Interfaces:**
- Produces: `inspect-page`, `validate-selector`, `audit-accessibility`, `audit-performance` with `{ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }`.

- [ ] **Step 1: Write the failing test.** List tools through an in-process client, as `test/protocol-2026.test.mjs` does.

```js
test('no tool that takes page steps claims to be read-only', async () => {
  const withSteps = tools.filter((t) => t.inputSchema.properties?.actions);
  assert.deepEqual(withSteps.map((t) => t.name).sort(), ['audit-accessibility', 'audit-performance',
    'compare-visual-state', 'inspect-page', 'save-login', 'validate-selector']);
  for (const t of withSteps) assert.equal(t.annotations.readOnlyHint, false, t.name);
});
test('tools that only read stay read-only', () => {
  for (const name of ['get-failure', 'analyze-history', 'check-links', 'check-mocks', 'list-tests'])
    assert.equal(byName(name).annotations.readOnlyHint, true, name);
});
```

- [ ] **Step 2:** Run `npm run build && node --test test/tool-annotations.test.mjs`. Expected: the first test FAILS on `audit-accessibility`.
- [ ] **Step 3:** Change the four annotations. Give each this comment: `// Page steps can click and submit, and har record writes a file.`
- [ ] **Step 4:** Run the same command. Expected: PASS. Then `npm test`.
- [ ] **Step 5:** In `SECURITY.md` add a "Page steps act on the real page" bullet that names `blockWrites` / `PW_MCP_BLOCK_WRITES=1` as the way to protect real data and says it does not stop a GET that changes data.
- [ ] **Step 6:** Commit: `Stop calling the page tools read-only: their steps can change data`

### Task 2: Releases wait for CI

**Files:**
- Create: `scripts/wait-for-ci.mjs`, `test/wait-for-ci.test.mjs`
- Modify: `.github/workflows/publish-npm.yml`, `publish-docker.yml`, `publish-mcp-registry.yml`, `release.yml`

**Interfaces:**
- Produces: `evaluateChecks(runs: CheckRun[], required: string[]): { state: 'passed' | 'failed' | 'pending'; failed: string[]; missing: string[] }`, where `CheckRun = { name, status, conclusion, started_at }`.
- CLI: `node scripts/wait-for-ci.mjs <sha>`, with `GITHUB_REPOSITORY` and `GITHUB_TOKEN` from the environment. Exit 0 passed, 1 failed or timed out.
- Required names: `test (ubuntu-latest, node 22)`, `test (windows-latest, node 22)`, `test (macos-latest, node 22)` (the `main` ruleset), plus `e2e (ubuntu-latest)` and `e2e (windows-latest)`.

- [ ] **Step 1: Write the failing tests** with a `run(name, status, conclusion, started_at)` helper.

```js
test('passes when every required check succeeded', () =>
  assert.equal(evaluateChecks([run('a', 'completed', 'success', T1)], ['a']).state, 'passed'));
test('a cancelled check fails at once and is named', () =>
  assert.deepEqual(evaluateChecks([run('a', 'completed', 'cancelled', T1)], ['a']).failed, ['a']));
test('only the newest run of a check counts', () =>
  assert.equal(evaluateChecks([run('a', 'completed', 'failure', T1), run('a', 'completed', 'success', T2)], ['a']).state, 'passed'));
test('a check that has not appeared is pending and missing', () =>
  assert.deepEqual(evaluateChecks([], ['a']), { state: 'pending', failed: [], missing: ['a'] }));
test('a check still running is pending', () =>
  assert.equal(evaluateChecks([run('a', 'in_progress', null, T1)], ['a']).state, 'pending'));
```

- [ ] **Step 2:** Run `node --test test/wait-for-ci.test.mjs`. Expected: FAIL, module not found.
- [ ] **Step 3:** Implement. Poll `GET /repos/{repo}/commits/{sha}/check-runs?per_page=100&page=N` every 30 s for at most 40 minutes. A 5xx or network error counts as pending. If every required check is still missing after 5 minutes, exit 1 with `no CI run found for <sha>`.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** In each workflow add a first job `gate` (`runs-on: ubuntu-latest`, `timeout-minutes: 45`, permissions `contents: read` and `checks: read`). It checks out the same ref as the publishing job and runs the script with `$(git rev-parse HEAD)`. Add `needs: gate` to the publishing job. Keep every workflow filename: npm trusted publishing is tied to `publish-npm.yml`.
- [ ] **Step 6:** Try it read-only on a finished commit: `GITHUB_REPOSITORY=xsignon-secure/E2E GITHUB_TOKEN=$(gh auth token) node scripts/wait-for-ci.mjs <sha of a green main commit>`. Expected: exit 0.
- [ ] **Step 7:** Add to CONTRIBUTING "Releases": if macOS had no runner, re-run that CI job, then re-run the failed publish workflow.
- [ ] **Step 8:** Commit: `Wait for CI to pass before a tag is published`

### Task 3: Count the browser suite in coverage

**Files:**
- Modify: `package.json` (script `coverage:e2e`), `.github/workflows/ci.yml` (e2e ubuntu leg), `docs/development.md`

**Interfaces:**
- Produces: `npm run coverage:e2e` = `npm run build && c8 --check-coverage=false --report-dir=coverage-e2e node e2e/run.mjs`.

- [ ] **Step 1:** Add the script and add `coverage-e2e/` to `.gitignore`.
- [ ] **Step 2:** Run it. Expected: the suite passes and the table shows `suggest-fix.ts` and `diagnose-flaky.ts` well above their unit figures (33% and 24%).
- [ ] **Step 3:** If either is still under 60%, add unit tests for its uncovered error paths until it is over. Do not lower a floor in `.c8rc.json`.
- [ ] **Step 4:** Use the script in the ubuntu e2e leg. Windows keeps `npm run e2e`.
- [ ] **Step 5:** Commit: `Measure what the browser suite covers`
