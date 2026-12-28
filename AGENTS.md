# Rules for agents working in this repo

This is the gateway behind Phoenix Electric's Telegram, Teams, WhatsApp and mini app channels.
It talks to real customers, and its operator assistant can run commands on the host.

## Hard rules
- This repo is public. Never commit customer data, keys, tokens, internal addresses, private prices
  or staff details. Config files hold `env:NAME` references only.
- No deletion. Move a replaced file to `archive/<name>-<date>/` with a short README saying why.
- No force push, no direct commits to `main`. Open a draft pull request; Shane decides merges.
- Never deploy, message a real person or touch a running bot from here.

## Safety lines in the code
- A customer never gets tools or the workspace prompt. `audience: 'customer'` in
  `src/index.js` decides this; `src/channel-handlers.js` sets it. Unknown chats are customers.
- Tools need `audience: 'operator'`, said by a caller that checked who is asking. Anything else, or nothing, is a customer.
- The staff side is closed unless `PHOENIX_GATEWAY_TOKEN` is good (`src/gateway-token.js`). No exception for a request that looks
  local, no token in a web address, and a stranger is never told what is missing. On Teams only members of our tenant are staff.
- A new route, page, WebSocket message or channel event needs a line in `WHO_MAY_USE` (`tests/staff-access.test.js`): who may use it.
- Files with conversations or customer details are written with `PRIVATE_DIR` and `PRIVATE_FILE` (`src/private-files.js`).
- `src/customer-prompt.js` holds only facts already public in the mini app.
- A customer route needs a real, fresh Telegram signature (`src/http-auth.js`).
- Never tell a customer something was received unless the runtime gave a live answer with a receipt
  (`isLiveAcceptance`). "Saved" needs both a saved record and a delivered staff alert. Otherwise: please call.
- Danger words always get a 911 message first, in English and Spanish. The rules are in `src/danger-rules.js`, the same file as
  `miniapp/danger-rules.js` in phoenix-electric-miniapp. Change both together, with the hash in both repos (`tests/danger-rules.test.js`).
- The rules have two levels. `certain`: the full 911 message and an urgent staff alert. `possible`: the 911 line first and an ordinary
  staff copy marked "please look". Four design rules are at the top of the rules file. The one that matters most: a way of talking
  ("last year", "to prevent", "never") may lower a danger sign that has a thing or person beside it to `possible`, and never to nothing.
  Only a named thing (a product, street or surname containing the word) may erase a sign, and only its own word.
- Every AI answer to a customer goes through `askAssistant` (`src/customer-answer.js`). It adds `DANGER_LINE` when the answer has
  none, and copies staff ("please look") when the assistant raised danger the rules missed. That is decided on the assistant's
  own words, before the line is added, and the line is never saved in the conversation. Operators and the staff chat get neither.
- When the assistant fails, takes longer than 40 seconds or gives nothing, `askAssistant` passes the message to staff (`NOT_ANSWERED`).
  The first 5 an hour go in full, from everyone together; the rest are saved in full and gathered, a line each.
- Every customer message, whatever its kind, is on the disk before Telegram is told that the bot has it (`_askTelegram` in
  `src/adapters/telegram-adapter.js`) and before the assistant is asked (`src/open-messages.js`) and crossed off only after the
  reply went out. What a stop or a crash cuts short goes to staff at the next start, once, and never to the assistant.
- What an operator writes on Telegram never runs twice: its number is on the disk before it runs, and when that fails it does not run (`_takeRequest`).
  It is crossed off after the answer went out. What is left open is told to the operator once and never run. One from before the start is not run either.
  In the conversation a line after it tells the assistant that it was cut short (`src/cut-short.js`).
- Only one copy of the bot takes messages: a lock on the workspace (`src/one-copy.js`), and `_listen` for another folder with the same token.
  Nothing left behind by a dead copy may ever keep the bot from starting.
- A WhatsApp message of an unknown kind is answered and passed to staff. Only the kinds listed in `NOT_A_MESSAGE`
  (`src/channels/whatsapp-policy.js`) stay silent, each with its reason.
- Do not tune the rules on `round3_locked` in `tests/fixtures/danger-messages.json`. To measure a change honestly, have writers who
  have not seen the rules write a new set, lock it away, freeze the rules, and look once.
- Past a message limit nobody gets silence: a short 911 line every time, and staff get the message (`src/alert-rules.js` says how alerts are gathered).
  This holds for the per-minute limits too. A message past the hourly number of staff notes is always saved, and staff get a line of it.
- Nothing slow runs before sign-in. The danger check there reads only the first part of the message (`dangerInAppChat` in `src/index.js`).
- Every customer path to the AI goes through `CustomerLimits` (`src/customer-limits.js`). Danger words are answered and sent to
  staff before it is asked, and no limit may hold them back. Danger alerts go ahead of all others and take turns between people, by account (`person`, never something typed), then "please look" notes, then the rest. Staff are never limited.
- Only a tool call continues the agent loop. Every other finish ends it (`src/finish-text.js`).
- Customer names, numbers, addresses and messages never go in a log.
- Never write the name of a Telegram bot in this repo. It is a required setting (`PHOENIX_TELEGRAM_BOT_USERNAME`), and Telegram stays off until the token belongs to it.
- A message is the same one only by `uid` (`uidOf` in `src/adapters/telegram-adapter.js`), never by its number alone.
- What is found about the staff chat (`chatProblem`) is reported and never holds back an alert.
- Customer-facing errors never include internal details.

## Working here
- Node 22, plain JavaScript modules. `PUPPETEER_SKIP_DOWNLOAD=1 npm ci`, then `npm run check`.
- A new setting needs a line in `.env.example`, and a removed one leaves it. `npm run settings` (`scripts/check-settings.js`) checks this.
  Write `process.env.NAME` with the full name where it is read; the check refuses anything it would have to follow.
- Tests use the built-in `node:test`. Write the failing test first.
- `tests/helpers/stand-ins.js` has a stand-in runtime, AI model and Telegram server, and starts the
  real gateway against them. Use those, never a real service or a paid key.
- `tests/fixtures/miniapp-submissions.json` is the contract with phoenix-electric-miniapp
  (`contract/submissions.json` there). Change both together.
- The live adapters are `src/adapters/` plus `src/channels/whatsapp.js`. The other files in
  `src/channels/` are not started by the gateway; see `runbooks/channels/`.
