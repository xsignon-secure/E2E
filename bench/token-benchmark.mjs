#!/usr/bin/env node
/**
 * Token benchmark: what does an agent have to read to diagnose and fix a
 * drifted locator, with this server versus Playwright MCP + a shell?
 *
 *   node bench/token-benchmark.mjs        (after npm run build)
 *
 * bench/app.mjs serves a storefront page (nav, search, 24 product cards,
 * cart, footer) whose checkout button changed, in two scenarios (SCENARIOS):
 *
 * 1. Renamed test id: the spec clicks getByTestId('checkout-button'), but the
 *    app renamed it to checkout-btn.
 * 2. Changed button text: the spec clicks getByRole('button', { name:
 *    'Proceed to checkout' }), but the button now says "Continue to checkout".
 *
 * Route A, playwright-e2e-mcp: run-test → suggest-fix → suggest-fix apply
 * (which re-runs the test to verify). Counted: tool definitions + the three
 * results, once with every tool loaded and once with the `core` profile
 * (PW_MCP_TOOLS=core), which holds all the tools this fix uses.
 *
 * Route B, Playwright MCP + shell: `playwright test` output (list reporter),
 * browser_navigate + browser_snapshot (the accessibility snapshot the agent
 * reads to find the element), and the passing re-run's output after the
 * agent edits the spec. Counted: tool definitions + those three outputs. This is a
 * lower bound for route B: it assumes the agent finds the element and writes
 * the fix without any further calls.
 *
 * Tool definitions count what the model reads (name, description, input
 * schema); the full tools/list size is reported next to the table. It also
 * measures inspect-page on the same page against browser_snapshot.
 *
 * Tokens are estimated as characters ÷ 4 for both routes, the same
 * rule, so the ratio is what matters. Results go to bench/RESULTS.md.
 *
 * Playwright MCP needs a browser: set BENCH_CHROME to a Chromium/Chrome
 * executable, or have Google Chrome installed (its default channel).
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startApp } from './app.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const project = path.join(here, 'project');
const spec = path.join(project, 'tests', 'checkout.spec.ts');
const pwCli = path.join(repoRoot, 'node_modules', 'playwright', 'cli.js');

/** One kind of breakage each: the page served, the spec that fails on it, and the edit that fixes it. */
const SCENARIOS = [
  {
    title: 'Renamed test id',
    about: "The app renamed the checkout button's test id from `checkout-button` to `checkout-btn`; the spec still uses the old one.",
    template: 'checkout.spec.ts.txt',
    app: {},
    broken: "getByTestId('checkout-button')",
    fixed: "getByRole('button', { name: 'Proceed to checkout' })",
  },
  {
    title: 'Changed button text',
    about: 'The checkout button now says "Continue to checkout"; the spec still looks for a button named "Proceed to checkout".',
    template: 'checkout-text.spec.ts.txt',
    app: { checkoutText: 'Continue to checkout' },
    broken: "getByRole('button', { name: 'Proceed to checkout' })",
    fixed: "getByRole('button', { name: 'Continue to checkout' })",
  },
];

const tokens = (text) => Math.ceil(text.length / 4);

/**
 * What the model reads of a tools/list: name, description and input schema.
 * Clients turn MCP tools into the model's own tool format, which has no
 * place for outputSchema, annotations or _meta, so those stay on the wire.
 */
const modelTokens = (toolsJson) =>
  tokens(JSON.stringify(JSON.parse(toolsJson).map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema }))));

