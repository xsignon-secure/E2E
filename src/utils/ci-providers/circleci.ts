/**
 * CircleCI jobs. The API lists artifacts as single files, one list for all
 * parallel containers.
 * https://circleci.com/docs/api/v2/#tag/Job/operation/getJobArtifacts
 */

import { PlaywrightMcpError } from '../../types/index.js';
import { emptyRunDir, getBytes, getJson, leftOut, MAX_DOWNLOAD_BYTES, reportsFirst, WANTED, writeInside } from '../ci-http.js';
import type { FetchedRun } from '../ci-http.js';

export interface CircleCiRef {
  provider: 'circleci';
  /** `gh/<org>/<repo>`, `bb/…` or `circleci/<org id>/<project id>`. */
  slug: string;
  job: string;
  api: string;
}

export const CIRCLECI_API = 'https://circleci.com/api/v2';
/** Where CircleCI serves artifact files; its guide downloads them with the API token. */
const ARTIFACT_HOST = 'https://output.circle-artifacts.com';
const VCS: Readonly<Record<string, string>> = { github: 'gh', gh: 'gh', bitbucket: 'bb', bb: 'bb', circleci: 'circleci' };
/** What the other tools read; an HTML report's viewer files are left out. */
const USEFUL = /\.(?:json|zip|png|md|txt)$/i;
const MAX_FILES = 1_000;
const MAX_PAGES = 100;
const PARALLEL = 6;

export function parseCircleCiUrl(text: string): CircleCiRef | undefined {
  const match =
    /^https:\/\/app\.circleci\.com\/pipelines\/(\w+)\/([\w.-]+)\/([\w.-]+)\/\d+\/workflows\/[\w-]+\/jobs\/(\d+)(?:[/?#].*)?$/i.exec(text) ??
    /^https:\/\/(?:app\.)?circleci\.com\/(gh|bb)\/([\w.-]+)\/([\w.-]+)\/(\d+)(?:[/?#].*)?$/i.exec(text);
  const vcs = match && VCS[match[1].toLowerCase()];
  if (!match || !vcs || /^\.+$/.test(match[2]) || /^\.+$/.test(match[3])) return undefined;
  return { provider: 'circleci', slug: `${vcs}/${match[2]}/${match[3]}`, job: match[4], api: (process.env.PW_MCP_CIRCLECI_API ?? CIRCLECI_API).replace(/\/+$/, '') };
}

interface Artifact {
  path: string;
  node_index?: number;
  url: string;
}

export async function fetchCircleCiJob(ref: CircleCiRef, header: Record<string, string>, root: string, signal?: AbortSignal): Promise<FetchedRun> {
  const project = `${ref.api}/project/${ref.slug}`;
  const all: Artifact[] = [];
  let next: string | null | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const list = await getJson<{ items?: Artifact[]; next_page_token?: string | null }>(`${project}/${ref.job}/artifacts${next ? `?page-token=${encodeURIComponent(next)}` : ''}`, header, signal);
    all.push(...(list.items ?? []));
    next = list.next_page_token;
    if (!next) break;
  }
  const useful = all.filter((artifact) => USEFUL.test(artifact.path));
  const wanted = useful.filter((artifact) => WANTED.test(artifact.path));
  const candidates = reportsFirst(wanted.length > 0 ? wanted : useful, (artifact) => artifact.path);
  const picked = candidates.slice(0, MAX_FILES);
  const skipped = candidates.slice(MAX_FILES).map((artifact) => artifact.path);
  if (picked.length === 0) {
    throw new PlaywrightMcpError(`CircleCI job ${ref.job} has no artifacts with a Playwright report`, 'REPORT_MISSING', {
      hint: 'Upload the report from the job with store_artifacts (the JSON report or blob-report/, and test-results/), then load the next run.',
    });
  }

  // The commit is a bonus: a job whose details cannot be read still loads.
  const info = await getJson<{ web_url?: string; pipeline?: { id?: string } }>(`${project}/job/${ref.job}`, header, signal).catch(() => undefined);
  const pipeline = info?.pipeline?.id
    ? await getJson<{ vcs?: { revision?: string; branch?: string } }>(`${ref.api}/pipeline/${encodeURIComponent(info.pipeline.id)}`, header, signal).catch(() => undefined)
    : undefined;
  signal?.throwIfAborted();

  const dir = await emptyRunDir(root, `circleci-${ref.job}`);
  const tokenOrigins = new Set([new URL(ref.api).origin, ARTIFACT_HOST]);
  let left = MAX_DOWNLOAD_BYTES;
  for (let start = 0; start < picked.length; start += PARALLEL) {
    const files = await Promise.all(
      picked.slice(start, start + PARALLEL).map(async (artifact) => {
        const data = await getBytes(artifact.url, tokenOrigins.has(new URL(artifact.url).origin) ? header : {}, signal, left);
        return { artifact, data };
      }),
    );
    for (const { artifact, data } of files) {
      left -= data.length;
      if (left < 0) throw new PlaywrightMcpError(`The artifacts are too large (over ${Math.round(MAX_DOWNLOAD_BYTES / 1_000_000)} MB)`, 'REPORT_MISSING');
      // Parallel containers upload the same paths.
      await writeInside(`${dir}/${Number(artifact.node_index ?? 0)}`, artifact.path, data);
    }
  }
  return { dir, warnings: skipped.length > 0 ? [leftOut(skipped)] : [], incomplete: skipped.length > 0, artifacts: [`${picked.length} file${picked.length === 1 ? '' : 's'}`], commit: pipeline?.vcs?.revision, branch: pipeline?.vcs?.branch, url: info?.web_url ?? '' };
}
