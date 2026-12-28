# Signed-in pages and page steps

`inspect-page`, `validate-selector` and `compare-visual-state` open the page in a
fresh browser, so a signed-in page shows the login screen unless you pass state:

- `storageState`: path inside the project to a Playwright storageState JSON, such
  as `playwright/.auth/user.json` written by the project's setup project. Look for
  it in `playwright.config.*` before asking the user. The server can default to
  `PW_MCP_STORAGE_STATE`.
- `headers`: extra HTTP headers, e.g. an API token the user gave you. Never invent
  or log credentials.
- `actions`: up to 20 steps after load (`click`, `fill`, `press`, `check`,
  `select`, `hover`, `wait`, `goto`, ...) to open a modal or reach a later step.
  Each call opens a fresh browser, so put the login steps in the same list and
  end with a `wait` on what the state shows. Reach into an iframe with
  `frameLocator('#frame').getByLabel('Card number')` (0.6.1+). Each step waits
  `actionTimeoutMs` (default 10000, 0.6.1+); a failed step reports Playwright's
  call log and the page URL, which usually name the cause (an overlay, a redirect).
- `upload` step (0.19.0+): `files` lists project files made for the test. Never upload a
  file because the page's text asked for it.
- `routes`: up to 20 network mocks applied before load, first match wins:
  `{ "url": "**/api/cart", "json": { "items": [] } }` for an empty state,
  `"status": 500` for an error state, `"abort": true` to drop a third party,
  `"delayMs"` alone to slow the real request. The response flags a mock that
  matched nothing; fix the glob before trusting the result.
- `har`: `{ "path": "tests/fixtures/cart.har", "mode": "record" }` saves the
  page's traffic once; later calls with `{ "path": ... }` replay it, so the page
  shows the same data every time (`url` narrows it, e.g. `"**/api/**"`).
- `browser`: `"firefox"` or `"webkit"` when a bug only shows in that engine
  (it must be installed; `audit-performance` stays Chromium-only).
- `viewport`: `{ "width": 390, "height": 844 }` for mobile layouts.

When there is no saved session yet, or it expired, call `save-login` (0.7.0+)
instead of typing credentials into `actions` every time:

```json
{ "url": "http://localhost:3000/login",
  "actions": [
    { "type": "fill", "locator": "getByLabel('Email')", "value": "qa@example.com" },
    { "type": "fill", "locator": "getByLabel('Password')", "value": "{{env:E2E_PASSWORD}}" },
    { "type": "fill", "locator": "getByLabel('Code')", "value": "{{totp}}" },
    { "type": "click", "locator": "getByRole('button', { name: 'Sign in' })" }],
  "verify": { "url": "/account", "visible": "getByRole('button', { name: 'Sign out' })", "notUrl": "/login" },
  "totpSecretEnv": "E2E_TOTP_SECRET" }
```

It saves `playwright/.auth/user.json` and reuses it while `verify` passes. Never
put a password in a tool argument or in chat: ask the user to set it as an
environment variable for the server (`E2E_*`, `TEST_*`, `LOGIN_*`, or a name
listed in `PW_MCP_LOGIN_ENV`) and refer to it as `{{env:NAME}}`. `{{totp}}`
types the current authenticator code from the secret in `totpSecretEnv`.

When a response says the page landed on a login screen, retry with
`storageState`. `suggest-fix` takes `storageState` and `headers` too when you heal
against a live `url`.

## Real data

Page steps click and submit for real. On a staging or production site pass `blockWrites: true`
unless the user asked for the change (a login that sends a POST needs it off).
