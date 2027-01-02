/**
 * File an issue on GitHub, Jira Cloud or Linear, and find the open one that
 * was filed for the same failure. Plain fetch, no SDKs. The destination and
 * the credentials come only from the server's environment, never from a tool
 * argument, so page or log text cannot redirect an issue or a token.
 *
 * GitHub: https://docs.github.com/en/rest/issues/issues
 * Jira:   https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/
 *         https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/
 * Linear: https://linear.app/developers/graphql
 */

import { PlaywrightMcpError } from '../types/index.js';
import { redact } from './issue-body.js';
import type { IssueDraft } from './issue-body.js';
import { assertUrlAllowed } from './url-policy.js';

export interface IssueRef {
  key: string;
  url: string;
}

export interface IssueTracker {
  /** Where issues go, for people: "GitHub acme/shop". */
  target: string;
  findOpen(fingerprint: string): Promise<IssueRef | undefined>;
  create(draft: IssueDraft): Promise<IssueRef>;
}

const LABEL = 'playwright-failure';
const REQUEST_TIMEOUT_MS = 30_000;
/** GitHub drops labels from people without push access, so also look through this many of the newest open issues. */
const GITHUB_PAGES = 3;

function setting(env: NodeJS.ProcessEnv, name: string, hint: string): string {
  const value = env[name]?.trim();
  if (!value) throw new PlaywrightMcpError(`${name} is not set`, 'INVALID_INPUT', { hint });
  return value;
}

function target(env: NodeJS.ProcessEnv, shape: RegExp, what: string): string {
  const hint = `Set PW_MCP_ISSUE_TARGET to ${what} where the MCP server starts.`;
  const value = setting(env, 'PW_MCP_ISSUE_TARGET', hint);
  if (!shape.test(value)) throw new PlaywrightMcpError('PW_MCP_ISSUE_TARGET does not have the expected form', 'INVALID_INPUT', { hint });
  return value;
}

/** What a tracker said went wrong, from the fields the three of them use. */
function reason(json: unknown): string {
  const body = (json ?? {}) as { message?: unknown; errorMessages?: unknown[]; errors?: unknown };
  const nested = Array.isArray(body.errors)
    ? body.errors.map((error) => (error as { message?: unknown } | null)?.message)
    : Object.entries((body.errors ?? {}) as Record<string, unknown>).map(([field, text]) => `${field}: ${String(text)}`);
  const text = [body.message, ...(Array.isArray(body.errorMessages) ? body.errorMessages : []), ...nested].filter((part) => typeof part === 'string' && part !== '').join('; ');
  return redact(text).replace(/\s+/g, ' ').slice(0, 300);
}

interface Service {
  name: string;
  headers: Record<string, string>;
  /** Shown on 401, 403 and 404. */
  permission: string;
  signal?: AbortSignal;
}

async function request<T>(service: Service, method: 'GET' | 'POST', url: string, body?: unknown): Promise<T> {
  await assertUrlAllowed(url);
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let response: Response;
  let json: unknown;
  try {
    response = await fetch(url, {
      method,
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...service.headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      // A redirect could take the token or the issue to another host.
      redirect: 'manual',
      signal: service.signal ? AbortSignal.any([service.signal, timeout]) : timeout,
    });
    json = await response.json().catch(() => undefined);
  } catch {
    service.signal?.throwIfAborted();
    // The original error can quote a header, so it is not passed on.
    throw new PlaywrightMcpError(`Could not reach ${service.name}`, 'INVALID_INPUT', {
      hint: method === 'POST' ? 'Check the network, then look on the tracker before trying again: the issue may have been created.' : 'Check the network, and that the token is one line without spaces.',
    });
  }
  if (response.status >= 300 && response.status < 400) {
    throw new PlaywrightMcpError(`${service.name} answered with a redirect, which was not followed`, 'INVALID_INPUT', { hint: 'The project may have moved: update the address or PW_MCP_ISSUE_TARGET where the MCP server starts.' });
  }
  if (!response.ok) {
    const why = reason(json);
    const denied = [401, 403, 404].includes(response.status);
    throw new PlaywrightMcpError(`${service.name} refused the request (${response.status})${why ? `: ${why}` : ''}`, 'INVALID_INPUT', {
      hint: denied ? service.permission : response.status === 410 ? 'Issues are turned off in this repository.' : 'Nothing was created.',
    });
  }
  return (json ?? {}) as T;
}

function unexpected(name: string): PlaywrightMcpError {
  return new PlaywrightMcpError(`${name} did not return the new issue`, 'INVALID_INPUT', { hint: 'Look on the tracker before trying again: it may have been created.' });
}

