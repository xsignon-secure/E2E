/**
 * Tool 3 — inspect-page: launch a headless browser against a live URL
 * and return the rendered DOM: element inventory with verified Playwright
 * locators (role + name first) and unique CSS selectors, visibility, boxes,
 * text and attributes, optional HTML and captured console messages.
 *
 * The page can be opened as a signed-in user (storageState / headers) and
 * driven to a state first (actions), so modals, multi-step flows and pages
 * behind a login can be inspected.
 */

import { readFile, rm } from 'node:fs/promises';
import { z } from 'zod';
import { imageBlock, MAX_IMAGE_BYTES, saveScreen } from '../utils/image-content.js';
import { tempFilePath } from '../utils/path-utils.js';
import { serverlessChromiumEnabled } from '../utils/serverless-chromium.js';
import type { ElementInfo, ImageBlock, ToolContext, ToolResponse } from '../types/index.js';
import {
  assertHttpUrl,
  bestLocator,
  clipLines,
  describePageState,
  describeRouteHits,
  describeTabs,
  describeHydration,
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
import type { BrowserScriptData } from './shared.js';
import { locatorCheckNote, renderLocatorMap } from '../utils/locator-map.js';
import { assertUrlAllowed } from '../utils/url-policy.js';

const inspectPageInput = z.object({
  url: z.string().describe('Full URL of the page to open (http/https)'),
  projectRoot: z
    .string()
    .optional()
    .describe('Project whose Playwright launches the browser (default: server root)'),
  selector: z
    .string()
    .optional()
    .describe('CSS selector: inspect matches instead of the whole DOM'),
  view: z
    .enum(['elements', 'locators', 'aria'])
    .optional()
    .describe("'locators' (default): compact map of interactive elements; 'aria': accessibility snapshot + toMatchAriaSnapshot check (scoped by selector); 'elements': full DOM inventory with boxes and attributes"),
  waitFor: z
    .string()
    .optional()
    .describe('Wait for this selector first'),
  ...pageStateShape,
  waitUntil: z
    .enum(['load', 'domcontentloaded', 'networkidle'])
    .optional()
    .describe('Navigation wait condition (default domcontentloaded)'),
  screenshot: z.boolean().optional().describe('Also return a picture of the visible page as an image, password fields masked (default false)'),
  includeHtml: z.boolean().optional().describe('Include the rendered HTML (truncated)'),
  maxHtmlChars: z.number().int().min(1_000).max(200_000).optional().describe('HTML cap when includeHtml is set (default 20000)'),
  timeoutMs: z
    .number()
    .int()
    .min(1_000)
    .max(300_000)
    .optional()
    .describe('Overall inspection limit in ms (default 45000)'),
});

export type InspectPageInput = z.infer<typeof inspectPageInput>;
export const inspectPageSchema = inspectPageInput;

/**
 * A toMatchAriaSnapshot assertion for a captured snapshot. The template
 * literal is escaped so backticks and `${` in page text stay literal.
 */
export function ariaAssertion(snapshot: string, selector?: string): string {
  return ['```ts', ariaAssertionCode(snapshot, selector), '```'].join('\n');
}

/** The assertion statement itself, indented by `indent` spaces. */
export function ariaAssertionCode(snapshot: string, selector?: string, indent = 0): string {
  const pad = ' '.repeat(indent);
  const body = snapshot
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${')
    .split('\n')
    .map((line) => `${pad}  ${line}`)
    .join('\n');
  const target = selector ? `page.locator(${JSON.stringify(selector)})` : "page.locator('body')";
  return [`${pad}await expect(${target}).toMatchAriaSnapshot(\``, body, `${pad}\`);`].join('\n');
}

function renderElement(element: ElementInfo, position: number): string {
  const visibility = element.visible ? 'visible' : 'hidden';
  const box = element.box
    ? `${element.box.width}×${element.box.height} at (${element.box.x},${element.box.y})`
    : 'no box';
  const lines = [
    `${position}. \`${element.selector}\` — **${element.tag}** · ${visibility} · ${box}`,
  ];
  const best = bestLocator(element);
  if (best && !best.startsWith('locator(')) lines.push(`   locator: \`${best}\``);
  if (element.text) lines.push(`   text: "${element.text}"`);
  const attrs = Object.entries(element.attributes).filter(
    ([name]) => name !== 'class' && name !== 'id',
  );
  if (attrs.length > 0) {
    const shown = attrs
      .slice(0, 8)
      .map(([name, value]) => `\`${name}="${value.length > 80 ? `${value.slice(0, 80)}…` : value}"\``);
    lines.push(`   attrs: ${shown.join(' ')}`);
  }
  return lines.join('\n');
}

const NOTHING_YET =
  '> The content may appear later or only after a step: pass `waitFor` with a selector it shows when ready, or `actions` to reach it.';

/** The captured viewport as an image block, with a copy on disk where the project is ours to write to. */
async function pageScreenshot(
  bytes: Buffer | undefined,
  taken: BrowserScriptData['viewportShot'],
  root: string,
  ctx: ToolContext,
): Promise<{ line: string; block?: ImageBlock }> {
  const block = bytes && imageBlock(bytes, 'image/jpeg');
  if (!block) return { line: `**Screenshot:** left out: ${taken?.note ?? 'the file could not be read'}` };
  const saved = ctx.restricted || serverlessChromiumEnabled() ? undefined : await saveScreen(root, bytes).catch(() => undefined);
  return { line: `**Screenshot:** attached${saved ? `, also saved as \`${saved}\`` : ''}`, block };
}

export const inspectPageTool = {
  name: 'inspect-page',
  description:
    "Open a URL in a fresh headless browser and return its elements with Playwright locators proven unique on the page (role + name first), CSS selectors, visibility, text and console messages. Each call starts clean (no cookies kept): put every step to reach a state, login included, in actions, or open it signed in with storageState/headers. By default it returns the compact locator map; view 'elements' gives the full DOM inventory and view 'aria' returns the accessibility snapshot plus a ready toMatchAriaSnapshot assertion.",
  inputSchema: inspectPageSchema,
  handler: async (args: InspectPageInput, ctx: ToolContext): Promise<ToolResponse> =>
    guard('inspect-page', async () => {
      const url = assertHttpUrl(args.url);
      await assertUrlAllowed(url);
      const root = await resolveProjectRoot(args.projectRoot, ctx);
      const state = await resolvePageState(args, root, url, ctx);
      const timeoutMs = args.timeoutMs ?? 45_000;
      const view = args.view === 'aria' ? 'aria' : args.selector ? 'elements' : (args.view ?? 'locators');

      const shotPath = args.screenshot ? tempFilePath('pw-mcp-screen', '.jpg') : undefined;
      const outcome = await runBrowserScript(
        {
          ...state,
          mode: 'inspect',
          projectRoot: root,
          url,
          view,
          ...(shotPath ? { viewportShotPath: shotPath, maxShotBytes: MAX_IMAGE_BYTES } : {}),
          selector: args.selector,
          waitFor: args.waitFor,
          waitUntil: args.waitUntil,
          includeHtml: args.includeHtml,
          maxHtmlChars: args.maxHtmlChars,
          gotoTimeout: Math.max(5_000, timeoutMs - 5_000),
          waitTimeout: Math.min(10_000, Math.max(3_000, timeoutMs - 5_000)),
          startedAt: Date.now(),
          deadline: Date.now() + timeoutMs - 2_000,
        },
        { timeoutMs, signal: ctx.signal },
      );
      // Read and removed first, so no return below leaves it in the temp folder.
      const shotBytes = shotPath ? await readFile(shotPath).catch(() => undefined) : undefined;
      if (shotPath) await rm(shotPath, { force: true });

      if (!outcome.ok) {
        const done = stepsBeforeFailure(args.actions?.length, outcome.actionsDone);
        return toolError(
          outcome.kind ?? 'UNKNOWN',
          `Could not inspect ${url}: ${outcome.error ?? 'unknown error'}${done}`,
          outcome.hint,
          outcome.stderrTail,
        );
      }

      const data = outcome.data!;
      if (data.parseError) {
        return toolError(
          'INVALID_INPUT',
          `Invalid selector "${args.selector}": ${data.parseError}`,
          'inspect-page validates CSS selectors only (what document.querySelectorAll accepts).',
        );
      }

      const pageData = { url: data.finalUrl ?? url, matches: data.matchCount, ...stepsData(args.actions?.length, data.actionsDone), ...(data.hydration ? { hydration: data.hydration } : {}), ...(data.httpStatus !== undefined ? { httpStatus: data.httpStatus } : {}) };
      const lines: string[] = [];
      const title = data.title ? `"${data.title}"` : '(no title)';
      lines.push(`## 🔎 ${title}`, '');
      lines.push(
        `**URL:** ${url}${data.finalUrl && data.finalUrl !== url ? ` → ${data.finalUrl}` : ''}  ` ,
        `**Elements:** ${data.elementCount}  |  **Viewport:** ${data.viewport ? `${data.viewport.width}×${data.viewport.height}` : '—'}  |  **Took:** ${data.durationMs ?? 0}ms`,
      );
      const stateLine = describePageState(state, root);
      if (stateLine) lines.push(`**Page state:** ${stateLine}`);
      const mocks = describeRouteHits(state, data.routeHits);
      if (mocks.length > 0) lines.push('**Network mocks:**', ...mocks);
      lines.push(...describeSteps(args.actions?.length, data.actionsDone, data.stepWarnings));
      lines.push(...describeHydration(data.hydration));
      lines.push(...describeTabs(data.tabs));
      lines.push(...describeBlockedWrites(data.blockedWrites));
      lines.push(...describeBlockedResources(data.blockedResources));
      const shot = shotPath ? await pageScreenshot(shotBytes, data.viewportShot, root, ctx) : undefined;
      if (shot) lines.push(shot.line);
      const respond = (): ToolResponse => {
        const response = toolText(lines.join('\n'), pageData);
        if (shot?.block) response.content.push(shot.block);
        return response;
      };
      lines.push('');
      if (data.httpStatus !== undefined && data.httpStatus >= 400) {
        lines.push(`> ⚠️ The page answered **HTTP ${data.httpStatus}**, so this is its error page.`, '');
      }
      const login = loginHint(data.finalUrl, state, data.httpStatus);
      if (login) lines.push(`> 🔒 ${login}`, '');

      if (view === 'aria') {
        if (data.ariaSnapshot === undefined) {
          lines.push(`_\`${args.selector}\` matched no element._`);
          return respond();
        }
        lines.push(
          `### Accessibility snapshot${args.selector ? ` of \`${args.selector}\`${data.matchCount > 1 ? ` (first of ${data.matchCount})` : ''}` : ''}${data.ariaTruncated ? ' (truncated)' : ''}`,
          '',
          '```yaml',
          data.ariaSnapshot,
          '```',
          '',
        );
        if (data.ariaSnapshot.trim() === '') {
          lines.push(NOTHING_YET);
          return respond();
        }
        if (!data.ariaTruncated) {
          lines.push(
            '### Assertion',
            '',
            'Paste into a test to lock this structure. Trim lines you do not care about; partial snapshots match, and `/regex/` names tolerate changing text.',
            '',
            ariaAssertion(data.ariaSnapshot, args.selector),
          );
        } else {
          lines.push('> The snapshot was cut. Pass a narrower `selector` to get a complete one with an assertion.');
        }
        return respond();
      }

      const heading = args.selector
        ? `### Matches for \`${args.selector}\` (${data.matchCount})`
        : view === 'locators'
          ? `### Locator map (${data.elements.length} of ${data.matchCount} visible interactive elements, ${locatorCheckNote(data.elements)})`
          : `### DOM sample (first ${data.elements.length} of ${data.elementCount} elements)`;
      lines.push(heading, '');
      if (data.elements.length === 0) {
        lines.push('_No elements matched._', '', NOTHING_YET, '');
      } else if (view === 'locators') {
        lines.push(...renderLocatorMap(data.elements));
        lines.push('');
      } else {
        for (let i = 0; i < data.elements.length; i += 1) {
          lines.push(renderElement(data.elements[i], i + 1), '');
        }
        if (data.matchCount > data.elements.length) {
          lines.push(`_…and ${data.matchCount - data.elements.length} more. Narrow with \`selector\`._`, '');
        }
      }

      const errors = (data.consoleMessages ?? []).filter((m) => m.type === 'error' || m.type === 'pageerror');
      const messages = [...errors, ...(data.consoleMessages ?? []).filter((m) => m.type !== 'error' && m.type !== 'pageerror')];
      if (messages.length > 0) {
        lines.push('### Console', '');
        for (const message of messages.slice(0, 20)) {
          lines.push(`- \`${message.type}\`: ${clipLines(message.text, 1, 240)}`);
        }
        if (messages.length > 20) lines.push(`- _…${messages.length - 20} more_`);
        lines.push('');
      }

      if (data.html !== undefined) {
        lines.push(
          `### HTML${data.htmlTruncated ? ` (truncated at ${data.html.length} chars)` : ''}`,
          '',
          '```html',
          data.html,
          '```',
          '',
        );
      }

      if (args.selector && data.matchCount > 1) {
        lines.push(
          `> \`${args.selector}\` matches ${data.matchCount} elements. If you need exactly one, use the first unique selector above.`,
        );
      }
      return respond();
    }),
};
