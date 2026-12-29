/** The release gate: a tag is published only when its commit passed CI. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluateChecks, fetchCheckRuns, REQUIRED_CHECKS, waitForChecks } from '../scripts/wait-for-ci.mjs';

const T1 = '2026-12-28T10:00:00Z';
const T2 = '2026-12-28T11:00:00Z';
const run = (name, status, conclusion, started_at) => ({ name, status, conclusion, started_at });
/** Git checks files out with CRLF on Windows. */
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('passes when every required check succeeded', () => {
  assert.equal(evaluateChecks([run('a', 'completed', 'success', T1)], ['a']).state, 'passed');
});

test('a cancelled check fails at once and is named', () => {
  const result = evaluateChecks([run('a', 'completed', 'cancelled', T1), run('b', 'in_progress', null, T1)], ['a', 'b']);
  assert.equal(result.state, 'failed');
  assert.deepEqual(result.failed, ['a']);
});

test('only the newest run of a check counts, in any order', () => {
  const runs = [run('a', 'completed', 'failure', T1), run('a', 'completed', 'success', T2)];
  assert.equal(evaluateChecks(runs, ['a']).state, 'passed');
  assert.equal(evaluateChecks(runs.reverse(), ['a']).state, 'passed');
});

test('a re-run still waiting for a runner replaces the old result', () => {
  assert.equal(evaluateChecks([run('a', 'queued', null, null), run('a', 'completed', 'failure', T1)], ['a']).state, 'pending');
});

test('a check that has not appeared is pending and missing', () => {
  assert.deepEqual(evaluateChecks([], ['a']), { state: 'pending', failed: [], missing: ['a'], running: false });
});

test('a check still running is pending', () => {
  assert.equal(evaluateChecks([run('a', 'in_progress', null, T1)], ['a']).state, 'pending');
});

test('checks that are not required are ignored', () => {
  assert.equal(evaluateChecks([run('a', 'completed', 'success', T1), run('z', 'completed', 'failure', T1)], ['a']).state, 'passed');
});

/** Polls answered from a list (an Error is thrown), on a clock that only sleep moves. */
function polling(answers) {
  let clock = 0;
  let polls = 0;
  return {
    options: {
      required: ['a'],
      fetchRuns: async () => {
        const answer = answers[Math.min(polls, answers.length - 1)];
        polls += 1;
        if (answer instanceof Error) throw answer;
        return answer;
      },
      sleep: async (ms) => { clock += ms; },
      now: () => clock,
      log: () => undefined,
    },
    polls: () => polls,
    minutes: () => clock / 60_000,
  };
}

test('keeps polling through an API error until the checks pass', async () => {
  const p = polling([new Error('GitHub answered 502'), [run('a', 'in_progress', null, T1)], [run('a', 'completed', 'success', T1)]]);
  assert.deepEqual(await waitForChecks(p.options), { ok: true, message: 'All 1 required checks passed.' });
  assert.equal(p.polls(), 3);
});

test('stops at once when a check failed, and names it', async () => {
  const p = polling([[run('a', 'completed', 'cancelled', T1)]]);
  const result = await waitForChecks(p.options);
  assert.equal(result.ok, false);
  assert.match(result.message, /did not pass: a/);
  assert.equal(p.minutes(), 0);
});

test('a commit CI never ran on fails after five minutes', async () => {
  const p = polling([[]]);
  const result = await waitForChecks(p.options);
  assert.equal(result.ok, false);
  assert.match(result.message, /no CI run found/);
  assert.equal(p.minutes(), 5);
});

test('a required check that never appears fails after five minutes once nothing runs, and is named', async () => {
  const p = polling([[run('a', 'completed', 'success', T1)]]);
  const result = await waitForChecks({ ...p.options, required: ['a', 'b'] });
  assert.equal(result.ok, false);
  assert.match(result.message, /no check called: b/);
  assert.equal(p.minutes(), 5);
});

