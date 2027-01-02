/**
 * Turn a test failure into an issue that is safe to send to a tracker: a
 * stable fingerprint to find it again, the evidence a developer needs, and
 * nothing secret. Everything that came from the page, the test or the
 * network passes through `redact`. The DOM snapshot, the stack and the test's
 * own output are left out, since they can hold personal data. Pure.
 */

import { createHash } from 'node:crypto';
import os from 'node:os';
import type { TestFailure } from '../types/index.js';
import { clipLines, codeFence } from '../tools/shared.js';
import { errorSignature, testKey } from './run-history.js';
import type { TraceFailedRequest } from './trace-reader.js';

export interface IssueContext {
  commit?: string;
  branch?: string;
  buildUrl?: string;
  /** From the trace. */
  failedRequests?: TraceFailedRequest[];
  consoleErrors?: string[];
  /** What the caller wants to add. */
  note?: string;
}

export interface IssueDraft {
  title: string;
  /** Markdown: `### ` headings, one-line paragraphs and fenced code only. */
  body: string;
  /** The same for every report of this failure: 12 hex characters. */
  fingerprint: string;
}

const MAX_BODY = 20_000;
const MAX_TITLE = 200;
/** Read at most this much of any one text; what is shown is far shorter. */
const MAX_INPUT = 50_000;
const HIDDEN = '[redacted]';

// Bounded quantifiers: this runs on text from any page, so it must stay linear.
const SECRET_HEADER = 'authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|private-token|job-token|circle-token|x-csrf-token|x-xsrf-token|x-auth-token';
const SECRET_FIELD = '[\\w-]{0,60}(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|signature|session[_-]?id|otp)|pwd|sid|session|sig';
const QUOTED_SECRET = new RegExp(`(["']?)\\b(${SECRET_HEADER}|${SECRET_FIELD})\\1(\\s*[:=]\\s*)(["'])(?:\\\\.|(?!\\4)[^\\\\\\n])*\\4`, 'gi');
const HEADER_LINE = new RegExp(`\\b(${SECRET_HEADER})(\\s*[:=]\\s*)(?!["'[])[^\\n]+`, 'gi');
const PLAIN_SECRET = new RegExp(`(?<![\\w-])(${SECRET_FIELD})(\\s*[:=]\\s*)(?!["'[])[^\\s&,;"'\`]+`, 'gi');

