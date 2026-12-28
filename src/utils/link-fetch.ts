/**
 * Request one address for check-links: follows redirects itself, applies the
 * private-address guard to every hop, and reads the body only when asked.
 *
 * node:http is used instead of fetch because its `lookup` option lets the
 * guard check the very address the socket connects to, so DNS cannot change
 * between the check and the connection.
 */

import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { Readable } from 'node:stream';
import { blockPrivateUrls, isBlockedAddress } from './url-policy.js';

const MAX_REDIRECTS = 10;
export const MAX_PAGE_BYTES = 3 * 1024 * 1024;
const USER_AGENT = 'Mozilla/5.0 (compatible; playwright-e2e-mcp link checker; +https://github.com/xsignon-secure/E2E)';

export type LinkState = 'ok' | 'broken' | 'unchecked';

export interface FetchedLink {
  state: LinkState;
  /** Why it is broken or could not be checked. */
  reason?: string;
  httpStatus?: number;
  finalUrl: string;
  /** The final address answered with an HTML page, not a file. */
  isPage?: boolean;
  /** Set when a body was asked for and the address is an HTML page. */
  html?: string;
  /** The page was longer than MAX_PAGE_BYTES, so `html` is only its start. */
  truncated?: boolean;
  /** Worth one more try: the failure is often momentary. */
  retry?: boolean;
}

class BlockedAddressError extends Error {
  readonly code = 'BLOCKED_ADDRESS';
}

const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, result) => {
    const addresses = result as LookupAddress[];
    if (err) return callback(err, '', 0);
    if (addresses.length === 0 || addresses.some((entry) => isBlockedAddress(entry.address))) {
      return callback(new BlockedAddressError(hostname), '', 0);
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

interface RawResponse {
  status: number;
  location?: string;
  contentType: string;
  html?: string;
  truncated?: boolean;
}

function readBody(res: http.IncomingMessage): Promise<{ html: string; truncated: boolean }> {
  const encoding = (res.headers['content-encoding'] ?? '').toLowerCase();
  const decoder = encoding === 'gzip' ? createGunzip() : encoding === 'br' ? createBrotliDecompress() : encoding === 'deflate' ? createInflate() : undefined;
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const stream: Readable = decoder ? res.pipe(decoder) : res;
    const finish = (truncated: boolean) => {
      resolve({ html: Buffer.concat(chunks).toString('utf8'), truncated });
      if (truncated) {
        res.destroy();
        decoder?.destroy();
      }
    };
    stream.on('data', (chunk: Buffer) => {
      if (size >= MAX_PAGE_BYTES) return;
      chunks.push(chunk);
      size += chunk.length;
      if (size >= MAX_PAGE_BYTES) finish(true);
    });
    stream.on('end', () => finish(false));
    stream.on('error', reject);
    res.on('error', reject);
    res.on('aborted', () => reject(Object.assign(new Error('connection closed'), { code: 'ECONNRESET' })));
  });
}

function requestOnce(url: URL, method: 'GET' | 'HEAD', wantBody: boolean, signal: AbortSignal): Promise<RawResponse> {
  const guarded = blockPrivateUrls();
  if (guarded && isBlockedAddress(url.hostname)) return Promise.reject(new BlockedAddressError(url.hostname));
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).request(
      url,
      {
        method,
        signal,
        headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'accept-encoding': 'gzip, br' },
        // A guarded request must not reuse a socket opened without the guard.
        ...(guarded ? { lookup: guardedLookup, agent: false } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const contentType = res.headers['content-type'] ?? '';
        const base = { status, location: res.headers.location, contentType };
        if (wantBody && status >= 200 && status < 300 && /html/i.test(contentType)) {
          readBody(res).then((body) => resolve({ ...base, ...body }), reject);
          return;
        }
        // Only the headers matter; do not download the rest.
        res.on('error', () => undefined);
        resolve(base);
        res.destroy();
      },
    );
    request.on('error', reject);
    request.end();
  });
}

