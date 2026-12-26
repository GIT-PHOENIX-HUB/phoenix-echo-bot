# Build Doc: phoenix-echo-bot
**Owner:** GIT-PHOENIX-HUB | **Last Updated:** 2026-12-25

"Done" below means built and tested on branch `claude/echo-bot-buildout`. Nothing here is live until
Shane merges and deploys it.

## Objectives

| # | Objective | State |
|---|---|---|
| 1 | Merge the channel branches into main | Done (PRs #6 to #11) |
| 2 | Apply the hardening branch | Done (PR #3) |
| 3 | Agent rules at the repo root | Done: `AGENTS.md`, `CLAUDE.md` |
| 4 | Working test suite | Done: `npm test`, using Node's built-in `node:test` |
| 5 | ESLint | Done: ESLint's own recommended rules, `npm run lint` |
| 6 | Decide what happens to `docs/deep-research/` | **Needs Shane.** Left untouched |
| 7 | Move `CODEX_TRANSFER_HANDOFF` into `docs/` | Done (PR #15) |
| 8 | Forward mini app requests to the runtime intake | Done and tested against a stand-in runtime |
| 9 | One runbook per channel | Done: `runbooks/channels/` |

## Channels

| Channel | State |
|---|---|
| Telegram, Teams, WhatsApp | Started by the gateway when enabled. Only Telegram is covered by a full run-through test; Teams and WhatsApp have not been run here |
| Mini app | Submit and chat routes work end to end against stand-ins |
| Outlook | Not built. The runbook says this waits for an order and must fit with the Mail Courier system |
| Command App | Not built. The runbook says joining it to this hub is Shane's design call |

## Success criteria

- [x] Channel branches merged
- [x] Hardening branch merged
- [x] Parallel-build files moved to main (PR #13)
- [x] `CLAUDE.md` / `AGENTS.md` at the root
- [x] ESLint configured, with a CI job that runs it
- [x] Tests run in CI (`.github/workflows/ci.yml`)
- [x] `CODEX_TRANSFER_HANDOFF` moved to `docs/`
- [ ] `docs/deep-research/` decided
- [x] Secrets are `env:` references only

## Change process

1. Branch from main.
2. Small, clear commits.
3. Pull request with a description.
4. Review by @GIT-PHOENIX-HUB/humans-maintainers.
5. CI passes.
6. Squash merge to main.

No force push. No direct commits to main. No deletion without the `guardian-override-delete` label.

## Needs Shane

- **`docs/deep-research/`:** keep, freeze, move or remove?
- **Runtime intake:** its code is in another repo, so the field names and accepted values here come from
  this repo's own notes. Check one real request against it before going live.
- **Voice, multi-agent routing, overnight jobs:** active or deferred?
- **Where it runs:** VPS, Mac Studio or both?
- **Outlook and Command App on this hub:** build, or leave out?
- **ESLint and test runner:** the simplest choices were used. Say so if you want others.
