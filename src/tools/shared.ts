/**
 * Shared plumbing for the five MCP tools: response formatting, project
 * root/config resolution, failure rendering, and the browser-inspection
 * child script used by inspect-page and validate-selector.
 *
 * (This file is an implementation detail; the five tool modules remain
 * the public surface documented in the README.)
 */

import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type {
  ErrorKind,
  FailureKind,
  LastRunRecord,
  ProjectDetection,
  TestFailure,
  ToolContext,
  ToolResponse,
  ToolStore,
} from '../types/index.js';
import { PlaywrightMcpError, toPlaywrightMcpError } from '../types/index.js';
import { ConfirmationPending } from '../utils/confirm.js';
import type { ConfirmOutcome } from '../utils/confirm.js';
import {
  assertRealPathInside,
  isPathInside,
  normalizePath,
  resolvePath,
  relativeToRoot,
  sanitizeUserPath,
  tempFilePath,
  toNativePath,
} from '../utils/path-utils.js';
import { formatLocator, parseLocator } from '../utils/locator-expr.js';
import type { LocatorCall } from '../utils/locator-expr.js';
import { PROBE_SCRIPT } from './probe-script.js';
import { HOSTED_NO_BROWSER, isHostedDeployment, selectConfig } from '../utils/project-detector.js';
import { childEnv, runProcess } from '../utils/playwright-runner.js';
import { extractJsonFromText } from '../utils/report-parser.js';
import { BLOCKED_RANGES, assertUrlAllowed, blockPrivateUrls } from '../utils/url-policy.js';
import { ENV_TOKEN_RE, resolveEnvTokens } from '../utils/env-tokens.js';
import { resolveUploadFiles } from '../utils/upload-files.js';
import { serverlessChromium, serverlessChromiumEnabled } from '../utils/serverless-chromium.js';
import { fileURLToPath } from 'node:url';
import type { StructuredResult } from './structured.js';

/** This package's root folder (dist/tools/ is two levels down). */
const SERVER_ROOT = fileURLToPath(new URL('../../', import.meta.url)).replace(/[\\/]+$/, '');

/* ------------------------------------------------------------------ */
/* State + responses                                                   */
/* ------------------------------------------------------------------ */

export function createToolStore(): ToolStore {
  let lastRun: LastRunRecord | null = null;
  return {
    get lastRun(): LastRunRecord | null {
      return lastRun;
    },
    setLastRun(record: LastRunRecord): void {
      lastRun = record;
    },
  };
}

/** A Markdown result, with structured fields beside it when the tool has them. */
export function toolText(markdown: string, data?: Omit<StructuredResult, 'ok'> & { ok?: boolean }): ToolResponse {
  return { content: [{ type: 'text', text: markdown }], structuredContent: { ok: true, ...data } };
}

/**
 * Put the Markdown into the structured result as `report`. Several clients
 * (Claude Code among them) hand the model only `structuredContent` when a
 * result has one, so anything that is in the text alone never reaches it.
 * PW_MCP_RESULT_REPORT=0 turns this off for a client that shows both.
 */
export function withReport(result: ToolResponse): ToolResponse {
  if (result.isError || !result.structuredContent || process.env.PW_MCP_RESULT_REPORT === '0') return result;
  const report = result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
  return report ? { ...result, structuredContent: { ...result.structuredContent, report } } : result;
}

/** How many of the requested page steps ran, as data; nothing when none were asked for. */
export function stepsData(asked: number | undefined, done: string[] | undefined): { actions?: { passed: number; total: number } } {
  return asked ? { actions: { passed: done?.length ?? 0, total: asked } } : {};
}

/** Markdown lines confirming the page steps that ran, and what went unanswered on the way. */
export function describeSteps(asked: number | undefined, done: string[] | undefined, warnings: string[] = []): string[] {
  const notes = warnings.map((warning) => `> ⚠️ ${warning}`);
  if (!asked) return notes;
  const passed = done?.length ?? 0;
  return [`**Steps:** ${passed} of ${asked} passed${passed ? `: ${done!.join('; ')}` : ''}`, ...notes];
}

/** The same for a call that failed, appended to its error message. */
export function stepsBeforeFailure(asked: number | undefined, done: string[] | undefined): string {
  return done?.length ? `\n\nSteps completed before the failure (${done.length} of ${asked ?? done.length}): ${done.join('; ')}` : '';
}

export function toolError(
  kind: ErrorKind | 'ERROR',
  message: string,
  hint?: string,
  details?: string,
): ToolResponse {
  if (kind === 'NO_PLAYWRIGHT' && isHostedDeployment()) {
    ({ message, hint } = HOSTED_NO_BROWSER);
  }
  const lines = [`## ❌ ${kind}`, '', message];
  if (hint) lines.push('', '**How to fix:**', hint);
  if (details) lines.push('', '```text', details.trim(), '```');
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    structuredContent: { ok: false, error: { kind, message, ...(hint ? { hint } : {}), ...(details?.trim() ? { details: details.trim() } : {}) } },
    isError: true,
  };
}

/** Run a tool body, converting any thrown error into a tool response. */
export async function guard(label: string, fn: () => Promise<ToolResponse>): Promise<ToolResponse> {
  try {
    return await fn();
  } catch (err) {
    // Not a failure: the person has to confirm a file change first.
    if (err instanceof ConfirmationPending) throw err;
    const error = toPlaywrightMcpError(err);
    return toolError(error.kind, `**${label}** failed: ${error.message}`, error.hint, error.details);
  }
}

/**
 * Ask before a write (ctx.confirmWrite), or 'not-asked' when the context has
 * no confirmer. Returns the outcome; throws ConfirmationPending to ask.
 */
export async function confirmBeforeWrite(ctx: ToolContext, title: string, detail: string, scope: 'files' | 'remote' = 'files'): Promise<ConfirmOutcome> {
  return ctx.confirmWrite ? ctx.confirmWrite({ title, detail, scope }) : 'not-asked';
}

/** The result for a change the person said no to: nothing was written. */
export function declinedResult(what: string, data: Omit<StructuredResult, 'ok'> & { ok?: boolean } = {}, scope: 'files' | 'remote' = 'files'): ToolResponse {
  return toolText(`## ✋ Not changed\n\nYou declined: ${what}. Nothing was ${scope === 'remote' ? 'sent' : 'written'}.`, { ...data, declined: true });
}

/* ------------------------------------------------------------------ */
/* Project root + config resolution                                    */
/* ------------------------------------------------------------------ */

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Directories a caller may pick as `projectRoot`: the server's default root
 * plus any listed in PW_MCP_ALLOWED_ROOTS (separated by the platform's
 * path delimiter, `:` or `;`).
 */
