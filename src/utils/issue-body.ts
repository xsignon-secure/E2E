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
import { failureSignature, testKey } from './run-history.js';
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
/** Of a text shown on one line, which is at most 400 characters. */
const MAX_INLINE = 4_000;
const HIDDEN = '[redacted]';

// Bounded quantifiers: this runs on text from any page, so it must stay linear.
const SECRET_HEADER = 'authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|private-token|job-token|circle-token|x-csrf-token|x-xsrf-token|x-auth-token';
const SECRET_FIELD = '[\\w-]{0,60}(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|signature|session[_-]?id|otp)|pwd|sid|session|sig';
const NAME = `\\b(${SECRET_HEADER}|${SECRET_FIELD}|value)`;
const OPEN = '(\\\\{0,3}["\'`])';
/** `name: "secret"` in code, JSON, escaped JSON and HTML. An unclosed value runs to the end of its line. */
const QUOTED_SECRET = new RegExp(`${NAME}(\\\\{0,3}["'\`]?\\s{0,20}[:=]\\s{0,20})${OPEN}(?:(?!\\3)(?:\\\\.|[^\\n]))*(?:\\3|$|(?=\\n))`, 'gim');
/** `"set-cookie": ["…", "…"]` */
const LIST_SECRET = new RegExp(`${NAME}(\\\\{0,3}["'\`]?\\s{0,20}[:=]\\s{0,20})\\[[^\\]]*(?:\\]|$)`, 'gi');
const HEADER_LINE = new RegExp(`\\b(${SECRET_HEADER})(\\s{0,20}[:=]\\s{0,20})(?!["'\`\\\\[])[^\\n]+`, 'gi');
const PLAIN_SECRET = new RegExp(`(?<![\\w-])(${SECRET_FIELD})(\\\\{0,3}["'\`]?\\s{0,20}[:=]\\s{0,20})(?!["'\`\\\\[{])[^\\s&,;"'\`}\\]]+`, 'gi');
/** What a test typed: `fill("…")` in a call log or `page.fill('#p', '…')` in code. */
const TYPED = /\b(fill|type|pressSequentially|insertText)\(([^\n]*)/g;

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
  /\bya29\.[\w-]{10,}/g,
  /(?<=hooks\.slack\.com\/services\/)[\w/-]+/g,
  // Card numbers.
  /(?<![\d.-])\d(?:[ -]?\d){14,18}(?![\d.])/g,
  /(?<![\w-])eyJ[\w-]{5,}\.[\w-]+\.[\w-]*/g,
  // Anything long that mixes cases and digits is more likely a key than prose.
  /(?<![\w/-])(?=[\w-]*[a-z])(?=[\w-]*[A-Z])(?=[\w-]*\d)[\w-]{40,}/g,
];

