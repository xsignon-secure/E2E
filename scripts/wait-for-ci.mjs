#!/usr/bin/env node
/**
 * Waits until CI has passed on a commit, so the publish workflows never ship
 * a tag whose tests failed or are still running. Tags and CI start at about
 * the same time, and the publish jobs used to finish first.
 *
 *   node scripts/wait-for-ci.mjs <sha | refs/tags/v0.18.1>
 *
 * Needs GITHUB_REPOSITORY and GITHUB_TOKEN (checks: read). Exits 0 when every
 * required check passed; 1 when one failed, CI never ran, or time ran out.
 */

import { pathToFileURL } from 'node:url';

/** The checks the `main` ruleset requires, plus the browser suite. Names come from ci.yml. */
export const REQUIRED_CHECKS = [
  'test (ubuntu-latest, node 22)',
  'test (windows-latest, node 22)',
  'test (macos-latest, node 22)',
  'e2e (ubuntu-latest)',
  'e2e (windows-latest)',
];

const POLL_MS = 30_000;
/** CI jobs show up within seconds of a push; after this they are not coming. */
const APPEAR_MS = 5 * 60_000;
const TOTAL_MS = 40 * 60_000;

/** A run without a start time is still queued, so it is the newest. */
const startedAt = (run) => (run.started_at ? Date.parse(run.started_at) : Infinity);

/** Reads the newest run of each required check: any that ended without success fails the gate. */
export function evaluateChecks(runs, required) {
  const failed = [];
  const missing = [];
  let running = false;
  for (const name of required) {
    const newest = runs
      .filter((run) => run.name === name)
      .reduce((best, run) => (!best || startedAt(run) > startedAt(best) ? run : best), undefined);
    if (!newest) missing.push(name);
    else if (newest.status !== 'completed') running = true;
    else if (newest.conclusion !== 'success') failed.push(name);
  }
  const state = failed.length > 0 ? 'failed' : running || missing.length > 0 ? 'pending' : 'passed';
  return { state, failed, missing, running };
}

/** Polls until the checks pass, one fails, or time runs out. A temporary API error only costs one poll. */
export async function waitForChecks({ required, fetchRuns, sleep, now, log }) {
  const start = now();
  let lastError;
  let absent = [];
  let waitingFor = required;
  for (;;) {
    let seen;
    try {
      const runs = await fetchRuns();
      lastError = undefined;
      const result = evaluateChecks(runs, required);
      if (result.state === 'passed') return { ok: true, message: `All ${required.length} required checks passed.` };
      if (result.state === 'failed') return { ok: false, message: `CI did not pass: ${result.failed.join(', ')}. Re-run that CI job, then re-run this workflow.` };
      seen = result.missing.length < required.length;
      // Other checks finished and these never showed up: renamed, or older than the check.
      absent = result.running ? [] : result.missing;
      waitingFor = required.filter((name) => evaluateChecks(runs, [name]).state === 'pending');
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (err?.permanent) return { ok: false, message: `could not read the checks: ${lastError}` };
    }
    const waited = now() - start;
    if (seen === false && waited >= APPEAR_MS) return { ok: false, message: 'no CI run found for this commit. Tag a commit that CI ran on (a merge to main).' };
    if (seen && !lastError && absent.length > 0 && waited >= APPEAR_MS) {
      return { ok: false, message: `CI finished, but has no check called: ${absent.join(', ')}. Update REQUIRED_CHECKS if the job was renamed.` };
    }
    if (waited >= TOTAL_MS) {
      return { ok: false, message: lastError ? `could not read the checks: ${lastError}` : `still waiting for: ${waitingFor.join(', ')}. Re-run this workflow once CI is done.` };
    }
    log(lastError ? `Could not read the checks (${lastError}); trying again.` : `Waiting for: ${waitingFor.join(', ')}`);
    await sleep(POLL_MS);
  }
}

/** Every check run GitHub Actions made for a commit. */
export async function fetchCheckRuns(repo, ref, token, request = fetch) {
  const api = process.env.GITHUB_API_URL ?? 'https://api.github.com';
  const runs = [];
  for (let page = 1; ; page += 1) {
    const response = await request(`${api}/repos/${repo}/commits/${ref}/check-runs?per_page=100&page=${page}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      // A bad token or an unknown commit stays wrong; a 403 can be a rate limit.
      const permanent = [401, 404, 422].includes(response.status);
      throw Object.assign(new Error(`GitHub answered ${response.status}`), { permanent });
    }
    const { check_runs: batch } = await response.json();
    runs.push(...batch.filter((run) => run.app?.slug === 'github-actions'));
    if (batch.length < 100) return runs;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const ref = process.argv[2];
  const { GITHUB_REPOSITORY: repo, GITHUB_TOKEN: token } = process.env;
  if (!ref || !repo || !token) {
    console.error('usage: GITHUB_REPOSITORY=owner/repo GITHUB_TOKEN=… node scripts/wait-for-ci.mjs <sha | refs/tags/vX.Y.Z>');
    process.exit(1);
  }
  const result = await waitForChecks({
    required: REQUIRED_CHECKS,
    fetchRuns: () => fetchCheckRuns(repo, ref, token),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: Date.now,
    log: console.log,
  });
  console.log(result.ok ? result.message : `::error title=Release gate::${result.message}`);
  process.exit(result.ok ? 0 : 1);
}
