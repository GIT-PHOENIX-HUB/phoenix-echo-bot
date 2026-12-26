# Channel Runbook — WhatsApp (customer-facing)

## Purpose + scope (ruling 2/60)
Customer conversations on WhatsApp through the same hub brain.

## Current state — REAL adapter
`src/index.js` starts and registers `src/channels/whatsapp.js` asynchronously when
`channels.whatsapp.enabled` is true. The `whatsapp-web.js` bridge provides QR-code authentication,
send/receive, and a session persisted on disk. Authentication does not hold the HTTP gateway or other
channels offline.

## Config (names only)
- `channels.whatsapp.enabled` (default false)
- `channels.whatsapp.sessionDir` (default `~/.phoenix-echo/whatsapp-session`)
- `channels.whatsapp.allowedGroupIds` (default empty; exact WhatsApp group IDs)
- `channels.whatsapp.operatorChatIds` ← env `PHOENIX_WHATSAPP_OPERATOR_CHAT_IDS`: exact chat IDs that get the
  full assistant with tools. **List private chats only: listing a group gives those tools, which can run
  commands on the host, to everyone in it.** Everyone else, including allowed groups, is treated as a customer.
- env `PHOENIX_WHATSAPP_ENABLED`
- env `PHOENIX_WHATSAPP_ALLOWED_GROUP_IDS` (comma-separated exact group IDs)

Message limits for customers: see [the shared section](README.md#customer-message-limits).

## Enable
1. Set `channels.whatsapp.enabled: true`; restart with a terminal attached.
2. Scan the QR code with the company WhatsApp phone (one-time; session persists to `sessionDir`).
3. Log shows client ready.

## Verify
- Text the company number → agent replies.
- Group messages are rejected by default. Add a test group's exact `@g.us` ID to
  `allowedGroupIds`, restart, and verify only that group can receive an agent reply.
- Send a photo, with and without a caption → the sender gets a reply and staff get an alert with their number.
  The assistant cannot see pictures, so a person has to open WhatsApp to look. Not run against real WhatsApp.
- Send a poll or anything else without text → the sender gets the 911 line and the office number, and staff get a note that
  something could not be read. Reactions, receipts, joins, deleted messages and status posts stay silent. Not run against real WhatsApp.
- Restart the bot → session survives (no re-scan). If QR is demanded again, the session dir was lost — re-scan, then check disk/permissions.

## Honest limits
WhatsApp-Web bridge = unofficial surface: a WhatsApp update can break it; the phone must stay online. Treat as best-effort until/unless the business moves to the official WhatsApp Business API.
## Disable / rollback
Follow [the shared active-config procedure](README.md#find-the-active-config), set
`channels.whatsapp.enabled` to `false`, restart, and confirm `whatsapp` is absent from
`/api/channels/status`.

## Escalation
Channel down or misbehaving → post to the oversight channel (FORMATION/COMMS) with the bot log lines; secrets NEVER in the post. Credential slots live in the vault/env, never in this repo. Outbound to customers is draft-first wherever an approval surface exists — never auto-send beyond the channel's scoped, ruled behavior.