test('a missing check is waited for while another still runs', async () => {
  const p = polling([...Array(20).fill([run('a', 'in_progress', null, T1)]), [run('a', 'completed', 'success', T1), run('b', 'completed', 'success', T1)]]);
  assert.equal((await waitForChecks({ ...p.options, required: ['a', 'b'] })).ok, true);
});

test('answers that will not change stop the gate; the rest are retried', async () => {
  const answer = (status) => async () => new Response('{"check_runs":[]}', { status });
  for (const [status, permanent] of [[401, true], [404, true], [422, true], [403, false], [429, false], [500, false], [502, false]]) {
    await assert.rejects(fetchCheckRuns('o/r', 'sha', 't', answer(status)), (err) => err.permanent === permanent && err.message.includes(String(status)), String(status));
  }
  assert.deepEqual(await fetchCheckRuns('o/r', 'sha', 't', answer(200)), []);
});

test('an API that never answers is not reported as a missing CI run', async () => {
  const p = polling([new Error('GitHub answered 403')]);
  const result = await waitForChecks(p.options);
  assert.equal(result.ok, false);
  assert.match(result.message, /403/);
  assert.doesNotMatch(result.message, /no CI run found/);
});

test('a bad token or an unknown commit fails at once', async () => {
  const p = polling([Object.assign(new Error('GitHub answered 404'), { permanent: true })]);
  const result = await waitForChecks(p.options);
  assert.equal(result.ok, false);
  assert.match(result.message, /404/);
  assert.equal(p.minutes(), 0);
});

test('gives up after forty minutes and names what is unfinished', async () => {
  const p = polling([[run('a', 'queued', null, null)]]);
  const result = await waitForChecks(p.options);
  assert.equal(result.ok, false);
  assert.match(result.message, /still waiting for: a/);
  assert.equal(p.minutes(), 40);
});

test('the required checks are jobs that ci.yml defines', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.deepEqual(REQUIRED_CHECKS, [
    'test (ubuntu-latest, node 22)', 'test (windows-latest, node 22)', 'test (macos-latest, node 22)',
    'e2e (ubuntu-latest)', 'e2e (windows-latest)',
  ]);
  assert.match(ci, /name: test \(\$\{\{ matrix\.os \}\}, node \$\{\{ matrix\.node \}\}\)/);
  assert.match(ci, /name: e2e \(\$\{\{ matrix\.os \}\}\)/);
  // The names only exist while the matrix holds these values.
  const job = (name) => ci.slice(ci.indexOf(`\n  ${name}:\n`) + 1).split(/\n(?= {2}[\w-]+:\n)/)[0];
  const list = (name, key) => new RegExp(`\\n +${key}: \\[(.+)\\]`).exec(job(name))[1].split(', ');
  for (const os of ['ubuntu-latest', 'windows-latest', 'macos-latest']) assert.ok(list('test', 'os').includes(os), `test ${os}`);
  assert.ok(list('test', 'node').includes('22'));
  for (const os of ['ubuntu-latest', 'windows-latest']) assert.ok(list('e2e', 'os').includes(os), `e2e ${os}`);
});

test('every publish workflow waits for the gate', () => {
  for (const name of ['publish-npm', 'publish-docker', 'publish-mcp-registry', 'release']) {
    const text = read(`.github/workflows/${name}.yml`);
    assert.match(text, /\n {2}gate:\n/, `${name} has a gate job`);
    assert.match(text, /node scripts\/wait-for-ci\.mjs/, `${name} runs the script`);
    const jobs = text.slice(text.indexOf('\njobs:')).split(/\n(?= {2}[\w-]+:\n)/).slice(1);
    for (const job of jobs.filter((j) => !j.startsWith('  gate:'))) assert.match(job, /\n {4}needs: gate\n/, `${name}: ${job.split('\n')[0].trim()}`);
  }
});

test('a manual republish names the tag as refs/tags/…, which also works for annotated tags', () => {
  for (const name of ['publish-docker', 'release']) {
    assert.match(read(`.github/workflows/${name}.yml`), /REF: \$\{\{ inputs\.tag && format\('refs\/tags\/\{0\}', inputs\.tag\) \|\| github\.sha \}\}/, name);
  }
});
