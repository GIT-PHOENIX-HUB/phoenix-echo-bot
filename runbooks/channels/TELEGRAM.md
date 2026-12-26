# Channel Runbook — Telegram (customer-facing)

## Purpose + scope (ruling 2/60)
Customer-facing lane: chat with customers, Mini App sign-in, estimates, scheduling, questions. This is the front door for `phoenix-electric-miniapp` (the Mini App launches from this bot and posts back through it).

## Current state — REAL adapter
`src/adapters/telegram-adapter.js` is instantiated by `src/index.js` and uses Telegram Bot API long polling.
It handles text/voice, registered slash commands that open `channels.telegram.miniAppUrl`, and
`web_app_data` requests. Photos, files, contacts and locations are saved and sent to staff. The commands use inline buttons, because an app opened from a
reply-keyboard button gets no signed data and could not submit or chat.
Words typed after a command (`/service my lights are out`) are saved and go to staff, and the customer is told so. `/chatid` answers with
the number of the chat it is sent in.

**Everyone is a customer unless listed.** Customers get a short public assistant with no tools and no
private notes. Only chat IDs in `channels.telegram.operatorChatIds` get the full assistant, which can run
commands on the host. List private chats only: listing a group gives those tools to everyone in it.
 The orphaned `src/channels/telegram.js` is not the running adapter.

## Config (names only — values live in env/vault)
- `channels.telegram.enabled` (default false)
- `channels.telegram.botToken` ← env `PHOENIX_TELEGRAM_BOT_TOKEN`
- `channels.telegram.botUsername` ← env `PHOENIX_TELEGRAM_BOT_USERNAME`: the bot's name. **Required, no default.** At the start the bot
  asks Telegram whose token it has. Until the two match, it takes and sends no Telegram message, and the log says `TELEGRAM IS OFF`
- `channels.telegram.pollIntervalMs` (default 300)
- `channels.telegram.operatorChatIds` ← env `PHOENIX_TELEGRAM_OPERATOR_CHAT_IDS` (comma separated; default none; set but blank removes everyone)
- `channels.telegram.apiBaseUrl` ← env `PHOENIX_TELEGRAM_API_BASE_URL` (leave blank for normal Telegram)
- `channels.telegram.miniAppUrl` ← env `PHOENIX_TELEGRAM_MINIAPP_URL` — Web App buttons for the registered commands
- `runtime.baseUrl` — the Phoenix runtime the intake forward targets (`http://127.0.0.1:9120`)

Message limits for customers: see [the shared section](README.md#customer-message-limits).

## Enable
Step by step, for a first setup or an upgrade: [SETUP.md](../SETUP.md). In short:
1. Set `PHOENIX_TELEGRAM_BOT_TOKEN` and `PHOENIX_TELEGRAM_BOT_USERNAME` (values only in `.env` or the environment, never committed).
2. Set `PHOENIX_TELEGRAM_ENABLED=true` and `PHOENIX_TELEGRAM_MINIAPP_URL`.
3. Restart the bot. The start box says `Telegram: on, as @<name>`.

## Verify
- Send the bot a DM → agent replies on the Telegram channel.
- Launch the Mini App → submit a service request → bot log shows `MiniApp submission received` then the runtime forward. See MINI-APP.md for what the customer is told. A launch from a keyboard button set up elsewhere uses `tg.sendData`; the
  adapter checks it, saves it once in `.phoenix-intake/requests.jsonl`, alerts staff and tells the customer it is not booked. It does **not** reach
  the runtime, because that launch has no signed data.
- Send a photo, a shared contact and a photo with a caption → each gets a reply, and staff get an alert with a copy of the photo.
  With staff alerts off, the reply asks the customer to call.
- Danger words (smoke, fire, shock, downed line, gas smell, in English or Spanish) get the 911 message in both languages before anything else.
- `curl -s localhost:18790/health` (bot up) and `curl -s localhost:9120/healthz` (runtime up).
## Disable / rollback
Set `channels.telegram.enabled` to `false` and restart to stop polling. Mini App HTTP routes have their own
`channels.miniApp.enabled` gate and must be disabled separately when that surface also needs rollback.

## Escalation
Channel down or misbehaving → post to the oversight channel (FORMATION/COMMS) with the bot log lines; secrets NEVER in the post. Credential slots live in the vault/env, never in this repo. Outbound to customers is draft-first wherever an approval surface exists — never auto-send beyond the channel's scoped, ruled behavior.
