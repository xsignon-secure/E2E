/**
 * Tool 22 — rerun-ci: re-run the failed jobs of a CI run. It acts on a
 * remote service, so a call only previews; `confirm: true` acts, and then
 * the person is still asked when the client can ask.
 */

import { z } from 'zod';
import { PlaywrightMcpError } from '../types/index.js';
import type { ToolContext, ToolResponse } from '../types/index.js';
import { parseCiRunRef } from '../utils/ci-artifacts.js';
import { planRerun, sendRerun } from '../utils/ci-rerun.js';
import { serverlessChromiumEnabled } from '../utils/serverless-chromium.js';
import { confirmBeforeWrite, declinedResult, guard, toolText } from './shared.js';

const rerunCiInput = z.object({
  run: z.string().describe('GitHub Actions run URL or GitLab job URL'),
  confirm: z.boolean().optional().describe('true re-runs; without it you get a preview (default false)'),
});

export type RerunCiInput = z.infer<typeof rerunCiInput>;
export const rerunCiSchema = rerunCiInput;

const SAME_COMMIT = 'This runs the **same commit** again: it shows whether a failure is flaky. To test a new fix, push it instead.';

export const rerunCiTool = {
  name: 'rerun-ci',
  description:
    'Re-run the failed jobs of a GitHub Actions run, or retry a GitLab job, on the same commit. Shows what would run first; acts only with confirm: true, after the user agreed. Load the run with load-report before re-running to compare the two attempts.',
  inputSchema: rerunCiSchema,
  handler: async (args: RerunCiInput, ctx: ToolContext): Promise<ToolResponse> =>
    guard('rerun-ci', async () => {
      if (ctx.restricted || serverlessChromiumEnabled()) {
        throw new PlaywrightMcpError('rerun-ci is not available on this server', 'INVALID_INPUT', { hint: 'Run playwright-e2e-mcp locally: it uses your own CI token.' });
      }
      const ref = parseCiRunRef(args.run);
      if (!ref) {
        throw new PlaywrightMcpError('Unrecognised CI URL', 'INVALID_INPUT', { hint: 'Pass a GitHub Actions run URL (…/actions/runs/<id>) or a GitLab job URL (…/-/jobs/<id>).' });
      }
      const plan = await planRerun(ref, ctx.signal);
      const link = plan.url ? `[${plan.url}](${plan.url})` : 'the run';
      if (plan.jobs.length === 0) {
        return toolText(`## Nothing to re-run\n\nNo job failed in ${link}.`, { status: 'unchanged', url: plan.url });
      }
      // A job name comes from the workflow file: keep it inside its code span.
      const names = plan.jobs.map((name) => name.replace(/\s+/g, ' ').replace(/`/g, "'").slice(0, 200));
      const count = `${plan.jobs.length} failed job${plan.jobs.length === 1 ? '' : 's'}`;
      const what = [`**Run:** ${link}${plan.commit ? ` · commit \`${plan.commit.slice(0, 8)}\`` : ''}`, '', ...names.slice(0, 30).map((name) => `- \`${name}\``)];
      if (plan.jobs.length > 30) what.push(`- … and ${plan.jobs.length - 30} more`);
      if (ref.provider === 'github') what.push('', 'Jobs that depend on these run again too.');
      if (!args.confirm) {
        return toolText(
          [`## Preview: re-run ${count}`, '', ...what, '', `> ${SAME_COMMIT}`, '', 'Nothing was started. If the user agrees, call again with `confirm: true`. To compare afterwards, load this run with **load-report** first.'].join('\n'),
          { status: 'preview', url: plan.url },
        );
      }
      const answer = await confirmBeforeWrite(ctx, `Re-run ${count}?`, `${plan.url}\n${names.join('\n')}`, 'remote');
      if (answer === 'declined') return declinedResult(`re-running ${count}`, { status: 'unchanged', url: plan.url }, 'remote');
      const url = await sendRerun(ref, plan, ctx.signal);
      const baseline = plan.attempt ? `${plan.url.replace(/\/attempts\/\d+$/, '')}/attempts/${plan.attempt}` : args.run.trim();
      return toolText(
        [`## 🔁 Re-running ${count}`, '', `**Watch it:** ${url}`, '', ...what.slice(2), '', `> ${SAME_COMMIT}`, '', `When it has finished: **load-report** with \`report: "${url}"\` and \`baseline: "${baseline}"\`${plan.attempt ? ' (works if that attempt was loaded before this re-run)' : ''}.`].join('\n'),
        { status: 'requested', url },
      );
    }),
};
