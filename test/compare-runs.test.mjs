/** compareRuns: what happened, in a later run, to the tests that failed in an earlier one. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareRuns } from '../dist/utils/compare-runs.js';

const t = (title, status, msg, extra = {}) => ({ file: 'tests/a.spec.ts', title, status, ...(msg ? { msg } : {}), ...extra });
const key = (title) => `tests/a.spec.ts › ${title}`;

test('every test that failed before gets one verdict', () => {
  const before = [
    t('a', 'failed', 'Timeout 5000ms exceeded'),
    t('b', 'failed', 'Timeout 5000ms exceeded'),
    t('c', 'timedOut', 'Timeout 5000ms exceeded'),
    t('d', 'failed', 'x'),
    t('e', 'failed', 'x'),
    t('e2', 'failed', 'x'),
    t('f', 'passed'),
    t('ok', 'passed'),
  ];
  const after = [
    t('a', 'passed'),
    t('b', 'failed', 'Timeout 7000ms exceeded'), // digits are folded: the same failure
    t('c', 'failed', 'expect(locator).toHaveText(expected) failed'),
    t('d', 'flaky', 'x'),
    t('e2', 'skipped'),
    t('f', 'failed', 'boom'),
    t('ok', 'passed'),
  ];
  const result = compareRuns(before, after);
  assert.deepEqual(result.verdicts, [
    { test: key('a'), verdict: 'fixed' },
    { test: key('b'), verdict: 'still-failing' },
    { test: key('c'), verdict: 'changed-failure' },
    { test: key('d'), verdict: 'flaky' },
    { test: key('e'), verdict: 'not-run' },
    { test: key('e2'), verdict: 'not-run' },
  ]);
  assert.deepEqual(result.newFailures, [key('f')]);
});

test('a renamed test is not-run under the old name and a new failure under the new one, never fixed', () => {
  const result = compareRuns([t('old name', 'failed', 'x')], [t('new name', 'failed', 'x')]);
  assert.deepEqual(result, { verdicts: [{ test: key('old name'), verdict: 'not-run' }], newFailures: [key('new name')] });
});

test('the same test in two projects is judged per project', () => {
  const result = compareRuns(
    [t('a', 'failed', 'x', { project: 'chromium' }), t('a', 'failed', 'x', { project: 'webkit' })],
    [t('a', 'passed', undefined, { project: 'chromium' }), t('a', 'failed', 'x', { project: 'webkit' })],
  );
  assert.deepEqual(result.verdicts.map((v) => v.verdict), ['fixed', 'still-failing']);
});
