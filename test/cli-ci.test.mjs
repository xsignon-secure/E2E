import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCiArgs } from '../dist/cli/ci.js';
import { resolveToolSelection, TOOL_PROFILES } from '../dist/server.js';

test('parseCiArgs reads flags and positional test paths', () => {
  const options = parseCiArgs(['--browser', 'firefox', '--workers', '2', '--flaky-runs', '4', '--suggest', '1', '--no-retry', 'tests/a.spec.ts']);
  assert.equal(options.browser, 'firefox');
  assert.equal(options.workers, 2);
  assert.equal(options.flakyRuns, 4);
  assert.equal(options.suggest, 1);
  assert.equal(options.retry, false);
  assert.equal(options.timeoutMs, 600_000);
  assert.deepEqual(options.testFiles, ['tests/a.spec.ts']);
});

test('parseCiArgs defaults and rejects bad values', () => {
  const options = parseCiArgs([]);
  assert.equal(options.retry, true);
  assert.equal(options.suggest, 0);
  assert.equal(options.flakyRuns, undefined);
  assert.throws(() => parseCiArgs(['--browser', 'edge']), /--browser/);
  assert.throws(() => parseCiArgs(['--flaky-runs', '1']), /--flaky-runs/);
  assert.throws(() => parseCiArgs(['--suggest', '9']), /--suggest/);
  assert.throws(() => parseCiArgs(['--unknown']), /Unknown option/);
});

test('resolveToolSelection expands profiles, keeps registry order and reports unknowns', () => {
  assert.deepEqual(resolveToolSelection(''), { unknown: [] });
  const core = resolveToolSelection('core');
  assert.deepEqual(new Set(core.tools), new Set(TOOL_PROFILES.core));
  const mixed = resolveToolSelection('inspect, run-test ,nope');
  assert.deepEqual(mixed.tools, ['run-test', 'inspect-page', 'validate-selector', 'audit-accessibility', 'audit-performance', 'check-links', 'compare-visual-state', 'save-login']);
  assert.deepEqual(mixed.unknown, ['nope']);
  assert.equal(resolveToolSelection('ALL').tools.length, 21);
  assert.equal(resolveToolSelection('nope').tools, undefined);
});

test('action.yml fits GitHub Marketplace limits and defaults to the package version', async () => {
  const { readFileSync } = await import('node:fs');
  const yml = readFileSync(new URL('../action.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const description = yml.match(/^description: (.*)$/m)?.[1] ?? '';
  assert.ok(description.length > 0 && description.length < 125, `description is ${description.length} chars`);
  // A plain (unquoted) YAML value cannot contain ": ". The description did from 0.3.2 to
  // 0.16.2, so GitHub could not parse the file and the Action never started.
  let block = -1;
  for (const [i, line] of yml.split('\n').entries()) {
    const indent = line.search(/\S/);
    if (indent === -1) continue;
    if (block >= 0 && indent > block) continue;
    block = -1;
    const value = line.match(/^\s*(?:- )?[\w-]+:\s+(.*)$/)?.[1] ?? '';
    if (/^[|>][+-]?$/.test(value)) block = indent;
    else if (!/^['"#]/.test(value)) assert.doesNotMatch(value, /:\s/, `action.yml line ${i + 1} is not valid YAML; quote the value`);
  }
  assert.match(yml, /^branding:\n  icon: \S+\n  color: \S+/m);
  assert.ok(yml.split('\n').some((line) => line.trim() === `default: ${pkg.version}`), 'action default version');
});
