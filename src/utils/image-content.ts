/** Screenshots for the model: MCP image blocks, and the copy kept on disk. */
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ImageBlock } from '../types/index.js';
import { assertRealPathInside, joinProjectPath, relativeToRoot, toNativePath, writeFileInsideRoot } from './path-utils.js';
import { ensureDataDir, HISTORY_DIR } from './run-history.js';

/** Clients refuse or shrink larger images, and each one costs context. */
export const MAX_IMAGE_BYTES = 1_000_000;
/** AI services refuse images longer than this on a side; a full-page screenshot easily is. */
const MAX_IMAGE_SIDE = 8000;
const KEEP_SCREENS = 20;

export function imageBlock(bytes: Buffer, mimeType: ImageBlock['mimeType']): ImageBlock | undefined {
  if (bytes.length > MAX_IMAGE_BYTES) return undefined;
  return { type: 'image', data: bytes.toString('base64'), mimeType };
}

/** The type its first bytes say it is: a report can call any file an image. */
function imageType(bytes: Buffer): ImageBlock['mimeType'] | undefined {
  if (bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return 'image/png';
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  return undefined;
}

/** The longest side in pixels, read from the header; 0 when it cannot be told. */
function longestSide(bytes: Buffer, type: ImageBlock['mimeType']): number {
  if (type === 'image/png') return bytes.length >= 24 ? Math.max(bytes.readUInt32BE(16), bytes.readUInt32BE(20)) : 0;
  for (let at = 2; at + 9 <= bytes.length && bytes[at] === 0xff; at += 2 + bytes.readUInt16BE(at + 2)) {
    const marker = bytes[at + 1];
    // Start-of-frame segments hold the size; C4, C8 and CC are other tables.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return Math.max(bytes.readUInt16BE(at + 5), bytes.readUInt16BE(at + 7));
  }
  return 0;
}

/** An image file of the project as a block, or why it is left out. */
export async function projectImage(file: string, root: string): Promise<{ block?: ImageBlock; note?: string }> {
  try {
    await assertRealPathInside(file, root);
    const { size } = await stat(toNativePath(file));
    if (size > MAX_IMAGE_BYTES) return { note: `The screenshot is over ${MAX_IMAGE_BYTES / 1_000_000} MB, so it is left out here` };
    const bytes = await readFile(toNativePath(file));
    const mimeType = imageType(bytes);
    if (!mimeType) return { note: 'The screenshot is not a PNG or JPEG file' };
    if (longestSide(bytes, mimeType) > MAX_IMAGE_SIDE) return { note: `The screenshot is over ${MAX_IMAGE_SIDE} pixels long, so it is left out here` };
    return { block: imageBlock(bytes, mimeType) };
  } catch {
    return { note: 'The screenshot file could not be read' };
  }
}

/**
 * Keep a screenshot in .playwright-e2e-mcp/screens/ (git-ignored, newest 20)
 * for clients that do not show images. Returns the project-relative path.
 */
export async function saveScreen(root: string, bytes: Buffer, at = new Date()): Promise<string> {
  await ensureDataDir(root);
  const dir = joinProjectPath(root, HISTORY_DIR, 'screens');
  await mkdir(toNativePath(dir), { recursive: true });
  await assertRealPathInside(dir, root);
  const file = joinProjectPath(dir, `${at.toISOString().replace(/[:.]/g, '-')}.jpg`);
  await writeFileInsideRoot(file, bytes, root);
  // Names start with the time, so they sort oldest first.
  const old = (await readdir(toNativePath(dir))).filter((name) => name.endsWith('.jpg')).sort().slice(0, -KEEP_SCREENS);
  await Promise.all(old.map((name) => rm(path.join(toNativePath(dir), name), { force: true })));
  return relativeToRoot(root, file);
}
