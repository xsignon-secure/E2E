# Flaky tests, regressions and run history

## Flaky or intermittent failures

Start with `analyze-history` (default view `flaky`) to see which tests flip
between pass and fail across recorded runs, which regressed, and which are simply
broken; `view: "patterns"` groups failures that share a cause. Then call
`diagnose-flaky` on the worst ones (optionally `{ "testFiles": [...], "runs": 5 }`;
with no `testFiles` it takes the tests that failed in the last run). It repeats
them with retries disabled, in one Playwright process, and returns a table with
one verdict **per test** (passes, failures, duration spread, first error):

- **CONSISTENTLY FAILING**: not flaky; treat it as a real failure (core loop).
- **FLAKY**: some runs passed. Same error signature each time points to a real
  race in the app or test; varying errors point to timing or environment. Look for
  missing awaits, assertions without auto-waiting, shared state between tests and
  fixed `waitForTimeout` sleeps. Never "fix" flakiness by only adding retries or
  sleeps.
  `audit-tests` (0.6.0+) finds these in the test code and names the ones in
  tests that flaked; `fix: true` applies the mechanical rewrites and re-runs them.
- **NOT REPRODUCING**: passed every run. Report that the failure was one-off.

If a FLAKY test cannot be fixed right away and is blocking other work, offer
`quarantine` (0.7.0+) with `action: "add"`, the test (`index` of the last run's
failure, or `"file › title"`), an `owner` and a `reason` (an issue link is best).
It keeps running and being reported, but stops failing the run until the entry
expires (default 14 days). Ask the user before adding one; never quarantine a
CONSISTENTLY FAILING test, which is a real failure. `quarantine` with no
arguments lists the entries and the expired ones.

When a test is FLAKY and the suite runs in parallel, call `diagnose-flaky` again
with `isolate: true`. It repeats the tests fully parallel, then repeats the
failing ones with one worker, and reads each one:

- **fails only in parallel**: the test shares state with others (same user or
  account, DB rows, files, ports, a global fixture). Fix the data isolation, for
  example per-worker data from `testInfo.workerIndex`; do not just serialize the
  whole suite.
- **flaky even alone**: the race is inside the test or the app.
- **fails alone too**: a real bug, not parallelism.

When a test fails in the full suite but `diagnose-flaky` on that test alone says
**NOT REPRODUCING**, suspect test order: call it again with `order: true` and
the spec file(s) in `testFiles` (Playwright 1.64+). It runs the files in random
orders with one worker, replays a failing order, and reads each test:

- **order dependent**: fails after certain tests and fails again on replay. The
  result names the test it **relies on** (state it needs another test to create)
  or is **broken by** (state another test leaves behind), and the
  `--shuffle=<seed>` command that reproduces it. Fix it by giving the test its
  own setup (`beforeEach`, a fixture, its own data) and cleaning up in the test
  that leaks; do not pin the file to serial mode.
- **flaky regardless of order**: the failing order passed on replay: timing.
- **fails in every order**: a real bug.

Pass `separateProcesses: true` only when the flake seems tied to global setup or
a cold start, since one process per run is slower. `get-failure` works on the
last failing diagnose run straight after, and each repetition is recorded in the
history, so `diagnose-flaky` with `runs: 5` is also the quickest way to seed
history for `analyze-history`.

Every `run-test`, `diagnose-flaky`, `suggest-fix` and `load-report` run is
recorded in `<project>/.playwright-e2e-mcp/history.jsonl` on the user's machine,
with the commit it tested. `analyze-history` views:

- `view: "test"` with a `test` filter: one test's pass/fail timeline.
- `view: "commits"`: for each failing or flaky test, the first bad commit after
  its last passing streak and the last good one. Read that diff before
  guessing at a cause.
- `view: "trend"`: failed and flaky executions per day, to tell whether the
  suite is getting better or worse.
- `view: "slow"`: tests by median duration, flagging ones that got slower.

## A test that used to pass

When a test fails at HEAD but passed at some earlier commit, call
`bisect-failure` (0.6.0+) `{ "test": "tests/cart.spec.ts", "grep": "adds an item" }`.
It runs the test across git history in a temporary worktree (the checkout is not
touched) and names the first bad commit with its diff summary. Pass `good` (a
tag or `HEAD~30`) when the run history has no passing run of it; pass `repeat: 3`
when the failure is intermittent. Read that commit's change before editing the
test: the fix usually belongs in the app.
