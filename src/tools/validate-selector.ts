/**
 * Tool 5 — validate-selector: verify a selector or Playwright locator
 * against a live page: does it parse, how many elements match (Playwright
 * actions need exactly one), what do the matches look like, and which
 * sturdier locator addresses the same element?
 *
 * Accepts CSS, every Playwright selector engine (text=, role=, xpath=, >>)
 * and locator expressions such as getByRole('button', { name: 'Save' }).
 * Expressions are parsed into a whitelisted call chain, never evaluated.
 */

import { z } from 'zod';
import type { ToolContext, ToolResponse } from '../types/index.js';
import { PlaywrightMcpError } from '../types/index.js';
import {
  assertHttpUrl,
  bestLocator,
  clipLines,
  describePageState,
  describeRouteHits,
  describeTabs,
  describeBlockedResources,
  describeBlockedWrites,
  guard,
  loginHint,
  pageStateShape,
  resolvePageState,
  resolveProjectRoot,
  runBrowserScript,
  toolError,
  describeSteps,
  stepsBeforeFailure,
  stepsData,
  toolText,
} from './shared.js';
import { assertUrlAllowed } from '../utils/url-policy.js';
import { formatLocator, isLocatorExpression, parseLocator } from '../utils/locator-expr.js';
import type { LocatorCall } from '../utils/locator-expr.js';

const validateSelectorInput = z.object({
  url: z.string().describe('Full URL of the live page to test against (http/https)'),
  selector: z
    .string()
    .min(1)
    .describe("Selector or locator, e.g. getByRole('button', { name: 'Save' })"),
  projectRoot: z
    .string()
    .optional()
    .describe('Project whose Playwright launches the browser (default: server root)'),
  waitFor: z
    .string()
    .optional()
    .describe('Wait for this selector to be visible first (for elements that render late)'),
  ...pageStateShape,
  timeoutMs: z
    .number()
    .int()
    .min(1_000)
    .max(300_000)
    .optional()
    .describe('Overall limit in ms (default 45000)'),
});

export type ValidateSelectorInput = z.infer<typeof validateSelectorInput>;
export const validateSelectorSchema = validateSelectorInput;

