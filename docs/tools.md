# Tool reference

[← README](../README.md) · [Hosted endpoint](hosted-endpoint.md) · [Development](development.md)

Every argument of the twenty-three tools, with example output. Over stdio the server starts with the
core tools; `load-tools` turns on the others (`--tools=all` lists them all). The short list is in the
[README](../README.md#-tools).

## Structured results

Every result carries a JSON object (`structuredContent`) next to the Markdown, so an
agent or app can read verdicts, counts and `file:line` positions without parsing text.
All of them have `ok` (`false` when the call failed or the tests it ran failed) and,
on a failed call, `error: { kind, message, hint, details }`. Every successful result also has
`report`, the same Markdown as the text, because some clients (Claude Code, for example) show
the model only the structured part. If yours shows both, `PW_MCP_RESULT_REPORT=0` drops it. These tools add their own fields,
described by each tool's `outputSchema`:

| Tool | Fields |
| --- | --- |
| `run-test`, `get-run-status` | `run`: `passed`, `failed`, `flaky`, `skipped`, `durationMs`, `exitCode`, `partial`, `failures[]` (`file`, `line`, `title`, `project`, `kind`, `message`, `tracePath`); `runId` and `status` for background runs |
| `get-failure` | `failure` (as above, plus `expected` and `actual`), `index`, `total` |
| `list-tests` | `tests[]` (`file`, `line`, `title`, `project`), `total`, `truncated` |
| `diagnose-flaky` | `verdict` (the worst one), `tests[]` with `verdict`, `passed`, `failed` per test |
| `suggest-fix` | `fix` (`file`, `line`, `before`, `after`, `kind`, `confidence`, `why`, `alternatives`), `applied`, `verified`, `declined` |
| `audit-accessibility` | `url`, `actions`, `violations[]` (`id`, `impact`, `help`, `helpUrl`, `count`, `elements`: locators of the first 10) |
| `audit-performance` | `url`, `actions`, `metrics[]` (`id`, `value`, `unit`, `rating`, `budget`, `overBudget`) |
| `check-links` | `url`, `pages`, `links[]` (`url`, `problem`: `broken`, `missing-section`, `redirected` or `unchecked`, `reason`, `httpStatus`, `finalUrl`, `foundOn`, `foundOnCount`), `total`, `truncated` |
| `audit-tests` | `findings[]` (`file`, `line`, `rule`, `severity`, `message`, `fix`, `test`), `total`, `truncated`, `applied`, `verified` |
| `bisect-failure` | `status` (`found`, `ambiguous`, `max-steps`, `not-failing`, `good-fails`), `firstBad` (`sha`, `subject`, `author`, `date`, `files`), `steps[]` (`commit`, `verdict`, `note`) |
| `validate-selector` | `url`, `actions`, `valid`, `matches`, `locator` (a verified unique locator when exactly one element matches), `httpStatus` |

`inspect-page` adds `url`, `actions`, `matches` and `httpStatus` without declaring a schema.
`actions` is `{ passed, total }`, the page steps that ran, and is there when you passed steps.

Error kinds tell an agent what to do next: `INVALID_INPUT` (fix the arguments),
`INVALID_PATH` (a file or folder outside the project or missing), `TIMEOUT` (an element never
became ready, or the whole call ran past `timeoutMs`), `NAVIGATION_FAILED` (a redirect loop, a
port browsers refuse, a rejected certificate), `SERVER_NOT_RUNNING` (connection refused or the
host does not resolve: start the app), `NO_PLAYWRIGHT` (install the browsers) and
`BROWSER_CRASH`. A failed action also reports the page URL at that moment and the last lines
of Playwright's call log, which name what blocked it (for example, another element that
intercepts pointer events).

Arguments a tool does not have are ignored and named at the top of the result, with the
closest real name (`waitfor` → `waitFor`).

The schemas add about 2.5k tokens to the tool list. `PW_MCP_OUTPUT_SCHEMAS=0` leaves them
out; results still carry the same fields.

## Page state: signed-in pages, headers and steps

`inspect-page`, `validate-selector`, `compare-visual-state`, `audit-accessibility` and
`audit-performance` accept the same page-state arguments (`suggest-fix` accepts
`storageState` and `headers` for a live `url`):

