# Channel Runbook — Mini App integration (customer-facing)

## Purpose + scope (ruling 2/60)
The integration layer between the Telegram Mini App (`phoenix-electric-miniapp`) and the hub: customer estimates, scheduling requests, questions, app sign-in.

## Current state: built, tested against stand-ins
`src/miniapp-routes.js`, on only when `channels.miniApp.enabled` is true:

- `POST /api/miniapp/submit` sends `service_request`, `generator_lead` and `maintenance_request` to the
  runtime's `/v1/intake/*`.
  - Bad details: 400 with a message for each field in `data.fields`. Nothing is forwarded.
  - Same `submissionId` again: the first receipt comes back with `duplicate: true`, for 24 hours and
    across restarts. The same ID with different details gets 409.
  - Runtime down or slower than `runtime.timeoutMs`: 502. The app offers a retry with the same ID.
    `Idempotency-Key` is sent too, but **whether the runtime uses it is not known here**. If it does not,
    a request it accepted after the timeout can be stored twice.
- `POST /api/miniapp/chat` answers a question. The assistant has no tools and does not see the workspace
  notes. Each Telegram user has their own conversations. Failures return 502, never internal wording.
- Both need a real Telegram signature less than an hour old. The gateway token does not open
  these two routes, and is never in the browser.
- `products`, `nec`, `quotes` and `job-status` are empty stubs behind the gateway token.

`src/channels/mini-app.js` is not used.

## Details the runtime cannot store
Runtime intake has no field for maintenance notes, the preferred day, the circuits a customer picked or
a map location sent along with an address. They are kept on the bot host in
`.phoenix-sessions/miniapp-intake.jsonl` and included in the staff note below. **With the staff note off,
someone has to read that file, or those details are missed.** The file holds customer information.

## Staff note
Set `channels.miniApp.notifyChatId` to send each accepted request to one Telegram chat. It is off by
default, needs Telegram enabled, and is not sent for repeats. Check first whether the runtime already
notifies staff, or they will hear twice.

## Config (names only)
- `runtime.baseUrl` / env `PHOENIX_RUNTIME_URL`: runtime intake target
- `runtime.token` / env `PHOENIX_RUNTIME_TOKEN`: sent as `X-Phoenix-Token` when set
- `runtime.timeoutMs` / env `PHOENIX_RUNTIME_TIMEOUT_MS`: positive upstream timeout
- `channels.miniApp.enabled` / env `PHOENIX_MINIAPP_ENABLED`: default false
- `channels.miniApp.allowedOrigin` / env `PHOENIX_MINIAPP_ALLOWED_ORIGIN`: blank means same origin only
- `channels.miniApp.notifyChatId` / env `PHOENIX_MINIAPP_NOTIFY_CHAT_ID`: blank means off
- `channels.telegram.botToken`: also needed here, to check customer signatures
- `channels.telegram.miniAppUrl` / env `PHOENIX_TELEGRAM_MINIAPP_URL`

## Enable
1. Set the bot token, runtime address and `PHOENIX_MINIAPP_ENABLED=true` on the host.
2. Restart the bot. The log says `Mini App routes enabled`.
3. Do the checks below before sending customers to it.

## Verify
- `npm test` runs the whole path against stand-ins.
- Unsigned request: `curl -s -X POST localhost:18790/api/miniapp/submit -H 'Content-Type: application/json' -d '{"type":"service_request"}'` → 401 without valid Telegram init data.
- From the real app: send one test request. Expect a receipt on screen and the record in the runtime.
- Send one with a bad phone number: the app points at the phone field.
- Stop the runtime and send one: the app says it was not sent and offers a retry.

## Disable / rollback
Set `channels.miniApp.enabled` or `PHOENIX_MINIAPP_ENABLED` to `false` and restart. The bot logs
`Mini App routes disabled by configuration`; the submit/chat/stub routes are not registered.

## Escalation
Channel down or misbehaving → post to the oversight channel (FORMATION/COMMS) with the bot log lines; secrets NEVER in the post. Credential slots live in the vault/env, never in this repo. Outbound to customers is draft-first wherever an approval surface exists — never auto-send beyond the channel's scoped, ruled behavior.