const BROKEN_CODES: Readonly<Record<string, string>> = {
  ENOTFOUND: 'no such website',
  ECONNREFUSED: 'the server refuses connections',
  CERT_HAS_EXPIRED: 'the security certificate has expired',
  ERR_TLS_CERT_ALTNAME_INVALID: 'the security certificate is for another website',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'the security certificate is self-signed',
};

function describeError(err: unknown, finalUrl: string): FetchedLink {
  const code = (err as { code?: unknown })?.code;
  // Several addresses tried and all failed: the parts carry the real codes.
  const inner = err instanceof AggregateError ? (err.errors[0] as { code?: unknown } | undefined)?.code : undefined;
  const key = String(code ?? inner ?? '');
  if (key === 'BLOCKED_ADDRESS') return { state: 'unchecked', reason: 'private or reserved address, which this server does not open', finalUrl };
  if ((err as Error)?.name === 'AbortError' || (err as Error)?.name === 'TimeoutError' || key === 'ABORT_ERR') {
    return { state: 'unchecked', reason: 'no answer in time', finalUrl, retry: true };
  }
  if (BROKEN_CODES[key]) return { state: 'broken', reason: BROKEN_CODES[key], finalUrl, retry: key === 'ECONNREFUSED' };
  return { state: 'unchecked', reason: `connection failed${key ? ` (${key})` : ''}`, finalUrl, retry: true };
}

/** What an HTTP status says about a link. Refusals are not proof that a page is gone. */
export function judgeStatus(status: number): Pick<FetchedLink, 'state' | 'reason' | 'retry'> {
  if (status >= 200 && status < 400) return { state: 'ok' };
  if (status === 401 || status === 407) return { state: 'unchecked', reason: `needs a login (HTTP ${status})` };
  if (status === 404 || status === 410) return { state: 'broken', reason: `page not found (HTTP ${status})` };
  if (status === 429) return { state: 'unchecked', reason: 'too many requests (HTTP 429)' };
  if (status === 403 || status === 405 || status === 451 || status === 999) return { state: 'unchecked', reason: `the site refuses automated checks (HTTP ${status})` };
  if (status >= 500 && status < 600) return { state: 'broken', reason: `server error (HTTP ${status})`, retry: true };
  if (status >= 400 && status < 500) return { state: 'broken', reason: `HTTP ${status}` };
  return { state: 'unchecked', reason: `unexpected answer (HTTP ${status})` };
}

async function follow(start: string, method: 'GET' | 'HEAD', wantBody: boolean, signal: AbortSignal): Promise<FetchedLink> {
  let url = new URL(start);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await requestOnce(url, method, wantBody, signal);
      if (res.status >= 300 && res.status < 400 && res.status !== 304 && res.location) {
        let next: URL;
        try {
          next = new URL(res.location, url);
        } catch {
          return { state: 'broken', reason: 'redirects to an invalid address', httpStatus: res.status, finalUrl: url.href };
        }
        if (next.protocol !== 'http:' && next.protocol !== 'https:') {
          return { state: 'unchecked', reason: `opens an app (${next.protocol})`, httpStatus: res.status, finalUrl: url.href };
        }
        next.username = '';
        next.password = '';
        url = next;
        continue;
      }
      return { ...judgeStatus(res.status), httpStatus: res.status, finalUrl: url.href, isPage: /html/i.test(res.contentType), html: res.html, truncated: res.truncated };
    }
    return { state: 'broken', reason: `more than ${MAX_REDIRECTS} redirects`, finalUrl: url.href };
  } catch (err) {
    return describeError(err, url.href);
  }
}

/**
 * Check one address. Without `wantBody` it asks for the headers only (HEAD),
 * then confirms anything but a success with a GET, since many servers answer
 * HEAD wrongly.
 */
export async function fetchLink(url: string, options: { wantBody: boolean; timeoutMs: number; signal: AbortSignal }): Promise<FetchedLink> {
  const attempt = (method: 'GET' | 'HEAD') =>
    follow(url, method, options.wantBody, AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]));
  if (!options.wantBody) {
    const head = await attempt('HEAD');
    if (head.state === 'ok' || options.signal.aborted) return head;
  }
  const first = await attempt('GET');
  return first.retry && !options.signal.aborted ? attempt('GET') : first;
}