/** Values the server itself holds under a secret-looking name. */
function envSecrets(env: NodeJS.ProcessEnv): string[] {
  const values = Object.entries(env)
    .filter(([name, value]) => /PASS(?!THROUGH)|PWD|SECRET|TOKEN|KEY|CREDENTIAL/i.test(name) && !/^(?:OLD)?PWD$/i.test(name) && (value ?? '').length >= 6)
    .flatMap(([, value]) => [value!, encodeURIComponent(value!), JSON.stringify(value).slice(1, -1)]);
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

/** The text of fields in an accessibility snapshot: `- textbox "Password": …`, or a `- text:` line below it. */
function hideFieldValues(text: string): string {
  let inside = -1;
  return text
    .split('\n')
    .map((line) => {
      const field = /^(\W{0,80}?- (?:textbox|searchbox|combobox|spinbutton)(?: "(?:\\.|[^"\\])*")?(?: \[[^\]]*\])*:)(.*)$/.exec(line);
      const indent = line.search(/- \S/);
      if (field) {
        inside = field[2].trim() === '' ? indent : -1;
        return field[2].trim() === '' ? line : `${field[1]} ${HIDDEN}`;
      }
      if (inside >= 0 && indent > inside) return line.replace(/(- text:).*/, `$1 ${HIDDEN}`);
      inside = -1;
      return line;
    })
    .join('\n');
}

/** Remove secrets, addresses and personal paths, and keep `@name` from notifying anyone. */
export function redact(text: string, env: NodeJS.ProcessEnv = process.env): string {
  // eslint-disable-next-line no-control-regex
  let out = text.slice(0, MAX_INPUT).replace(/\u001b\[[\d;]*m/g, '');
  out = out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, HIDDEN);
  for (const secret of envSecrets(env)) out = out.split(secret).join(HIDDEN);
  out = out.replace(/(?<![\w+.-])([a-z][\w+.-]{0,20}:\/\/)(?:[^\s/?#"'`<>]*@)?([^\s?#"'`<>]*)(\?[^\s#"'`<>]*)?(#[^\s"'`<>]*)?/gi, (_all, scheme: string, rest: string, query?: string, hash?: string) =>
    `${scheme}${rest.replace(/\/(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{20,}(?=\/|$)/gi, `/${HIDDEN}`)}${query ? '?…' : ''}${hash ? (hash.includes('=') ? '#…' : hash) : ''}`);
  // A link that is its own key: /reset/<token>, /invite/<token>.
  out = out.replace(/\/(reset(?:-password)?|invite|invitation|verify|confirm|magic|activate|unsubscribe|token|otp)\/(?=[\w.~-]*\d)[\w.~-]{6,}/gi, `/$1/${HIDDEN}`);
  out = out.replace(/(^|[\s"'`(])(\/[^\s?"'`(]{0,500})\?(?=[^\s"'`]{0,200}=)[^\s"'`]*/gm, '$1$2?…');
  out = hideFieldValues(out);
  out = out.replace(TYPED, (_all, call: string, rest: string) => `${call}(${rest.replace(/(["'`])(?:(?!\1)(?:\\.|.))*(?:\1|$)/g, `"${HIDDEN}"`)}`);
  out = out.replace(LIST_SECRET, `$1$2${HIDDEN}`);
  out = out.replace(QUOTED_SECRET, (_all, name: string, sep: string, q: string) => `${name}${sep}${q}${HIDDEN}${q}`);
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
  const flat = redact(text.slice(0, MAX_INLINE)).replace(/\s+/g, ' ').replace(/`/g, "'").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const FRAME_LINE = /^\s*(?:>\s*)?\d+ \|.*$|^\s*\|\s*\^.*$|^\s+at .*$/;
/** An assertion on what a field holds, or on something named like a secret. */
const PRIVATE_VALUE = /toHaveValues?\b|inputValue|toMatchAriaSnapshot|toHaveAttribute\(\s*["'`]value|type="password"|pass(?:word|wd|phrase|code)|secret|token|api.?key|\botp\b|one.?time|\bcv[vc]\b|card.?number/i;
const LEFT_OUT = 'The compared values are left out: they come from a form field or look private.';

/** The message without its source excerpt (nearby lines can hold literals), and without values that are private. */
function splitMessage(failure: TestFailure): { message: string; hidden: boolean } {
  const lines = (failure.message || failure.failureKind).slice(0, MAX_INPUT).split('\n');
  const message = lines.filter((line) => !FRAME_LINE.test(line)).join('\n').trim();
  if (!/\bexpect\(/.test(message)) return { message, hidden: false };
  const failing = `${failure.codeframe ?? ''}\n${lines.join('\n')}`.split('\n').filter((line) => /^\s*>\s*\d+ \|/.test(line)).join('\n');
  if (!PRIVATE_VALUE.test(`${message}\n${failing}`)) return { message, hidden: false };
  const kept = message.split('\n');
  const end = kept.findIndex((line, i) => i > 0 && /^\s*(?:[-+] |Expected|Received|Call log)/.test(line));
  return { message: `${(end < 0 ? kept.slice(0, 1) : kept.slice(0, end)).join('\n').trim()}\n\n${LEFT_OUT}`, hidden: true };
}

export function fingerprintOf(failure: TestFailure): string {
  return createHash('sha256').update(`${testKey(failure)}\n${failureSignature(failure.message)}`).digest('hex').slice(0, 12);
}

/** The run's page, as the CI API gave it, without a login or any query but Azure's build id. */
function buildLink(text: string | undefined): string | undefined {
  if (!text || !URL.canParse(text)) return undefined;
  const url = new URL(text);
  if (!/^https?:$/.test(url.protocol)) return undefined;
  const id = url.searchParams.get('buildId');
  const link = `${url.origin}${url.pathname}${id && /^\d+$/.test(id) ? `?buildId=${id}` : ''}`;
  return link.length <= 400 && !/[\s<>()[\]]/.test(link) ? link : undefined;
}

export function buildIssue(failure: TestFailure, context: IssueContext): IssueDraft {
  const { message, hidden } = splitMessage(failure);
  const firstLine = message.split('\n').find((line) => line.trim() !== '') ?? failure.failureKind;
  const title = inline(`E2E: ${inline(failure.title, 110)}: ${inline(firstLine, 100)}`, MAX_TITLE);

  // Capped per section, so the sections after a huge one are never lost.
  // Text from the test or the page stays in code blocks: a tracker would render its markdown, HTML and #123 references.
  const name = `${inline(failure.title, 300)}${failure.project ? ` [${inline(failure.project, 60)}]` : ''}`;
  const parts: string[] = ['### What failed', codeFence(name, 'text'), block(message, 30, 4_000)];
  if (context.note?.trim()) parts.push('### Note', block(context.note, 30, 2_000));
  if (!hidden && (failure.expected !== undefined || failure.actual !== undefined)) {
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
  const build = buildLink(context.buildUrl);
  const link = build ? [`Build: ${build}`] : [];
  parts.push('### Where', codeFence(where.join('\n'), 'text'), ...link, 'Reported with playwright-e2e-mcp.');

  const body = parts.join('\n\n');
  // The caps above add up to less than this; kept as a guard.
  return { title, body: body.slice(0, MAX_BODY), fingerprint: fingerprintOf(failure) };
}
