/**
 * Re-run what failed in a CI run: GitHub's "re-run failed jobs" or GitLab's
 * job retry. Shares the URL parsing, the trusted-host check and the token
 * lookup with ci-artifacts.ts; `planRerun` only reads, `sendRerun` acts.
 *
 * GitHub: POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs
 * GitLab: POST /projects/{id}/jobs/{job_id}/retry
 */

import { PlaywrightMcpError } from '../types/index.js';
import { ciToken, getJson } from './ci-artifacts.js';
import type { CiRunRef } from './ci-artifacts.js';
import { redact } from './issue-body.js';
import { assertUrlAllowed } from './url-policy.js';

export interface RerunPlan {
  /** Names of the jobs that will run again. */
  jobs: string[];
  commit?: string;
  url: string;
  /** GitHub: the attempt that failed, for load-report's `baseline`. */
  attempt?: number;
}

const PERMISSION = {
  github: 'GITHUB_TOKEN needs write access to Actions on this repository: "Actions: write" for a fine-grained token, the `repo` scope for a classic one.',
  gitlab: 'GITLAB_TOKEN needs the `api` scope and the Developer role or higher in this project.',
} as const;

/** GitHub re-runs failed and cancelled jobs, and the ones that depend on them. */
const RERUN_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure']);
const GITLAB_ACTIVE = new Set(['created', 'pending', 'preparing', 'running', 'waiting_for_resource', 'scheduled', 'canceling']);

function stillRunning(what: string): PlaywrightMcpError {
  return new PlaywrightMcpError(`${what} is still running`, 'INVALID_INPUT', { hint: 'Wait until it has finished, then call rerun-ci again.' });
}

function unsupported(): PlaywrightMcpError {
  return new PlaywrightMcpError('Re-running is not supported for this CI yet', 'INVALID_INPUT', { hint: 'Re-run it from its web page. rerun-ci supports GitHub Actions runs and GitLab jobs.' });
}

/** What a re-run would do. Reads only. */
export async function planRerun(ref: CiRunRef, signal?: AbortSignal): Promise<RerunPlan> {
  if (ref.provider === 'github') {
    const { header } = ciToken(ref, 'rerun');
    const base = `${ref.api}/repos/${ref.owner}/${ref.repo}/actions/runs/${ref.runId}`;
    const run = await getJson<{ status?: string; run_attempt?: number; head_sha?: string; html_url?: string }>(base, header, signal);
    if (run.status !== 'completed') throw stillRunning(`Run ${ref.runId}`);
    if (ref.attempt && run.run_attempt && ref.attempt < run.run_attempt) {
      throw new PlaywrightMcpError(`Attempt ${ref.attempt} was already re-run; the latest is attempt ${run.run_attempt}`, 'INVALID_INPUT', {
        hint: 'Load the latest attempt with load-report. To re-run that one, pass the run URL without /attempts/.',
      });
    }
    const jobs: string[] = [];
    for (let page = 1; page <= 10; page += 1) {
      const list = (await getJson<{ jobs?: Array<{ name: string; conclusion?: string | null }> }>(`${base}/jobs?filter=latest&per_page=100&page=${page}`, header, signal)).jobs ?? [];
      jobs.push(...list.filter((job) => RERUN_CONCLUSIONS.has(job.conclusion ?? '')).map((job) => job.name));
      if (list.length < 100) break;
    }
    return { jobs, commit: run.head_sha, attempt: run.run_attempt, url: run.html_url ?? `https://github.com/${ref.owner}/${ref.repo}/actions/runs/${ref.runId}` };
  }
  if (ref.provider === 'gitlab') {
    const { header } = ciToken(ref, 'rerun');
    const job = await getJson<{ name?: string; status?: string; commit?: { id?: string }; web_url?: string }>(`${ref.api}/projects/${encodeURIComponent(ref.project)}/jobs/${ref.jobId}`, header, signal);
    if (GITLAB_ACTIVE.has(job.status ?? '')) throw stillRunning(`Job ${ref.jobId}`);
    const failed = job.status === 'failed' || job.status === 'canceled';
    return { jobs: failed ? [job.name ?? ref.jobId] : [], commit: job.commit?.id, url: job.web_url ?? '' };
  }
  throw unsupported();
}

/** Start the re-run. Returns the page to watch (GitLab: the new job). */
export async function sendRerun(ref: CiRunRef, plan: RerunPlan, signal?: AbortSignal): Promise<string> {
  if (ref.provider !== 'github' && ref.provider !== 'gitlab') throw unsupported();
  const { header } = ciToken(ref, 'rerun');
  const url =
    ref.provider === 'github'
      ? `${ref.api}/repos/${ref.owner}/${ref.repo}/actions/runs/${ref.runId}/rerun-failed-jobs`
      : `${ref.api}/projects/${encodeURIComponent(ref.project)}/jobs/${ref.jobId}/retry`;
  await assertUrlAllowed(url);
  // Never follow a redirect with a request that acts: the target was not previewed.
  const response = await fetch(url, { method: 'POST', headers: header, signal, redirect: 'manual' });
  if (response.status >= 300 && response.status < 400) {
    throw new PlaywrightMcpError('The repository has moved; nothing was re-run', 'INVALID_INPUT', { hint: 'Pass the run URL under its new address.' });
  }
  if (!response.ok) {
    const denied = response.status === 401 || response.status === 403 || response.status === 404;
    const { message } = (await response.json().catch(() => ({}))) as { message?: unknown };
    const why = typeof message === 'string' ? `: ${redact(message.slice(0, 1_000)).replace(/\s+/g, ' ').slice(0, 300)}` : '';
    throw new PlaywrightMcpError(`The CI server refused the re-run (${response.status})${why}`, 'INVALID_INPUT', {
      hint: denied ? `${PERMISSION[ref.provider]} If it has that, this run may be too old to re-run.` : 'Open the run page to see whether it can still be re-run (old runs cannot).',
    });
  }
  if (ref.provider === 'github') return plan.url;
  const job = (await response.json().catch(() => ({}))) as { web_url?: string };
  return job.web_url ?? plan.url;
}