export function allowedProjectRoots(defaultRoot: string): string[] {
  const extra = (process.env.PW_MCP_ALLOWED_ROOTS ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  return [defaultRoot, ...extra].map((entry) => normalizePath(entry));
}

/**
 * True when `dir` is a home folder or a filesystem root: what the default
 * root becomes when an MCP client starts the server without a working
 * directory (Claude Desktop starts in / or the home folder). Everything
 * under it would then be fair game for `projectRoot`.
 */
export function isBroadRoot(dir: string, home = os.homedir()): boolean {
  const norm = (value: string) => {
    const out = normalizePath(path.resolve(value)).replace(/\/+$/, '');
    return process.platform === 'win32' ? out.toLowerCase() : out;
  };
  const target = norm(dir);
  if (target === '' || /^[a-z]:$/i.test(target)) return true; // "/" or "C:/"
  return home !== '' && target === norm(home);
}

/** Files that mark a directory as a test project (Node or Python). */
const PROJECT_MARKERS = /^(package\.json|pyproject\.toml|pytest\.ini|setup\.cfg|tox\.ini|conftest\.py|playwright\.config\.[cm]?[jt]s)$/;

/**
 * Under a broad default root, only real project folders may be picked:
 * no hidden directories (~/.ssh, ~/.aws, ~/.config) and something that
 * looks like a Node or Python project, so a prompt-injected agent cannot
 * point the tools at the user's whole home folder.
 */
async function assertProjectUnderBroadRoot(resolved: string, base: string): Promise<void> {
  const relative = path.posix.relative(normalizePath(base), normalizePath(resolved));
  const hint = 'The server was started in your home folder or the filesystem root. Set PW_MCP_PROJECT_ROOT (or the working directory in your MCP client config) to your project folder.';
  if (relative === '' || relative.startsWith('..') || relative.split('/').some((segment) => segment.startsWith('.'))) {
    throw new PlaywrightMcpError(`Project root ${resolved} is not a project folder`, 'INVALID_PATH', { hint });
  }
  const entries = await readdir(toNativePath(resolved)).catch(() => [] as string[]);
  if (!entries.some((name) => PROJECT_MARKERS.test(name))) {
    throw new PlaywrightMcpError(`Project root ${resolved} has no package.json, Playwright config or pytest config`, 'INVALID_PATH', { hint });
  }
}

/**
 * Resolve the project root: defaults to the server's working directory;
 * an explicit value is resolved against it, must exist, and must sit
 * inside the default root or a PW_MCP_ALLOWED_ROOTS entry (symlinks
 * resolved), so a caller cannot point the tools at an arbitrary directory.
 */
export async function resolveProjectRoot(
  input: string | undefined,
  ctx: ToolContext,
): Promise<string> {
  const base = normalizePath(ctx.projectRoot);
  const broad = isBroadRoot(base);
  // No projectRoot: the default root as it is (page tools on a URL need no
  // project). An explicit one under a broad root must be a real project.
  if (input === undefined || input.trim() === '') return base;
  if (ctx.restricted) {
    throw new PlaywrightMcpError('projectRoot cannot be changed on this server', 'INVALID_PATH', {
      hint: 'Omit projectRoot; this endpoint only serves its configured project.',
    });
  }
  const resolved = normalizePath(resolvePath(base, input.trim()));
  const allowed = allowedProjectRoots(base);
  // Check the allowlist before existence, so the error does not reveal
  // which directories exist outside the allowed roots.
  if (!allowed.some((root) => isPathInside(resolved, root))) {
    throw new PlaywrightMcpError(`Project root ${resolved} is outside the allowed roots`, 'INVALID_PATH', {
      hint: 'projectRoot must be inside the server\'s project root or a PW_MCP_ALLOWED_ROOTS entry.',
    });
  }
  if (!(await isDirectory(resolved))) {
    throw new PlaywrightMcpError(`Project root not found: ${resolved}`, 'INVALID_PATH', {
      hint: 'Pass `projectRoot` as an existing directory (absolute, or relative to the server working directory).',
    });
  }
  // A folder the user listed in PW_MCP_ALLOWED_ROOTS is trusted as it is.
  if (broad && !allowed.slice(1).some((root) => isPathInside(resolved, root))) {
    await assertProjectUnderBroadRoot(resolved, base);
  }
  for (const root of allowed) {
    if (!isPathInside(resolved, root)) continue;
    try {
      await assertRealPathInside(resolved, root);
      return resolved;
    } catch {
      /* try the next allowed root */
    }
  }
  throw new PlaywrightMcpError(`Project root ${resolved} is outside the allowed roots`, 'INVALID_PATH', {
    hint: 'projectRoot resolves (through a symlink) outside the server\'s project root and PW_MCP_ALLOWED_ROOTS.',
  });
}

/**
 * Choose the playwright.config for a run/list. Throws MULTIPLE_CONFIGS
 * (with a numbered menu) when the project has several and none chosen.
 */
export function resolveConfigSelection(
  detection: ProjectDetection,
  selection?: string,
): string | undefined {
  const candidates = detection.configCandidates;
  if (candidates.length === 0) {
    if (selection) {
      throw new PlaywrightMcpError(`No config file exists to match "${selection}"`, 'NO_CONFIG', {
        hint: `This project has no playwright.config.* file. Looked in ${detection.root}.`,
      });
    }
    return undefined;
  }

  if (selection !== undefined && selection.trim() !== '') {
    const trimmed = selection.trim();
    // Numeric selections are 1-based indexes into the candidate list.
    const numeric = /^\d+$/.test(trimmed) ? Number(trimmed) : undefined;
    const picked = numeric !== undefined ? selectConfig(candidates, numeric) : selectConfig(candidates, trimmed);
    if (!picked) {
      const sanitized = sanitizeUserPath(trimmed, detection.root);
      if (!candidates.includes(sanitized)) {
        throw new PlaywrightMcpError(`No config file matches "${selection}"`, 'NO_CONFIG', {
          hint: `Available configs:\n${candidates.map((c, i) => `  ${i + 1}. ${normalizePath(c)}`).join('\n')}`,
        });
      }
      return sanitized;
    }
    return picked;
  }

  if (candidates.length === 1) return candidates[0];

  const menu = candidates
    .map((c, i) => `${i + 1}. ${normalizePath(c).replace(`${detection.root}/`, '')}`)
    .join('\n');
  throw new PlaywrightMcpError(
    `Multiple playwright.config files found in ${detection.root}`,
    'MULTIPLE_CONFIGS',
    {
      hint: `Pass \`config\` with the number or path of the one to use:\n${menu}`,
      details: candidates.join('\n'),
    },
  );
}

/** Validate a user-supplied test path (supports the `file:line` suffix). */
/** A pytest node id's `::name` part (`tests/test_cart.py::TestCart::test_add[chromium]`). */
function splitNodeId(argument: string): [string, string] {
  const match = /^(.+?\.py)(::.+)$/.exec(argument);
  return match ? [match[1], match[2]] : [argument, ''];
}

export function sanitizeTestPathArgument(input: string, root: string): string {
  const [base, nodeSuffix] = splitNodeId(input.trim());
  if (nodeSuffix) {
    if (/[\x00-\x1f]/.test(nodeSuffix) || nodeSuffix.length > 500) {
      throw new PlaywrightMcpError(`Invalid pytest node id "${input}"`, 'INVALID_PATH');
    }
    return `${sanitizeUserPath(base, root)}${nodeSuffix}`;
  }
  const trimmed = base;
  const lineMatch = /:(\d+)$/.exec(trimmed);
  const pathPart = lineMatch ? trimmed.slice(0, -lineMatch[0].length) : trimmed;
  const suffix = lineMatch ? lineMatch[0] : '';
  const absolute = sanitizeUserPath(pathPart, root);
  return `${absolute}${suffix}`;
}

/** True when the path portion of a `file:line` argument exists. */
export async function testPathExists(argument: string, root: string): Promise<boolean> {
  const [base] = splitNodeId(argument);
  const lineMatch = /:(\d+)$/.exec(base);
  const pathPart = lineMatch ? base.slice(0, -lineMatch[0].length) : base;
  try {
    await stat(resolvePath(root, pathPart));
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Rendering helpers                                                   */
/* ------------------------------------------------------------------ */

export function formatDuration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1_000);
  return `${minutes}m ${seconds}s`;
}

export function codeFence(text: string, lang = ''): string {
  const body = text.trim();
  const safe = body.includes('```') ? body.replace(/```/g, "'''") : body;
  return ['```' + lang, safe, '```'].join('\n');
}

export function clipLines(text: string, maxLines: number, maxChars = 4_000): string {
  const lines = text.split(/\r?\n/);
  const clipped = lines.length > maxLines ? lines.slice(0, maxLines).join('\n') : text;
  const final =
    lines.length > maxLines
      ? `${clipped}\n… (${lines.length - maxLines} more line${lines.length - maxLines === 1 ? '' : 's'})`
      : clipped;
  return final.length > maxChars ? `${final.slice(0, maxChars)}…` : final;
}

/**
 * Escape a value so it cannot break out of a Markdown table cell.
 *
 * Backslashes are escaped before pipes: escaping only `|` lets an input that
 * ends in `\` consume the inserted backslash, leaving a live `|` that splits
 * the row (CodeQL js/incomplete-sanitization).
 */
export function markdownCell(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

export function renderFailure(failure: TestFailure, index: number, total: number): string {
  const location = failure.file ? `\`${failure.file}${failure.line ? `:${failure.line}` : ''}\`` : '_config_';
  const meta = [
    failure.status,
    failure.failureKind !== 'unknown' ? failure.failureKind : undefined,
    failure.project,
    failure.retry !== undefined && failure.retry > 0 ? `retry ${failure.retry + 1}` : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
  const lines = [
    `### ${index + 1} of ${total}. ${failure.title}`,
    `**File:** ${location}  |  **${meta}**`,
  ];
  lines.push('', codeFence(clipLines(failure.message, 25), 'text'));
  if (failure.expected !== undefined || failure.actual !== undefined) {
    lines.push(
      '',
      `- **Expected:** ${failure.expected === undefined ? '—' : `\`${clipLines(failure.expected, 5, 300)}\``}`,
      `- **Actual:** ${failure.actual === undefined ? '—' : `\`${clipLines(failure.actual, 5, 300)}\``}`,
    );
  }
  return lines.join('\n');
}

const KIND_HINTS: Record<FailureKind, string> = {
  assertion:
    'The assertion failed. Compare expected vs actual above, and check the code frame for the exact line.',
  timeout:
    'The step never completed. Look for a missing `await`, an element that never appears, or a page that hangs — raise the timeout only if the app really needs longer.',
  'browser-crash':
    'The browser crashed or closed early. Retry the run; if it persists run `npx playwright install --force` and close other automation browsers.',
  syntax: 'Fix the syntax error in the file shown above, then re-run.',
  config:
    'Playwright rejected the configuration or found no tests. Check `playwright.config.*` (projects, testDir, grep) and try again.',
  'server-unreachable':
    'The app under test was not reachable. Start your dev server (e.g. `npm run dev`) and keep it running, or configure `webServer` in playwright.config.*.',
  unknown: 'Inspect the stack trace and run the single test with `headed: true` to watch it live.',
};

export function failureHint(kind: FailureKind): string {
  return KIND_HINTS[kind] ?? KIND_HINTS.unknown;
}

/* ------------------------------------------------------------------ */
/* Page state: login sessions and steps to reach a UI state            */
/* ------------------------------------------------------------------ */

const MAX_MOCK_BODY = 200_000;

const ACTION_TYPES = ['goto', 'click', 'dblclick', 'hover', 'fill', 'press', 'check', 'uncheck', 'select', 'wait', 'switchTab', 'upload', 'drag', 'dialog'] as const;

export const pageActionSchema = z.object({
  type: z.enum(ACTION_TYPES),
  locator: z.string().optional().describe("Locator or selector, e.g. getByRole('button', { name: 'Next' })"),
  value: z.string().optional().describe("fill text, press key, select option; switchTab: 'last' (default), 'first', a 1-based number, or text in the tab's URL or title; dialog: 'accept', 'dismiss' or 'accept:<prompt text>', placed before the step that opens it"),
  to: z.string().optional().describe('drag: locator to drop on'),
  url: z.string().optional().describe('goto target (may be relative)'),
  ms: z.number().int().min(0).max(10_000).optional().describe('wait without locator'),
  files: z.array(z.string()).max(10).optional().describe('upload: project files for a file input, or a button that opens a file chooser'),
});

/** Signed-in session inputs. */
export const sessionShape = {
  storageState: z
    .string()
    .optional()
    .describe('Logged-in session: storageState JSON inside the project, e.g. playwright/.auth/user.json'),
  headers: z.record(z.string(), z.string()).optional().describe('Extra HTTP headers, e.g. Authorization'),
};

/**
 * A network mock, applied with context.route before the page loads: fulfil
 * with a canned response, abort, or only delay the real request.
 */
export const routeMockSchema = z.object({
  url: z.string().min(1).max(500).describe("Glob, e.g. '**/api/cart'"),
  method: z.string().max(10).optional(),
  status: z.number().int().min(100).max(599).optional(),
  json: z.unknown().optional(),
  body: z.string().max(MAX_MOCK_BODY).optional(),
  contentType: z.string().max(100).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  abort: z.boolean().optional(),
  delayMs: z.number().int().min(0).max(10_000).optional(),
});

/** Inputs shared by every tool that opens a page. */
export const pageStateShape = {
  ...sessionShape,
  actions: z
    .array(pageActionSchema)
    .max(20)
    .optional()
    .describe("Steps run in order after load to reach a state (modal, step 3). One call = one fresh browser, so include the login steps; end with a 'wait' on what the state shows"),
  actionTimeoutMs: z
    .number()
    .int()
    .min(1_000)
    .max(120_000)
    .optional()
    .describe('How long each action waits for its element (default 10000); keep timeoutMs above the total'),
  routes: z
    .array(routeMockSchema)
    .max(20)
    .optional()
    .describe('Network mocks, first match wins: json/body/status fulfil, abort fails, delayMs alone slows the real request'),
  viewport: z
    .object({ width: z.number().int().min(200).max(4_000), height: z.number().int().min(200).max(4_000) })
    .optional(),
  blockWrites: z
    .boolean()
    .optional()
    .describe('Abort POST/PUT/PATCH/DELETE requests no mock answers, the usual ways to change data (default: PW_MCP_BLOCK_WRITES)'),
  blockResources: z
    .array(z.enum(['image', 'media', 'font', 'stylesheet', 'trackers']))
    .max(5)
    .optional()
    .describe("Skip these requests for speed and privacy: image, media, font, stylesheet, trackers (known analytics/ad hosts); default PW_MCP_BLOCK_RESOURCES"),
  offline: z
    .boolean()
    .optional()
    .describe('Go offline once the page has loaded, before steps run, to check offline and retry states'),
  har: z
    .object({
      path: z.string().min(1).max(500).describe('.har or .zip inside the project'),
      mode: z.enum(['replay', 'record']).optional().describe("'replay' (default) answers requests from the file; 'record' saves the traffic"),
      url: z.string().max(500).optional().describe("Glob limiting the requests, e.g. '**/api/**'"),
      notFound: z.enum(['abort', 'fallback']).optional().describe("replay: requests missing from the file abort (default) or go to the network"),
    })
    .optional(),
  browser: z.enum(['chromium', 'firefox', 'webkit']).optional().describe('Engine (default chromium)'),
  device: z
    .string()
    .min(2)
    .max(60)
    .optional()
    .describe("Playwright device preset, e.g. 'iPhone 15', 'Pixel 7', 'iPad Pro 11' (viewport, user agent, touch)"),
  channel: z
    .enum(['chrome', 'chrome-beta', 'msedge', 'msedge-beta'])
    .optional()
    .describe('Branded Chromium to launch instead of the bundled one (must be installed)'),
  connect: z
    .string()
    .max(4_000)
    .optional()
    .describe("Remote browser: Playwright ws(s):// endpoint or 'cdp:<url>'; keys as {{env:E2E_…}}"),
};

export interface PageStateInput {
  actionTimeoutMs?: number;
  storageState?: string;
  headers?: Record<string, string>;
  actions?: Array<z.infer<typeof pageActionSchema>>;
  routes?: Array<z.infer<typeof routeMockSchema>>;
  viewport?: { width: number; height: number };
  blockWrites?: boolean;
  blockResources?: BlockableResource[];
  offline?: boolean;
  har?: { path: string; mode?: 'replay' | 'record'; url?: string; notFound?: 'abort' | 'fallback' };
  browser?: BrowserEngine;
  device?: string;
  channel?: BrowserChannel;
  connect?: string;
}

export type BlockableResource = 'image' | 'media' | 'font' | 'stylesheet' | 'trackers';

const BLOCKABLE: readonly BlockableResource[] = ['image', 'media', 'font', 'stylesheet', 'trackers'];

/**
 * Hosts skipped by blockResources 'trackers': common analytics, tag and ad
 * networks. A request to the host or any subdomain of it is aborted.
 */
export const TRACKER_HOSTS: readonly string[] = [
  'google-analytics.com', 'googletagmanager.com', 'doubleclick.net', 'googlesyndication.com', 'googleadservices.com',
  'facebook.net', 'connect.facebook.net', 'hotjar.com', 'clarity.ms', 'segment.com', 'segment.io', 'mixpanel.com',
  'amplitude.com', 'fullstory.com', 'heap.io', 'heapanalytics.com', 'mouseflow.com', 'newrelic.com', 'nr-data.net',
  'sentry.io', 'datadoghq-browser-agent.com', 'browser-intake-datadoghq.com', 'adsrvr.org', 'criteo.com', 'taboola.com',
  'outbrain.com', 'linkedin.com/px', 'snap.licdn.com', 'bat.bing.com', 'quantserve.com', 'scorecardresearch.com',
].filter((host) => !host.includes('/'));

/** blockResources from the argument, else PW_MCP_BLOCK_RESOURCES (comma separated). */
export function resolveBlockResources(input: BlockableResource[] | undefined): BlockableResource[] | undefined {
  const raw = input ?? (process.env.PW_MCP_BLOCK_RESOURCES ?? '').split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  const picked = [...new Set(raw)].filter((entry): entry is BlockableResource => (BLOCKABLE as readonly string[]).includes(entry));
  return picked.length > 0 ? picked : undefined;
}

export type BrowserChannel = 'chrome' | 'chrome-beta' | 'msedge' | 'msedge-beta';

export type BrowserEngine = 'chromium' | 'firefox' | 'webkit';

export interface ResolvedRouteMock {
  url: string;
  label: string;
  method?: string;
  status?: number;
  body?: string;
  contentType?: string;
  headers?: Record<string, string>;
  abort?: boolean;
  delayMs?: number;
}

export interface ResolvedPageState {
  /** Per-action wait in ms (the probe's default is 10000). */
  actionTimeout?: number;
  storageState?: string;
  headers?: Record<string, string>;
  actions?: Array<{ type: string; label: string; locator?: LocatorCall[]; value?: string; url?: string; ms?: number; files?: string[]; fileLabels?: string[]; viaChooser?: boolean; to?: LocatorCall[] }>;
  routes?: ResolvedRouteMock[];
  viewport?: { width: number; height: number };
  /** Abort write requests (POST/PUT/PATCH/DELETE) that no mock or HAR answers. */
  blockWrites?: boolean;
  /** Resource types (and tracker hosts) to abort; mocks and HAR answer first. */
  blockResources?: BlockableResource[];
  trackerHosts?: readonly string[];
  /** Go offline after the page loads, before steps. */
  offline?: boolean;
  har?: { path: string; mode: 'replay' | 'record'; url?: string; notFound: 'abort' | 'fallback' };
  browser?: BrowserEngine;
  device?: string;
  channel?: BrowserChannel;
  /** A remote browser: Playwright's connect (ws) or connectOverCDP. */
  connect?: { url: string; cdp: boolean; host: string };
}

/**
 * Resolve the remote browser endpoint (argument, else PW_MCP_CONNECT).
 * Keys in the URL come from {{env:…}} placeholders; only the host is ever
 * shown back. Refused where the server must not open arbitrary sockets.
 */
/** Host (lowercase, with port when given) of a ws/http URL, or undefined. */
function connectHost(raw: string): string | undefined {
  try {
    return new URL(raw.replace(/^cdp:/i, '').trim().replace(ENV_TOKEN_RE, 'x')).host.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

/** Hosts that may receive {{env:…}} values in an agent-chosen connect URL. */
export function trustedConnectHosts(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const hosts = new Set<string>();
  const fromDefault = env.PW_MCP_CONNECT ? connectHost(env.PW_MCP_CONNECT) : undefined;
  if (fromDefault) hosts.add(fromDefault);
  for (const entry of (env.PW_MCP_CONNECT_HOSTS ?? '').split(',')) {
    const value = entry.trim().toLowerCase();
    if (!value) continue;
    hosts.add(/^[a-z][a-z0-9+.-]*:\/\//.test(value) ? (connectHost(value) ?? value) : value);
  }
  return hosts;
}

/**
 * An agent-chosen connect URL may only carry {{env:…}} secrets to a host the
 * user named (PW_MCP_CONNECT, PW_MCP_CONNECT_HOSTS) or to this machine, so
 * a prompt-injected page cannot have a grid key sent to its own server.
 */
function assertConnectSecretsStayHome(unresolved: string): void {
  if (!/\{\{env:[A-Z0-9_]+\}\}/.test(unresolved)) return;
  const host = connectHost(unresolved);
  const hostname = host?.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  const local = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  const trusted = trustedConnectHosts();
  if (host && (local || trusted.has(host) || (hostname !== undefined && trusted.has(hostname)))) return;
  throw new PlaywrightMcpError(`Not sending {{env:…}} values to ${host ?? 'that address'}`, 'INVALID_INPUT', {
    hint: 'Secrets in connect only go to hosts you named: set PW_MCP_CONNECT to that endpoint, or list its host in PW_MCP_CONNECT_HOSTS (comma separated).',
  });
}

export function resolveConnect(input: string | undefined, ctx: Pick<ToolContext, 'restricted'>): ResolvedPageState['connect'] {
  const raw = (input ?? process.env.PW_MCP_CONNECT ?? '').trim();
  if (raw === '') return undefined;
  if (ctx.restricted || serverlessChromiumEnabled() || blockPrivateUrls()) {
    throw new PlaywrightMcpError('connect is not available on this server', 'INVALID_INPUT', {
      hint: 'Remote browsers work with a local install of the server (stdio), where the address guard is off.',
    });
  }
  const cdp = /^cdp:/i.test(raw);
  const unresolved = cdp ? raw.slice(4).trim() : raw;
  if (input !== undefined) assertConnectSecretsStayHome(unresolved);
  const url = resolveEnvTokens(unresolved);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new PlaywrightMcpError('connect is not a valid URL', 'INVALID_INPUT', {
      hint: "Pass a ws(s):// Playwright endpoint, or 'cdp:http://localhost:9222' for a Chrome started with --remote-debugging-port.",
    });
  }
  const allowed = cdp ? ['ws:', 'wss:', 'http:', 'https:'] : ['ws:', 'wss:'];
  if (!allowed.includes(parsed.protocol)) {
    throw new PlaywrightMcpError(`connect needs ${cdp ? 'an http(s) or ws(s)' : 'a ws:// or wss://'} URL`, 'INVALID_INPUT', {
      hint: cdp ? "E.g. 'cdp:http://localhost:9222'." : "E.g. 'wss://cdp.browserstack.com/playwright?caps=…' or 'ws://localhost:3000/' from `npx playwright run-server --port 3000`.",
    });
  }
  return { url, cdp, host: parsed.host };
}

/**
 * Validate a HAR option. The file (and, when recording, its folder) must
 * sit inside the project with symlinks resolved, so a replay cannot read
 * and a recording cannot write anywhere else.
 */
async function resolveHar(
  har: NonNullable<PageStateInput['har']>,
  root: string,
  ctx: ToolContext,
): Promise<NonNullable<ResolvedPageState['har']>> {
  if (ctx.restricted) {
    throw new PlaywrightMcpError('har is not available on this server', 'INVALID_PATH', {
      hint: 'This endpoint does not read or write files in the project.',
    });
  }
  const mode = har.mode ?? 'replay';
  const absolute = sanitizeUserPath(har.path.trim(), root);
  if (!/\.(har|zip)$/i.test(absolute)) {
    throw new PlaywrightMcpError(`har.path must end in .har or .zip: ${har.path}`, 'INVALID_PATH');
  }
  const info = await stat(toNativePath(absolute)).catch(() => null);
  if (mode === 'replay') {
    if (!info?.isFile()) {
      throw new PlaywrightMcpError(`HAR file not found: ${relativeToRoot(root, absolute)}`, 'INVALID_PATH', {
        hint: "Record one first: pass har: { path, mode: 'record' } with the same URL.",
      });
    }
    await assertRealPathInside(absolute, root);
  } else {
    if (info && !info.isFile()) throw new PlaywrightMcpError(`har.path is not a file: ${har.path}`, 'INVALID_PATH');
    const folder = path.dirname(absolute);
    const folderInfo = await stat(toNativePath(folder)).catch(() => null);
    if (!folderInfo?.isDirectory()) {
      throw new PlaywrightMcpError(`Folder for the HAR does not exist: ${relativeToRoot(root, folder)}`, 'INVALID_PATH');
    }
    await assertRealPathInside(folder, root);
    if (info) await assertRealPathInside(absolute, root);
  }
  return { path: toNativePath(absolute), mode, url: har.url, notFound: har.notFound ?? 'abort' };
}

function assertHeaders(headers: Record<string, string>, what: string): void {
  for (const [name, value] of Object.entries(headers)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\r\n]/.test(value)) {
      throw new PlaywrightMcpError(`Invalid ${what} "${name}"`, 'INVALID_INPUT', {
        hint: 'Header names must be tokens and values must be single-line.',
      });
    }
  }
}

/** Validate network mocks and turn each into a plain fulfil/abort/delay spec. */
export function resolveRouteMocks(routes: NonNullable<PageStateInput['routes']>): ResolvedRouteMock[] {
  return routes.map((route, i) => {
    const step = `routes[${i}] (${route.url})`;
    const method = route.method?.trim().toUpperCase();
    if (method !== undefined && !/^[A-Z]+$/.test(method)) {
      throw new PlaywrightMcpError(`${step}: "${route.method}" is not an HTTP method`, 'INVALID_INPUT');
    }
    if (route.json !== undefined && route.body !== undefined) {
      throw new PlaywrightMcpError(`${step}: pass json or body, not both`, 'INVALID_INPUT');
    }
    if (route.abort && (route.json !== undefined || route.body !== undefined || route.status !== undefined)) {
      throw new PlaywrightMcpError(`${step}: abort cannot be combined with a response`, 'INVALID_INPUT');
    }
    if (route.headers) assertHeaders(route.headers, `${step} header`);
    let body = route.body;
    let contentType = route.contentType;
    if (route.json !== undefined) {
      body = JSON.stringify(route.json);
      if (body === undefined || body.length > MAX_MOCK_BODY) {
        throw new PlaywrightMcpError(`${step}: json must be serialisable and under ${MAX_MOCK_BODY} characters`, 'INVALID_INPUT');
      }
      contentType ??= 'application/json';
    }
    const fulfil = body !== undefined || route.status !== undefined;
    const status = fulfil ? (route.status ?? 200) : undefined;
    const what = route.abort ? 'aborted' : fulfil ? `→ ${status}${route.json !== undefined ? ' JSON' : ''}` : 'passed through';
    return {
      url: route.url,
      label: `${method ? `${method} ` : ''}${route.url} ${what}${route.delayMs ? ` after ${route.delayMs}ms` : ''}`,
      method,
      status,
      body,
      contentType,
      headers: route.headers,
      abort: route.abort || undefined,
      delayMs: route.delayMs,
    };
  });
}

const NEEDS_LOCATOR = new Set(['click', 'dblclick', 'hover', 'fill', 'check', 'uncheck', 'select', 'upload', 'drag']);

/**
 * Validate page-state inputs: the storageState file must sit inside the
 * project root (symlinks resolved) and parse as JSON, every goto URL passes
 * the same URL policy as the entry URL, and locators are parsed into
 * whitelisted call chains (never evaluated as code).
 */
export async function resolvePageState(
  input: PageStateInput,
  root: string,
  entryUrl: string,
  ctx: ToolContext,
): Promise<ResolvedPageState> {
  const out: ResolvedPageState = {};
  const statePath = input.storageState ?? (process.env.PW_MCP_STORAGE_STATE || undefined);
  if (statePath !== undefined && statePath.trim() !== '') {
    if (ctx.restricted) {
      throw new PlaywrightMcpError('storageState is not available on this server', 'INVALID_PATH', {
        hint: 'This endpoint does not read files from the project.',
      });
    }
    const absolute = sanitizeUserPath(statePath.trim(), root);
    await assertRealPathInside(absolute, root);
    let raw: string;
    try {
      raw = await readFile(absolute, 'utf8');
    } catch {
      throw new PlaywrightMcpError(`storageState file not found: ${relativeToRoot(root, absolute)}`, 'INVALID_PATH', {
        hint: 'Create it with a Playwright setup project (await page.context().storageState({ path })) or `npx playwright codegen --save-storage=playwright/.auth/user.json <url>`.',
      });
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    } catch {
      throw new PlaywrightMcpError(`storageState is not valid JSON: ${relativeToRoot(root, absolute)}`, 'INVALID_PATH', {
        hint: 'Pass the JSON file Playwright writes with context.storageState({ path }).',
      });
    }
    out.storageState = toNativePath(absolute);
  }
  if (input.headers && Object.keys(input.headers).length > 0) {
    assertHeaders(input.headers, 'HTTP header');
    out.headers = input.headers;
  }
  if (input.viewport) out.viewport = input.viewport;
  const blockWrites = input.blockWrites ?? /^(1|true|yes)$/i.test(process.env.PW_MCP_BLOCK_WRITES ?? '');
  if (blockWrites) out.blockWrites = true;
  const blockResources = resolveBlockResources(input.blockResources);
  if (blockResources) {
    out.blockResources = blockResources;
    if (blockResources.includes('trackers')) out.trackerHosts = TRACKER_HOSTS;
  }
  if (input.offline) out.offline = true;
  if (input.har) out.har = await resolveHar(input.har, root, ctx);
  if (input.browser && input.browser !== 'chromium') {
    if (serverlessChromiumEnabled()) {
      throw new PlaywrightMcpError(`${input.browser} is not available on the hosted endpoint`, 'INVALID_INPUT', {
        hint: "The hosted endpoint bundles Chromium only. Use 'chromium', or run the server locally for Firefox and WebKit.",
      });
    }
    if (input.browser === 'webkit' && blockPrivateUrls()) {
      throw new PlaywrightMcpError('webkit is not available while private addresses are blocked', 'INVALID_INPUT', {
        hint: "WebKit cannot route every connection through the address guard. Use 'chromium' or 'firefox'.",
      });
    }
    out.browser = input.browser;
  }
  if (input.device) {
    // Checked against the project's own Playwright device list in the browser child.
    if (!/^[\w .()+-]+$/.test(input.device)) {
      throw new PlaywrightMcpError(`device "${input.device}" is not a Playwright device name`, 'INVALID_INPUT', {
        hint: "Use a name from Playwright's device list, e.g. 'iPhone 15' or 'Pixel 7'.",
      });
    }
    out.device = input.device.trim();
  }
  if (input.channel) {
    if ((input.browser ?? 'chromium') !== 'chromium') {
      throw new PlaywrightMcpError(`channel ${input.channel} needs the chromium engine`, 'INVALID_INPUT', {
        hint: 'Leave browser unset (or chromium) when you pick a channel.',
      });
    }
    if (serverlessChromiumEnabled()) {
      throw new PlaywrightMcpError(`channel ${input.channel} is not available on the hosted endpoint`, 'INVALID_INPUT', {
        hint: 'The hosted endpoint bundles one Chromium build. Run the server locally to test in Chrome or Edge.',
      });
    }
    out.channel = input.channel;
  }
  const connect = resolveConnect(input.connect, ctx);
  if (connect) {
    if (input.channel) {
      throw new PlaywrightMcpError('channel and connect cannot be combined', 'INVALID_INPUT', {
        hint: 'The remote service picks the browser build; set it in its capabilities.',
      });
    }
    if (connect.cdp && (input.browser ?? 'chromium') !== 'chromium') {
      throw new PlaywrightMcpError('cdp: endpoints are Chromium only', 'INVALID_INPUT', { hint: 'Leave browser unset, or use a ws:// Playwright endpoint for Firefox and WebKit.' });
    }
    out.connect = connect;
  }
  if (input.routes && input.routes.length > 0) out.routes = resolveRouteMocks(input.routes);
  if (input.actionTimeoutMs !== undefined) out.actionTimeout = input.actionTimeoutMs;
  if (input.actions && input.actions.length > 0) {
    out.actions = [];
    let current = entryUrl;
    for (const [i, action] of input.actions.entries()) {
      const step = `actions[${i}] (${action.type})`;
      if (action.type === 'goto') {
        if (!action.url) throw new PlaywrightMcpError(`${step} needs a url`, 'INVALID_INPUT');
        let next: string;
        try {
          next = new URL(action.url, current).toString();
        } catch {
          throw new PlaywrightMcpError(`${step}: "${action.url}" is not a valid URL`, 'INVALID_INPUT');
        }
        assertHttpUrl(next);
        await assertUrlAllowed(next);
        current = next;
        out.actions.push({ type: 'goto', label: `goto ${next}`, url: next });
        continue;
      }
      if (NEEDS_LOCATOR.has(action.type) && !action.locator) {
        throw new PlaywrightMcpError(`${step} needs a locator`, 'INVALID_INPUT');
      }
      if ((action.type === 'press' || action.type === 'select') && action.value === undefined) {
        throw new PlaywrightMcpError(`${step} needs a value`, 'INVALID_INPUT');
      }
      if (action.type === 'switchTab') {
        const want = (action.value ?? 'last').trim() || 'last';
        if (want.length > 200) throw new PlaywrightMcpError(`${step}: value is too long`, 'INVALID_INPUT');
        out.actions.push({ type: 'switchTab', label: `switchTab ${want}`, value: want });
        continue;
      }
      if (action.type === 'dialog') {
        // Spaces inside the prompt text belong to it.
        const given = action.value?.trimStart() ?? '';
        const answer = given.startsWith('accept:') ? given : given.trim();
        if (!/^(accept|dismiss)$|^accept:/.test(answer)) {
          throw new PlaywrightMcpError(`${step}: value must be accept, dismiss or accept:<prompt text>`, 'INVALID_INPUT', {
            hint: 'Put the dialog step before the step that opens the dialog.',
          });
        }
        out.actions.push({ type: 'dialog', label: `dialog ${answer.startsWith('accept:') ? 'accept with text' : answer}`, value: answer });
        continue;
      }
      const locator = action.locator ? parseLocator(action.locator) : undefined;
      if (action.type === 'drag') {
        if (!action.to) throw new PlaywrightMcpError(`${step} needs "to", the locator to drop on`, 'INVALID_INPUT');
        const to = parseLocator(action.to);
        out.actions.push({ type: 'drag', label: `drag ${formatLocator(locator!)} to ${formatLocator(to)}`, locator, to });
        continue;
      }
      if (action.type === 'upload') {
        if (ctx.restricted || serverlessChromiumEnabled()) {
          throw new PlaywrightMcpError('upload steps are not available on this server', 'INVALID_PATH', {
            hint: 'This endpoint does not read files from the project. Run the server locally to upload files.',
          });
        }
        if (!action.files?.length) throw new PlaywrightMcpError(`${step} needs files`, 'INVALID_INPUT');
        const files = await resolveUploadFiles(action.files, root);
        const fileLabels = action.files.map((file) => relativeToRoot(root, sanitizeUserPath(file, root)));
        out.actions.push({ type: 'upload', label: `upload ${formatLocator(locator!)} ${fileLabels.join(', ')}`, locator, files, fileLabels });
        continue;
      }
      out.actions.push({
        type: action.type,
        label: `${action.type}${locator ? ` ${formatLocator(locator)}` : ''}${action.type === 'press' ? ` ${action.value}` : ''}`,
        locator,
        value: action.value,
        ms: action.ms,
      });
    }
  }
  return out;
}

/** One line describing the page state, for tool output headers. */
export function describePageState(state: ResolvedPageState, root: string): string | undefined {
  const parts: string[] = [];
  if (state.storageState) parts.push(`session \`${relativeToRoot(root, state.storageState)}\``);
  if (state.headers) parts.push(`${Object.keys(state.headers).length} extra header(s)`);
  if (state.actions?.length) parts.push(`${state.actions.length} step(s) run first`);
  if (state.routes?.length) parts.push(`${state.routes.length} mocked route(s)`);
  if (state.blockWrites) parts.push('write requests blocked');
  if (state.blockResources) parts.push(`skipping ${state.blockResources.join(', ')}`);
  if (state.offline) parts.push('offline after load');
  if (state.har) {
    const file = `\`${relativeToRoot(root, state.har.path)}\``;
    parts.push(state.har.mode === 'record' ? `recording HAR to ${file}` : `HAR replay from ${file}`);
  }
  if (state.browser) parts.push(state.browser);
  if (state.channel) parts.push(state.channel);
  if (state.device) parts.push(`device \`${state.device}\``);
  if (state.connect) parts.push(`remote browser at \`${state.connect.host}\`${state.connect.cdp ? ' (CDP)' : ''}`);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

/** One line per network mock with how often it matched; unmatched mocks are flagged. */
export function describeRouteHits(state: ResolvedPageState, hits: number[] | undefined): string[] {
  if (!state.routes?.length) return [];
  return state.routes.map((route, i) => {
    const n = hits?.[i] ?? 0;
    return n > 0
      ? `- \`${route.label}\`: matched ${n} request${n === 1 ? '' : 's'}`
      : `- ⚠️ \`${route.label}\`: matched **no** request; check the glob (e.g. \`**/api/cart*\`) and method`;
  });
}

/**
 * Whether a URL path names a login screen: a part of it is `login`, `sign-in`,
 * `auth`..., alone or with one more word (`user-login`, `signin-oidc`). Longer
 * parts are titles, e.g. an article on `biometric-only-authentication-at-work`.
 */
export function isLoginPath(pathname: string): boolean {
  return pathname.split('/').some((part) => {
    const words = part
      .toLowerCase()
      .replace(/\.[a-z]+$/, '')
      .replace(/(log|sign)[-_]in(?![a-z])/g, '$1in');
    if (/^(auth|sso|oauth2?|authorize|authenticate|authentication)$/.test(words)) return true;
    return /login|signin/.test(words) && words.split(/[-_.]/).length <= 2;
  });
}

/** A hint when an unauthenticated page landed on a login screen. */
export function loginHint(finalUrl: string | undefined, state: Pick<ResolvedPageState, 'storageState'>, httpStatus?: number): string | undefined {
  if (state.storageState || !finalUrl) return undefined;
  // A missing or broken page is not a login screen, whatever its address says.
  if (httpStatus !== undefined && httpStatus >= 400 && httpStatus !== 401 && httpStatus !== 403) return undefined;
  if (!isLoginPath(new URL(finalUrl).pathname)) return undefined;
  return 'This looks like a login page. Pass `storageState` (a Playwright session file such as playwright/.auth/user.json) to inspect the page as a signed-in user, or `actions` to log in first.';
}

/* ------------------------------------------------------------------ */
/* Browser child script                                                */
/* ------------------------------------------------------------------ */

export interface BrowserScriptConfig extends Omit<ResolvedPageState, never> {
  mode: 'inspect' | 'validate' | 'screenshot' | 'heal' | 'a11y' | 'perf' | 'login';
  projectRoot: string;
  /** Page to open; omitted when rendering a snapshot. */
  url?: string;
  /** Render this DOM snapshot file instead of navigating (all requests blocked). */
  snapshotHtmlPath?: string;
  /** CSS selector for inspect mode. */
  selector?: string;
  /** Parsed locator chain for validate / screenshot modes. */
  selectorChain?: LocatorCall[];
  /** mode screenshot: elements painted over (compare-visual-state mask). */
  maskChains?: LocatorCall[][];
  /** inspect: 'elements' (DOM inventory) or 'locators' (compact locator map). */
  view?: 'elements' | 'locators' | 'aria';
  /** heal: words from the broken locator, and its role when it had one. */
  healTokens?: string[];
  healRole?: string;
  waitFor?: string;
  waitUntil?: 'load' | 'domcontentloaded' | 'networkidle';
  includeHtml?: boolean;
  maxHtmlChars?: number;
  gotoTimeout?: number;
  waitTimeout?: number;
  actionTimeout?: number;
  /** Screenshot target path (mode: 'screenshot'). */
  screenshotPath?: string;
  /** inspect: also save a JPEG of the viewport here, under maxShotBytes. */
  viewportShotPath?: string;
  maxShotBytes?: number;
  /** inspect: when optional work (locator checks, the screenshot) must stop (epoch ms), so it never uses up the call. */
  deadline?: number;
  /** Capture the full scrollable page (mode: 'screenshot'). */
  fullPage?: boolean;
  /** a11y: path of axe.min.js, the axe tags to run, and nodes kept per rule. */
  axeSourcePath?: string;
  axeTags?: string[];
  maxNodes?: number;
  /** perf: CPU slowdown factor and network profile (CDP emulation). */
  cpuThrottle?: number;
  network?: NetworkProfile;
  /** perf: emulate a phone (isMobile, touch, device pixel ratio). */
  mobile?: boolean;
  /** perf: ms to keep observing after load so late shifts and LCP land. */
  settleMs?: number;
  /** login: how to tell the session works, and whether to only check it. */
  loginVerify?: { url?: string; visible?: LocatorCall[]; notUrl?: string };
  loginCheckOnly?: boolean;
  startedAt: number;
}

/** Network emulation in Chrome DevTools terms (throughput in bytes/s). */
export interface NetworkProfile {
  latencyMs: number;
  downloadBps: number;
  uploadBps: number;
}

export interface HydrationScan {
  framework: string;
  /** The HTML came from the server (or a static build) before scripts ran. */
  ssr: boolean;
  /** 'unknown': the framework gives no public sign of hydration. */
  state: 'hydrated' | 'pending' | 'unknown' | 'none';
  /** ms after navigation start when the first control was in the DOM. */
  firstControlMs: number | null;
  /** ms after navigation start when the framework had hydrated. */
  hydratedMs: number | null;
  /** Astro: islands still waiting to hydrate. */
  islands?: number;
}

/**
 * The hydration line for inspect-page: how long server HTML was clickable
 * before the framework attached handlers, and how a test should wait.
 */
export function describeHydration(h: HydrationScan | undefined): string[] {
  if (!h || !h.framework) return [];
  const gap = h.ssr && h.firstControlMs !== null && h.hydratedMs !== null ? Math.max(0, h.hydratedMs - h.firstControlMs) : undefined;
  const wait = hydrationWait(h.framework);
  if (h.state === 'pending') {
    return [
      `**Hydration:** ${h.framework}, server-rendered, **not hydrated** after ${h.firstControlMs !== null ? 'the controls appeared and ' : ''}5 s. Clicks on this page do nothing until it is; check the console for a script error.`,
      `> Wait in tests: ${wait}`,
    ];
  }
  if (h.state === 'unknown') {
    return [`**Hydration:** ${h.framework}${h.ssr ? ', server-rendered' : ''}; it gives no public sign of hydration, so the gap was not measured.`, `> Wait in tests: ${wait}`];
  }
  if (!h.ssr) return [`**Hydration:** ${h.framework}, rendered in the browser (no hydration gap).`];
  if (gap === undefined) return [`**Hydration:** ${h.framework}, server-rendered, hydrated.`];
  if (gap < 100) return [`**Hydration:** ${h.framework}, server-rendered, hydrated ${gap} ms after the controls appeared (no real gap).`];
  return [
    `**Hydration:** ⚡ ${h.framework}, server-rendered: controls were on screen **${gap} ms** before they were hydrated. A test that clicks in that window passes the step and nothing happens.`,
    `> Wait in tests: ${wait}`,
  ];
}

/** How a test waits until the framework has hydrated. */
export function hydrationWait(framework: string): string {
  if (framework === 'Astro') return "`await expect(page.locator('astro-island[ssr]')).toHaveCount(0)` after goto.";
  const effect =
    framework === 'Nuxt' || framework === 'Vue'
      ? '`onMounted(() => document.documentElement.dataset.hydrated = \'true\')` in the root component'
      : framework === 'SvelteKit'
        ? '`onMount(() => document.documentElement.dataset.hydrated = \'true\')` in the root layout'
        : framework === 'Angular'
          ? "`afterNextRender(() => document.documentElement.dataset.hydrated = 'true')` in the root component"
          : framework === 'Qwik'
            ? 'nothing: Qwik resumes on interaction instead of hydrating, so there is no gap to wait for'
            : '`useEffect(() => { document.documentElement.dataset.hydrated = \'true\' }, [])` in the root layout';
  if (framework === 'Qwik') return effect + '.';
  return `mark the app ready with ${effect}, then start each test with \`await expect(page.locator('html[data-hydrated]')).toBeAttached()\` (a fixture or beforeEach keeps it in one place).`;
}

export interface BrowserScriptData {
  title?: string;
  finalUrl?: string;
  screenshotPath?: string;
  elementCount: number;
  matchCount: number;
  elements: import('../types/index.js').ElementInfo[];
  html?: string;
  htmlTruncated?: boolean;
  viewport?: { width: number; height: number };
  parseError?: string;
  consoleMessages?: import('../types/index.js').ConsoleMessageInfo[];
  /** Page actions that completed before inspection. */
  actionsDone?: string[];
  /** inspect: whether the viewport screenshot was saved, or why not. */
  viewportShot?: { saved: boolean; note?: string };
  /** Dialogs nobody answered, and dialog steps nothing used. */
  stepWarnings?: string[];
  /** Indexes of upload steps that went through a file chooser, not a file input. */
  choosers?: number[];
  /** blockWrites: the write requests that were aborted (first 20) and how many in all. */
  blockedWrites?: { total: number; requests: Array<{ method: string; url: string }> };
  /** blockResources: how many requests were skipped. */
  blockedResources?: number;
  /** Every open tab, when an action opened more than one; `active` is the one inspected. */
  tabs?: BrowserTab[];
  durationMs?: number;
  /** mode 'a11y': axe-core violations; node.element indexes `elements`. */
  a11y?: AccessibilityScan;
  /** mode 'perf': lab Web Vitals and resource stats; element fields index `elements`. */
  perf?: PerformanceScan;
  /** inspect view 'aria': the YAML accessibility snapshot of the scope. */
  ariaSnapshot?: string;
  ariaTruncated?: boolean;
  /** Requests each network mock in `routes` handled, by index. */
  routeHits?: number[];
  /** mode 'inspect': the framework that rendered the page and when it hydrated. */
  hydration?: HydrationScan;
  /** HTTP status of the page's main document, when it was fetched over the network. */
  httpStatus?: number;
  /** mode 'login': the session check and what the session holds. */
  login?: LoginScan;
}

export interface BrowserTab {
  url: string;
  title: string;
  active: boolean;
}

/** One Markdown line counting the requests blockResources skipped. */
export function describeBlockedResources(count: number | undefined): string[] {
  return count ? [`**Skipped requests:** ${count} (blockResources)`] : [];
}

/** Markdown lines naming the write requests blockWrites aborted. */
export function describeBlockedWrites(blocked: BrowserScriptData['blockedWrites']): string[] {
  if (!blocked || blocked.total === 0) return [];
  const lines = [`**Write requests blocked (${blocked.total}):** answer one with a \`routes\` mock if the page needs its response.`];
  for (const req of blocked.requests) lines.push(`- \`${req.method} ${req.url.slice(0, 200)}\``);
  if (blocked.total > blocked.requests.length) lines.push(`- … and ${blocked.total - blocked.requests.length} more`);
  return lines;
}

/** Markdown lines listing the open tabs; empty when there is only one. */
export function describeTabs(tabs: BrowserTab[] | undefined): string[] {
  if (!tabs || tabs.length < 2) return [];
  const lines = [`**Open tabs (${tabs.length}):** add a \`switchTab\` step (value 'last', a number, or text in the URL or title) to inspect another one.`];
  tabs.forEach((tab, i) => {
    const title = tab.title ? ` "${tab.title.replace(/\s+/g, ' ')}"` : '';
    lines.push(`${i + 1}. ${tab.active ? '**(inspected)** ' : ''}${tab.url}${title}`);
  });
  return lines;
}

export interface LoginScan {
  /** null when no check was asked for. */
  verified: boolean | null;
  verifyNote?: string;
  /** The storageState to save; absent when checking only or the check failed. */
  state?: unknown;
  cookies: number;
  sessionCookies: number;
  origins: number;
  /** Earliest cookie expiry, in Unix seconds. */
  firstExpiry: number | null;
  expired: number;
}

export interface PerformanceResource {
  url: string;
  type: string;
  transferBytes: number;
  durationMs: number;
  renderBlocking: boolean;
}

export interface PerformanceScan {
  ttfbMs?: number;
  fcpMs?: number;
  lcpMs?: number;
  /** Index into `elements` of the LCP element, -1 when unknown. */
  lcpElement: number;
  lcpTag?: string;
  lcpUrl?: string;
  cls: number;
  /** Elements that moved most in the worst layout-shift window. */
  shiftElements: number[];
  tbtMs: number;
  longTasks: number;
  longestTaskMs: number;
  /** Slowest interaction during `actions` (lab INP), when there were any. */
  inpMs?: number;
  inpTarget?: string;
  domContentLoadedMs?: number;
  loadMs?: number;
  requests: number;
  transferBytes: number;
  byType: Array<{ type: string; requests: number; transferBytes: number }>;
  largest: PerformanceResource[];
  renderBlocking: PerformanceResource[];
  thirdPartyBytes: number;
  thirdPartyOrigins: number;
  domNodes: number;
  jsHeapBytes?: number;
}

export interface AccessibilityNode {
  target: string;
  html: string;
  summary: string;
  element: number;
}

export interface AccessibilityViolation {
  id: string;
  impact: 'critical' | 'serious' | 'moderate' | 'minor';
  help: string;
  helpUrl: string;
  tags: string[];
  nodeCount: number;
  nodes: AccessibilityNode[];
}

export interface AccessibilityScan {
  violations: AccessibilityViolation[];
  passes: number;
  incomplete: number;
  /** The rules axe could not decide, for a person to check. */
  manual?: AccessibilityViolation[];
  scopeMissing?: boolean;
}

/** Best verified locator for an element, as source text. */
export function bestLocator(element: import('../types/index.js').ElementInfo): string | undefined {
  const chain = element.locators?.[0];
  return chain ? formatLocator(chain) : undefined;
}

export interface BrowserScriptOutcome {
  ok: boolean;
  /** Page actions that completed before a failure. */
  actionsDone?: string[];
  data?: BrowserScriptData;
  kind?: ErrorKind;
  error?: string;
  hint?: string;
  stderrTail?: string;
}

/**
 * Write the probe script to a temp file and run it with the project's
 * Playwright, killing the whole tree on timeout or client disconnect.
 */
export async function runBrowserScript(
  config: BrowserScriptConfig,
  options: { timeoutMs?: number; signal?: AbortSignal; env?: Record<string, string> },
): Promise<BrowserScriptOutcome> {
  let serverless;
  try {
    serverless = await serverlessChromium();
  } catch (err) {
    return {
      ok: false,
      kind: 'BROWSER_CRASH',
      error: `Could not unpack the bundled Chromium: ${err instanceof Error ? err.message : String(err)}`,
      hint: 'Retry once; if it keeps failing, the function may be out of temp space or memory.',
    };
  }
  const scriptPath = tempFilePath('pw-mcp-probe', '.cjs');
  const configPath = tempFilePath('pw-mcp-probe', '.json');
  await writeFile(scriptPath, PROBE_SCRIPT, 'utf8');
  // The config travels in a file: actions and snapshot paths can outgrow
  // the Windows command-line limit.
  await writeFile(
    configPath,
    JSON.stringify({
      ...config,
      blockPrivate: blockPrivateUrls(),
      blockedRanges: BLOCKED_RANGES,
      // A pytest project has no Node Playwright of its own; the probe then
      // falls back to the playwright-core this server depends on.
      serverRoot: SERVER_ROOT,
      ...(serverless ? { serverlessChromium: { executablePath: serverless.executablePath, args: serverless.args } } : {}),
    }),
    'utf8',
  );

  try {
    const outcome = await runProcess(
      process.execPath,
      [scriptPath, configPath],
      {
        cwd: config.projectRoot,
        env: childEnv({ FORCE_COLOR: '0', ...serverless?.env, ...options.env }),
        timeoutMs: options.timeoutMs ?? 45_000,
        signal: options.signal,
      },
    );

    if (outcome.spawnError) {
      return {
        ok: false,
        kind: 'SPAWN_FAILED',
        error: outcome.spawnError.message,
        hint: 'Could not start a Node child process to inspect the page.',
      };
    }
    if (outcome.aborted) {
      return { ok: false, kind: 'CLIENT_DISCONNECT', error: 'Inspection aborted (client disconnected).' };
    }

    // Checked before the child's output: killing it closes the browser, and the
    // "browser has been closed" error it prints then is not a crash.
    if (outcome.timedOut) {
      const done = extractJsonFromText(outcome.stdout);
      let steps: string[] | undefined;
      try {
        steps = done ? (JSON.parse(done) as { actionsDone?: string[] }).actionsDone : undefined;
      } catch {
        /* no usable output */
      }
      return {
        ok: false,
        kind: 'TIMEOUT',
        error: `The whole call exceeded timeoutMs (${options.timeoutMs ?? 45_000}ms) and was stopped.`,
        hint: 'Raise timeoutMs. It covers launch, navigation and every action, so keep it above the sum of the waits (each action waits up to actionTimeoutMs, default 10000).',
        ...(steps?.length ? { actionsDone: steps } : {}),
        stderrTail: tailText(outcome.stderr),
      };
    }

    const json = extractJsonFromText(outcome.stdout);
    if (json !== null) {
      try {
        const parsed = JSON.parse(json) as
          | { ok: true; data: BrowserScriptData }
          | { ok: false; kind?: ErrorKind; error?: string; hint?: string; actionsDone?: string[] };
        if (parsed.ok) return { ok: true, data: parsed.data };
        return {
          ok: false,
          kind: parsed.kind ?? 'UNKNOWN',
          error: parsed.error ?? 'Inspection failed.',
          hint: parsed.hint,
          actionsDone: parsed.actionsDone,
          stderrTail: tailText(outcome.stderr),
        };
      } catch {
        /* fall through to generic handling */
      }
    }

    return {
      ok: false,
      kind: 'UNKNOWN',
      error: 'The inspection process produced no parseable output.',
      hint: 'Check that the page loads and that Playwright is installed correctly.',
      stderrTail: tailText(outcome.stderr),
    };
  } finally {
    await rm(scriptPath, { force: true }).catch(() => undefined);
    await rm(configPath, { force: true }).catch(() => undefined);
  }
}

function tailText(text: string, limit = 2_000): string {
  const trimmed = text.trim();
  return trimmed.length > limit ? trimmed.slice(-limit) : trimmed;
}

/** Accept only http(s) URLs for page-facing tools. */
export function assertHttpUrl(url: string): string {
  const trimmed = url.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PlaywrightMcpError(`"${url}" is not a valid URL`, 'INVALID_INPUT', {
      hint: 'Use a full URL, e.g. http://localhost:3000/login',
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new PlaywrightMcpError(`Unsupported URL scheme "${parsed.protocol}"`, 'INVALID_INPUT', {
      hint: 'Only http:// and https:// URLs are supported.',
    });
  }
  return parsed.toString();
}
