/**
 * Tool 23 — report-issue: file one failure of the last run as an issue on
 * the tracker the server is configured for. Like rerun-ci it only previews
 * until `confirm: true`, and it never files the same open failure twice.
 */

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
  note: z.string().max(4_000).optional().describe('What you found, added to the issue'),
});

export type ReportIssueInput = z.infer<typeof reportIssueInput>;
export const reportIssueSchema = reportIssueInput;

/** Jira's search and Linear's lag behind a write, so remember what was just filed. */
const RECENT_MS = 10 * 60_000;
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
      if (known) {
        return toolText(`## Already reported: ${known.key}\n\nThis failure has an open issue in ${tracker.target}: ${known.url}\n\nNothing was created.`, { status: 'exists', url: known.url });
      }
      if (!args.confirm) {
        return toolText(
          [
            `## Preview: new issue in ${tracker.target}`,
            '',
            `**Title:** ${draft.title}`,
            '',
            draft.body,
            '',
            '---',
            '',
            `Nothing was sent. Everyone who can read ${tracker.target} will see this. Secrets were removed automatically; check that nothing private is left. If the user agrees, call again with \`confirm: true\`${args.note ? ' and the same `note`' : ''}.`,
          ].join('\n'),
          { status: 'preview' },
        );
      }
      const answer = await confirmBeforeWrite(ctx, `Create this issue in ${tracker.target}?`, `${draft.title}\n\n${draft.body}`, 'remote');
      if (answer === 'declined') return declinedResult(`creating an issue in ${tracker.target}`, { status: 'unchanged' }, 'remote');
      const created = await tracker.create(draft);
      recent.set(key, { ref: created, at: Date.now() });
      return toolText(`## Created ${created.key}\n\n**${draft.title}**\n\n${created.url}`, { status: 'created', url: created.url });
    }),
};
