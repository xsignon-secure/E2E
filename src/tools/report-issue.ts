/**
 * Tool 23 — report-issue: file one failure of the last run as an issue on
 * the tracker the server is configured for. Like rerun-ci it only previews
 * until `confirm: true`, and it never files the same open failure twice.
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { PlaywrightMcpError } from '../types/index.js';
import type { GitInfo, ToolContext, ToolResponse } from '../types/index.js';
import { buildIssue } from '../utils/issue-body.js';
import { trackerFromEnv } from '../utils/issue-trackers.js';
import type { IssueRef } from '../utils/issue-trackers.js';
import { localGitInfo } from '../utils/run-history.js';
import { serverlessChromiumEnabled } from '../utils/serverless-chromium.js';
import { readFailureTrace } from '../utils/trace-reader.js';
import { allFailures } from './get-failure.js';
import { confirmBeforeWrite, declinedResult, guard, toolText } from './shared.js';

const reportIssueInput = z.object({
  index: z.number().int().min(1).optional().describe('1-based index of the failure in the last run (default 1)'),
  confirm: z.boolean().optional().describe('true files the issue; without it you get a preview (default false)'),
  preview: z.string().optional().describe('The code from the preview the user agreed to; required with confirm'),
  note: z.string().max(4_000).optional().describe('What you found, added to the issue'),
});

export type ReportIssueInput = z.infer<typeof reportIssueInput>;
export const reportIssueSchema = reportIssueInput;

/** Jira's search and Linear's lag behind a write, so remember what was just filed. */
const RECENT_MS = 10 * 60_000;
/** Issues being created right now, so two calls at once file one. */
const creating = new Map<string, Promise<IssueRef>>();
const recent = new Map<string, { ref: IssueRef; at: number }>();

/** Forget recently filed issues (tests). */
export function forgetCreated(): void {
  recent.clear();
}

function recentlyCreated(key: string): IssueRef | undefined {
  for (const [known, { at }] of recent) if (Date.now() - at > RECENT_MS) recent.delete(known);
  return recent.get(key)?.ref;
}

export const reportIssueTool = {
  name: 'report-issue',
  description:
    'File a failure of the last run as an issue on the GitHub, Jira or Linear project the server is configured for, with secrets removed. Returns the open issue when this failure was already reported. Shows the exact issue first; files it only with confirm: true, after the user agreed. For app bugs, not for drifted locators (suggest-fix).',
  inputSchema: reportIssueSchema,
  handler: async (args: ReportIssueInput, ctx: ToolContext): Promise<ToolResponse> =>
    guard('report-issue', async () => {
      if (ctx.restricted || serverlessChromiumEnabled()) {
        throw new PlaywrightMcpError('report-issue is not available on this server', 'INVALID_INPUT', { hint: 'Run playwright-e2e-mcp locally: it uses your own tracker credentials.' });
      }
      const tracker = trackerFromEnv(process.env, ctx.signal);
      const record = ctx.store.lastRun;
      if (!record) throw new PlaywrightMcpError('No test run has happened yet', 'REPORT_MISSING', { hint: 'Call run-test, or load-report for a CI run, first.' });
      const failures = await allFailures(record);
      if (failures.length === 0) throw new PlaywrightMcpError('No failure to report in the last run', 'INVALID_INPUT');
      const index = args.index ?? 1;
      // Never clamp: that would report another failure than the one asked for.
      if (index > failures.length) {
        throw new PlaywrightMcpError(`The last run has ${failures.length} failure${failures.length === 1 ? '' : 's'}, not ${index}`, 'INVALID_INPUT', { hint: 'get-failure lists them with their index.' });
      }
      const failure = failures[index - 1];
      const trace = failure.tracePath ? await readFailureTrace(failure.tracePath).catch(() => null) : null;
      const git: GitInfo | undefined = record.result.imported ? record.result.imported.git : await localGitInfo(record.projectRoot).catch(() => undefined);
      const draft = buildIssue(failure, {
        commit: git?.commit,
        branch: git?.branch,
        buildUrl: git?.buildUrl,
        failedRequests: trace?.failedRequests,
        consoleErrors: trace?.consoleMessages.filter((message) => message.type === 'error').map((message) => message.text),
        note: args.note,
      });

      const key = `${tracker.target}\n${draft.fingerprint}`;
      const known = recentlyCreated(key) ?? (await tracker.findOpen(draft.fingerprint));
      const exists = (issue: IssueRef) => toolText(`## Already reported: ${issue.key}\n\nThis failure has an open issue in ${tracker.target}: ${issue.url}\n\nNothing was created.`, { status: 'exists', url: issue.url });
      if (known) return exists(known);
      // Another run can replace the last one while the user reads: file only what they saw.
      const code = createHash('sha256').update(`${tracker.target}\n${draft.title}\n${draft.body}`).digest('hex').slice(0, 12);
      if (!args.confirm || args.preview !== code) {
        return toolText(
          [
            `## Preview: new issue in ${tracker.target}`,
            ...(args.confirm ? ['', args.preview ? '> ⚠️ This is not the issue that was previewed: the last run or the note changed. Show it to the user again.' : '> `confirm` needs the `preview` code of an issue the user has seen.'] : []),
            '',
            `**Title:** ${draft.title}`,
            '',
            draft.body,
            '',
            '---',
            '',
            `Nothing was sent. Everyone who can read ${tracker.target} will see this. Secrets were removed automatically; check that nothing private is left. If the user agrees, call again with \`confirm: true\`, \`preview: "${code}"\`${args.note ? ' and the same `note`' : ''}.`,
          ].join('\n'),
          { status: 'preview', preview: code },
        );
      }
      const answer = await confirmBeforeWrite(ctx, `Create this issue in ${tracker.target}?`, `${draft.title}\n\n${draft.body}`, 'remote');
      if (answer === 'declined') return declinedResult(`creating an issue in ${tracker.target}`, { status: 'unchanged' }, 'remote');
      const other = creating.get(key);
      if (other) return exists(await other);
      const request = tracker.create(draft);
      creating.set(key, request);
      let created: IssueRef;
      try {
        created = await request;
        recent.set(key, { ref: created, at: Date.now() });
      } finally {
        creating.delete(key);
      }
      return toolText(`## Created ${created.key}\n\n**${draft.title}**\n\n${created.url}`, { status: 'created', url: created.url });
    }),
};
