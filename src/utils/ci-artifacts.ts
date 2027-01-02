/**
 * Fetch a CI run's Playwright artifacts straight from GitHub Actions, GitLab
 * CI, CircleCI or Azure DevOps, so `load-report` can take a run URL instead of a folder the user
 * downloaded by hand. Only runs when the user passes such a URL, with their
 * own token from the environment (GITHUB_TOKEN / GH_TOKEN, GITLAB_TOKEN, CIRCLECI_TOKEN,
 * AZURE_DEVOPS_TOKEN):
 * nothing is fetched otherwise.
 *
 * Artifacts are unpacked under <project>/.playwright-e2e-mcp/ci/<run>/, then
 * the JSON report (or the folder of blob reports) is found in them.
 */

import { copyFile, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { PlaywrightMcpError } from '../types/index.js';
import { emptyRunDir, folderName, getBytes, getJson, MAX_ARTIFACTS, MAX_DOWNLOAD_BYTES, runDir, unzipInto, WANTED } from './ci-http.js';
import type { FetchedRun } from './ci-http.js';
import { AZURE_API, fetchAzureBuild, parseAzureUrl } from './ci-providers/azure.js';
import type { AzureRef } from './ci-providers/azure.js';
import { CIRCLECI_API, fetchCircleCiJob, parseCircleCiUrl } from './ci-providers/circleci.js';
import type { CircleCiRef } from './ci-providers/circleci.js';
import { toNativePath } from './path-utils.js';

export { getJson, readCapped, unzipInto } from './ci-http.js';
export type { FetchedRun } from './ci-http.js';

export type CiRunRef =
  | { provider: 'github'; owner: string; repo: string; runId: string; /** From a URL ending in /attempts/<n>. */ attempt?: number; api: string }
  | { provider: 'gitlab'; project: string; jobId: string; api: string }
  | CircleCiRef
  | AzureRef;


/** Recognise a GitHub Actions run, GitLab job, CircleCI job or Azure DevOps build URL (or the github:// / gitlab:// shorthands). */
export function parseCiRunRef(input: string): CiRunRef | undefined {
  const text = input.trim();
  const gh = /^https?:\/\/([^/]+)\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/(\d+)(?:[/?#].*)?$/i.exec(text) ?? /^github:\/\/()([\w.-]+)\/([\w.-]+)\/(?:actions\/)?runs\/(\d+)$/i.exec(text);
  if (gh) {
    const host = gh[1];
    const api = process.env.PW_MCP_GITHUB_API ?? (host && host !== 'github.com' ? `https://${host}/api/v3` : 'https://api.github.com');
    const attempt = /\/runs\/\d+\/attempts\/(\d+)/i.exec(text)?.[1];
    return { provider: 'github', owner: gh[2], repo: gh[3], runId: gh[4], ...(attempt ? { attempt: Number(attempt) } : {}), api: api.replace(/\/+$/, '') };
  }
  const gl = /^https?:\/\/([^/]+)\/(.+?)\/-\/jobs\/(\d+)(?:[/?#].*)?$/i.exec(text) ?? /^gitlab:\/\/()(.+?)\/(?:-\/)?jobs\/(\d+)$/i.exec(text);
  if (gl) {
    const api = process.env.PW_MCP_GITLAB_API ?? `https://${gl[1] || 'gitlab.com'}/api/v4`;
    return { provider: 'gitlab', project: gl[2], jobId: gl[3], api: api.replace(/\/+$/, '') };
  }
  return parseCircleCiUrl(text) ?? parseAzureUrl(text);
}

/**
 * Origins a CI token may be sent to: the public GitHub and GitLab APIs, the
 * API the user set in PW_MCP_GITHUB_API / PW_MCP_GITLAB_API, and the
 * self-hosted GitHub Enterprise or GitLab hosts listed in PW_MCP_CI_HOSTS.
 * The run URL comes from the agent, so a URL naming any other host must
 * never receive the user's token.
 */
export function trustedCiOrigins(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const origins = new Set(['https://api.github.com', 'https://gitlab.com', new URL(CIRCLECI_API).origin, new URL(AZURE_API).origin]);
  for (const value of [env.PW_MCP_GITHUB_API, env.PW_MCP_GITLAB_API, env.PW_MCP_CIRCLECI_API, env.PW_MCP_AZURE_API]) {
    if (!value) continue;
    try {
      origins.add(new URL(value).origin);
    } catch {
      // An unparsable setting adds nothing.
    }
  }
  for (const entry of (env.PW_MCP_CI_HOSTS ?? '').split(',')) {
    const host = entry.trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/+$/, '');
    if (/^[a-z0-9.-]+(?::\d+)?$/.test(host)) origins.add(`https://${host}`);
  }
  return origins;
}

/** Refuse to send a token to an API host the user has not trusted. */
export function assertTrustedApi(ref: CiRunRef, env: NodeJS.ProcessEnv = process.env): void {
  let origin: string;
  try {
    origin = new URL(ref.api).origin;
  } catch {
    throw new PlaywrightMcpError('The CI API address is not a valid URL', 'INVALID_INPUT');
  }
  if (trustedCiOrigins(env).has(origin)) return;
  const host = new URL(ref.api).host;
  throw new PlaywrightMcpError(`Not sending a CI token to ${host}: it is not a known GitHub or GitLab host`, 'INVALID_INPUT', {
    hint: `Runs on github.com and gitlab.com work as they are. For your own GitHub Enterprise or GitLab server, add its host to PW_MCP_CI_HOSTS (e.g. PW_MCP_CI_HOSTS=${host}) where the MCP server starts. Or download the artifacts yourself and pass the folder.`,
  });
}

/** The auth header for a run's API. `rerun` needs write access, which a GitLab job token never has. */
export function ciToken(ref: CiRunRef, purpose: 'download' | 'rerun' = 'download'): { header: Record<string, string> } {
  assertTrustedApi(ref);
  const rerun = purpose === 'rerun';
  if (ref.provider === 'github') {
    const value = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    if (!value) {
      throw new PlaywrightMcpError(`${rerun ? 'Re-running GitHub Actions jobs' : 'Downloading GitHub Actions artifacts'} needs a token`, 'INVALID_INPUT', {
        hint: rerun ? 'Set GITHUB_TOKEN (or GH_TOKEN) where the MCP server starts, with "Actions: write" on the repository (classic tokens: the repo scope).' : 'Set GITHUB_TOKEN (or GH_TOKEN) where the MCP server starts, e.g. GITHUB_TOKEN=$(gh auth token), with read access to Actions. Or download the artifact yourself: gh run download <run-id> -D ci-artifacts.',
      });
    }
    return { header: { authorization: `Bearer ${value}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' } };
  }
  if (ref.provider === 'circleci') {
    const token = process.env.CIRCLECI_TOKEN;
    if (token) return { header: { 'circle-token': token } };
    throw new PlaywrightMcpError('Downloading CircleCI artifacts needs a token', 'INVALID_INPUT', { hint: 'Set CIRCLECI_TOKEN (a personal API token) where the MCP server starts, or download the artifacts yourself.' });
  }
  if (ref.provider === 'azure') {
    const token = process.env.AZURE_DEVOPS_TOKEN;
    if (token) return { header: { authorization: `Basic ${Buffer.from(`:${token}`).toString('base64')}` } };
    throw new PlaywrightMcpError('Downloading Azure DevOps artifacts needs a token', 'INVALID_INPUT', { hint: 'Set AZURE_DEVOPS_TOKEN (a personal access token with Build: Read) where the MCP server starts, or download the artifacts yourself.' });
  }
  const value = process.env.GITLAB_TOKEN;
  if (value) return { header: { 'private-token': value } };
  if (process.env.CI_JOB_TOKEN && !rerun) return { header: { 'job-token': process.env.CI_JOB_TOKEN } };
  throw new PlaywrightMcpError(`${rerun ? 'Retrying a GitLab job' : 'Downloading GitLab job artifacts'} needs a token`, 'INVALID_INPUT', {
    hint: rerun ? 'Set GITLAB_TOKEN (a personal or project access token with the api scope) where the MCP server starts.' : 'Set GITLAB_TOKEN (a personal or project access token with read_api) where the MCP server starts, or download the artifacts yourself.',
  });
}

/** A re-run uploads artifacts under the same names again: keep the newest of each. */
function newestPerName<T extends { name: string; created_at?: string }>(artifacts: T[]): T[] {
  const newest = new Map<string, T>();
  for (const artifact of artifacts) {
    const held = newest.get(artifact.name);
    if (!held || Date.parse(artifact.created_at ?? '') > Date.parse(held.created_at ?? '')) newest.set(artifact.name, artifact);
  }
  return [...newest.values()];
}

/**
 * An earlier attempt of a run that was re-run since. GitHub lists the
 * artifacts of all attempts together, so only the copy unpacked while that
 * attempt was the latest is certain to be its own.
 */
async function loadedAttempt(runId: string, attempt: number, run: { run_attempt?: number; head_sha?: string; head_branch?: string; html_url?: string }, root: string): Promise<FetchedRun> {
  if (attempt > (run.run_attempt ?? 0)) {
    throw new PlaywrightMcpError(`Run ${runId} has no attempt ${attempt}; the latest is ${run.run_attempt}`, 'INVALID_INPUT');
  }
  const dir = runDir(root, `github-${runId}-${attempt}`);
  const info = await stat(toNativePath(dir)).catch(() => null);
  if (!info?.isDirectory()) {
    throw new PlaywrightMcpError(`Attempt ${attempt} of run ${runId} was not loaded while it was the latest`, 'REPORT_MISSING', {
      hint: 'To compare two attempts, load the run with load-report before re-running it. Now: compare with another run, or download that attempt\'s report from the run page and pass its path.',
    });
  }
  return { dir, artifacts: [`attempt ${attempt}, loaded earlier`], attempt, commit: run.head_sha, branch: run.head_branch, url: `${(run.html_url ?? '').replace(/\/attempts\/\d+$/, '')}/attempts/${attempt}` };
}

/** Download the run's Playwright artifacts into the project and return where they are. */
export async function fetchCiRun(ref: CiRunRef, root: string, signal?: AbortSignal): Promise<FetchedRun> {
  const { header } = ciToken(ref);
  if (ref.provider === 'github') {
    const base = `${ref.api}/repos/${ref.owner}/${ref.repo}/actions/runs/${ref.runId}`;
    const run = await getJson<{ run_attempt?: number; head_sha?: string; head_branch?: string; html_url?: string }>(base, header, signal);
    if (ref.attempt && run.run_attempt && ref.attempt !== run.run_attempt) return loadedAttempt(ref.runId, ref.attempt, run, root);
    const list = await getJson<{ artifacts?: Array<{ name: string; created_at?: string; size_in_bytes?: number; expired?: boolean; archive_download_url: string }> }>(`${base}/artifacts?per_page=100`, header, signal);
    const live = newestPerName((list.artifacts ?? []).filter((a) => !a.expired));
    if (live.length === 0) {
      throw new PlaywrightMcpError(`Run ${ref.runId} has no artifacts${(list.artifacts ?? []).length ? ' left (they expired)' : ''}`, 'REPORT_MISSING', {
        hint: 'Upload the Playwright report from the job (actions/upload-artifact with playwright-report/ or blob-report/ and test-results/), then load the next run.',
      });
    }
    const wanted = live.filter((a) => WANTED.test(a.name));
    const picked = (wanted.length > 0 ? wanted : live).slice(0, MAX_ARTIFACTS);
    const attempt = run.run_attempt;
    const dir = await emptyRunDir(root, `github-${ref.runId}${attempt ? `-${attempt}` : ''}`);
    // One budget for every artifact, counted from the bytes actually read:
    // the listed size_in_bytes is only used to skip what cannot fit.
    let total = 0;
    for (const artifact of picked) {
      if (total + (artifact.size_in_bytes ?? 0) > MAX_DOWNLOAD_BYTES) break;
      // The token only ever goes to the trusted API origin, never to storage.
      const sameHost = new URL(artifact.archive_download_url).origin === new URL(ref.api).origin;
      const zip = await getBytes(artifact.archive_download_url, sameHost ? header : {}, signal, MAX_DOWNLOAD_BYTES - total);
      total += zip.length;
      await unzipInto(zip, `${dir}/${folderName(artifact.name)}`);
    }
    return { dir, artifacts: picked.map((a) => a.name), attempt, commit: run.head_sha, branch: run.head_branch, url: run.html_url ?? `https://github.com/${ref.owner}/${ref.repo}/actions/runs/${ref.runId}` };
  }
  if (ref.provider === 'circleci') return fetchCircleCiJob(ref, header, root, signal);
  if (ref.provider === 'azure') return fetchAzureBuild(ref, header, root, signal);
  const project = encodeURIComponent(ref.project);
  const job = await getJson<{ commit?: { id?: string }; ref?: string; web_url?: string }>(`${ref.api}/projects/${project}/jobs/${ref.jobId}`, header, signal);
  const zip = await getBytes(`${ref.api}/projects/${project}/jobs/${ref.jobId}/artifacts`, header, signal);
  const dir = await emptyRunDir(root, `gitlab-${ref.jobId}`);
  await unzipInto(zip, dir);
  return { dir, artifacts: ['job artifacts'], commit: job.commit?.id, branch: job.ref, url: job.web_url ?? '' };
}

const GATHERED = 'all-blob-reports';

/** Shards upload their blob reports as separate artifacts; Playwright merges one folder. */
async function gatherBlobs(dir: string, folders: string[]): Promise<string> {
  const target = `${dir}/${GATHERED}`;
  await mkdir(toNativePath(target), { recursive: true });
  for (const [index, folder] of folders.entries()) {
    for (const name of await readdir(toNativePath(folder))) {
      // Two jobs can both have a report-1.zip.
      if (/^report.*\.zip$/.test(name)) await copyFile(toNativePath(`${folder}/${name}`), toNativePath(`${target}/report-${index + 1}-${name}`));
    }
  }
  return target;
}

/**
 * The report to load from unpacked artifacts: a Playwright JSON report
 * (results.json first), else the folder holding blob-report zips.
 */
export async function findReport(dir: string): Promise<string | undefined> {
  return (await findReports(dir)).report;
}

/** findReport, and the other JSON reports that were there: shards that each wrote their own. */
export async function findReports(dir: string): Promise<{ report?: string; others: string[] }> {
  const jsons: string[] = [];
  const blobDirs = new Set<string>();
  const walk = async (current: string, depth: number): Promise<void> => {
    if (depth > 6) return;
    const entries = await readdir(toNativePath(current), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = `${current}/${entry.name}`;
      if (entry.name === GATHERED && current === dir) continue;
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.name.endsWith('.json') && !entry.name.startsWith('.')) jsons.push(full);
      else if (/^report.*\.zip$/.test(entry.name)) blobDirs.add(current);
    }
  };
  await walk(dir, 0);
  const reports: string[] = [];
  jsons.sort().sort((a, b) => Number(/results\.json$|report\.json$/.test(b)) - Number(/results\.json$|report\.json$/.test(a)));
  for (const file of jsons) {
    const info = await stat(toNativePath(file)).catch(() => null);
    if (!info || info.size > 200_000_000) continue;
    const head = (await readFile(toNativePath(file), 'utf8').catch(() => '')).slice(0, 4_000_000);
    if (/"suites"\s*:/.test(head) && /"config"\s*:/.test(head)) reports.push(file);
  }
  if (reports.length > 0) return { report: reports[0], others: reports.slice(1) };
  return { report: blobDirs.size > 1 ? await gatherBlobs(dir, [...blobDirs].sort()) : [...blobDirs][0], others: [] };
}
