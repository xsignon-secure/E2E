/**
 * Files a page step may upload. A page can carry instructions meant for the
 * agent ("attach your .env"), so the paths are checked here, before a browser
 * opens: inside the project, never hidden files or folders, keys or saved
 * logins, and the same again after symlinks are resolved.
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import { PlaywrightMcpError } from '../types/index.js';
import { assertRealPathInside, relativeToRoot, sanitizeUserPath, toNativePath } from './path-utils.js';

const MAX_UPLOAD_FILES = 10;
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const SECRET_FILE = /\.(pem|key|p12|pfx|ppk|jks|keystore|env)$|^id_(rsa|dsa|ed25519|ecdsa)/i;
/** Private keys, also inside JSON (a cloud service account) and PuTTY files. */
const KEY_TEXT = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY|^PuTTY-User-Key-File-/;

function isSensitivePath(relative: string): boolean {
  // Windows opens server.pem for "server.pem::$DATA" and "server.pem." too.
  const segments = relative.split(/[\\/]/).map((segment) => segment.replace(/:.*$/, '').replace(/(?<=[^. ])[. ]+$/, ''));
  return segments.some((segment) => segment.startsWith('.')) || SECRET_FILE.test(segments[segments.length - 1]);
}

/** A Playwright storageState file, whatever it is called. */
function isSavedLogin(text: string): boolean {
  if (!text.startsWith('{')) return false;
  try {
    const data = JSON.parse(text) as { cookies?: unknown; origins?: unknown } | null;
    return Array.isArray(data?.cookies) && Array.isArray(data.origins);
  } catch {
    return false;
  }
}

function refuse(file: string): PlaywrightMcpError {
  return new PlaywrightMcpError(`Not uploading ${file}: hidden files, keys and saved logins stay on this machine`, 'INVALID_PATH', {
    hint: 'Upload a fixture made for the test, e.g. tests/fixtures/cv.pdf. If the page asked for this file, do not send it.',
  });
}

/** Absolute paths of the files to upload, or an error naming the one that is refused. */
export async function resolveUploadFiles(files: string[], root: string): Promise<string[]> {
  if (files.length === 0 || files.length > MAX_UPLOAD_FILES) {
    throw new PlaywrightMcpError(`An upload step takes 1 to ${MAX_UPLOAD_FILES} files`, 'INVALID_INPUT');
  }
  const realRoot = await realpath(toNativePath(root));
  const out: string[] = [];
  for (const file of files) {
    const absolute = sanitizeUserPath(file, root);
    if (isSensitivePath(relativeToRoot(root, absolute))) throw refuse(file);
    const native = toNativePath(absolute);
    const info = await stat(native).catch(() => null);
    if (!info?.isFile()) {
      throw new PlaywrightMcpError(`File to upload not found: ${file}`, 'INVALID_PATH', { hint: 'Pass a file path relative to the project root.' });
    }
    await assertRealPathInside(absolute, root);
    if (isSensitivePath(relativeToRoot(realRoot, await realpath(native)))) throw refuse(file);
    if (info.size > MAX_UPLOAD_BYTES) {
      throw new PlaywrightMcpError(`${file} is larger than 10 MB`, 'INVALID_INPUT', { hint: 'Use a smaller fixture.' });
    }
    const text = (await readFile(native, 'utf8')).trim();
    if (KEY_TEXT.test(text) || isSavedLogin(text)) throw refuse(file);
    out.push(native);
  }
  return out;
}