| Argument | Type | Description |
| --- | --- | --- |
| `storageState` | string | Path inside the project to a Playwright storageState JSON (cookies + localStorage), e.g. `playwright/.auth/user.json` from your setup project. Defaults to `PW_MCP_STORAGE_STATE` |
| `headers` | object | Extra HTTP headers for every request, e.g. `{ "Authorization": "Bearer …" }` |
| `actions` | array | Up to 20 steps run in order after load: `{ "type": "click" \| "dblclick" \| "hover" \| "fill" \| "press" \| "check" \| "uncheck" \| "select" \| "wait" \| "goto" \| "upload" \| "drag" \| "dialog", "locator"?, "value"?, "url"?, "ms"?, "files"?, "to"? }`. Locators use Playwright syntax, e.g. `getByRole('button', { name: 'Open settings' })`; reach into an iframe with `frameLocator('#checkout').getByLabel('Card number')` or `locator('#checkout').contentFrame()…`. Each call opens a fresh browser, so a login belongs in the same `actions` list (or use `storageState`); end with a `wait` on something the target state shows. A popup or new tab (an OAuth or payment window) is reached with `{ "type": "switchTab", "value"?: "last" \| "first" \| "2" \| "accounts.google" }`: the newest tab by default, a 1-based number, or text in the tab's URL or title; later steps and the inspection run there, and the result lists every open tab |
| `actionTimeoutMs` | number | How long each action waits for its element to be visible, enabled and uncovered (default `10000`, max `120000`). Keep `timeoutMs` above the total |
| `routes` | array | Up to 20 network mocks applied before the page loads, first match wins: `{ "url": "**/api/cart", "method"?, "status"?, "json"? \| "body"?, "contentType"?, "headers"?, "abort"?, "delayMs"? }`. `json`, `body` or `status` fulfils the request, `abort: true` fails it, and `delayMs` alone slows the real request |
| `viewport` | object | `{ "width": 390, "height": 844 }` (default 1280×720) |
| `blockWrites` | boolean | Abort every POST, PUT, PATCH and DELETE that no `routes` mock or HAR answers, so steps against a real environment cannot place an order or delete data. The result lists the blocked requests. `PW_MCP_BLOCK_WRITES=1` turns it on by default |
| `blockResources` | array | Skip requests for speed and privacy: any of `image`, `media`, `font`, `stylesheet`, `trackers` (common analytics, tag and ad hosts such as Google Analytics, Tag Manager, Hotjar, Segment). `routes` mocks and a HAR still answer first. The result counts the skipped requests. `PW_MCP_BLOCK_RESOURCES=image,font,trackers` sets a default |
| `offline` | boolean | Go offline once the page has loaded, before `actions` run, to check offline banners, retry buttons and cached views |
| `har` | object | `{ "path": "tests/fixtures/cart.har", "mode"?: "replay" \| "record", "url"?: "**/api/**", "notFound"?: "abort" \| "fallback" }`. `replay` (default) answers matching requests from the file, `record` saves the page's traffic to it. The file and its folder must be inside the project. `routes` mocks still win over the HAR |
| `browser` | `chromium` \| `firefox` \| `webkit` | Browser engine (default `chromium`; the engine must be installed with `npx playwright install`). `audit-performance` is Chromium-only, and WebKit is refused while private addresses are blocked |
| `device` | string | A Playwright device preset such as `iPhone 15`, `Pixel 7` or `iPad Pro 11`: its viewport, user agent, pixel ratio and touch. The engine stays `browser`'s (Firefox has no mobile emulation); `viewport` still overrides the size. An unknown name lists close matches |
| `channel` | `chrome` \| `chrome-beta` \| `msedge` \| `msedge-beta` | Run the installed Google Chrome or Microsoft Edge instead of bundled Chromium (`npx playwright install chrome` or `msedge`). Chromium engine only; not on the hosted endpoint |
| `connect` | string | Use a remote browser instead of launching one: a Playwright server endpoint `ws://…` / `wss://…` (`npx playwright run-server`, Browserless, Moon, a device cloud's Playwright endpoint), or `cdp:` + a Chrome DevTools URL (`cdp:http://localhost:9222`, Chromium only). `{{env:NAME}}` tokens are filled from the environment (`E2E_*`, `TEST_*`, `PW_*`, `PLAYWRIGHT_*`, `LOGIN_*`), so an access key never goes through chat. A `connect` URL the agent passes may only carry `{{env:…}}` values to `localhost`, the host of `PW_MCP_CONNECT`, or a host listed in `PW_MCP_CONNECT_HOSTS`. Defaults to `PW_MCP_CONNECT`. Not with `channel`; local server only |

Steps act on the real page: a click can submit a form or delete a record. The page tools are therefore
not marked read-only (0.18.1+), and a client may ask before it runs them.

**Upload files** (0.19.0+) with `{ "type": "upload", "locator": "getByLabel('CV')", "files": ["tests/fixtures/cv.pdf"] }`:
1 to 10 files inside the project, 10 MB each. The locator is a file input, or a button that opens a
file chooser. Hidden files and folders (`.env`, `.git`, `.auth`), `*.env`, private keys and saved logins are
refused by name and by content, so a page cannot easily talk the agent into sending them. Other secrets,
such as a password in a plain text file, are not recognized. Not available on the hosted endpoint.

**See the page** (0.19.0+): `inspect-page` with `"screenshot": true` also returns the visible page as an image, after
the steps. Password and one-time-code fields are painted black, also after a "show password" button. The picture is left out, with a note, when it is
over 1 MB, and a copy goes to `.playwright-e2e-mcp/screens/` (git-ignored, newest 20). `get-failure` takes
`"screenshot": true` too and returns the one Playwright saved (`use: { screenshot: 'only-on-failure' }`), unless it is over 1 MB or 8000 pixels long. Off by
default, because an image costs tokens.

**Drag and drop** (0.19.0+): `{ "type": "drag", "locator": "getByText('Card')", "to": "getByTestId('done')" }`.

**Browser dialogs** (`alert`, `confirm`, `prompt`; 0.19.0+): `{ "type": "dialog", "value": "accept" }`, `"dismiss"` or
`"accept:Ann"` to type into a prompt. It answers the next dialog, so put it **before** the step that
opens one. One step can open several dialogs, but only the first can be answered; the others are dismissed and
the result says so. An `alert` needs no step. In `save-login`, the text after `accept:` may hold `{{env:NAME}}`.

Mocks make states that are hard to reach easy to inspect, audit or measure: the error
banner after a 500, the empty list, the spinner of a slow API, the page without a
third-party script. The response says how many requests each mock handled and flags a mock
that matched nothing, which usually means a wrong glob:

```json
"routes": [
  { "url": "**/api/cart", "json": { "items": [] } },
  { "url": "**/api/checkout", "method": "POST", "status": 500, "body": "boom" },
  { "url": "**/googletagmanager.com/**", "abort": true }
]
```

A HAR makes a page repeatable: record it once against a working backend
(`"mode": "record"`), then replay it so the page renders the same data offline or in CI.
The same file works in a spec with `page.routeFromHAR()`.

A failing step reports which one failed and how many ran. When the page lands on a login
screen, the response says so and suggests `storageState`.

A remote browser makes the page tools work against a browser grid or device cloud:

```json
{ "url": "https://staging.example.com", "connect": "wss://cloud.example.com/playwright?key={{env:E2E_GRID_KEY}}" }
```

The Playwright server's version must match the project's Playwright (the error says so
when it does not). The endpoint and its query are left out of results and logs.

## `run-test`

In a Python project (pytest-playwright, no Node Playwright) the same arguments run `python -m pytest`: `grep` becomes `-k`, `browser` becomes `--browser`, `retries` needs pytest-rerunfailures, and `args` accepts `-x`, `--maxfail=N`, `--headed`, `--slowmo=MS`, `--browser-channel=…`, `--device=…`, `-m=EXPR`, `--reruns=N` and `-n=N`. See [Python projects](../README.md#-python-projects-pytest-playwright).

| Argument | Type | Description |
| --- | --- | --- |
| `projectRoot` | string | Project directory inside the configured root (default: server working directory) |
| `testFiles` | string[] | Files/directories relative to the root; `file:line` supported (and pytest node ids such as `tests/test_cart.py::test_add` in a Python project). Omit to run everything |
| `grep` | string | Only run tests whose title matches this regex |
| `browser` | `chromium` \| `firefox` \| `webkit` | Playwright project to run (matched against config project names) |
| `headed` | boolean | Visible browser window |
| `timeoutMs` | number | Hard wall-clock limit for the run (default `120000`); the whole process tree is killed past it and **partial results are returned** |
| `testTimeoutMs` | number | Per-test timeout passed to Playwright |
| `workers` / `retries` | number | Passed through to Playwright |
| `config` | string | `playwright.config` path **or 1-based index** when the project has several |
| `retryOnFailure` | boolean | Auto-retry failures **once** before reporting them (default `true`; ignored when `retries` is set) |
| `lastFailed` | boolean | Only re-run tests that failed in the previous run (Playwright `--last-failed`) — the fast fix → re-run loop |
| `changed` | boolean \| string | Only test files affected by changes (Playwright `--only-changed`, which follows imports): `true` for uncommitted changes, or a git ref such as `origin/main` or `HEAD~3`. Not for pytest projects |
| `args` | string[] | Extra Playwright flags from an allowlist (`--repeat-each=N`, `--max-failures=N`, `--update-snapshots`, `--shard=1/3`, `--trace=on`, …); values go after `=` and are checked, and flags that take a path, such as `--config` or `--output`, are rejected |
| `background` | boolean | Return a run id at once; poll `get-run-status` for progress and the result |

Progress: clients that send a progress token get a notification as each test finishes
(`3/12 tests done, 1 failed`). Every run is appended to the local history used by
`analyze-history`.

Flakiness handling: by default the server injects `--retries=1` (unless the config
already sets `retries`), so a test that passes on the retry is reported as **flaky**,
not failed. Traces are captured automatically (`--trace=retain-on-failure`) so
`get-failure` can show the DOM at the moment of failure.

Example result:

```markdown
## Playwright run — ❌ FAILED

**Command:** `playwright test --config playwright.config.ts tests/checkout.spec.ts --reporter=json`
**duration 4.2s · exit 1 · config `playwright.config.ts`**

| passed | failed | flaky | skipped | duration |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 1 | 0 | 0 | 1.1s |

### ❌ 1 failing test(s)

### 1 of 1. checkout.spec.ts › pays with card
**File:** `checkout.spec.ts:5`  |  **failed · server-unreachable**

### ⚠️ SERVER_NOT_RUNNING
Your app (dev server) does not appear to be reachable. Start it in another terminal
(e.g. npm run dev / npm start), keep it running, then retry — or configure `webServer`
in playwright.config.* so Playwright starts it automatically.
```

## `get-failure`

| Argument | Type | Description |
| --- | --- | --- |
| `index` | number | 1-based failure index from the last run (default `1`) |
| `screenshot` | boolean | Also return the screenshot Playwright saved for this failure, unmasked (default `false`, 0.19.0+) |
| `projectRoot` | string | Only used when re-reading the stored report |

Returns the message/code frame, expected vs actual, stack, failure kind with a
diagnosis, the test's console output, **the DOM snapshot from the Playwright trace
(plus the failed action, its selector, and the action log leading up to it)**,
**the network requests that failed** (4xx/5xx, dead endpoints, no-response — with
method, URL, status and resource type), **the console errors/warnings the page
logged before the failure**, a **possible hydration race** (a click or fill that ran
while the page's scripts were still downloading, before the step that failed) and
**hydration errors** from the console, and
numbered next steps (re-run this single test by `file:line`, headed/debug mode,
`validate-selector` when the message mentions a locator, …).

## `inspect-page`

| Argument | Type | Description |
| --- | --- | --- |
| `url` | string | Full http(s) URL to open (required) |
| `view` | `elements` \| `locators` \| `aria` | `locators` (default) returns a compact map of interactive elements with verified locators, repeated blocks such as product cards shown once; `aria` the accessibility snapshot of the page (or of `selector`) with a ready `toMatchAriaSnapshot` assertion; `elements` the full DOM inventory with boxes and attributes (the default when `selector` is set) |
| `projectRoot` | string | Project whose Playwright launches the browser |
| `selector` | string | Inspect matches of this selector instead of the whole DOM |
| `waitFor` | string | Wait for a selector (CSS or `text=…`) before inspecting. Without it (or a final `wait` step), the page gets up to 5 seconds to settle first (0.19.1+) |
| `waitUntil` | `load` \| `domcontentloaded` \| `networkidle` | Navigation wait condition |
| `screenshot` | boolean | Also return the visible page as an image, password fields masked (default `false`) |
| `includeHtml` | boolean | Include the rendered HTML (capped) |
| `maxHtmlChars` | number | HTML cap, default `20000` |
| `timeoutMs` | number | Overall limit, default `45000` |
| `storageState` / `headers` / `actions` / `routes` / `blockWrites` / `har` / `browser` / `device` / `channel` / `viewport` | — | [Page state](#page-state-signed-in-pages-headers-and-steps) |

Each element comes with Playwright locators that were **checked on the page** to resolve to
exactly that element, best first (role + accessible name, test id, label, placeholder, text,
then CSS), plus its unique CSS selector, visibility, box and text. Console messages are
captured, errors first. A locator map looks like:

```markdown
1. `getByRole('button', { name: 'Proceed to checkout' })` — button "Proceed to checkout" · also `getByTestId('checkout-btn')`
2. `getByLabel('Search')` — searchbox "Search"
```

On a server-rendered page the result also has a **Hydration** line: the framework (Next.js,
Nuxt, Remix, React Router, Gatsby, Astro, SvelteKit, Angular, Vue), whether the HTML came from
the server, and how long controls were on screen before the framework hydrated them, with the
wait a test should add:

```markdown
**Hydration:** ⚡ Next.js, server-rendered: controls were on screen **1180 ms** before they were hydrated. A test that clicks in that window passes the step and nothing happens.
> Wait in tests: mark the app ready with `useEffect(() => { document.documentElement.dataset.hydrated = 'true' }, [])` in the root layout, then start each test with `await expect(page.locator('html[data-hydrated]')).toBeAttached()`.
```

A page that has not hydrated after 5 s is reported as such (usually a script error, see the
console). SvelteKit, Angular and Qwik give no public sign of hydration, so the gap is not
measured for them. The structured result carries it as `hydration`.

`view: "aria"` returns the page's structure as Playwright sees it, and the assertion that
locks it in a test:

```ts
await expect(page.locator("#cart")).toMatchAriaSnapshot(`
  - list:
    - listitem: Real item
`);
```

## `list-tests`

| Argument | Type | Description |
| --- | --- | --- |
| `projectRoot` | string | Project directory |
| `config` | string | Config path or 1-based index |
| `testDir` | string | Restrict scanning to a directory (must stay inside the project) |
| `filter` | string | Case-insensitive substring filter on `file › title` |
| `limit` | number | Max tests returned, default `500` |

Uses `playwright test --list` when Playwright works, and **falls back to a source scan**
(keeping the reason) when the install or a spec file is broken.

## `validate-selector`

| Argument | Type | Description |
| --- | --- | --- |
| `url` | string | Live page to test against (required) |
| `selector` | string | CSS, a Playwright selector (`text=`, `role=`, `>>`) or a locator expression such as `getByRole('button', { name: 'Save' }).first()` (required) |
| `waitFor` | string | Wait for this selector to be visible before counting, for elements that render late (without it, or a final `wait` step, the page gets up to 5 seconds to settle first, 0.19.2+) |
| `projectRoot` | string | Project whose Playwright launches the browser |
| `timeoutMs` | number | Overall limit, default `45000` |
| `storageState` / `headers` / `actions` / `viewport` | — | [Page state](#page-state-signed-in-pages-headers-and-steps) |

Locator expressions are parsed into a whitelisted call chain (`getByRole`, `getByText`,
`getByLabel`, `getByPlaceholder`, `getByAltText`, `getByTitle`, `getByTestId`, `locator`,
`first`, `last`, `nth`, `filter`, and `frameLocator` / `contentFrame` for iframes) and are
never evaluated as code. Inside an iframe, the suggested unique locators keep the frame step
in front.

Verdicts: `✅ VALID — N matches` with a sample of matches and a **unique locator** for each,
a strict-mode warning when more than one element matches, a hint when a CSS selector is
brittle (`:nth-child`, long descendant chains, XPath), `✅ VALID — 0 matches` with debugging
advice, or `❌ INVALID` with the parse error.

## `generate-e2e-test`

| Argument | Type | Description |
| --- | --- | --- |
| `description` | string | What the test should cover (required) |
| `pageUrl` | string | Page the test starts on (default: `baseURL` / `webServer.url` from config) |
| `testDir` / `file` | string | Where to write the spec (default: detected `testDir` + `generated/<slug>.spec.ts`); `file` must end in `.spec.*` or `.test.*`. In a pytest-playwright project the test is a Python module, `tests/generated/test_<slug>.py` by default, and `file` must be `test_*.py` or `*_test.py` |
| `write` | boolean | Write the file to disk (default `true`) |
| `overwrite` | boolean | Replace an existing spec at the target path; only specs this tool generated can be replaced |
| `liveInspect` | boolean | Cross-check selectors against the live page (default on when a URL is known) |
| `steps` | array | **Walk the flow**: up to 30 steps in the [`actions`](#page-state-signed-in-pages-headers-and-steps) format, run on the live page before anything is written |
| `assertScope` | string | With `steps`: CSS scope of the end-state accessibility snapshot (default `body`) |
| `storageState` | string | With `steps`: signed-in session for the walk; the spec uses it too (`test.use`) |
| `verify` / `project` / `timeoutMs` | — | With `steps`: run the written spec once (default `true`), in this Playwright project |
| `projectRoot` / `config` | string | As with the other tools |

**With `steps`**, the tool walks the flow on the live page first. If a step's locator does
not work, it stops there, writes nothing and says which step failed. Otherwise it writes a
spec that replays the steps, asserts the URL path and the accessibility snapshot where the
flow landed (headings only when the snapshot is long), and runs it once:

```ts
test('rename in settings', async ({ page }) => {
  await page.goto('http://localhost:3000/account');
  await page.getByRole('button', { name: 'Open settings' }).click();
  await page.getByLabel('Nickname').fill('Ada');

  // End state
  await expect(page.locator("dialog")).toMatchAriaSnapshot(`
    - dialog:
      - heading "Settings" [level=2]
      - text: Nickname
      - textbox "Nickname": Ada
      - button "Save settings"
  `);
});
```

**Without `steps`**, it reads the agent's recent changes (`git status`, falling back to `git diff HEAD~1`,
then recent mtimes), extracts the locators those files actually declare
(`data-testid`, `getByRole`, `aria-label`, `placeholder`, `id`, `name`, element text),
ranks verified-live selectors first, writes a spec built from them, and reports each
selector with its source `file:line`. When the source has no usable selectors, it uses the
verified locators from the live page that best match the description.

## `compare-visual-state`

| Argument | Type | Description |
| --- | --- | --- |
| `url` | string | Page to capture (required) |
| `name` | string | Baseline id, e.g. `checkout-page` (letters, digits, `. _ -`) |
| `action` | `compare` \| `baseline` | `compare` (default) diffs; `baseline` re-captures the reference |
| `selector` | string | Capture just this element |
| `fullPage` | boolean | Capture the full scrollable page |
| `mask` | string[] | Up to 20 selectors or locators painted one flat color in both images, so a clock, an ad slot or a random avatar never counts as a change, e.g. `["#clock", "getByTestId('ad')"]`. Saved with the baseline and reused by later compares; passing different masks warns |
| `tolerance` | number | Percent of pixels that may differ (default `0.1`) |
| `pixelThreshold` | number | Per-pixel channel delta considered different (default `60`) |
| `waitUntil` / `waitFor` / `timeoutMs` | — | As with `inspect-page` |
| `storageState` / `headers` / `actions` / `viewport` | — | [Page state](#page-state-signed-in-pages-headers-and-steps) |

The first call saves a baseline under `.pw-mcp/visual/` (add that to `.gitignore`, or
commit it for CI comparisons). Later calls report changed-pixel counts, **merged
regions** (`(x, y) 120×40 — 1,200 px`), the **average color shift** ("blue → red"),
and write a red-highlighted diff image for review.

## `diagnose-flaky`

| Argument | Type | Description |
| --- | --- | --- |
| `testFiles` | string[] | Tests to diagnose (`file:line` supported). Defaults to the tests that failed in the most recent run |
| `runs` | number | Repetitions, `2–10` (default `3`) |
| `isolate` | boolean | Also tell parallelism bugs from flakiness: repeat fully parallel (`workers` default `4`), then repeat the failing tests with one worker |
| `order` | boolean | Also run the target files in `runs` random orders with one worker (Playwright 1.64+ `--shuffle`), replay a failing order, and name the test it relies on or is broken by |
| `separateProcesses` | boolean | (pytest projects always run one pytest process per repetition; `isolate` there needs pytest-xdist, and `order` is not available) Start a fresh Playwright process per repetition instead of one `--repeat-each` process (slower; for flakes that depend on global setup or a cold start) |
| `browser` / `headed` / `workers` / `config` | — | As with `run-test` |
| `timeoutMs` | number | Hard wall-clock limit **per repetition** (default `120000`); one `--repeat-each` process gets this × `runs` |
| `projectRoot` | string | Project directory |

All repetitions run in **one Playwright process** with `--repeat-each` and
`--retries=0`, so each attempt is honest evidence and the browser and workers
start once instead of once per run (about 25% faster on the integration fixture,
more for suites with expensive setup). A small extra reporter records every
attempt, because Playwright's JSON report keeps only one result per test.

The verdict is **per test**: a table of passes, failures, duration spread and
first error for each test, plus the verdict block for the worst one:

- **❌ CONSISTENTLY FAILING** — failed every run (same error → reproducible bug,
  different errors → still broken, just noisy). Fix it; it is not flaky.
- **⚠️ FLAKY** — some runs passed. Includes `N of M` counts and whether the
  failures share one signature (real intermittent bug) or vary (timing/environment
  instability).
- **✅ NOT REPRODUCING** — passed every re-run; the original failure was one-off.

With `isolate: true` a second table compares each failing test **in parallel**
and **alone**:

| Reading | Meaning |
| --- | --- |
| 🔀 fails only in parallel | Passes every run alone: shared state between tests (same account, DB rows, files, ports). Give each worker its own data or run the file serially |
| ⏱️ flaky even alone | The race is inside the test or the app: missing `await`, asserting before the UI settles |
| ❌ fails alone too | Not a parallelism problem; a real bug |

With `order: true` a third section runs the spec files (not just the failing
lines) in random orders with one worker and `--fully-parallel`, so every test is
scheduled on its own. A test that fails in some orders is replayed in a failing
order; if it fails again it is read as **🔗 order dependent**, otherwise as
**flaky regardless of order**:

```
| `tests/cart.spec.ts:10` checkout lists the book | 2/3 | `4` | 🔗 order dependent … |

**checkout lists the book**
- Relies on: `adds a book to the cart` (ran before it in every passing order, after it in a failing one)
- Reproduce: `npx playwright test tests/cart.spec.ts --workers=1 --fully-parallel --retries=0 --shuffle=4`
```

This is the failure that otherwise reads as "passes alone, fails in the suite".
Set `PW_MCP_SHUFFLE_SEEDS=4,7` on the server to replay given orders, for
example to check a fix.

Each repetition is recorded in the run history, and the last failing run is
stored, so `analyze-history` and `get-failure` work right afterwards.

## `audit-accessibility`

| Argument | Type | Description |
| --- | --- | --- |
| `url` | string | Page to audit (required) |
| `standard` | `wcag2a` \| `wcag2aa` \| `wcag21aa` \| `wcag22aa` \| `best-practice` \| `all` | Rule set (default `wcag22aa`: WCAG 2.0–2.2 level A and AA; `best-practice` adds axe's extra rules; `all` runs every rule) |
| `minImpact` | `critical` \| `serious` \| `moderate` \| `minor` | Hide violations below this impact |
| `selector` | string | Audit only this part of the page |
| `waitFor` / `waitUntil` / `timeoutMs` | — | As with `inspect-page` (`waitUntil` default `load`, `timeoutMs` default `60000`) |
| `storageState` / `headers` / `actions` / `viewport` | — | [Page state](#page-state-signed-in-pages-headers-and-steps) |

axe-core (the engine behind Lighthouse's accessibility score) is bundled and
evaluated inside the page, so a Content-Security-Policy does not block it.
Example output:

```
## ♿ 3 accessibility violations (2 critical, 1 serious)

### 1. critical · `button-name`: Buttons must have discernible text (WCAG 4.1.2)
1 element · https://dequeuniversity.com/rules/axe/4.14/button-name
- `getByTestId('go')`: Element does not have inner text that is visible to screen readers

### 3. serious · `color-contrast`: Elements must meet minimum color contrast ratio thresholds (WCAG 1.4.3)
- `getByText('Low contrast')`: Element has insufficient color contrast of 2.32 (foreground color: #aaaaaa, …). Expected contrast ratio of 4.5:1
```

It ends with an `@axe-core/playwright` check for the spec, so the page stays fixed.

## `audit-performance`

| Argument | Type | Description |
| --- | --- | --- |
| `url` | string | Page to measure (required) |
| `throttle` | `none` \| `mobile` | `mobile` is Lighthouse's phone preset: 412×823 touch viewport, 4x CPU slowdown, slow 4G. Default `none` (desktop, unthrottled) |
| `cpuSlowdown` | number | Override the CPU slowdown factor (1–20) |
| `runs` | number | Load the page 1–5 times and report the median (default `1`); the LCP range is shown. Without `timeoutMs`, runs that would pass 45 s in total are skipped and the result says so, because many MCP clients drop a call after 60 s |
| `budgets` | object | `{ lcpMs, cls, inpMs, tbtMs, fcpMs, ttfbMs, transferKb, requests }`, any subset. With budgets the verdict is pass/fail; without, metrics are rated against Google's thresholds |
| `settleMs` | number | Keep observing after load for late images and shifts (default `1500`) |
| `waitFor` / `waitUntil` / `timeoutMs` | — | As with `inspect-page` (`waitUntil` default `load`, `timeoutMs` is per run; by default the whole audit gets `45000`) |
| `storageState` / `headers` / `actions` / `routes` / `viewport` | — | [Page state](#page-state-signed-in-pages-headers-and-steps). Clicks and key presses in `actions` are measured as interactions (INP) |

The metrics come from the browser's own performance entries (the same ones Lighthouse and
the `web-vitals` library read) and the bytes from the DevTools protocol, so cross-origin
sizes count too. Example output:

```
## ⚡ 3 of 6 metrics need work (CLS, INP, TBT)

| Metric | Value | Rating |
| --- | --- | --- |
| LCP · largest contentful paint | 412 ms | 🟢 good |
| CLS · cumulative layout shift | 0.109 | 🟠 needs improvement |
| INP · slowest interaction (lab) | 360 ms | 🟠 needs improvement |
| TBT · total blocking time | 306 ms | 🟠 needs improvement |

### What to fix
- **CLS 0.109**: these moved: `getByRole('img', { name: 'Summer sale' })`, `getByRole('button', { name: 'Add to cart' })`. Reserve their space (…)
- **TBT 306 ms** from 2 long task(s), the longest 404 ms: split or defer JavaScript.
- **INP 360 ms** on pointerdown on button: the handler blocks the next paint; yield (…)

### Network
**Transfer:** 302 kB in 4 requests · DOM: 13 nodes · JS heap: 10.0 MB
**Render-blocking:**
- stylesheet `http://localhost:4173/style.css` · 324 ms
```

It ends with a Playwright test that asserts LCP and CLS stay within budget. These are lab
numbers from one headless Chromium; field data (CrUX, RUM) can differ.

## `check-links`

| Argument | Type | Description |
| --- | --- | --- |
| `url` | string | Page to start from (required) |
| `maxPages` | number | Same-site pages to read for links, 1–500 (default `50`). Links beyond that are still checked, and the result says how many pages were not read |
| `timeoutMs` | number | Overall limit (default `45000`, because many MCP clients drop a call after 60 s). When it runs out, the result says how many links were not checked |

Follows the links of a site from one page and requests each address once. `www.` and the bare
domain count as the same site; links to other sites are checked but not followed.

| Result | Meaning |
| --- | --- |
| Broken | Not found, a server error, an unknown website or an expired certificate |
| Missing section | A `#section` link to a page whose HTML has no such `id` |
| Goes somewhere else | A link within the site that redirects to another page. For other sites, only a deep link that now opens their home page |
| Could not check | The site wants a login, refuses automated requests or did not answer. Not proof of a broken link |

`ok` is `false` when a link is broken or a section is missing. Example output:

```
## 🔗 1 broken link, 1 missing section

**Start:** https://example.com/  |  **Pages read:** 12  |  **Links checked:** 48

### ❌ Broken (1)
- `https://example.com/gone`: page not found (HTTP 404). On `https://example.com/`, `https://example.com/about`

### 🔎 Missing section (1)
- `https://example.com/about#team`. On `https://example.com/`
```

It sends plain GET and HEAD requests without cookies, so it sees what a signed-out visitor sees and
needs no browser. Links that only JavaScript adds are not seen; the result names pages that look
like that. It does not read `robots.txt`, and it opens every link it finds, so on a development
server without a login avoid sites where opening an address changes data.

## `suggest-fix`

| Argument | Type | Description |
| --- | --- | --- |
| `index` | number | 1-based failure index from the last run (default `1`) |
| `apply` | boolean | Write the fix into the spec (default `false`: return the diff only) |
| `verify` | boolean | After applying, re-run the test and revert the file if it still fails (default `true`) |
| `verifyAllProjects` | boolean | Re-run on every project in `playwright.config` (e.g. chromium, firefox and webkit), not just the one that failed, and revert unless all pass, so a fix that only works in one browser is never kept. Not for pytest projects |
| `allowExpectationUpdate` | boolean | Allow applying a changed expected text/value (default `false`, since it can hide a real regression) |
| `candidate` | number | For a strict mode violation, which of the listed matches the test meant (1-based) |
| `url` | string | Heal against this live page instead of the DOM snapshot in the failure trace |
| `storageState` / `headers` | — | For `url`, as in [Page state](#page-state-signed-in-pages-headers-and-steps) |
| `config` / `timeoutMs` / `projectRoot` | — | As with `run-test` |

Python (pytest-playwright) failures get the same three fixes. The locator in the error is
read in Python syntax, and the replacement is written back in Python syntax
(`page.get_by_role("button", name="Checkout")`); the verify run uses pytest.

Before writing, the server asks you to confirm the diff when your client supports MCP
elicitation (see [Asking before changing files](#asking-before-changing-files)).

Three kinds of fix:

- **Ambiguous locator.** A strict mode violation ("resolved to 2 elements") lists each match
  with the unique locator Playwright computed for it. When the broken locator matched by
  substring (`name: 'Save'` hitting *Save* and *Save draft*), the exact-name match is picked
  with `high` confidence. When the matches are equal (the same *Home* link in the header and
  the footer), they are listed and you choose with `candidate`.
- **Locator drift.** The broken locator is read from the error, its words are matched
  (with synonyms such as *btn → button*, *checkout → proceed to checkout*) against every
  element in the DOM at failure, and the best match's verified-unique locator replaces it.
  Confidence is `high` when the match is clear, `medium` otherwise.
- **Changed copy.** For `toHaveText`, `toContainText`, `toHaveValue`, `toHaveTitle`,
  `toHaveURL` and `toHaveAttribute`, it proposes the value the page actually showed. It is
  only applied with `allowExpectationUpdate: true`.

The response is a unified diff. With `apply: true` the file is written only if it has not
changed since the failure, the single test is re-run (same project, no retries), and the
edit is reverted when it is still red. If nothing on the page shares the locator's
distinctive words, it refuses and reports that the element is most likely **missing**.

## `get-run-status`

| Argument | Type | Description |
| --- | --- | --- |
| `runId` | string | Run id from `run-test` with `background: true` (default: the most recent run) |
| `waitSeconds` | number | Wait up to this long (max 55) for the run to finish |
| `cancel` | boolean | Stop the run and kill its browsers |

While running it reports tests done / total and failures so far; once finished it returns
the full `run-test` result, which also becomes the last run for `get-failure` and
`suggest-fix`. The 20 most recent runs are kept in memory.

## `analyze-history`

| Argument | Type | Description |
| --- | --- | --- |
| `view` | `flaky` \| `patterns` \| `slow` \| `trend` \| `commits` \| `test` | `flaky` (default) ranks unstable tests; `patterns` groups failures by kind and normalized error; `slow` lists tests by median duration and flags ones that got slower; `trend` shows failed and flaky executions per day; `commits` names the first bad commit of each failing or flaky test; `test` shows one test's timeline |
| `test` | string | Substring of a test's file or title (filters every view) |
| `lastRuns` | number | How many recent runs to analyze (default `30`) |
| `limit` | number | Max rows (default `15`) |
| `source` | `local` \| `cloud` \| `both` | Only with a shared history server: `both` (default then) merges this machine's runs with CI runs from it; `local` or `cloud` for one side. Without one it is always `local` |

Every `run-test`, `diagnose-flaky`, `suggest-fix` and `load-report` run appends a line to
`<project>/.playwright-e2e-mcp/history.jsonl` (the folder carries its own `.gitignore`;
nothing leaves the machine; `PW_MCP_HISTORY=0` turns it off). The flaky view separates
tests that flip between pass and fail, tests that started failing and stayed red
(regressed), and tests that failed every run (broken), each with a `PFFP~` timeline.

**Shared team history (optional, free):** host the [history server](../history-server/README.md)
from this repo, then with `PW_MCP_HISTORY_URL` and `PW_MCP_HISTORY_TOKEN` set, CI jobs upload
their runs (`playwright-e2e-mcp upload`, or the Action's `history-token` input) and this tool
reads them too, filed under the GitHub repository name (`PW_MCP_HISTORY_PROJECT` overrides it).
If the server cannot be reached it falls back to the local history and says so. Without a
token, no request is ever made.

Each run records the commit it tested (from git locally, from the report's metadata for CI
runs). The `commits` view uses that to say where a test went bad: the first failing or flaky
run after its last streak of passes, with the last good commit and a `git diff` to compare
them.

## `audit-tests`

| Argument | Type | Description |
| --- | --- | --- |
| `testDir` | string | Audit only this folder (default: the config's `testDir`) |
| `filter` | string | Substring of the file path |
| `minSeverity` | `low` \| `medium` \| `high` | Leave out findings below this (default `low`) |
| `historyRuns` | number | Recent runs of the history to weigh in (default `50`) |
| `limit` | number | Max findings listed (default `50`; the summary counts all) |
| `fix` | boolean | Rewrite the mechanical findings, re-run the touched files, and restore them if the run fails |
| `verify` | boolean | With `fix`: re-run the touched files (default `true`) |
| `config` / `timeoutMs` | — | For the verify run, as with `run-test` |

In a pytest-playwright project it reads `test_*.py` / `*_test.py` with the same rules in Python's
spelling (`wait_for_timeout`, `time.sleep`, `assert loc.is_visible()`, un-awaited calls in
`async def` tests, `force=True`, `query_selector`, `timeout=0`); `fix` rewrites one-shot
asserts to `expect(...)` when the module imports `expect`, and verifies with pytest.

Reads the spec files (no browser, nothing runs unless `fix` is set) and flags the code that
makes tests pass or fail on timing:

| Rule | Severity | Fixed by `fix: true` |
| --- | --- | --- |
| `hard-wait` (`waitForTimeout`), `sleep` (`setTimeout` promise) | high | no: what to wait for instead is a judgement call |
| `non-retrying-assertion`: `expect(await x.isVisible()).toBe(true)`, `expect(await x.textContent()).toBe(…)`, `count()`, `inputValue()`, `getAttribute()`, `page.title()`, `page.url()` | high | yes: `await expect(x).toBeVisible()`, `toHaveText`, `toHaveCount`, `toHaveValue`, `toHaveAttribute`, `toHaveTitle`, `toHaveURL` |
| `missing-await` on a web-first assertion, `expect.poll` or a page action | high | yes: adds the `await` |
| `focused-test` (`.only`) | high | yes: removes `.only` |
| `force-action`, `networkidle`, `act-before-hydration` (a click or fill right after `goto` with no wait in between, only when the project depends on Next.js, Nuxt, Remix, React Router, Astro, SvelteKit, Gatsby, Angular SSR or SolidStart), `element-handle` (`page.$`, `waitForSelector`), `fragile-selector` (XPath, `nth-child`, hashed class names, long CSS chains), `no-timeout` (`timeout: 0`) | medium | no |
| `hardcoded-url` (`goto('http://localhost…')`), `serial-mode` | low | no |

Files are ranked by their findings weighted by the run history: a file whose tests flipped
between pass and fail ranks above a cleaner-looking one that never flaked, and a finding in
a test that flaked is marked 🔥. Run it before `diagnose-flaky` to see the likely cause, or
in review to stop new flake risks.

## `bisect-failure`

| Argument | Type | Description |
| --- | --- | --- |
| `test` | string | The failing spec file (required) |
| `grep` | string | Test title (or part) inside the file. Better than a `:line` suffix, since lines move between commits |
| `project` | string | Playwright project to run in |
| `good` | string | Commit, tag or ref where the test passed (e.g. `v1.4.0`, `HEAD~30`). Default: the newest commit where the run history saw it pass |
| `bad` | string | Where it fails (default `HEAD`) |
| `repeat` | number | Runs per commit, 1–10; any failure marks the commit bad. Raise it for a flaky failure |
| `maxSteps` | number | Commits to test besides the two ends (default `12`, enough for 4,000 commits) |
| `stepTimeoutMs` | number | Limit for each run (default `180000`) |
| `config` | string | As with `run-test` |

It checks out commits in a temporary `git worktree` (your checkout, branch and uncommitted
changes are untouched), links your installed `node_modules` into it, and runs the test
there with retries off. It first confirms the test fails at `bad` and passes at `good`,
then binary-searches the first-parent history. A commit where the test file does not exist
or the project does not run is skipped, as in `git bisect skip`. The report names the first
bad commit with its author, date, changed files and the failure there, and flags it when
the lockfile changed in the range (every step uses your current dependencies).

## `load-report`

| Argument | Type | Description |
| --- | --- | --- |
| `report` | string | A Playwright JSON report inside the project (e.g. `ci-artifacts/results.json`), a folder of blob-report zips from sharded jobs (merged with the project's `playwright merge-reports`), or a CI run URL: `https://github.com/<owner>/<repo>/actions/runs/<id>` `https://<gitlab-host>/<group>/<project>/-/jobs/<id>`, `https://app.circleci.com/pipelines/…/jobs/<number>` or `https://dev.azure.com/<org>/<project>/_build/results?buildId=<id>` (required) |
| `baseline` | string | An earlier run to compare with, in the same forms as `report`: answers "did the fix hold?" (0.20.0+) |
| `traceDirs` | string[] | Folders inside the project where the job's `test-results` artifact was unpacked (default: the report's folder and its parent) |
| `commit` / `branch` | string | Override what the report's metadata says (Playwright records it with `captureGitInfo` or on CI) |
| `record` | boolean | Add the run to the history (default `true`) |
| `timeoutMs` | number | Limit for merging blob reports (default `120000`) |

Given a run URL, it downloads the run's report-like artifacts (names containing
`playwright`, `report`, `blob`, `results`, `trace` or `e2e`) into
`.playwright-e2e-mcp/ci/<run>/` (one folder per attempt when a GitHub run is re-run, emptied
before each download), finds the JSON report or blob reports in them, and takes the
commit, branch and run link from the CI API. It needs a token with read access, set where the
server starts: `GITHUB_TOKEN` or `GH_TOKEN` (e.g. `GITHUB_TOKEN=$(gh auth token)`), or
`GITLAB_TOKEN` (`read_api`) / `CI_JOB_TOKEN`, `CIRCLECI_TOKEN` (a personal API token) or
`AZURE_DEVOPS_TOKEN` (a personal access token with Build: Read). The token is only sent to
github.com, gitlab.com, circleci.com (and its artifact host) or dev.azure.com, to the API set in `PW_MCP_GITHUB_API` / `PW_MCP_GITLAB_API`, or to a GitHub
Enterprise or self-managed GitLab host you list in `PW_MCP_CI_HOSTS` (comma separated, e.g.
`PW_MCP_CI_HOSTS=github.acme.com,gitlab.acme.com`); a URL naming any other host is refused, so
a link planted in a page or log cannot collect your token. Redirects (artifact downloads go to
storage) are followed without the token. From CircleCI it takes the `.json`, `.zip`, `.png`, `.md` and
`.txt` files, one folder per parallel container. Blob reports of several shards are merged. Nothing is fetched unless you pass a URL.

If artifacts do not fit (512 MB in all), the result says INCOMPLETE and names them. A GitHub re-run is
refused until it has finished, since its artifacts are still the old ones, and results that the latest
attempt did not upload itself are pointed out.

Or download the artifacts yourself, for example with
`gh run download <run-id> -n playwright-report -D ci-artifacts`. The CI machine's absolute
paths are mapped onto your checkout, so failures point at local files and get-failure can
open each trace. The run becomes the last run, so the usual loop works on it: `get-failure`,
then `suggest-fix` (which re-runs the fix locally), or `diagnose-flaky`.

**Did the fix hold?** Pass the run that failed as `baseline` and the run after the fix as
`report`. Each test that failed in the baseline gets one verdict: `fixed`, `still-failing` (the
same error, numbers and quoted values aside), `changed-failure`, `flaky` (passed only on a retry)
or `not-run` (skipped, renamed or deleted, so never counted as fixed). Errors on different elements are
different errors. Tests that fail now and did
not before are listed as new failures. To compare a GitHub run with its own re-run, load it before
re-running, then pass the same URL ending in `/attempts/<n>` as `baseline`.

## `rerun-ci`

| Argument | Type | Description |
| --- | --- | --- |
| `run` | string | A GitHub Actions run URL or GitLab job URL (required) |
| `confirm` | boolean | `true` re-runs. Without it the tool only shows which jobs would run (default `false`) |

Re-runs the failed and cancelled jobs of a finished GitHub Actions run, with the jobs that depend
on them, or retries one GitLab job. It runs the **same commit** again, so it tells a flaky failure
from a real one; a new fix has to be pushed first. A run that is still going, or has no failed job,
is left alone.

The first call is always a preview. With `confirm: true` the person is still asked when the client
can show a question (see [Asking before changing files](#asking-before-changing-files)). It needs a
token that may write: `GITHUB_TOKEN` with "Actions: write" (classic tokens: `repo`), or
`GITLAB_TOKEN` with the `api` scope; `CI_JOB_TOKEN` cannot retry jobs. The token goes only to the
hosts `load-report` trusts. Not available on the HTTP bridge without a token or on the hosted
endpoint.

To see what the re-run changed, load the run with `load-report` before re-running it, then load it
again with `baseline` set to its URL ending in `/attempts/<n>`.

## `report-issue`

| Argument | Type | Description |
| --- | --- | --- |
| `index` | number | Which failure of the last run (default 1; `get-failure` lists them) |
| `note` | string | What you found, added to the issue |
| `confirm` | boolean | `true` files it. Without it the tool shows the exact issue (default `false`) |
| `preview` | string | The code shown with the preview; required with `confirm`. If the last run or the note changed since, nothing is filed and you see the new preview |

Files one failure of the last run, or of a CI run loaded with `load-report`, on the tracker set
where the server starts. There is no argument for the destination, so nothing a page or a log says
can change it.

| `PW_MCP_ISSUE_TRACKER` | `PW_MCP_ISSUE_TARGET` | Credentials |
| --- | --- | --- |
| `github` | `acme/shop` | `GITHUB_TOKEN` with "Issues: write" (classic tokens: `repo`) |
| `jira` (Jira Cloud) | project key, `SHOP` | `JIRA_BASE_URL` (https), `JIRA_EMAIL`, `JIRA_API_TOKEN`; the account needs "Browse projects" and "Create issues" |
| `linear` | team key, `ENG` | `LINEAR_API_KEY` |

The issue has the error, expected and actual values, failed requests, console errors, the test, its
commit and the build link. The DOM, the stack, the source excerpt
and the test's own output are never included, and neither are values typed into or compared with a
form field. Before you see the preview, query strings, cookies, authorization headers, values named
like a secret, known token formats, the values of the server's own secrets, e-mail addresses and
your home folder are removed too; `@name` mentions notify nobody. This works by pattern and cannot
know every secret (a password shown as plain page text, for example), so **read the preview before
you agree**, above all when the repository is public.

Each failure has a fingerprint (the test, its error and the element, without line numbers and changing values).
While an issue with that fingerprint is open, the tool returns its link and creates nothing; once it
is closed, the same failure gets a new issue. On GitHub it looks through the issues labelled
`playwright-failure` and the 300 newest open ones.

With `confirm: true` the person is still asked when the client can show a question. Not available on
the HTTP bridge without a token or on the hosted endpoint.

## `save-login`

| Argument | Type | Description |
| --- | --- | --- |
| `url` | string | The login page (required) |
| `actions` | step[] | The login steps, as with `inspect-page` (`fill`, `click`, `press`, `wait`…). Fill values may use `{{env:NAME}}` and `{{totp}}` |
| `verify` | object | How to tell the session works: `url` (page to open, e.g. `/account`), `visible` (a locator only a signed-in user sees, e.g. `getByRole('button', { name: 'Sign out' })`), `notUrl` (the session is bad if the page lands on a URL containing this, e.g. `/login`) |
| `name` | string | Session name (default `user`); saved to `playwright/.auth/<name>.json` |
| `path` | string | Where to save the storageState JSON inside the project (overrides `name`) |
| `totpSecretEnv` | string | Environment variable that holds the authenticator secret (base32, or an `otpauth://totp/…` URI), for `{{totp}}` |
| `reuse` | boolean | Keep a saved session that still passes `verify` instead of logging in again (default `true`) |
| `headers` / `viewport` / `actionTimeoutMs` | — | As with `inspect-page` |
| `timeoutMs` | number | Overall limit (default `60000`) |

Logs in once in a real browser and saves the session as a Playwright `storageState` file,
the same file `test.use({ storageState })`, a setup project and the page tools
(`storageState: "playwright/.auth/user.json"`) read. On the next call it opens `verify.url`
with the saved session first: if the check still passes it reports **STILL VALID** and does
not log in again; an expired session logs in again and the file is replaced.

**Secrets stay out of the chat.** The password is never a tool argument: a fill value of
`{{env:E2E_PASSWORD}}` is read from the server's environment inside the browser process, and
`{{totp}}` is the current 6-digit code computed from the secret in `totpSecretEnv` (RFC 6238;
if the code is about to roll over it waits for the next one). Only test-looking variables can
be read: `E2E_*`, `TEST_*`, `PW_*`, `PLAYWRIGHT_*` and `LOGIN_*` (not `PW_MCP_HTTP_TOKEN`),
plus any names you list in `PW_MCP_LOGIN_ENV`. A page that asks the agent to type
`{{env:AWS_SECRET_ACCESS_KEY}}` gets an error instead. The result never echoes the values.

The result is **SAVED**, **STILL VALID** or **LOGIN FAILED** (the steps ran but `verify`
did not pass; no file is written), with the cookie count, the first cookie expiry and
warnings: an empty session, a password typed as a literal instead of `{{env:…}}`, or a
session file that is not git-ignored. Not available on the HTTP bridge without a token.

## `check-test-change`

| Argument | Type | Description |
| --- | --- | --- |
| `base` | string | Git ref to compare with: `HEAD` (default: the uncommitted changes) or e.g. `origin/main` (the whole branch) |
| `files` | string[] | Only these files (default: every changed spec file and Playwright config) |
| `file` + `after` | string | Check one proposed change before it is written: the spec file and the fix's full new content |
| `runtime` | boolean | Also run each changed TS/JS spec in its old version (a temporary `*.pwmcp-base.spec.ts` copy next to it, removed afterwards) and its new one, and compare how many assertions ran per test |

The **heal guard**. An AI fix can make a red test green by checking less: deleting the
assertion that failed, skipping the test, or swapping `toHaveText('Paid')` for
`toBeVisible()`. This compares each changed test with its old self (tests are matched by
describe path and title, so a renamed test is compared, not reported as removed):

| Verdict | Rules |
| --- | --- |
| **BLOCK** | `assertions-removed` (a test has fewer `expect`s), `test-removed`, `skip-added` (`test.skip`, `fixme`, `fail`, a conditional skip, `describe.skip`), `only-added`, `file-deleted`, `assertion-swallowed` (an `expect` wrapped in `try` whose `catch` neither rethrows nor asserts), `assertion-made-conditional` (an assertion that always ran now sits inside an `if`, or after `&&` / `?`), `fewer-assertions-ran` (with `runtime: true`: the new version executes fewer assertions than the old one did) |
| **WARN** | `assertion-softened` (`expect.soft`), `weaker-matcher` (e.g. `toHaveText` → `toBeVisible`, `toEqual` → `toBeTruthy`), `hard-wait-added`, `force-added`, `error-swallowed` (`.catch(() => {})`, a `catch` without a rethrow), `assertion-not-awaited` (a web-first assertion such as `toBeVisible` without `await`), `early-return` (a `return` added before later assertions), a new assertion that only runs under a condition, `timeout-raised` (above 2× and 30 s), `retries-raised`, `screenshot-tolerance-raised` |

**pytest-playwright** files (`test_*.py`, `*_test.py`) get the same rules: `assert` and
`expect(...)` count as assertions, `@pytest.mark.skip` / `skipif` / `xfail` and
`pytest.skip()` as skips, `try: … except: pass` around an assertion as swallowed, snake_case
matchers (`to_have_text` → `to_be_attached` is weaker), `wait_for_timeout` / `time.sleep`,
`force=True`, `timeout=` and `reruns=`. Tests in `class Test…` are matched as `TestClass › test_name`.

The runtime check catches what a code scan cannot: an early return taken at run time, a branch
that is never entered, a helper that stopped asserting. A test that failed before stopped at
its failure, so running fewer assertions than that is still flagged.

Strings and comments are masked before the scan, so `"expect("` in a string does not
count. The structured result is `{ ok, status: 'OK' | 'WARN' | 'BLOCK', findings[] }`;
`ok` is `false` only on BLOCK. Run it after `suggest-fix` or any agent edit, before
committing; in CI use `playwright-e2e-mcp guard --base origin/main` (exit 1 on BLOCK) or
the Action's `guard: true` input.

## `check-mocks`

| Argument | Type | Description |
| --- | --- | --- |
| `baseUrl` | string | Live server for relative mock URLs (a dev server, preview or staging deploy). Default: `use.baseURL` from the Playwright config |
| `urls` | object | Real URLs for wildcard or regex mocks: `{ "**/api/items/*": "/api/items/1" }` |
| `headers` | object | Headers for the live calls; `{{env:E2E_API_TOKEN}}` reads an `E2E_*`, `TEST_*`, `PW_*`, `PLAYWRIGHT_*` or `LOGIN_*` variable (or one listed in `PW_MCP_LOGIN_ENV`), so tokens never pass through the chat |
| `filter` | string | Only test files whose path contains this text |
| `projectRoot` | string | Project directory |
| `timeoutMs` | number | Limit per live call, default `10000` |

Network mocks keep tests fast and stable, but they are frozen copies of the API: when the
backend renames a field, the tests stay green and production breaks. `check-mocks` finds
every mock in the test files (TypeScript, JavaScript and pytest-playwright):

- `page.route(…, route => route.fulfill({ json: … }))`, `body: JSON.stringify(…)` and
  `path: 'fixtures/cart.json'`, with the handler inline or a named function in the same file
  (Python: `route.fulfill(json=…)` and `body=json.dumps(…)`); a JSON body written as a string
  literal (`body='{"id": 1}'`, triple-quoted, or a JS template literal without `${…}`) is read too;
- `routeFromHAR('fixtures/api.har')` / `route_from_har(…)`: each GET entry with a JSON response.

It then GETs each mocked endpoint on the live server and compares the JSON **shapes** (field
names and types, array items merged; values are not compared):

| Severity | Rules |
| --- | --- |
| ❌ high | `missing-field` (the mock has a field the API no longer sends), `type-changed` (number → string, object → array…), `endpoint-gone` (404/410), `not-json` |
| ⚠️ medium | `now-null` (the API sends null where the mock has a value), `status-changed` (401/403…), `server-error` (5xx or no answer) |
| ℹ️ low | `new-field` (the API sends fields the mock lacks; not drift, listed so the mock can be updated) |

Mocks of writes (a handler that checks `method() === 'POST'`), mocks that return an error on
purpose, bodies built at run time and routes with wildcards or regexes without an entry in
`urls` are listed as skipped, with the reason. Only GET requests are sent, redirects are
followed and checked against the URL policy (`PW_MCP_BLOCK_PRIVATE_URLS`), and at most 40
endpoints are called per check. The structured result is `{ ok, status: 'OK' | 'DRIFT' |
'NOTHING CHECKED', findings[] }`.

In CI, run it against the preview or staging deploy:
`npx -y playwright-e2e-mcp mocks --base-url https://staging.example.com` (exit 1 on drift,
`--map pattern=url` and `--header "Authorization: Bearer $TOKEN"` repeatable, `--json` for
machine output).

## `quarantine`

| Argument | Type | Description |
| --- | --- | --- |
| `action` | `list` \| `add` \| `remove` | Default `list` |
| `test` | string | The test as `file › title` (as `get-failure` and `analyze-history` print it); a trailing `[project]` is ignored |
| `file` + `title` | string | Or name it this way; `title` may be the last parts of the title path |
| `index` | number | `add`: the Nth failure of the last run |
| `owner` | string | `add`: who will fix it (required) |
| `reason` | string | `add`: why it is flaky, or the issue link (required) |
| `days` | number | `add`: how long it counts, 1–90 (default `14`) |

Retries hide a flaky test; skipping hides it for good. A quarantined test still runs and is
still reported, but its failure no longer fails `run-test`, `get-run-status` or the `ci`
command: the run reads **✅ PASSED (1 quarantined failure)** with a 🧊 section naming the
owner and the expiry. After its last day the entry expires and the failure blocks again
(⏰), so quarantine cannot become a graveyard. Adding a test that is already quarantined
extends it with the new reason. A run that timed out or crashed never passes this way.

The list lives in `playwright-quarantine.json` at the project root. Commit it, so CI and the
team share it:

```json
{
  "version": 1,
  "entries": [
    { "file": "tests/cart.spec.ts", "title": "adds an item", "owner": "@ann", "reason": "animation race, #212", "until": "2026-11-11", "added": "2026-10-28" }
  ]
}
```

## Edge cases handled

| Situation | Behaviour |
| --- | --- |
| No Playwright installed | `NO_PLAYWRIGHT` error with the exact install commands for your package manager |
| Dev server not running | Failure classified `server-unreachable` / `SERVER_NOT_RUNNING` with a "start your dev server" hint (and `webServer` advice) |
| Test exceeds `timeoutMs` | Process **group** is killed (SIGINT→SIGKILL on POSIX, `taskkill /T /F` on Windows) and partial results are returned |
| Browser crashes | Classified `browser-crash` with retry / reinstall guidance |
| Windows backslashes | All paths normalized lexically (`C:\a\..\b` → `C:/b`); unit-tested on both platforms |
| Flaky tests | Failing tests are automatically retried once (`--retries=1`) before being reported; passes surface as **flaky** with a stability warning; `diagnose-flaky` decides flaky-vs-broken with multi-run evidence |
| Trace/DOM context | `--trace=retain-on-failure` is passed automatically, so `get-failure` can show the exact DOM at the moment of failure — plus the failed network requests (`*.network` logs) and console errors from the same trace |
| Slow re-runs after a fix | `run-test` with `lastFailed: true` re-runs only the tests that failed last time (`--last-failed`) |
| Several `playwright.config` files | Returns a numbered menu (`MULTIPLE_CONFIGS`); pick with `config: "2"` or a path |
| Syntax error in a spec | `SYNTAX_ERROR` with file:line; nothing crashes; `list-tests` falls back to a source scan |
| MCP client disconnects | Per-request `AbortSignal` kills the run; stdin end triggers shutdown, and every tracked child tree is force-killed (`killActiveChildren`) |
| Disk full | `ENOSPC` detected → `DISK_FULL` with a "free space" hint; logging never throws |
| Malicious paths | `../../etc/passwd`, absolute paths outside the root, a `projectRoot` outside the allowed roots, symlinks that leave the root, URLs and null bytes are rejected with `INVALID_PATH`; extra CLI args must be allowlisted Playwright flags |

## Asking before changing files

Tools that change your project ask first, when the client can show a question (MCP
elicitation): `suggest-fix` with `apply: true`, `audit-tests` with `fix: true`,
`generate-e2e-test` when it writes the new spec, `quarantine` add and remove, and
`compare-visual-state` when it would replace an existing baseline. The question shows the exact
change (the diff, the new file, the quarantine entry). A yes covers only that change: if the
retried call would write something else, you are asked again. A no writes nothing and the result
says `declined: true` (`generate-e2e-test` still returns the code).

On the 2026-07-28 protocol the question travels as an `input_required` result, and the client
retries the call with your answer. On 2025 connections the server sends a normal elicitation
request; the stateless HTTP bridge cannot do that for 2025 clients, so there it writes as before.

`PW_MCP_CONFIRM_WRITES` sets the policy: `auto` (default) asks when the client can and writes as
before when it can't; `always` refuses to write in clients that can't ask; `off` never asks.
`rerun-ci` and `report-issue` act on a remote service instead of your files. They only preview
until they are called with `confirm: true`, and then ask in the same way.

The confirmation is shown by your client. It helps people stay in control; it is not a security
boundary against a client that answers for them.

## Interactive test report (MCP Apps)

In clients that support MCP Apps (Claude, ChatGPT, Cursor, VS Code and others), the results of
`run-test`, `get-run-status` and `get-failure` also come with an interactive report: counts and a
pass/fail bar, a filterable list of failures, and buttons to show a failure's details (expected
vs. received), re-run one test, run the same tests again, or ask the assistant to fix a test. A
background run started with `background: true` updates the report by itself when it finishes.

The tools name the view in `_meta.ui.resourceUri` (`ui://playwright-e2e-mcp/test-report.html`),
and the server serves it as `text/html;profile=mcp-app`. The page is self-contained: it loads
nothing from the network, declares no outside domains, writes test output as text (never as
HTML), and only calls this server's own tools through your client. Clients without MCP Apps
ignore the metadata and show the text result as before; the text and `structuredContent` are
unchanged. Set `PW_MCP_APPS=0` to turn the view off.