class Client {
  constructor(command, args, env, cwd) {
    this.child = spawn(command, args, { env: { ...process.env, ...env }, cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.pending = new Map();
    this.id = 0;
    let buffer = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          this.pending.get(msg.id)(msg);
          this.pending.delete(msg.id);
        }
      }
    });
    this.child.stderr.on('data', () => undefined);
  }
  request(method, params, timeoutMs = 180_000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout: ${method}`)), timeoutMs);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  async init() {
    await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench', version: '1' } });
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    return this;
  }
  async toolsJson() {
    const list = await this.request('tools/list', {});
    return JSON.stringify(list.tools);
  }
  async call(name, args) {
    const result = await this.request('tools/call', { name, arguments: args });
    return (result.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  }
  close() {
    this.child.kill();
  }
}

/** What an agent reads from a shell: `playwright test` with the list reporter. */
function rawTestRun(env) {
  // Async: the app under test is served from this same process.
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [pwCli, 'test', 'tests/checkout.spec.ts', '--reporter=list'], {
      cwd: project,
      env: { ...process.env, ...env, FORCE_COLOR: '0', CI: '1' },
      windowsHide: true,
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', () => resolve(out));
  });
}

const count = (n) => n.toLocaleString('en-US');

/** This server over stdio, with `profile` as PW_MCP_TOOLS (unset loads every tool). */
function startOurs(env = {}, profile) {
  return new Client(
    process.execPath,
    [path.join(repoRoot, 'dist', 'index.js')],
    { ...env, PW_MCP_PROJECT_ROOT: project, PW_MCP_HISTORY: '0', LOG_LEVEL: 'silent', ...(profile ? { PW_MCP_TOOLS: profile } : {}) },
    repoRoot,
  ).init();
}

function startPlaywrightMcp(outDir) {
  const args = [pwCli, 'mcp', '--headless', '--isolated', `--output-dir=${outDir}`];
  if (process.env.BENCH_CHROME) args.push(`--executable-path=${process.env.BENCH_CHROME}`);
  // Chromium refuses to start sandboxed as root (containers, CI images).
  if (process.getuid?.() === 0) args.push('--no-sandbox');
  return new Client(process.execPath, args, {}, outDir).init();
}

async function profileDefs(profile) {
  const client = await startOurs({}, profile);
  try {
    return await client.toolsJson();
  } finally {
    client.close();
  }
}

/** Fix one scenario both ways and return everything the agent read. */
async function runScenario(scenario) {
  const template = readFileSync(path.join(project, 'tests', scenario.template), 'utf8');
  if (!template.includes(scenario.broken)) throw new Error(`${scenario.template} does not contain ${scenario.broken}`);
  const app = await startApp(scenario.app);
  const env = { BENCH_URL: app.origin };
  const outDir = mkdtempSync(path.join(os.tmpdir(), 'bench-pwmcp-'));
  let ours;
  let pw;
  try {
    // Route A
    writeFileSync(spec, template);
    ours = await startOurs(env);
    const oursDefs = await ours.toolsJson();
    const run = await ours.call('run-test', { testFiles: ['tests/checkout.spec.ts'], retryOnFailure: false });
    const fix = await ours.call('suggest-fix', {});
    const applied = await ours.call('suggest-fix', { apply: true });
    const fixedByUs = readFileSync(spec, 'utf8').includes(scenario.fixed) && applied.includes('✅ Verified');
    // Looking at a page to write a test: the default view, and the aria snapshot.
    const inspect = await ours.call('inspect-page', { url: app.origin });
    const inspectAria = await ours.call('inspect-page', { url: app.origin, view: 'aria' });

    // Route B
    writeFileSync(spec, template);
    const failing = await rawTestRun(env);
    pw = await startPlaywrightMcp(outDir);
    const pwDefs = await pw.toolsJson();
    const navigate = await pw.call('browser_navigate', { url: app.origin });
    // browser_navigate links the snapshot as a file; this is the inline
    // accessibility snapshot the agent reads to find the element.
    const snapshot = await pw.call('browser_snapshot', {});
    writeFileSync(spec, template.replace(scenario.broken, scenario.fixed));
    const passing = await rawTestRun(env);
    // A route that did not fail and then pass measured something else.
    if (!/\b1 failed\b/.test(failing) || !/\b1 passed\b/.test(passing)) {
      throw new Error(`${scenario.title}: the shell route did not go from red to green:\n${failing}\n${passing}`);
    }
    return { scenario, oursDefs, pwDefs, run, fix, applied, inspect, inspectAria, failing, navigate, snapshot, passing, fixedByUs };
  } finally {
    ours?.close();
    pw?.close();
    app.close();
    rmSync(outDir, { recursive: true, force: true });
    rmSync(spec, { force: true });
    rmSync(path.join(project, 'test-results'), { recursive: true, force: true });
  }
}

function scenarioTable(result, coreDefs) {
  const { oursDefs, pwDefs, run, fix, applied, failing, navigate, snapshot, passing } = result;
  const steps = [
    ['Run the failing test', tokens(run), tokens(failing)],
    ['Find the element / propose the fix', tokens(fix), tokens(navigate) + tokens(snapshot)],
    ['Apply + verify (re-run)', tokens(applied), tokens(passing)],
  ];
  const oursSteps = steps.reduce((sum, [, ours]) => sum + ours, 0);
  const pwSteps = steps.reduce((sum, [, , theirs]) => sum + theirs, 0);
  const defs = [modelTokens(coreDefs), modelTokens(oursDefs), modelTokens(pwDefs)];
  const rows = [
    ['Tool definitions the model reads (every request)', ...defs],
    ...steps.map(([label, ours, theirs]) => [label, ours, ours, theirs]),
    ['**Total for one fix**', defs[0] + oursSteps, defs[1] + oursSteps, defs[2] + pwSteps],
  ];
  return [
    '| Step | playwright-e2e-mcp (`core` tools) | playwright-e2e-mcp (all tools) | Playwright MCP + shell |',
    '| --- | ---: | ---: | ---: |',
    ...rows.map(([label, ...counts]) => `| ${label} | ${counts.map(count).join(' | ')} |`),
  ].join('\n');
}

const details = (summary, body) => [`<details><summary>${summary}</summary>`, '', '```markdown', body.trim(), '```', '', '</details>', ''];

async function main() {
  const coreDefs = await profileDefs('core');
  // auto: the core loop plus load-tools, which loads the rest on request.
  const autoDefs = await profileDefs('auto');
  const results = [];
  // One at a time: the scenarios share the spec file.
  for (const scenario of SCENARIOS) results.push(await runScenario(scenario));

  const [first] = results;
  const date = new Date().toISOString().slice(0, 10);
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const pwPkg = JSON.parse(readFileSync(path.join(repoRoot, 'node_modules', 'playwright', 'package.json'), 'utf8'));
  const wire = `Full \`tools/list\` on the wire, output schemas and annotations included: ${count(tokens(coreDefs))} (\`core\`), ${count(tokens(first.oursDefs))} (all tools), ${count(tokens(first.pwDefs))} (Playwright MCP).`;
  const autoLine = `With \`--tools=auto\` (the core loop plus \`load-tools\`, which turns on the other tools when the agent asks for them) the model starts with ${count(modelTokens(autoDefs))} tokens of tool definitions instead of ${count(modelTokens(first.oursDefs))}.`;
  const pageTable = [
    '| Looking at the storefront page | Tokens |',
    '| --- | ---: |',
    `| playwright-e2e-mcp \`inspect-page\` (default: locator map) | ${count(tokens(first.inspect))} |`,
    `| playwright-e2e-mcp \`inspect-page\` \`view: 'aria'\` | ${count(tokens(first.inspectAria))} |`,
    `| Playwright MCP \`browser_navigate\` + \`browser_snapshot\` | ${count(tokens(first.navigate) + tokens(first.snapshot))} |`,
  ].join('\n');
  const scenarioSections = results.flatMap((result, i) => [
    `## Scenario ${i + 1}: ${result.scenario.title.toLowerCase()}`,
    '',
    result.scenario.about,
    '',
    scenarioTable(result, coreDefs),
    '',
    `Fixed and verified by playwright-e2e-mcp without an edit by the agent: **${result.fixedByUs ? 'yes' : 'no'}**.`,
    '',
  ]);
  const md = [
    '# Token benchmark: diagnosing a drifted locator',
    '',
    `Run ${date} with playwright-e2e-mcp ${pkg.version} and Playwright ${pwPkg.version} (\`playwright mcp\`). Reproduce with \`npm run build && node bench/token-benchmark.mjs\`.`,
    '',
    'Each scenario changes the checkout button of a storefront page (navigation, search, 24 product cards, cart, footer) and leaves the spec as it was. Tokens are estimated as characters ÷ 4 for both routes.',
    '',
    `The \`core\` column loads only the ${JSON.parse(coreDefs).length} tools in \`PW_MCP_TOOLS=core\` (or \`--tools=core\`); the all-tools column loads all ${JSON.parse(first.oursDefs).length}. Tool definitions are sent with every request, so load only the profiles you use.`,
    '',
    ...scenarioSections,
    '## Reading the numbers',
    '',
    wire,
    '',
    autoLine,
    '',
    'Route B (Playwright MCP + shell) is a lower bound: it assumes the agent reads one snapshot, writes the right locator first time and re-runs once. It also leaves the reasoning (matching the old locator to the right button among ~150 elements) to the model, which route A does in the server.',
    '',
    '## Looking at a page',
    '',
    'Writing a new test starts with reading the page. The locator map lists verified locators and shows repeated blocks (here, 24 product cards) once.',
    '',
    pageTable,
    '',
    ...details('playwright-e2e-mcp: inspect-page (default view)', first.inspect),
    '## What each route returned for the diagnosis step',
    '',
    ...results.flatMap(({ scenario, fix }) => details(`playwright-e2e-mcp: suggest-fix (${scenario.title.toLowerCase()})`, fix)),
    ...details(
      `Playwright MCP: browser_snapshot (${count(tokens(first.snapshot))} tokens, first 40 lines)`,
      first.snapshot.split('\n').slice(0, 40).join('\n'),
    ),
  ].join('\n');
  writeFileSync(path.join(here, 'RESULTS.md'), md);
  process.stdout.write(`${scenarioSections.join('\n')}\n${wire}\n\n${autoLine}\n\n${pageTable}\n\nWrote bench/RESULTS.md\n`);
  if (results.some((result) => !result.fixedByUs)) process.exitCode = 1;
}

main().catch((err) => {
  process.stderr.write(`${err.stack ?? err}\n`);
  process.exit(1);
});
