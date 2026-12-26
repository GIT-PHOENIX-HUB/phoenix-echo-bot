# Channel Runbook — Mini App integration (customer-facing)

## Purpose + scope (ruling 2/60)
The integration layer between the Telegram Mini App (`phoenix-electric-miniapp`) and the hub: customer estimates, scheduling requests, questions, app sign-in.

## Current state: built, tested against stand-ins
`src/miniapp-routes.js`, on only when `channels.miniApp.enabled` is true:

- `POST /api/miniapp/submit` sends `service_request`, `generator_lead` and `maintenance_request` to the
  runtime's `/v1/intake/*`.
  - Bad details: 400 with a message for each field in `data.fields`. Nothing is forwarded.
  - The whole request is saved on the bot first, then offered to the runtime.
  - **Today the runtime's three form routes are placeholders.** They answer 200 with `_scaffold: true` and
    store nothing. The bot counts a request as received only when the answer is live and has a receipt number.
  - Anything else (a placeholder, an error, a timeout) means the bot keeps the request and alerts staff.

| What happened | Answer | What the customer sees |
|---|---|---|
| The runtime took it and gave a receipt | 200, `received: true`, `receipt` | Request Received, with the runtime's number |
| Saved here and a staff alert was delivered | 200, `received: false`, `saved: true`, `alerted: true`, `reference` | Request Saved, our staff were alerted, not booked |
| Saved here, but no alert got through | 503, `saved: true`, `alerted: false`, `reference` | Please call us now |
| Could not be saved | 503, `saved: false` | Please call us |

  - Same `submissionId` again: the first answer comes back with `duplicate: true`, for 24 hours and
    across restarts. The same ID with different details gets 409.
  - The runtime does not read `Idempotency-Key`. After a timeout it may have the request, so the bot never
    offers that one again. The staff note then says to check before creating a second job.
- `POST /api/miniapp/chat` answers a question. The assistant has no tools and does not see the workspace
  notes. Each Telegram user has their own conversations. Failures return 502, never internal wording.
- Both need a real Telegram signature less than an hour old. The gateway token does not open
  these two routes, and is never in the browser.
- `products`, `nec`, `quotes` and `job-status` are empty stubs behind the gateway token.

`src/channels/mini-app.js` is not used.

## Saved requests
`<workspace>/.phoenix-intake/requests.jsonl` holds every request in full: name, phone, address, problem, times
and reference number, plus Telegram and WhatsApp messages the assistant could not read. It holds customer
information. Only the account that runs the bot can open it, like the conversations and the log. The bot puts this right at each
start, and says so in the log when it cannot. Each request is one line with
`"event":"request"`. A later line with the same `key` and `"event":"alerted"` means staff were told.

## Staff alerts
Set `channels.miniApp.notifyChatId` to the Telegram chat that should get customer requests. Telegram must be
on, and the bot must be a member of that chat. **Blank means off, and then customers are asked to call.**

- To find the number: add the bot to the chat and send `/chatid` there.
- The bot checks that it is in the chat and may write there: at the start, when it is added or removed, and every few minutes. If not,
  the log says `STAFF ALERTS ARE NOT WORKING` with the reason, and the banner and the status say so too. An alert is always tried anyway.
- A failed alert is retried until it is delivered, also after a restart.
- Undelivered count, both with the gateway token: `staffAlerts` in `/health` (counts only) and in `/api/channels/status` (with the reason).
- Everyone in that chat sees customer names, numbers and addresses, so keep it to staff.
- Turning alerts on also sends every saved request that nobody was told about.

## Config (names only)
- `runtime.baseUrl` / env `PHOENIX_RUNTIME_URL`: runtime intake target
- `runtime.token` / env `PHOENIX_RUNTIME_TOKEN`: sent as `X-Phoenix-Token` when set
- `runtime.timeoutMs` / env `PHOENIX_RUNTIME_TIMEOUT_MS`: positive upstream timeout
- `channels.miniApp.enabled` / env `PHOENIX_MINIAPP_ENABLED`: default false
- `channels.miniApp.allowedOrigin` / env `PHOENIX_MINIAPP_ALLOWED_ORIGIN`: blank means same origin only
- `channels.miniApp.notifyChatId` / env `PHOENIX_MINIAPP_NOTIFY_CHAT_ID`: blank means off, see Staff alerts
- `channels.miniApp.staffAlertsPerMinute` / env `PHOENIX_STAFF_ALERTS_PER_MINUTE`: default 12, see the [shared page](README.md#which-staff-alerts-go-first)
- `channels.telegram.botToken`: also needed here, to check customer signatures
- `channels.telegram.miniAppUrl` / env `PHOENIX_TELEGRAM_MINIAPP_URL`

## Enable
Step by step, for a first setup or an upgrade: [SETUP.md](../SETUP.md). In short:
1. Set all of these in `.env` or the environment of the host:
   - `PHOENIX_TELEGRAM_ENABLED=true`, `PHOENIX_TELEGRAM_BOT_TOKEN` and `PHOENIX_TELEGRAM_BOT_USERNAME`
   - `PHOENIX_MINIAPP_NOTIFY_CHAT_ID`: the staff chat. Send `/chatid` in it to get the number
   - `PHOENIX_TELEGRAM_MINIAPP_URL`: the full address of the app, such as `https://echo.phoenixelectric.life/miniapp/`
   - `PHOENIX_MINIAPP_ALLOWED_ORIGIN`: that address up to the first single slash, such as `https://echo.phoenixelectric.life`
   - `PHOENIX_RUNTIME_URL`, when the runtime is not at `http://127.0.0.1:9120`
   - `PHOENIX_MINIAPP_ENABLED=true`

   Every checked-in config leaves the mini app off, so this setting is what opens it.
   Set the **same** `PHOENIX_TELEGRAM_BOT_TOKEN` on the runtime. Without it the runtime refuses every request.
2. Restart the bot. The log says `Mini App routes enabled` and `Staff alerts are on`.
3. Do the checks below before sending customers to it.

## Verify
- `npm test` runs the whole path against stand-ins.
- Unsigned request: `curl -s -X POST localhost:18790/api/miniapp/submit -H 'Content-Type: application/json' -d '{"type":"service_request"}'` → 401 without valid Telegram init data.
- From the real app: send one test request. Until the runtime stores requests, expect Request Saved with a `PE-`
  number on screen, and a staff note with the same number.
- Send one with a bad phone number: the app points at the phone field.
- Stop the runtime and send one: the result is the same, and the staff note says where the request is.

## Disable / rollback
Set `channels.miniApp.enabled` or `PHOENIX_MINIAPP_ENABLED` to `false` and restart. The bot logs
`Mini App routes disabled by configuration`; the submit/chat/stub routes are not registered.

## Escalation
Channel down or misbehaving → post to the oversight channel (FORMATION/COMMS) with the bot log lines; secrets NEVER in the post. Credential slots live in the vault/env, never in this repo. Outbound to customers is draft-first wherever an approval surface exists — never auto-send beyond the channel's scoped, ruled behavior.