/** Brittle CSS: positional chains and long descendant paths break on any layout change. */
function isBrittle(selector: string, chain: LocatorCall[]): boolean {
  if (chain.length !== 1 || chain[0].method !== 'locator') return false;
  return /:nth-(of-type|child)\(|(\s>\s.*){3,}/.test(selector) || /^\/\/|^xpath=/.test(selector);
}

function invalid(selector: string, reason: string): ToolResponse {
  return toolText(
    [
      `## ❌ INVALID — \`${selector}\``,
      '',
      `**Parse error:** \`${reason}\``,
      '',
      "**How to fix:** pass valid CSS (`#save`, `[data-testid=\"save\"]`), a Playwright selector (`text=Save`, `role=button[name=\"Save\"]`) or a locator (`getByRole('button', { name: 'Save' })`). Common mistakes: unescaped `#`/`.` in ids, a stray `>`, unbalanced quotes.",
      '',
      "Use **inspect-page** with `view: 'locators'` to see verified locators for the live elements.",
    ].join('\n'),
    { valid: false, matches: 0 },
  );
}

/** One line on a page that answered with an error status. */
function statusLine(status: number | undefined): string | undefined {
  return status !== undefined && status >= 400 ? `> ⚠️ The page answered **HTTP ${status}**, so these results describe its error page.` : undefined;
}

export const validateSelectorTool = {
  name: 'validate-selector',
  description:
    "Check a CSS selector, Playwright selector or locator (getByRole/getByTestId…, .first(), .filter(), frameLocator() for iframes) on a live page: validity, match count (actions need exactly 1), sample matches and a sturdier verified locator for each. Counts once the page settles (up to 5 s): use waitFor or actions for later elements. Accepts storageState/headers/actions.",
  inputSchema: validateSelectorSchema,
  handler: async (args: ValidateSelectorInput, ctx: ToolContext): Promise<ToolResponse> =>
    guard('validate-selector', async () => {
      const url = assertHttpUrl(args.url);
      await assertUrlAllowed(url);
      const selector = args.selector.trim();

      let chain: LocatorCall[];
      try {
        chain = parseLocator(selector);
      } catch (err) {
        if (err instanceof PlaywrightMcpError) return invalid(selector, err.message.replace(/^Cannot parse locator: /, ''));
        throw err;
      }

      const timeoutMs = args.timeoutMs ?? 45_000;
      const root = await resolveProjectRoot(args.projectRoot, ctx);
      const state = await resolvePageState(args, root, url, ctx);

      const outcome = await runBrowserScript(
        {
          ...state,
          mode: 'validate',
          projectRoot: root,
          url,
          selectorChain: chain,
          waitFor: args.waitFor,
          gotoTimeout: Math.max(5_000, timeoutMs - 5_000),
          waitTimeout: Math.min(10_000, Math.max(3_000, timeoutMs - 5_000)),
          startedAt: Date.now(),
        },
        { timeoutMs, signal: ctx.signal },
      );

      if (!outcome.ok) {
        return toolError(
          outcome.kind ?? 'UNKNOWN',
          `Could not validate "${selector}" on ${url}: ${outcome.error ?? 'unknown error'}${stepsBeforeFailure(args.actions?.length, outcome.actionsDone)}`,
          outcome.hint,
          outcome.stderrTail,
        );
      }

      const data = outcome.data!;
      if (data.parseError) return invalid(selector, data.parseError);

      const kind = isLocatorExpression(selector) ? 'locator' : 'selector';
      const lines: string[] = [];
      const stateLine = describePageState(state, root);
      const status = statusLine(data.httpStatus);
      const httpStatus = { ...stepsData(args.actions?.length, data.actionsDone), ...(data.httpStatus !== undefined ? { httpStatus: data.httpStatus } : {}) };
      const steps = describeSteps(args.actions?.length, data.actionsDone, data.stepWarnings);
      if (data.matchCount === 0) {
        lines.push(`## ✅ VALID — 0 matches`, '', `\`${selector}\` is a valid ${kind} but matched nothing on ${url}.`, '');
        if (status) lines.push(status, '');
        if (stateLine) lines.push(`**Page state:** ${stateLine}`, '');
        if (steps.length > 0) lines.push(...steps, '');
        const mocks = describeRouteHits(state, data.routeHits);
        if (mocks.length > 0) lines.push('**Network mocks:**', ...mocks, '');
        const blocked = describeBlockedWrites(data.blockedWrites);
        if (blocked.length > 0) lines.push(...blocked, '');
        const tabs = describeTabs(data.tabs);
        if (tabs.length > 0) lines.push(...tabs, '');
        const login = loginHint(data.finalUrl, state, data.httpStatus);
        if (login) lines.push(`> 🔒 ${login}`, '');
        lines.push(
          "**How to fix:** confirm the element exists in this state. It may render late (pass `waitFor`), appear only after an interaction (pass `actions`), sit inside an iframe (start the locator with `frameLocator('#frame')`), or live in a popup or new tab (add a `switchTab` step after the click that opens it). Run **inspect-page** with `view: 'locators'` on the same URL to list real, verified locators.",
        );
        return toolText(lines.join('\n'), { url, valid: true, matches: 0, ...httpStatus });
      }

      lines.push(`## ✅ VALID — ${data.matchCount} match${data.matchCount === 1 ? '' : 'es'}`, '');
      lines.push(`**URL:** ${url}${kind === 'locator' ? `  |  **Parsed as:** \`${formatLocator(chain)}\`` : ''}`);
      if (stateLine) lines.push(`**Page state:** ${stateLine}`);
      lines.push(...steps);
      const mocks = describeRouteHits(state, data.routeHits);
      if (mocks.length > 0) lines.push('**Network mocks:**', ...mocks);
      lines.push(...describeTabs(data.tabs));
      lines.push(...describeBlockedWrites(data.blockedWrites));
      lines.push(...describeBlockedResources(data.blockedResources));
      lines.push('');
      if (status) lines.push(status, '');
      const matches = data.elements;
      for (let i = 0; i < matches.length; i += 1) {
        const element = matches[i];
        const box = element.box ? `${element.box.width}×${element.box.height} at (${element.box.x},${element.box.y})` : 'no box';
        lines.push(
          `${i + 1}. \`${element.selector}\` — **${element.tag}** · ${element.visible ? 'visible' : 'hidden'} · ${box}`,
        );
        if (element.text) lines.push(`   text: "${clipLines(element.text, 1, 140)}"`);
        const best = bestLocator(element);
        if (best && best !== formatLocator(chain)) lines.push(`   unique locator: \`${best}\``);
      }
      lines.push('');
      if (data.matchCount > 1) {
        lines.push(
          `> ⚠️ ${data.matchCount} elements match, so a Playwright action on it throws a strict mode violation. Use the unique locator of the element you mean (above), or add \`.first()\` / \`.filter({ hasText: '…' })\` deliberately.`,
          '',
        );
      } else if (isBrittle(selector, chain)) {
        const best = bestLocator(matches[0]);
        if (best && !best.startsWith('locator(')) {
          lines.push(`> 💡 \`${selector}\` depends on page structure and breaks on layout changes. Prefer \`${best}\`, which targets the same element.`, '');
        }
      }
      const hidden = matches.filter((element) => !element.visible).length;
      if (hidden > 0 && hidden === matches.length) {
        lines.push('> ⚠️ All sampled matches are **hidden** — `toBeVisible()` will fail. Check parent elements for `display: none` / `visibility: hidden`.', '');
      }
      const best = matches[0] ? bestLocator(matches[0]) : undefined;
      return toolText(lines.join('\n'), {
        url,
        valid: true,
        matches: data.matchCount,
        ...(data.matchCount === 1 ? { locator: best ?? formatLocator(chain) } : {}),
        ...httpStatus,
      });
    }),
};