function github(env: NodeJS.ProcessEnv, signal?: AbortSignal): IssueTracker {
  const repo = target(env, /^[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/, 'the repository, e.g. acme/shop');
  const permission = 'GITHUB_TOKEN needs "Issues: write" on this repository (classic tokens: the `repo` scope, or `public_repo` for a public one).';
  const token = env.GH_TOKEN && !env.GITHUB_TOKEN ? env.GH_TOKEN.trim() : setting(env, 'GITHUB_TOKEN', `Set GITHUB_TOKEN where the MCP server starts. ${permission}`);
  const api = (env.PW_MCP_GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
  const service: Service = { name: 'GitHub', permission, signal, headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' } };
  interface Issue { number: number; html_url: string; body?: string | null; pull_request?: unknown }
  const issues = `${api}/repos/${repo}/issues`;
  const marker = (fingerprint: string) => `<!-- pwmcp:${fingerprint} -->`;
  return {
    target: `GitHub ${repo}`,
    async findOpen(fingerprint) {
      const search = async (query: string, pages: number): Promise<IssueRef | undefined> => {
        for (let page = 1; page <= pages; page += 1) {
          const list = await request<Issue[]>(service, 'GET', `${issues}?state=open&per_page=100${query}&page=${page}`);
          const hit = list.find((issue) => !issue.pull_request && issue.body?.includes(marker(fingerprint)));
          if (hit) return { key: `#${hit.number}`, url: hit.html_url };
          if (list.length < 100) break;
        }
        return undefined;
      };
      return (await search(`&labels=${LABEL}`, 10)) ?? (await search('', GITHUB_PAGES));
    },
    async create(draft) {
      const issue = await request<Partial<Issue>>(service, 'POST', issues, { title: draft.title, body: `${draft.body}\n\n${marker(draft.fingerprint)}`, labels: [LABEL] });
      if (!issue.html_url) throw unexpected('GitHub');
      return { key: `#${issue.number}`, url: issue.html_url };
    },
  };
}

type AdfNode = { type: string; attrs?: Record<string, unknown>; content: { type: 'text'; text: string }[] };

/** Atlassian Document Format for the Markdown that buildIssue writes: headings, paragraphs and fenced code. */
function toAdf(markdown: string): { type: 'doc'; version: 1; content: AdfNode[] } {
  const content: AdfNode[] = [];
  const text = (value: string): AdfNode['content'] => [{ type: 'text', text: value }];
  let code: string[] | undefined;
  for (const line of markdown.split('\n')) {
    if (line.startsWith('```')) {
      if (code) {
        const value = code.join('\n');
        // ADF has no empty text nodes.
        if (value !== '') content.push({ type: 'codeBlock', attrs: { language: 'text' }, content: text(value) });
        code = undefined;
      } else code = [];
    } else if (code) code.push(line);
    else if (line.startsWith('### ')) content.push({ type: 'heading', attrs: { level: 3 }, content: text(line.slice(4)) });
    else if (line.trim() !== '') content.push({ type: 'paragraph', content: text(line) });
  }
  return { type: 'doc', version: 1, content };
}

function jira(env: NodeJS.ProcessEnv, signal?: AbortSignal): IssueTracker {
  const project = target(env, /^[A-Za-z][A-Za-z0-9_]{0,49}$/, 'the Jira project key, e.g. SHOP');
  const hint = 'Set JIRA_BASE_URL (https://your-site.atlassian.net), JIRA_EMAIL and JIRA_API_TOKEN where the MCP server starts.';
  let base: URL | undefined;
  try {
    base = new URL(setting(env, 'JIRA_BASE_URL', hint));
  } catch (error) {
    if (error instanceof PlaywrightMcpError) throw error;
  }
  const loopback = base?.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname);
  if (!base || (base.protocol !== 'https:' && !loopback)) throw new PlaywrightMcpError('JIRA_BASE_URL must be an https address', 'INVALID_INPUT', { hint });
  const site = `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
  const login = `${setting(env, 'JIRA_EMAIL', hint)}:${setting(env, 'JIRA_API_TOKEN', hint)}`;
  const service: Service = {
    name: 'Jira',
    permission: `The account in JIRA_EMAIL needs the "Browse projects" and "Create issues" permissions in ${project}, and JIRA_API_TOKEN must be valid.`,
    signal,
    headers: { authorization: `Basic ${Buffer.from(login).toString('base64')}` },
  };
  const label = (fingerprint: string) => `pwmcp-${fingerprint}`;
  const ref = (key: string): IssueRef => ({ key, url: `${site}/browse/${encodeURIComponent(key)}` });
  return {
    target: `Jira ${project}`,
    async findOpen(fingerprint) {
      const jql = `project = "${project}" AND labels = "${label(fingerprint)}" AND statusCategory != Done ORDER BY created DESC`;
      const found = await request<{ issues?: { key: string }[] }>(service, 'POST', `${site}/rest/api/3/search/jql`, { jql, maxResults: 1, fields: ['summary'] });
      const key = found.issues?.[0]?.key;
      return key ? ref(key) : undefined;
    },
    async create(draft) {
      const fields = {
        project: { key: project },
        issuetype: { name: env.PW_MCP_ISSUE_TYPE?.trim() || 'Bug' },
        summary: draft.title,
        description: toAdf(draft.body),
        labels: [LABEL, label(draft.fingerprint)],
      };
      const issue = await request<{ key?: string }>(service, 'POST', `${site}/rest/api/3/issue`, { fields });
      if (!issue.key) throw unexpected('Jira');
      return ref(issue.key);
    },
  };
}

function linear(env: NodeJS.ProcessEnv, signal?: AbortSignal): IssueTracker {
  const team = target(env, /^[A-Za-z0-9]{1,20}$/, 'the Linear team key, e.g. ENG');
  const permission = 'LINEAR_API_KEY must be a valid personal API key whose owner can create issues in this team.';
  const key = setting(env, 'LINEAR_API_KEY', `Set LINEAR_API_KEY where the MCP server starts. ${permission}`);
  const api = env.PW_MCP_LINEAR_API || 'https://api.linear.app/graphql';
  const service: Service = { name: 'Linear', permission, signal, headers: { authorization: key } };
  interface Issue { identifier: string; url: string }
  const graphql = async <T>(query: string, variables: Record<string, unknown>): Promise<T> => {
    const answer = await request<{ data?: T; errors?: unknown[] }>(service, 'POST', api, { query, variables });
    // GraphQL errors arrive with HTTP 200.
    if (answer.errors?.length || !answer.data) {
      throw new PlaywrightMcpError(`Linear refused the request${reason(answer) ? `: ${reason(answer)}` : ''}`, 'INVALID_INPUT', { hint: permission });
    }
    return answer.data;
  };
  const marker = (fingerprint: string) => `pwmcp:${fingerprint}`;
  return {
    target: `Linear team ${team}`,
    async findOpen(fingerprint) {
      const data = await graphql<{ issues?: { nodes?: Issue[] } }>(
        'query($team: String!, $marker: String!) { issues(first: 1, filter: { team: { key: { eq: $team } }, description: { contains: $marker }, state: { type: { nin: ["completed", "canceled", "duplicate"] } } }) { nodes { identifier url } } }',
        { team, marker: marker(fingerprint) },
      );
      const hit = data.issues?.nodes?.[0];
      return hit ? { key: hit.identifier, url: hit.url } : undefined;
    },
    async create(draft) {
      const teams = await graphql<{ teams?: { nodes?: { id: string }[] } }>('query($team: String!) { teams(first: 1, filter: { key: { eq: $team } }) { nodes { id } } }', { team });
      const teamId = teams.teams?.nodes?.[0]?.id;
      if (!teamId) throw new PlaywrightMcpError(`No Linear team has the key ${team}`, 'INVALID_INPUT', { hint: 'Set PW_MCP_ISSUE_TARGET to the prefix of its issue numbers, e.g. ENG for ENG-123.' });
      const data = await graphql<{ issueCreate?: { success?: boolean; issue?: Issue } }>(
        'mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { identifier url } } }',
        // Linear's editor drops HTML comments, so the marker is visible here.
        { input: { teamId, title: draft.title, description: `${draft.body}\n\n${marker(draft.fingerprint)}` } },
      );
      const issue = data.issueCreate?.issue;
      if (!data.issueCreate?.success || !issue) throw unexpected('Linear');
      return { key: issue.identifier, url: issue.url };
    },
  };
}

/** The tracker the server was configured with. Throws, naming what to set, when there is none. */
export function trackerFromEnv(env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): IssueTracker {
  const kind = env.PW_MCP_ISSUE_TRACKER?.trim().toLowerCase();
  if (kind === 'github') return github(env, signal);
  if (kind === 'jira') return jira(env, signal);
  if (kind === 'linear') return linear(env, signal);
  throw new PlaywrightMcpError(kind ? 'PW_MCP_ISSUE_TRACKER is not one of github, jira or linear' : 'No issue tracker is set up', 'INVALID_INPUT', {
    hint: 'Where the MCP server starts, set PW_MCP_ISSUE_TRACKER (github, jira or linear), PW_MCP_ISSUE_TARGET (acme/shop, a Jira project key or a Linear team key) and the credentials: GITHUB_TOKEN; JIRA_BASE_URL, JIRA_EMAIL and JIRA_API_TOKEN; or LINEAR_API_KEY.',
  });
}
