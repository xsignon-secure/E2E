# Gap roadmap: 0.18.1 to 0.21.0

Source: the market audit of 0.18.0 on 2026-12-28 (Playwright MCP 0.0.88, Playwright CLI 0.1.27,
Playwright Test Agents 1.66.1, Currents 2.10.0, TestDino 2.3.0, BrowserStack 2.12.0, Cypress Cloud,
Trunk). Each release below ships on its own and has its own plan.

| Release | Plan | Closes |
| --- | --- | --- |
| **0.18.1** | [Safety and releases](2026-12-28-1-safety-and-releases.md) | Page tools labelled read-only although they can change data; releases published before CI finishes; browser suite missing from coverage |
| **0.19.0** | [Page steps and screenshots](2026-12-28-2-page-steps-and-screenshots.md) | 13k-token default; no upload, drag or dialog steps; the AI never sees a screenshot |
| **0.20.0** | [CI loop and issues](2026-12-28-3-ci-loop-and-issues.md) | No CI re-run; no check that a fix held in CI; no issue filing; CI links only for GitHub and GitLab |
| **0.21.0** | [Debugging, untested pages, benchmark](2026-12-28-4-debug-coverage-benchmark.md) | No live debugging; no view of what is untested; no Playwright CLI comparison; Slack |

Order: 0.18.1 first because it is a safety fix. 0.19.0 and 0.20.0 do not depend on each other.
0.21.0 does not depend on either, but its tool count assumes 0.20.0 has shipped.

## Decisions

| Question | Decision | Why |
| --- | --- | --- |
| Relabel the page tools, or block writes by default? | Relabel. `blockWrites` stays opt-in | Blocking POST by default breaks every login step. A GET can change data too, so a blocked POST would still not make "read-only" true |
| Default tool set | `auto` on stdio; the HTTP bridge keeps listing all | About 2.6k tokens instead of 13k. The bridge is stateless and cannot remember loaded tools |
| Live debugging | Hand over to Playwright's own `--debug=cli` | Upstream already pauses the test and attaches a CLI. A second implementation is upkeep with no gain |
| Finding untested pages | Compare crawled pages with the URLs specs open | Factual and cheap. Writing the tests stays with `generate-e2e-test` and KeepGreen |
| Issue trackers | GitHub, Jira, Linear; destination only from the environment | The agent must not choose where failure details are sent |
| Slack | A documented CI step that uses the Action's `report` output | No Slack token to hold, no new code |

## Not planned

- **Manual test management** (cases, assignees, releases): a hosted, multi-user product. It conflicts with "local, no account".
- **Our own device cloud:** `connect` already reaches BrowserStack-style grids.
- **Bitbucket artifact download:** its pipelines have no comparable artifact API confirmed yet. Revisit if a user asks.

## Success checks

- 0.18.1: no tool that can click is listed with `readOnlyHint: true`.
- 0.19.0: a default stdio session lists 8 tools and under 3,000 tokens of definitions.
- 0.20.0: from one failed GitHub run an agent can load, fix, re-run and get a `fixed` verdict.
- 0.21.0: `bench/RESULTS.md` has a Playwright CLI column, whichever tool it favours.
