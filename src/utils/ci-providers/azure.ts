/**
 * Azure DevOps builds (Azure Pipelines).
 * https://learn.microsoft.com/rest/api/azure/devops/build/artifacts/list
 * https://learn.microsoft.com/rest/api/azure/devops/pipelines/artifacts/get
 */

import { PlaywrightMcpError } from '../../types/index.js';
import { emptyRunDir, folderName, getBytes, getJson, leftOut, MAX_ARTIFACTS, MAX_DOWNLOAD_BYTES, reportsFirst, unzipInto, WANTED } from '../ci-http.js';
import type { FetchedRun } from '../ci-http.js';

export interface AzureRef {
  provider: 'azure';
  org: string;
  project: string;
  buildId: string;
  api: string;
}

export const AZURE_API = 'https://dev.azure.com';
const VERSION = 'api-version=7.1';

export function parseAzureUrl(text: string): AzureRef | undefined {
  const match =
    /^https:\/\/dev\.azure\.com\/([\w-]+)\/([^/?#]+)\/_build\/results\/?\?([^#]*)/i.exec(text) ??
    /^https:\/\/([\w-]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/?#]+)\/_build\/results\/?\?([^#]*)/i.exec(text);
  const buildId = match && new URLSearchParams(match[3]).get('buildId');
  if (!match || !buildId || !/^\d+$/.test(buildId)) return undefined;
  let project: string;
  try {
    project = decodeURIComponent(match[2]);
  } catch {
    return undefined;
  }
  if (/^\.+$/.test(project)) return undefined;
  return { provider: 'azure', org: match[1], project, buildId, api: (process.env.PW_MCP_AZURE_API ?? AZURE_API).replace(/\/+$/, '') };
}

export async function fetchAzureBuild(ref: AzureRef, header: Record<string, string>, root: string, signal?: AbortSignal): Promise<FetchedRun> {
  const base = `${ref.api}/${encodeURIComponent(ref.org)}/${encodeURIComponent(ref.project)}/_apis`;
  const build = await getJson<{ sourceVersion?: string; sourceBranch?: string; definition?: { id?: number }; _links?: { web?: { href?: string } } }>(`${base}/build/builds/${ref.buildId}?${VERSION}`, header, signal);
  const list = await getJson<{ value?: { name: string; resource?: { type?: string; downloadUrl?: string } }[] }>(`${base}/build/builds/${ref.buildId}/artifacts?${VERSION}`, header, signal);
  // A FilePath artifact is a folder on a network share, which cannot be downloaded.
  const live = (list.value ?? []).filter((artifact) => artifact.resource?.type !== 'FilePath');
  const wanted = live.filter((artifact) => WANTED.test(artifact.name));
  const candidates = reportsFirst(wanted.length > 0 ? wanted : live, (artifact) => artifact.name);
  const picked = candidates.slice(0, MAX_ARTIFACTS);
  const skipped = candidates.slice(MAX_ARTIFACTS).map((artifact) => artifact.name);
  if (picked.length === 0) {
    throw new PlaywrightMcpError(`Build ${ref.buildId} has no artifacts to download`, 'REPORT_MISSING', {
      hint: 'Upload the report from the job with PublishPipelineArtifact (the JSON report or blob-report/, and test-results/), then load the next run.',
    });
  }

  const dir = await emptyRunDir(root, `azure-${ref.buildId}`);
  let total = 0;
  for (const { name, resource } of picked) {
    // Pipeline artifacts live on another host. Ask the API for a signed link, so the token never goes there.
    const direct = resource?.downloadUrl && URL.canParse(resource.downloadUrl) && new URL(resource.downloadUrl).origin === new URL(ref.api).origin ? resource.downloadUrl : undefined;
    const signed = direct
      ? undefined
      : (await getJson<{ signedContent?: { url?: string } }>(`${base}/pipelines/${build.definition?.id}/runs/${ref.buildId}/artifacts?artifactName=${encodeURIComponent(name)}&$expand=signedContent&${VERSION}`, header, signal)).signedContent?.url;
    const url = direct ?? signed;
    if (!url) throw new PlaywrightMcpError(`Azure DevOps gave no download link for the artifact ${name}`, 'REPORT_MISSING', { hint: 'Download it from the build page and pass its path.' });
    const zip = await getBytes(url, direct ? header : {}, signal, MAX_DOWNLOAD_BYTES - total);
    total += zip.length;
    await unzipInto(zip, `${dir}/${folderName(name)}`);
  }
  return { dir, warnings: skipped.length > 0 ? [leftOut(skipped)] : [], incomplete: skipped.length > 0, artifacts: picked.map((artifact) => artifact.name), commit: build.sourceVersion, branch: build.sourceBranch?.replace(/^refs\/heads\//, ''), url: build._links?.web?.href ?? '' };
}
