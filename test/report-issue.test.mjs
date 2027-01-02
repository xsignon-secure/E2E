/**
 * report-issue writes to somebody's tracker: preview first, one issue per
 * failure, no secret in the issue or the result. Each rule runs against a
 * fake server for all three trackers; nothing here reaches a real one.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reportIssueTool, forgetCreated } from '../dist/tools/report-issue.js';
import { createToolStore } from '../dist/tools/shared.js';
import { ConfirmationPending, createConfirmWrite } from '../dist/utils/confirm.js';
import { logger } from '../dist/utils/logger.js';

const NAMES = ['PW_MCP_ISSUE_TRACKER', 'PW_MCP_ISSUE_TARGET', 'PW_MCP_ISSUE_TYPE', 'PW_MCP_GITHUB_API', 'PW_MCP_LINEAR_API', 'GITHUB_TOKEN', 'GH_TOKEN', 'JIRA_BASE_URL', 'JIRA_EMAIL', 'JIRA_API_TOKEN', 'LINEAR_API_KEY'];
const TRACKERS = ['github', 'jira', 'linear'];
const TOKENS = { github: 'ghp_TOKENSECRET', jira: 'jira_TOKENSECRET', linear: 'lin_TOKENSECRET' };
const LINKS = { github: 'https://github.com/acme/shop/issues/7', jira: /\/browse\/SHOP-7$/, linear: 'https://linear.app/acme/issue/ENG-7' };

const failure = (over = {}) => ({
  file: 'tests/cart.spec.ts', line: 12, title: 'cart › adds an item', project: 'chromium', status: 'failed', failureKind: 'assertion',
  message: 'expect(locator).toBeVisible() failed\nGET https://x.io/a?token=URLSECRET', ...over,
});

function environment(tracker, origin) {
  return {
    github: { PW_MCP_ISSUE_TRACKER: 'github', PW_MCP_ISSUE_TARGET: 'acme/shop', GITHUB_TOKEN: 'ghp_TOKENSECRET', PW_MCP_GITHUB_API: origin },
    jira: { PW_MCP_ISSUE_TRACKER: 'jira', PW_MCP_ISSUE_TARGET: 'SHOP', JIRA_BASE_URL: origin, JIRA_EMAIL: 'bot@x.io', JIRA_API_TOKEN: 'jira_TOKENSECRET' },
    linear: { PW_MCP_ISSUE_TRACKER: 'linear', PW_MCP_ISSUE_TARGET: 'ENG', LINEAR_API_KEY: 'lin_TOKENSECRET', PW_MCP_LINEAR_API: `${origin}/graphql` },
  }[tracker];
}

/** What each tracker's fake server answers; `created` holds the issues it was sent. */
async function tracker(name, state, fn) {
  const created = [];
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const send = (status, json, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(json)); };
      const isCreate = (req.method === 'POST' && /\/issues$|\/issue$/.test(req.url)) || /issueCreate/.test(body?.query ?? '');
      if (state.redirect) return send(307, {}, { location: state.redirect });
      if (isCreate && state.createStatus) return send(state.createStatus, { message: `Bad credentials: ${TOKENS[name]}`, errorMessages: ['nope'] });
      const open = state.closed ? [] : created;
      if (name === 'github') {
        if (isCreate) { created.push(body); return send(201, { number: 7, html_url: LINKS.github }); }
        const wantsLabel = new URL(req.url, 'http://x').searchParams.has('labels');
        // GitHub drops labels silently for a token without push access.
        if (wantsLabel && state.labelsDropped) return send(200, []);
        return send(200, [...(state.extra ?? []), ...open.map((issue) => ({ number: 7, html_url: LINKS.github, body: issue.body }))]);
      }
      if (name === 'jira') {
        if (isCreate) { created.push(body); return send(201, { id: '1', key: 'SHOP-7' }); }
        const label = /labels = "([^"]+)"/.exec(body.jql)?.[1];
        return send(200, { issues: open.filter((issue) => issue.fields.labels.includes(label)).map(() => ({ id: '1', key: 'SHOP-7' })) });
      }
      if (state.graphqlErrors) return send(200, { errors: [{ message: `Authentication required, not ${TOKENS[name]}` }] });
      if (isCreate) { created.push(body.variables.input); return send(200, { data: { issueCreate: { success: true, issue: { identifier: 'ENG-7', url: LINKS.linear } } } }); }
      if (/teams/.test(body.query)) return send(200, { data: { teams: { nodes: state.noTeam ? [] : [{ id: 'team-uuid' }] } } });
      return send(200, { data: { issues: { nodes: open.filter((issue) => issue.description.includes(body.variables.marker)).map(() => ({ identifier: 'ENG-7', url: LINKS.linear })) } } });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
  for (const n of NAMES) delete process.env[n];
  Object.assign(process.env, environment(name, `http://127.0.0.1:${server.address().port}`), state.env);
  for (const [n, v] of Object.entries(state.env ?? {})) if (v === undefined) delete process.env[n];
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pwmcp-issue-')));
  const store = createToolStore();
  if (state.noRun !== true) {
    store.setLastRun({ projectRoot: root, at: Date.now(), result: { failures: state.failures ?? [failure()], stats: null, command: 'x', imported: { reportPath: 'r', traceDirs: [], git: { commit: 'feedface1234', branch: 'main', buildUrl: 'https://github.com/o/r/actions/runs/1' } } } });
  }
  const call = async (args = {}, extra = {}) => {
    const result = await reportIssueTool.handler(args, { logger: logger.child({ tool: 'test' }), store, projectRoot: root, ...extra });
    assert.doesNotMatch(JSON.stringify(result), /TOKENSECRET|URLSECRET/, 'no secret in the result');
    return { text: result.content[0].text, isError: result.isError === true, data: result.structuredContent };
  };
  /** Preview, then confirm exactly that preview. */
  const file = async (args = {}, extra = {}) => {
    const shown = await call(args);
    return shown.data?.preview ? call({ ...args, confirm: true, preview: shown.data.preview }, extra) : shown;
  };
  forgetCreated();
  try {
    return await fn({ call, file, store, created, requests, state });
  } finally {
    server.close();
    for (const n of NAMES) if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n];
  }
}

