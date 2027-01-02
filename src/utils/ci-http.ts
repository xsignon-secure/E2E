/**
 * Downloading from a CI server: guarded requests, size caps, and writing
 * artifacts inside the run's own folder. Shared by every provider.
 */

import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PlaywrightMcpError } from '../types/index.js';
import { assertRealPathInside, normalizePath, toNativePath } from './path-utils.js';
import { ensureDataDir, HISTORY_DIR } from './run-history.js';
import { readZipEntries } from './trace-reader.js';
import { assertUrlAllowed } from './url-policy.js';

/** The byte budget is the real limit; this only bounds the number of requests. */
export const MAX_ARTIFACTS = 500;
export const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
/** Artifact names that look like they hold Playwright output. */
export const WANTED = /playwright|report|blob|test-results|results|trace|e2e/i;

const MAX_REDIRECTS = 5;

/**
 * fetch, following redirects by hand: every hop passes the address guard,
 * and the auth headers go only to the origin they were meant for (fetch
 * strips Authorization on a cross-origin redirect, but not GitLab's
 * PRIVATE-TOKEN / JOB-TOKEN, and artifact downloads redirect to storage).
 */
async function request(url: string, header: Record<string, string>, signal?: AbortSignal): Promise<Response> {
  const authOrigin = new URL(url).origin;
  let target = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await assertUrlAllowed(target);
    const current = new URL(target);
    const response = await fetch(target, { headers: current.origin === authOrigin ? header : {}, signal, redirect: 'manual' });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      const next = new URL(location, target);
      if (next.protocol !== current.protocol && next.protocol !== 'https:') {
        throw new PlaywrightMcpError('The CI server redirected to a non-https address', 'REPORT_MISSING');
      }
      target = next.toString();
      continue;
    }
    return response;
  }
  throw new PlaywrightMcpError('The CI server redirected too many times', 'REPORT_MISSING');
}

export async function getJson<T>(url: string, header: Record<string, string>, signal?: AbortSignal): Promise<T> {
  const response = await request(url, header, signal);
  if (!response.ok) {
    throw new PlaywrightMcpError(`CI API answered ${response.status} for ${url.replace(/\?.*$/, '')}`, 'REPORT_MISSING', {
      hint: response.status === 404 || response.status === 401 || response.status === 403 ? 'Check the URL and that the token can read this repository\'s Actions / CI artifacts.' : undefined,
    });
  }
  try {
    return (await response.json()) as T;
  } catch {
    // Azure DevOps answers a bad token with its sign-in page, not with a 401.
    throw new PlaywrightMcpError(`CI API did not answer with JSON for ${url.replace(/\?.*$/, '')}`, 'REPORT_MISSING', { hint: 'The token is probably wrong or expired. Check it and the URL.' });
  }
}

export async function getBytes(url: string, header: Record<string, string>, signal?: AbortSignal, max = MAX_DOWNLOAD_BYTES): Promise<Buffer> {
  const response = await request(url, header, signal);
  if (!response.ok) throw new PlaywrightMcpError(`Artifact download answered ${response.status}`, 'REPORT_MISSING');
  return readCapped(response, max, signal);
}

/**
 * Read a response body, refusing more than `max` bytes. Content-Length is
 * checked first, but a chunked or lying response has none, so the stream is
 * counted too and cancelled the moment it passes the cap.
 */
export async function readCapped(response: Response, max: number, signal?: AbortSignal): Promise<Buffer> {
  const tooLarge = (bytes: number) => new PlaywrightMcpError(`Artifact is too large (over ${Math.round(bytes / 1_000_000)} MB)`, 'REPORT_MISSING');
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > max) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge(declared);
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    if (signal?.aborted) {
      await reader.cancel().catch(() => undefined);
      throw new PlaywrightMcpError('Artifact download was cancelled', 'REPORT_MISSING');
    }
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge(max);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

/** Write one artifact file under `dest`; false when its name points outside it. */
export async function writeInside(dest: string, name: string, data: Uint8Array): Promise<boolean> {
  const root = path.resolve(toNativePath(dest));
  if (name.endsWith('/') || name.includes('\0')) return false;
  const target = path.resolve(root, name.replace(/\\/g, '/'));
  if (!target.startsWith(root + path.sep)) return false; // zip slip
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, data);
  return true;
}

/** Unpack a zip under `dest`, refusing entries that would land outside it. Returns files written. */
export async function unzipInto(zip: Buffer, dest: string): Promise<number> {
  let written = 0;
  for (const [name, data] of readZipEntries(zip)) if (await writeInside(dest, name, data)) written += 1;
  return written;
}

export interface FetchedRun {
  dir: string;
  artifacts: string[];
  /** What the reader must know: results that are missing, or not of this attempt. */
  warnings: string[];
  /** Artifacts were left out, so a green result proves nothing. */
  incomplete?: boolean;
  /** The artifact folders, newest first, when their age matters. */
  order?: string[];
  /** GitHub: which attempt of the run this is (a re-run keeps the run id). */
  attempt?: number;
  commit?: string;
  branch?: string;
  url: string;
}

/** Where a run's artifacts are unpacked: one folder per run, and per attempt on GitHub. */
export function runDir(root: string, name: string): string {
  return normalizePath(path.join(toNativePath(root), HISTORY_DIR, 'ci', name));
}

/** An empty folder for a run, so no file of an earlier download can be read as part of it. */
export async function emptyRunDir(root: string, name: string): Promise<string> {
  const dir = runDir(root, name);
  await ensureDataDir(root);
  // Checked before deleting: `ci` could be a symlink planted in the project.
  await assertRealPathInside(dir, root);
  await rm(toNativePath(dir), { recursive: true, force: true });
  return dir;
}

/** Reports before traces and screenshots, so a limit never costs the results. */
export function reportsFirst<T>(items: T[], name: (item: T) => string): T[] {
  const isReport = (item: T) => Number(/report|blob|results\.json/i.test(name(item)) && !/test-results/i.test(name(item)));
  return [...items].sort((a, b) => isReport(b) - isReport(a));
}

/** The warning for artifacts that were not downloaded. */
export function leftOut(names: string[]): string {
  return `${names.length} artifact${names.length === 1 ? '' : 's'} not loaded (too many or too large): ${names.slice(0, 10).join(', ')}${names.length > 10 ? ', …' : ''}. Failures in them are missing here; download them yourself and pass the folder.`;
}

/** A folder name for an artifact. */
export function folderName(name: string): string {
  return name.replace(/[^\w.-]+/g, '_').replace(/^\.+$/, '_');
}
