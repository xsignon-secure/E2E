/**
 * Did a fix hold? Compare two runs test by test: what became of every test
 * that failed in the earlier one, and what fails now that did not before.
 * Pure, so it works on any two lists of outcomes.
 */

import type { TestStatus } from '../types/index.js';
import { errorSignature, testKey } from './run-history.js';
import type { HistoryTest } from './run-history.js';

export type ComparedTest = HistoryTest & { /** failureSignature of the whole error; without it the first line decides. */ sig?: string };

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

function judge(before: ComparedTest, after: ComparedTest | undefined): FixVerdict {
  if (after?.status === 'passed') return 'fixed';
  if (after?.status === 'flaky') return 'flaky';
  if (!after || !failed(after.status)) return 'not-run';
  return (before.sig ?? errorSignature(before.msg)) === (after.sig ?? errorSignature(after.msg)) ? 'still-failing' : 'changed-failure';
}

const SEVERITY: readonly TestStatus[] = ['failed', 'timedOut', 'flaky', 'passed'];

/** A test can be there more than once (`repeatEach`): it is as good as its worst result. */
function worstPerTest(tests: ComparedTest[]): Map<string, ComparedTest> {
  const rank = (test: ComparedTest) => {
    const at = SEVERITY.indexOf(test.status);
    return at < 0 ? SEVERITY.length : at;
  };
  const worst = new Map<string, ComparedTest>();
  for (const test of tests) {
    const held = worst.get(testKey(test));
    if (!held || rank(test) < rank(held)) worst.set(testKey(test), test);
  }
  return worst;
}

export function compareRuns(before: ComparedTest[], after: ComparedTest[]): RunComparison {
  const was = worstPerTest(before);
  const now = worstPerTest(after);
  return {
    verdicts: [...was].filter(([, test]) => failed(test.status)).map(([key, test]) => ({ test: key, verdict: judge(test, now.get(key)) })),
    newFailures: [...now].filter(([key, test]) => failed(test.status) && !failed(was.get(key)?.status)).map(([key]) => key),
  };
}
