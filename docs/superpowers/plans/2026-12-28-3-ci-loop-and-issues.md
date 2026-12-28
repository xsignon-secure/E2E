# CI Loop and Issues (0.20.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the loop after a fix: re-run CI, prove the fix held, and file real app bugs in the team's tracker.

**Architecture:** `load-report` gains a `baseline` and a pure comparison. Two new tools, `rerun-ci` and `report-issue`, act outside the machine, so both preview first and act only on an explicit second call. Tokens come from the environment and go only to trusted hosts, as `ci-artifacts.ts` does today.

**Tech Stack:** TypeScript, zod 4, fetch, node:test with local HTTP servers.

**Spec:** [gap roadmap](2026-12-28-gap-roadmap.md)

## Global Constraints

- Node 22+. No new runtime dependency (today: MCP SDK, zod, axe-core, playwright-core).
- `npm test` passes after every task. Unit tests go in `test/*.test.mjs`, import from `../dist/`, and need no browser; browser behaviour is asserted in `e2e/run.mjs`.
- User paths go through `sanitizeUserPath` and `assertRealPathInside`. Failures throw `PlaywrightMcpError` with a `hint`.
- Nothing is sent anywhere unless the user asked for that call. No telemetry.
- A change to a tool updates `docs/tools.md`, `skill/playwright-e2e-mcp/` and that release's `release-notes/v<version>.md` in the same commit.
- Commit messages follow the existing style: one plain sentence, no prefix.
- Tools that act on a remote service are never in `READ_ONLY_TOOLS` or the `core` profile, and are refused when `ctx.restricted` or on the hosted endpoint.

## Review Focus

- Loading a run again after a re-run: the run id is the same, so today's code unpacks over the old files and can read a stale report. (Task 1)
- A test renamed or deleted between runs: reported as `not-run`, never as `fixed`. (Task 2)
- A failure message holding a token, cookie or signed URL: redacted before it leaves the machine. (Task 4)
- The same failure reported twice: the open issue is returned, no duplicate. (Task 5)
- A token without write access: the error names the missing permission. (Tasks 3 and 5)

---

### Task 1: Load the latest attempt of a CI run

**Files:**
- Modify: `src/utils/ci-artifacts.ts` (`fetchCiRun`)
- Test: `test/load-report.test.mjs`

**Interfaces:**
- Produces: `FetchedRun.attempt?: number`. GitHub runs unpack to `ci/github-<runId>-<attempt>/`, emptied first.

- [ ] **Step 1: Write the failing test.** The fake API returns `run_attempt: 2` and two artifacts named `report` with different `created_at`; the older holds a failing report, the newer a passing one.

```js
test('a re-run loads the newest artifact, not files left from the first attempt', async () => {
  const run = await fetchCiRun(ref, root);
  assert.equal(run.attempt, 2);
  assert.match(run.dir, /github-123-2$/);
  assert.deepEqual(run.artifacts, ['report']);
  assert.equal(JSON.parse(readFileSync(await findReport(run.dir))).stats.unexpected, 0);
});
```

