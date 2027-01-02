/**
 * Did a fix hold? Compare two runs test by test: what became of every test
 * that failed in the earlier one, and what fails now that did not before.
 * Pure, so it works on any two lists of outcomes.
 */

import type { TestStatus } from '../types/index.js';
import { errorSignature, testKey } from './run-history.js';
import type { HistoryTest } from './run-history.js';

/**
 * - `fixed`: failed before, passes now.
 * - `still-failing`: fails with the same error (numbers and quoted values aside).
 * - `changed-failure`: fails with another error, so something did change.
 * - `flaky`: passes now, but only on a retry.
 * - `not-run`: skipped, renamed or deleted. Never counted as fixed.
 */
export type FixVerdict = 'fixed' | 'still-failing' | 'changed-failure' | 'flaky' | 'not-run';

export interface RunComparison {
  verdicts: { test: string; verdict: FixVerdict }[];
  /** Tests that fail now and did not fail before (they passed, were flaky or skipped, or did not exist). */
  newFailures: string[];
}

function failed(status: TestStatus | undefined): boolean {
  return status === 'failed' || status === 'timedOut';
}

function judge(before: HistoryTest, after: HistoryTest | undefined): FixVerdict {
  if (after?.status === 'passed') return 'fixed';
  if (after?.status === 'flaky') return 'flaky';
  if (!after || !failed(after.status)) return 'not-run';
  return errorSignature(before.msg) === errorSignature(after.msg) ? 'still-failing' : 'changed-failure';
}

export function compareRuns(before: HistoryTest[], after: HistoryTest[]): RunComparison {
  const was = new Map(before.map((test) => [testKey(test), test]));
  const now = new Map(after.map((test) => [testKey(test), test]));
  return {
    verdicts: [...was].filter(([, test]) => failed(test.status)).map(([key, test]) => ({ test: key, verdict: judge(test, now.get(key)) })),
    newFailures: [...now].filter(([key, test]) => failed(test.status) && !failed(was.get(key)?.status)).map(([key]) => key),
  };
}
