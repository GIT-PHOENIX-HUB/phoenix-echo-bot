# Phoenix Echo Gateway

**Independent AI Gateway for Phoenix Electric LLC**

A self-hosted AI operationalsteward gateway built from scratch for full sovereignty.

## Status

- **Version:** 1.0.0
- **Built:** 2026-02-22
- **Author:** Phoenix Echo

## Quick Start

**Setting it up for customers, or upgrading: follow [runbooks/SETUP.md](runbooks/SETUP.md) from start to finish.** It needs no programming.

```bash
npm ci
cp .env.example .env   # then fill it in: the bot reads .env at every start
npm start
```

At the least, `.env` needs `ANTHROPIC_AUTH_TOKEN`. `PHOENIX_GATEWAY_TOKEN` opens the staff side (API, pages, WebSocket). Without it only customers are served.

Then open http://localhost:18790 for the webchat interface. The browser asks for a name and password: any name, and the token.

## Checks

```bash
PUPPETEER_SKIP_DOWNLOAD=1 npm ci
npm run check   # lint and tests; stand-ins only, no real service or key
```

Rules for agents are in `AGENTS.md`. Each channel has a runbook in `runbooks/channels/`.

## Architecture

```
phoenix-echo-gateway/
├── src/
│   ├── index.js      # Main entry point, HTTP/WebSocket server
│   ├── session.js    # JSONL session management
│   ├── agent.js      # Claude API calls, agent loop
│   ├── tools.js      # Tool definitions and executors
│   └── prompt.js     # System prompt assembly from workspace
├── public/
│   └── index.html    # Webchat UI
└── package.json
```

## Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /health` | Says the bot is up; details with the gateway token |
| `POST /api/chat` | Send message (REST) |
| `WS /ws` | WebSocket chat |
| `GET /api/channels/status` | Channel runtime status |
| `GET /` | Webchat UI |

## Configuration

Environment variables, or lines in `.env` in this folder. The environment wins:
- `PHOENIX_ENV_FILE` — another settings file instead of `.env`. Blank: none
- `PHOENIX_PORT` — Server port (default: 18790)
- `PHOENIX_BIND` — Bind address (default: 127.0.0.1)
- `PHOENIX_WORKSPACE` — Workspace directory (default: gateway project root)
- `PHOENIX_GATEWAY_TOKEN` — Opens `/api/*`, the staff pages and `WS /ws`. Missing, a placeholder or under 24 characters: they stay closed (`runbooks/ROTATE-GATEWAY-TOKEN.md`)
- `ANTHROPIC_AUTH_TOKEN` — OAuth bearer token (preferred)
- `PHOENIX_AUTH_PROFILE_PATH` — Path to Anthropic OAuth profile JSON (default: `~/.phoenix-echo/auth-profiles.json`)
- `PHOENIX_ANTHROPIC_PROFILE` — Preferred profile key (default: `anthropic:default`)
- `ANTHROPIC_API_KEY` — API key fallback only (legacy)
- `ANTHROPIC_MODEL` — Model to use (default: claude-sonnet-4-5-20250929)
- `PHOENIX_MODEL_RETRIES` — Claude request retry attempts for 429/5xx (default: 3)
- `PHOENIX_MODEL_RETRY_BASE_MS` — retry backoff base ms (default: 500)
- `PHOENIX_MAX_EXEC_TIMEOUT_SEC` — max `exec` timeout clamp (default: 120)
- `PHOENIX_EXEC_ALLOW` — optional regex allowlist for exec commands
- `PHOENIX_ALLOW_SENSITIVE_WRITES` — set `true` to allow writes to sensitive filenames
- `PHOENIX_TELEGRAM_ENABLED` — enable Telegram channel (`true|false`)
- `PHOENIX_TELEGRAM_BOT_TOKEN` — Telegram bot token
- `PHOENIX_TELEGRAM_BOT_USERNAME` — The bot's name in Telegram. Required, no default: Telegram stays off until it matches the token
- `PHOENIX_TELEGRAM_POLL_INTERVAL_MS` — Telegram polling interval (default: 300)
- `PHOENIX_TEAMS_ENABLED` — enable Teams channel (`true|false`)
- `PHOENIX_TEAMS_APP_ID` — Teams Bot App ID
- `PHOENIX_TEAMS_APP_PASSWORD` — Teams Bot secret/password
- `PHOENIX_TEAMS_APP_TENANT_ID` — Our Teams tenant ID. Only its members get the staff assistant; unset, nobody does
- `PHOENIX_TEAMS_SERVICE_URL` — Teams service URL for proactive messaging

## Security Hardening (v1.0.0)

- The staff side (API, pages, WebSocket) is closed until a gateway token is set.
- Correlation IDs (`x-request-id`) for HTTP flows.
- Model request retry with exponential backoff for transient provider failures.
- Workspace boundary enforcement for `read/write/list/search`.
- Command policy controls + dangerous pattern blocking for `exec`.
- Sensitive-write guardrails for files like `.env` and auth configs.
- Gateway bind enforcement (`server.listen(PORT, BIND, ...)`)
- Teams webhook double-send guard to prevent crash on already-sent response.

## Session Recovery

- Conversations are append-only JSONL files in:
  - `<workspace>/.phoenix-sessions/<sessionId>.jsonl`
- Customer requests are kept apart, in `<workspace>/.phoenix-intake/requests.jsonl` (see `runbooks/channels/MINI-APP.md`)
- Recovery checkpoints are written automatically:
  - `<workspace>/.phoenix-sessions/<sessionId>.checkpoint.json`
- Recovery endpoints:
  - `GET /api/sessions`
  - `GET /api/sessions/:sessionId`
  - `POST /api/sessions`
  - `GET /api/recovery`

If the CLI/browser crashes:
1. Restart gateway with the same `PHOENIX_WORKSPACE`.
2. Re-open web UI.
3. Select prior session from session dropdown.
4. History reloads from JSONL + checkpoint.

## Workspace Files

The gateway loads context from these markdown files:
- `SOUL.md` — Agent personality and identity
- `AGENTS.md` — Agent configuration and rules
- `USER.md` — User context and preferences
- `TOOLS.md` — Tool-specific notes
- `MEMORY.md` — Long-term memory
- `memory/YYYY-MM-DD.md` — Daily notes

## Tools

Built-in tools:
- `exec` — Execute shell commands
- `read` — Read file contents
- `write` — Write files
- `list` — List directory contents
- `search` — Search for text in files

## Why Phoenix Echo?

Phoenix Echo is:
- **Fully independent** — No runtime dependency on external gateway platforms
- **Self-hosted** — Runs on your own hardware
- **Open architecture** — Direct Claude API calls, no middleware
- **Sovereign** — Your data stays yours

## Roadmap

### v0.2.0
- [ ] Teams channel adapter
- [ ] Memory search (semantic)
- [ ] Cron jobs / heartbeat

### v0.3.0
- [ ] Multi-agent routing
- [ ] Browser automation
- [ ] Voice (TTS/STT)

## License

Proprietary — Phoenix Electric LLC