- [ ] **Step 2:** Run `npm run build && node --test test/load-report.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement: keep the artifact with the newest `created_at` per name.
- [ ] **Step 4:** Run it again. Expected: PASS. Commit: `Read the newest attempt when a CI run was re-run`

### Task 2: Did the fix hold?

**Files:**
- Create: `src/utils/compare-runs.ts`, `test/compare-runs.test.mjs`
- Modify: `src/tools/load-report.ts`, `src/tools/structured.ts`

**Interfaces:**
- Produces: `compareRuns(before: HistoryTest[], after: HistoryTest[]): RunComparison`, with
  `RunComparison = { verdicts: { test: string; verdict: FixVerdict }[]; newFailures: string[] }` and
  `FixVerdict = 'fixed' | 'still-failing' | 'changed-failure' | 'flaky' | 'not-run'`.
- Input: `baseline?: string` on `load-report`; the same forms as `report`.
- Match tests with `testKey` and failures with `errorSignature`, both from `run-history.ts`.

- [ ] **Step 1: Write the failing test** with one test per case.

```js
assert.deepEqual(compareRuns(before, after).verdicts, [
  { test: 'a', verdict: 'fixed' },            // failed -> passed
  { test: 'b', verdict: 'still-failing' },    // same signature
  { test: 'c', verdict: 'changed-failure' },  // other signature
  { test: 'd', verdict: 'flaky' },            // failed -> passed on retry
  { test: 'e', verdict: 'not-run' },          // absent or skipped
]);
assert.deepEqual(compareRuns(before, after).newFailures, ['f']); // passed -> failed
```

- [ ] **Step 2:** Run it. Expected: FAIL. **Step 3:** Implement the function and render a "Compared with the baseline" table; the last run stays `report`, not the baseline. For a re-run of the same GitHub run, `baseline` is the run URL ending in `/attempts/<n>`: read the `ci/github-<runId>-<n>/` folder that Task 1 left when that attempt was loaded, and if it is absent say to load the attempt before re-running.
- [ ] **Step 4:** Run `npm test`. Expected: PASS. Commit: `Say whether a fix held between two CI runs`

### Task 3: `rerun-ci`

**Files:**
- Create: `src/tools/rerun-ci.ts`, `src/utils/ci-rerun.ts`, `test/rerun-ci.test.mjs`
- Modify: `src/server.ts` (register; `triage` profile), `src/utils/confirm.ts`, `src/utils/ci-artifacts.ts` (export `token`)

**Interfaces:**
- Input: `{ run: string; confirm?: boolean }`. GitHub sends `POST …/actions/runs/{id}/rerun-failed-jobs`; GitLab sends `POST …/projects/{p}/jobs/{id}/retry`.
- Produces: `WriteConfirmation.scope?: 'files' | 'remote'`; `remote` replaces "asks before changing files in your project" with "asks before acting on a remote service".
- Annotations: `{ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }`.

- [ ] **Step 1: Write the failing tests** against a local server that records requests.

```js
test('without confirm it previews and sends no POST', async () => { /* call */ assert.deepEqual(posts, []); assert.match(text, /3 failed jobs/); });
test('with confirm it re-runs the failed jobs once', async () => { /* call */ assert.deepEqual(posts, ['/repos/o/r/actions/runs/123/rerun-failed-jobs']); });
test('an untrusted host never receives the token', async () => { /* call */ assert.equal(result.isError, true); assert.deepEqual(requests, []); });
test('403 names the missing permission', async () => { /* call */ assert.match(text, /actions: write/i); });
test('a run still in progress is refused', async () => { /* call */ assert.match(text, /still running/); assert.deepEqual(posts, []); });
```

- [ ] **Step 2:** Run them. Expected: FAIL. **Step 3:** Implement. With `confirm: true`, also call `ctx.confirmWrite({ scope: 'remote', … })`, so a client that can ask still asks. The result says this re-runs the **same commit**: it shows whether a failure is flaky, and a new fix must be pushed first.
- [ ] **Step 4:** Raise the tool count to 22 in tests and docs. Run `npm test`. Expected: PASS. Commit: `Add rerun-ci to re-run a CI run's failed jobs`

### Task 4: Build a safe issue from a failure

**Files:**
- Create: `src/utils/issue-body.ts`, `test/issue-body.test.mjs`

**Interfaces:**
- Produces: `buildIssue(failure: TestFailure, context: { commit?: string; branch?: string; buildUrl?: string }): IssueDraft`, `IssueDraft = { title: string; body: string; fingerprint: string }`, and `redact(text: string): string`.
- `fingerprint` is the first 12 hex characters of sha256 over `testKey + errorSignature`.

- [ ] **Step 1: Write the failing tests.**

```js
assert.equal(redact('GET https://x.io/a?token=abc&id=1'), 'GET https://x.io/a?…');
assert.equal(redact('Authorization: Bearer eyJhbGciOi.aaa.bbb'), 'Authorization: [redacted]');
assert.equal(redact('Cookie: sid=1; a=2'), 'Cookie: [redacted]');
assert.match(redact('key ghp_' + 'a'.repeat(36)), /^key \[redacted\]$/);
assert.equal(redact('ping @team'), 'ping @\u200bteam');           // must not notify people
assert.equal(buildIssue(f, {}).fingerprint, buildIssue({ ...f, line: 99 }, {}).fingerprint);
assert.ok(buildIssue(huge, {}).body.length <= 20_000);
```

- [ ] **Step 2:** Run them. Expected: FAIL. **Step 3:** Implement. Body sections in order: What failed, Expected and actual, Failed requests, Console errors, Where (file:line, commit, build link). Leave out the DOM snapshot, since it can hold personal data. Every section passes through `redact`.
- [ ] **Step 4:** Run them. Expected: PASS. Commit: `Build an issue from a test failure without leaking secrets`

