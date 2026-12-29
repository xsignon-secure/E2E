# Other tasks

- **List tests:** `list-tests`, with `filter` for a substring of `file › title`.
- **Write a new test for a flow:** first find the locators with
  `inspect-page` (`view: "locators"`, adding `actions` to reach later steps),
  then call `generate-e2e-test` with a `description` and `steps` in the
  `actions` format (and `pageUrl` if there is no `baseURL`, `storageState`
  behind a login). It runs the steps on the live page, stops at a step that
  does not work, writes a spec that replays them with the URL and accessibility
  snapshot where the flow landed (`assertScope` narrows it to a dialog or
  form), and runs it once. Trim end-state lines that hold data likely to
  change. Without `steps` it scaffolds a spec from selectors the project
  declares in recent git changes; review it, then `run-test` it. Pass
  `write: false` to preview without writing.
- **Lock a page's structure:** `inspect-page` with `view: "aria"` (and a
  `selector` for one region) returns the accessibility snapshot and a
  `toMatchAriaSnapshot` assertion to paste into a spec.
- **Set up CI:** when the user wants the same diagnosis on every pull request,
  point them to the GitHub Action (`uses: xsignon-secure/E2E@v0.19.0`) or the
  `npx -y playwright-e2e-mcp ci` command in `references/setup.md`. It writes the
  run, flaky verdicts and fix diffs to the job summary and one PR comment.
- **Accessibility:** `audit-accessibility` with `url` runs axe-core against
  WCAG 2.2 A/AA (`standard` picks another level or `best-practice`). It takes
  the same `storageState`, `headers` and `actions` as `inspect-page`, so audit
  the signed-in pages and open dialogs, not only the landing page. Each
  violation lists the offending elements as verified locators and the fix; fix
  the worst (`critical`, `serious`) first, re-run the audit, then add the
  `AxeBuilder` check it prints to the spec that reaches that page so it stays
  fixed. Pass `minImpact: "serious"` for a short list.
- **Performance:** `audit-performance` with `url` measures LCP, CLS, TBT, FCP,
  TTFB, and INP for the clicks and key presses in `actions`. Use
  `throttle: "mobile"` for a phone on slow 4G and `runs: 3` before comparing
  numbers, since one lab load is noisy. Pass `budgets` (e.g. `{ "lcpMs": 2500,
  "cls": 0.1 }`) when the user has targets. Fix what it names (the LCP element,
  the elements that shifted, long tasks, render-blocking and heavy requests),
  re-measure with the same settings, then add the budget test it prints. Say
  that these are lab numbers; field data can differ.
- **Links:** `check-links` with the home page as `url` checks the whole site.
  Fix broken links and missing sections first, on the pages each one names;
  ask the user about links that open a different page, and tell them which
  links could not be checked. If the time ran out, say the result is partial.
- **Write or review a test:** follow `references/writing-tests.md` (locators,
  web-first assertions, auth setup, test data, network mocking, flake
  patterns, AI chat and streaming UIs), with or without the server.
- **Remote browser or device cloud:** pass `connect` to the page tools (0.13.0+):
  a Playwright `wss://` endpoint or `cdp:` + a DevTools URL. Put an access key in
  the environment and write it as `{{env:E2E_GRID_KEY}}`, never in chat.
- **Visual regression:** `compare-visual-state` with `url` and a `name`. The first
  call saves a baseline under `.pw-mcp/visual/`; later calls report changed
  regions and color shifts and write a diff image. Use `action: "baseline"` only
  when the user confirms the new look is intended.