const sameLink = (actual, expected) => (expected instanceof RegExp ? assert.match(actual, expected) : assert.equal(actual, expected));

for (const name of TRACKERS) {
  test(`${name}: without confirm it shows the title, body and destination, and creates nothing`, () =>
    tracker(name, {}, async ({ call, file, created }) => {
      const { text, data, isError } = await call();
      assert.equal(isError, false, text);
      assert.deepEqual(created, []);
      assert.equal(data.status, 'preview');
      assert.match(text, /acme\/shop|SHOP|ENG/);
      assert.match(text, /E2E: cart › adds an item/);
      assert.match(text, /### What failed/);
      assert.match(text, /confirm: true/);
    }));

  test(`${name}: with confirm it creates one issue and returns its link`, () =>
    tracker(name, {}, async ({ call, file, created, requests }) => {
      const { data, text } = await file({ note: 'Seen after the redesign' });
      assert.equal(data.status, 'created', text);
      sameLink(data.url, LINKS[name]);
      assert.equal(created.length, 1);
      const sent = JSON.stringify(created[0]);
      assert.match(sent, /pwmcp[:-][0-9a-f]{12}/);
      assert.match(sent, /Seen after the redesign/);
      assert.match(sent, /feedface1234/);
      assert.doesNotMatch(sent, /URLSECRET/);
      const auth = requests.at(-1).headers.authorization;
      const expected = { github: 'Bearer ghp_TOKENSECRET', jira: `Basic ${Buffer.from('bot@x.io:jira_TOKENSECRET').toString('base64')}`, linear: 'lin_TOKENSECRET' };
      assert.equal(auth, expected[name]);
    }));

  test(`${name}: a second call for the same failure returns the open issue`, () =>
    tracker(name, {}, async ({ call, file, created }) => {
      await file({});
      forgetCreated(); // as after a restart: it must be found on the tracker
      const again = await file({});
      assert.equal(created.length, 1);
      assert.equal(again.data.status, 'exists');
      sameLink(again.data.url, LINKS[name]);
      assert.equal((await call()).data.status, 'exists', 'the preview says so too');
    }));

  test(`${name}: a repeat is caught even before the tracker's search has caught up`, () =>
    tracker(name, { closed: true }, async ({ call, file, created }) => {
      await file({});
      assert.equal((await file({})).data.status, 'exists');
      assert.equal(created.length, 1);
    }));

  test(`${name}: a closed issue does not hide a failure that came back`, () =>
    tracker(name, {}, async ({ call, file, created, state }) => {
      await file({});
      forgetCreated();
      state.closed = true;
      assert.equal((await file({})).data.status, 'created');
      assert.equal(created.length, 2);
    }));

  test(`${name}: a token without write access names the permission, never the token`, async () => {
    for (const createStatus of [401, 403]) {
      await tracker(name, { createStatus }, async ({ call, file }) => {
        const { text, isError } = await file({});
        assert.equal(isError, true);
        assert.match(text, { github: /Issues: write/, jira: /Create issues/, linear: /LINEAR_API_KEY/ }[name]);
      });
    }
  });

  test(`${name}: missing settings are named, without any request`, async () => {
    const needed = { github: 'GITHUB_TOKEN', jira: 'JIRA_API_TOKEN', linear: 'LINEAR_API_KEY' }[name];
    for (const variable of [needed, 'PW_MCP_ISSUE_TARGET']) {
      await tracker(name, { env: { [variable]: undefined } }, async ({ call, file, requests }) => {
        const { text, isError } = await file({});
        assert.equal(isError, true);
        assert.match(text, new RegExp(variable));
        assert.deepEqual(requests, []);
      });
    }
  });

  test(`${name}: a redirect is refused, so the token stays with the tracker`, async () => {
    const seen = [];
    const other = http.createServer((req, res) => { seen.push(req.url); res.end('{}'); });
    await new Promise((r) => other.listen(0, '127.0.0.1', r));
    await tracker(name, { redirect: `http://127.0.0.1:${other.address().port}/x` }, async ({ call, file }) => {
      assert.equal((await file({})).isError, true);
    });
    other.close();
    assert.deepEqual(seen, []);
  });
}

test('no tracker configured names the variables to set', () =>
  tracker('github', { env: { PW_MCP_ISSUE_TRACKER: undefined } }, async ({ call, file }) => {
    const { text, isError } = await call();
    assert.equal(isError, true);
    assert.match(text, /PW_MCP_ISSUE_TRACKER/);
    assert.match(text, /PW_MCP_ISSUE_TARGET/);
  }));

test('github: the open issue is found when its label was dropped, and pull requests are skipped', () =>
  tracker('github', { labelsDropped: true }, async ({ call, file, created, state }) => {
    await file({});
    forgetCreated();
    state.extra = [{ number: 1, html_url: 'https://github.com/acme/shop/pull/1', body: created[0].body, pull_request: {} }];
    assert.equal((await file({})).data.url, LINKS.github);
    assert.equal(created.length, 1);
  }));

test('jira: the description is a valid Atlassian document and the address must be https', async () => {
  await tracker('jira', {}, async ({ call, file, created }) => {
    await file({});
    const { description, project, issuetype, labels } = created[0].fields;
    assert.deepEqual([project, issuetype], [{ key: 'SHOP' }, { name: 'Bug' }]);
    assert.equal(labels.every((label) => !/\s/.test(label)), true);
    assert.equal(description.type, 'doc');
    assert.equal(description.version, 1);
    assert.deepEqual([...new Set(description.content.map((node) => node.type))].sort(), ['codeBlock', 'heading', 'paragraph']);
    for (const node of description.content) for (const child of node.content) assert.ok(child.text.length > 0);
    assert.doesNotMatch(JSON.stringify(description), /```/);
  });
  for (const JIRA_BASE_URL of ['http://jira.example.com', 'not a url']) {
    await tracker('jira', { env: { JIRA_BASE_URL } }, async ({ call, file }) => assert.match((await call()).text, /https/));
  }
});

test('linear: errors that arrive with HTTP 200, and an unknown team, are reported', async () => {
  await tracker('linear', { graphqlErrors: true }, async ({ call, file }) => {
    const { text, isError } = await file({});
    assert.equal(isError, true);
    assert.match(text, /Authentication required/);
  });
  await tracker('linear', { noTeam: true }, async ({ call, file }) => assert.match((await file({})).text, /No Linear team/));
});

test('a target that is not the expected shape never reaches a query', async () => {
  for (const [name, target] of [['github', 'acme/shop/../x'], ['github', '../..'], ['jira', 'A" OR project = "B'], ['linear', 'EN G']]) {
    await tracker(name, { env: { PW_MCP_ISSUE_TARGET: target } }, async ({ call, file, requests }) => {
      assert.match((await call()).text, /PW_MCP_ISSUE_TARGET/);
      assert.deepEqual(requests, []);
    });
  }
});

test('nothing to report, a wrong index and a restricted server are refused', async () => {
  await tracker('github', { noRun: true }, async ({ call, file }) => assert.match((await call()).text, /run-test|load-report/));
  await tracker('github', { failures: [] }, async ({ call, file }) => assert.match((await call()).text, /No failure/));
  await tracker('github', {}, async ({ call, file, requests }) => {
    assert.match((await call({ index: 5, confirm: true })).text, /1 failure/);
    assert.match((await call({ confirm: true }, { restricted: true })).text, /not available on this server/);
    assert.deepEqual(requests, []);
  });
});

test('confirm: true still asks the person when the client can, and a no creates nothing', () =>
  tracker('github', {}, async ({ call, file, created }) => {
    const ask = createConfirmWrite({ tool: 'report-issue', sessionCapabilities: { elicitation: { form: {} } }, mode: 'auto' });
    await assert.rejects(file({}, { confirmWrite: ask }), (error) => {
      assert.ok(error instanceof ConfirmationPending);
      assert.match(JSON.stringify(error.result), /acme\/shop/);
      assert.doesNotMatch(JSON.stringify(error.result), /SECRET/);
      return true;
    });
    assert.equal((await file({}, { confirmWrite: async () => 'declined' })).data.declined, true);
    assert.deepEqual(created, []);
  }));

test('confirm files only the issue that was previewed', () =>
  tracker('github', {}, async ({ call, store, created }) => {
    const shown = await call();
    assert.match(shown.text, new RegExp(`preview: "${shown.data.preview}"`));
    const noCode = await call({ confirm: true });
    assert.equal(noCode.data.status, 'preview');
    const run = store.lastRun;
    store.setLastRun({ ...run, result: { ...run.result, failures: [failure({ title: 'internal customer ACME data' })] } });
    const changed = await call({ confirm: true, preview: shown.data.preview });
    assert.equal(changed.data.status, 'preview');
    assert.match(changed.text, /not the issue that was previewed/);
    assert.deepEqual(created, []);
  }));

test('two confirms at the same time file one issue', () =>
  tracker('github', {}, async ({ call, created }) => {
    const { preview } = (await call()).data;
    const both = await Promise.all([call({ confirm: true, preview }), call({ confirm: true, preview })]);
    assert.equal(created.length, 1);
    assert.deepEqual(both.map((r) => r.data.status).sort(), ['created', 'exists']);
  }));