### Task 5: `report-issue` for GitHub, Jira and Linear

**Files:**
- Create: `src/tools/report-issue.ts`, `src/utils/issue-trackers.ts`, `test/report-issue.test.mjs`
- Modify: `src/server.ts` (register; `triage` profile), `README.md` (environment table), `skill/playwright-e2e-mcp/SKILL.md`

**Interfaces:**
- Consumes: `buildIssue` and `IssueDraft` (Task 4), `WriteConfirmation.scope` (Task 3).
- Input: `{ index?: number; confirm?: boolean; note?: string }`. No destination argument.
- Produces: `interface IssueTracker { target: string; findOpen(fingerprint: string): Promise<IssueRef | undefined>; create(draft: IssueDraft): Promise<IssueRef> }`, `IssueRef = { key: string; url: string }`, `trackerFromEnv(env): IssueTracker`.

| `PW_MCP_ISSUE_TRACKER` | `PW_MCP_ISSUE_TARGET` | Credentials | Finding duplicates |
| --- | --- | --- | --- |
| `github` | `owner/repo` | `GITHUB_TOKEN` | open issues labelled `playwright-failure` whose body has `<!-- pwmcp:<fingerprint> -->` |
| `jira` | project key | `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN` | label `pwmcp-<fingerprint>`, status not Done |
| `linear` | team key | `LINEAR_API_KEY` | open issues whose description contains `pwmcp:<fingerprint>` |

- [ ] **Step 1:** Confirm the three create and search endpoints against each vendor's current API docs, and link them in the header comment of `issue-trackers.ts`.
- [ ] **Step 2: Write the failing tests,** each run for all three trackers against a local server.

```js
test('without confirm it shows the exact title, body and destination, and sends no write', …);
test('with confirm it creates one issue and returns its link', …);
test('a second call for the same failure returns the open issue', …);   // created.length === 1
test('no tracker configured names the variables to set', …);            // /PW_MCP_ISSUE_TRACKER/
test('the token never appears in the result or in an error', …);
```

- [ ] **Step 3:** Run them. Expected: FAIL. **Step 4:** Implement with `fetch` and no SDKs. Jira needs an https base URL and a description in Atlassian Document Format.
- [ ] **Step 5:** In the skill, offer `report-issue` when `suggest-fix` says the element is missing or an app request failed, never for a drifted locator. Show the preview before confirming.
- [ ] **Step 6:** Raise the tool count to 23. Run `npm test`. Expected: PASS. Commit: `Add report-issue for GitHub, Jira and Linear`

### Task 6: CircleCI and Azure DevOps run links

**Files:**
- Create: `src/utils/ci-providers/circleci.ts`, `src/utils/ci-providers/azure.ts`
- Modify: `src/utils/ci-artifacts.ts`
- Test: `test/load-report.test.mjs`, `test/ci-token-trust.test.mjs`

**Interfaces:**
- `CiRunRef` gains `{ provider: 'circleci'; slug: string; job: string; api: string }` and `{ provider: 'azure'; org: string; project: string; buildId: string; api: string }`.
- Tokens: `CIRCLECI_TOKEN`, `AZURE_DEVOPS_TOKEN`. Trusted origins added: `https://circleci.com`, `https://dev.azure.com`.

- [ ] **Step 1:** Confirm the artifact endpoints and URL shapes in both vendors' API docs.
- [ ] **Step 2: Write the failing tests.**

```js
assert.deepEqual(pick(parseCiRunRef('https://app.circleci.com/pipelines/github/o/r/7/workflows/u-1/jobs/42')), { provider: 'circleci', slug: 'gh/o/r', job: '42' });
assert.deepEqual(pick(parseCiRunRef('https://dev.azure.com/org/proj/_build/results?buildId=9')), { provider: 'azure', org: 'org', project: 'proj', buildId: '9' });
// and for each: artifacts land under ci/<provider>-<id>/, "../" paths are dropped, a redirect to another host gets no token
```

- [ ] **Step 3:** Run them. Expected: FAIL. **Step 4:** Implement within the existing `MAX_DOWNLOAD_BYTES` budget. CircleCI lists single files rather than zips, so write each at its artifact path using the same outside-the-folder check as `unzipInto`. `rerun-ci` answers "not supported for this CI yet" for both.
- [ ] **Step 5:** Run `npm test`. Expected: PASS. Commit: `Load CircleCI and Azure DevOps runs by link`