const TOKEN_SHAPES: RegExp[] = [
  /\b(?:Bearer|Basic)\s+[\w.~+/-]{8,}=*/gi,
  /\bgh[pousr]_\w{20,}/g,
  /\bgithub_pat_\w{20,}/g,
  /\bglpat-[\w-]{16,}/g,
  /\bxox[abeprs]-[\w-]{8,}/g,
  /\bsk-[\w-]{20,}/g,
  /\b[rsp]k_(?:live|test)_\w{10,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[\w-]{30,}/g,
  /\blin_(?:api|oauth)_\w{16,}/g,
  /\bATATT3[\w=-]{16,}/g,
  /\bnpm_\w{30,}/g,
  /\beyJ[\w-]{5,}\.[\w-]+\.[\w-]*/g,
  // Anything long that mixes cases and digits is more likely a key than prose.
  /(?<![\w/-])(?=[\w-]*[a-z])(?=[\w-]*[A-Z])(?=[\w-]*\d)[\w-]{40,}/g,
];

/** Values the server itself holds under a secret-looking name. */
function envSecrets(env: NodeJS.ProcessEnv): string[] {
  const values = Object.entries(env)
    .filter(([name, value]) => /PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|KEY|CREDENTIAL/i.test(name) && (value ?? '').length >= 6)
    .flatMap(([, value]) => [value!, encodeURIComponent(value!), JSON.stringify(value).slice(1, -1)]);
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

/** Remove secrets, addresses and personal paths, and keep `@name` from notifying anyone. */
export function redact(text: string, env: NodeJS.ProcessEnv = process.env): string {
  // eslint-disable-next-line no-control-regex
  let out = text.slice(0, MAX_INPUT).replace(/\u001b\[[\d;]*m/g, '');
  out = out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, HIDDEN);
  for (const secret of envSecrets(env)) out = out.split(secret).join(HIDDEN);
  out = out.replace(/\b((?:https?|wss?):\/\/)(?:[^\s/@"'`<>]*@)?([^\s?#"'`<>]*)(\?[^\s#"'`<>]*)?(#[^\s"'`<>]*)?/gi, (_all, scheme: string, rest: string, query?: string, hash?: string) =>
    `${scheme}${rest}${query ? '?…' : ''}${hash ? (hash.includes('=') ? '#…' : hash) : ''}`);
  out = out.replace(/(^|[\s"'`(])(\/[^\s?"'`]*)\?[^\s"'`]*=[^\s"'`]*/gm, '$1$2?…');
  out = out.replace(QUOTED_SECRET, (_all, q: string, name: string, sep: string, v: string) => `${q}${name}${q}${sep}${v}${HIDDEN}${v}`);
  out = out.replace(HEADER_LINE, `$1$2${HIDDEN}`);
  out = out.replace(PLAIN_SECRET, `$1$2${HIDDEN}`);
  for (const shape of TOKEN_SHAPES) out = out.replace(shape, HIDDEN);
  out = out.replace(/(?<![\w.+-])[\w.+-]{1,64}@[\w-]+(?:\.[\w-]+)+/g, '[email]');
  const home = os.homedir();
  if (home.length > 1) for (const form of new Set([home, home.replace(/\\/g, '/')])) out = out.split(form).join('~');
  return out.replace(/@(?=\w)/g, '@\u200b');
}

function block(text: string, lines: number, chars: number): string {
  return codeFence(clipLines(redact(text), lines, chars), 'text');
}

/** One line of inline text: no newlines, and no backtick that could open code. */
function inline(text: string, max: number): string {
  const flat = redact(text).replace(/\s+/g, ' ').replace(/`/g, "'").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function fingerprintOf(failure: TestFailure): string {
  return createHash('sha256').update(`${testKey(failure)}\n${errorSignature(failure.message)}`).digest('hex').slice(0, 12);
}

export function buildIssue(failure: TestFailure, context: IssueContext): IssueDraft {
  const firstLine = (failure.message ?? '').split('\n').find((line) => line.trim() !== '') ?? failure.failureKind;
  const title = inline(`E2E: ${inline(failure.title, 110)}: ${inline(firstLine, 100)}`, MAX_TITLE);

  // Capped per section, so the sections after a huge one are never lost.
  // Text from the test or the page stays in code blocks: a tracker would render its markdown, HTML and #123 references.
  const name = `${inline(failure.title, 300)}${failure.project ? ` [${inline(failure.project, 60)}]` : ''}`;
  const parts: string[] = ['### What failed', codeFence(name, 'text'), block(failure.message || failure.failureKind, 30, 4_000)];
  if (context.note?.trim()) parts.push('### Note', block(context.note, 30, 2_000));
  if (failure.expected !== undefined || failure.actual !== undefined) {
    parts.push('### Expected and actual');
    if (failure.expected !== undefined) parts.push('Expected:', block(failure.expected, 20, 1_500));
    if (failure.actual !== undefined) parts.push('Actual:', block(failure.actual, 20, 1_500));
  }
  const requests = context.failedRequests ?? [];
  if (requests.length > 0) {
    const shown = requests.slice(0, 15).map((r) => `${inline(r.method, 10)} ${inline(r.url, 200)} → ${r.status !== undefined ? `${r.status} ${inline(r.statusText ?? '', 40)}`.trim() : `no response (${inline(r.errorText ?? 'request failed', 80)})`}`);
    parts.push('### Failed requests', codeFence([...shown, ...(requests.length > 15 ? [`… and ${requests.length - 15} more`] : [])].join('\n'), 'text'));
  }
  const errors = context.consoleErrors ?? [];
  if (errors.length > 0) {
    parts.push('### Console errors', codeFence([...errors.slice(0, 10).map((e) => inline(e, 250)), ...(errors.length > 10 ? [`… and ${errors.length - 10} more`] : [])].join('\n'), 'text'));
  }
  const where = [
    `Test: ${inline(failure.file, 300)}${failure.line ? `:${failure.line}` : ''}`,
    context.commit ? `Commit: ${/^[0-9a-f]{7,64}$/i.test(context.commit) ? context.commit : inline(context.commit, 64)}` : undefined,
    context.branch ? `Branch: ${inline(context.branch, 200)}` : undefined,
  ].filter((line): line is string => line !== undefined);
  const build = context.buildUrl ? inline(context.buildUrl, 400) : '';
  const link = /^https?:\/\/[^\s<>()[\]]+$/.test(build) ? [`Build: ${build}`] : [];
  parts.push('### Where', codeFence(where.join('\n'), 'text'), ...link, 'Reported with playwright-e2e-mcp.');

  const body = parts.join('\n\n');
  // The caps above add up to less than this; kept as a guard.
  return { title, body: body.slice(0, MAX_BODY), fingerprint: fingerprintOf(failure) };
}
