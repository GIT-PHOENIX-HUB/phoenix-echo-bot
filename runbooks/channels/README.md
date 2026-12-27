# Channel Runbooks — Phoenix Echo Bot (the channel hub)

Shane's ruling (2/60): the echo bot is the connection between all terminals — **each channel gets its own small runbook.** These are those. One page each: purpose/scope, HONEST current state (real vs scaffold, from the code not from hope), config key NAMES (values live in env/vault, never here), enable steps, verification, disable/rollback, escalation.

| Channel | State | Facing |
|---|---|---|
| [TELEGRAM](TELEGRAM.md) | REAL (polling + Mini App forward to runtime intake) | Customer |
| [TEAMS](TEAMS.md) | REAL (Bot Framework, /api/messages) | Employee |
| [WHATSAPP](WHATSAPP.md) | REAL (WhatsApp-Web bridge, QR session) | Customer |
| [OUTLOOK](OUTLOOK.md) | SCAFFOLD — do not enable expecting behavior | Company mail |
| [MINI-APP](MINI-APP.md) | REAL routes: submit goes to runtime intake, chat goes to the customer assistant | Customer |
| [COMMAND-APP](COMMAND-APP.md) | App goes runtime-direct; bot layer scaffold (convergence = design call) | Employee |

Shared substrate: the bot serves on `:18790`; the Phoenix runtime it fronts is `phoenix.runtime.app:gateway` on `:9120` (`runtime{}` block in config). Secrets: slots only, vault-held, never committed.

## Find the active config
The startup log entry `Phoenix Echo Gateway starting` records the resolved `configPath`. That exact
file is authoritative for the running process: it is `PHOENIX_CONFIG_PATH` when the service sets
that variable, otherwise `~/.phoenix-echo/config.json`. The checked-in `config-vps.json` and
`config-studio.json` files are templates unless the startup log names one of them.

## Disable / rollback
Read `configPath` from the startup log, set the channel's `enabled` flag to `false` in that exact
file, and restart the bot. Confirm the adapter is absent from `/api/channels/status`; for the Mini
App, confirm `/api/miniapp/health` returns 404. Send `X-Phoenix-Token` with it: without the token
these answer 401 (see `runbooks/ROTATE-GATEWAY-TOKEN.md`). Do not edit a checked-in template unless it is the logged active path.

- Telegram, Teams and WhatsApp: each has its own `channels.<name>.enabled` flag.
- Mini App HTTP routes: `channels.miniApp.enabled` is separate from Telegram polling; turn both off to
  remove the whole Telegram surface.
- Outlook and Command App: no live bot surface is registered; their flags do nothing yet.

## Escalation
Channel down or misbehaving → post to the oversight channel (FORMATION/COMMS) with the bot log lines; secrets NEVER in the post. Credential slots live in the vault/env, never in this repo. Outbound to customers is draft-first wherever an approval surface exists — never auto-send beyond the channel's scoped, ruled behavior.

## Customer message limits
Set in `customerLimits` in the active config, or by env. The same settings apply to Telegram, WhatsApp and the app chat.
A person is counted once across Telegram and the app chat, which share a sign-in. WhatsApp knows people by phone number, so
the same person there is counted separately; only the ceiling for everyone spans both.

| Setting | Env | Default |
|---|---|---|
| `perPersonPerHour` | `PHOENIX_CUSTOMER_MESSAGES_PER_HOUR` | 20 |
| `perPersonPerDay` | `PHOENIX_CUSTOMER_MESSAGES_PER_DAY` | 50 |
| `everyonePerDay` | `PHOENIX_CUSTOMER_MESSAGES_ALL_PER_DAY` | 300 |
| `busyDayPerPerson` | `PHOENIX_CUSTOMER_MESSAGES_BUSY_DAY` | 10 |
| `firstMessagesKept` | `PHOENIX_CUSTOMER_FIRST_MESSAGES_KEPT` | 3 |
| `maxMessageLength` (characters) | `PHOENIX_CUSTOMER_MESSAGE_MAX_LENGTH` | 2000 (the app chat keeps its own 1000) |
| `exemptIds` | `PHOENIX_CUSTOMER_LIMIT_EXEMPT_IDS` | none |

- An hour or a day starts at the first message and ends 60 minutes or 24 hours later.
- **The ceiling is shared fairly.** Once 70% of it is used, each person may have `busyDayPerPerson` answers that day,
  so a few busy accounts cannot use it all up. Past the ceiling a person's first `firstMessagesKept` messages are
  still answered, from a reserve of one fifth of the ceiling. So the most the AI is asked in a day is the ceiling plus a fifth.
- The app chat also takes 30 questions a minute from one signed-in person (`channels.miniApp.chatPerMinute`, env
  `PHOENIX_MINIAPP_CHAT_PER_MINUTE`). Past it the person gets the 911 line and the office number, and staff get the message.
  The same happens past 120 requests of any kind in a minute from that person. Staff with the token have their own 120.
- Requests without a sign-in are counted for each internet address, apart from staff and signed-in customers there. Nothing of them is kept or
  passed on. A WebSocket that sends more than 4 KB before it signs in is closed; after that a message may be 1 MB.
- **Two levels of danger** (`src/danger-rules.js`). *Certain*: the full 911 message, and an urgent alert headed
  "POSSIBLE EMERGENCY: call now". *Possible*: the 911 line before the normal answer, and an ordinary staff copy headed
  "PLEASE LOOK: this may be about danger". Neither is held back by any limit above.
- **Every AI answer to a customer carries the short 911 line**, unless the person was just warned about that message. When the
  AI itself says someone may be in danger and the word rules did not, staff get the same "PLEASE LOOK" copy
  (`src/customer-answer.js`). Operators and the staff chat see answers as they are.
- One chat gets 30 full staff notes an hour. Past that every message is still saved in full on the bot, and staff get one
  line of each in a note that gathers them, with the reference to look it up. Certain danger always goes in full.
  A line that may be about danger goes in a note of its own, under "PLEASE LOOK", and shows the part with the danger words.
- One chat gets 10 recordings (voice or audio) an hour sent to staff in full. The rest are saved and come as a line each. They
  are not copied to the staff chat, so staff have to contact that customer.
- **When the AI is down, takes longer than 40 seconds or gives nothing**, the customer gets the 911 line and the office number, and
  staff get the message. The first 5 an hour go in full, from everyone together. The rest come as a line each, one note a minute.
- A Telegram message edited to say danger is handled as a new message. Other edits are left alone. An operator's edit never runs
  anything: they are told to send it as a new message.
- A Telegram message brought twice is answered once. The bot's own number, the message number, its time and its words together make it the same one.
- Past a limit the person gets one message with the office number, then a short "In danger? Leave and call 911"
  line in English and Spanish every time. The AI is not asked. The app chat repeats the full message.
- Staff get every message sent past a limit. The first goes at once, then one note a minute holds what everyone wrote.
  After 30 in an hour from one chat, staff are told that person keeps writing, and only danger is still copied.
- **Danger words are never held back.** They get the 911 message and a staff alert every time. Past a limit
  the AI is not asked.
- Photos and files cost no AI call and do not count. A Telegram voice message counts as one message. Past a
  limit it is not turned into text: staff get the recording and the customer is told about 911.
- Never limited: operators, the staff chat (set it as a number, not an `@name`), and anyone in `exemptIds`.
  People in `exemptIds` still get the customer assistant, without tools.
- A blank, zero or wrong value gives the default, never "no limit".
- Counts are in `<workspace>/.phoenix-intake/limits.json` and survive a restart. People are stored as codes, not numbers.
- `customerLimits` in `/api/channels/status` shows how many were answered. The log says
  `DAILY CUSTOMER MESSAGE CEILING REACHED` when it is full. `message_completed` log lines carry the tokens used.

## Which staff alerts go first
- Danger goes ahead of everything and is tried again within seconds. Other alerts wait for it.
- Then the notes marked "PLEASE LOOK", then all others. Each of these two kinds leaves about a quarter of every minute to the
  other, so a pile of one never stops the other.
- Within each kind people take turns. A chat that sends a lot waits for itself: another customer's note goes in the next free place, about a minute at most.
- Other alerts use at most 12 Telegram messages a minute (`channels.miniApp.staffAlertsPerMinute`, env
  `PHOENIX_STAFF_ALERTS_PER_MINUTE`), because Telegram takes about 20 into one group. A pile of photos arrives later, never lost.
- Danger alerts take turns between people. For each person three go at once (a quarter of the
  number above when that is more), then one every 15 seconds, so another person's alert
  does not wait. All ways count together (words, app form, photo), by the account and never by what is typed. A file counts as a second
  alert. The words of one person's messages are gathered into those notes. Forms and photos each keep their own. Nothing is dropped.
- The bot writes down when it sends each staff note (`<workspace>/.phoenix-intake/staff-sent.json`, times and codes only). After any
  start, a stop or a crash, it counts what went to the staff chat in the last minute, tries that failed too. So ordinary notes wait up to
  a minute when that minute was busy, and danger does not. When nothing went out in the last minute, nothing waits.
- If that file is missing or cannot be read, and the bot was running in the last two minutes, every waiting note counts as just sent, once.
- While the bot keeps dying, the ordinary notes still go out, at most 12 Telegram messages a minute over all its starts together. A note that
  was on its way at the moment of a crash can come twice.

## When the bot stops or crashes
- Each customer message, a photo, a contact, a file or an app form too, is written to `<workspace>/.phoenix-intake/open-messages.jsonl` before
  Telegram hears that the bot has it and before the AI is asked, and crossed off once the customer has an answer. It holds customer information, like `requests.jsonl` beside it.
- A normal stop takes no new Telegram messages and waits up to 5 seconds for answers under way. Whoever has none by then gets the
  911 line and the office number, and staff get the message. Give the bot 15 seconds to stop before it is killed.
- At the next start staff get every message that was cut short, once: "The customer may have had no answer". A message staff
  already had a note about is not sent again. The AI is not asked about old messages.
- A photo, a contact, a file or an app form goes to staff as what it is, with that same line. The line is not in a note that went out before the crash.
- A plain menu command is not written down: Telegram keeps it until the menu was sent.
- **What an operator asks for on Telegram never runs twice.** Its number and chat are written down before it runs, without the words, and
  crossed off once the answer went out. The operator then gets one of these, once, as a reply to the message:
  - The bot died or was stopped before the answer: "I stopped in the middle of your request. Check what was done, then send it again."
    After a normal stop this comes at once, after a crash at the next start.
  - It died while the answer was going out: "I could not finish sending you an answer. If you have all of it, nothing is missing..." Nobody can tell
    whether the answer arrived, so this one can come after an answer.
  - It was sent before the start: "This message of yours is from before I started", with the first 200 characters of it, and "I may not have run it.
    Check first." Right after the last run in the same folder no other copy can have had it. Then it says "so I did not run it".
  - It could not be written down: "Your message was not run". Look at the disk.
- Telegram's clock and the one of the bot may differ by a minute. What waited at Telegram when the bot began to listen counts as from before.
- **The AI does not take up a request that was cut short.** The line "This was cut short. Parts of it may have been done. Do not do it unless
  asked again." is saved after it in the conversation, once: at a normal stop, or at the next start after a crash. If that failed, the AI gets
  the line with the next message all the same, and it is saved then. So it does for a request that an older version left without an answer.
- After "I stopped in the middle of your request" no further command starts for it. One that runs already is not ended.
- On a full disk these words wait until the disk takes lines again.
- Known, and left as it is:
  - If the bot dies again in the moment it says one of these, it is not said again, and the operator hears nothing. To say it twice would be the other choice.
  - If messages waited at the start and Telegram later begins to count its updates from a lower number, every operator request gets "from before I
    started" and does not run, until the bot is started again.
- When neither the answer nor the "Sorry" can be sent to a customer, staff get the message at once, without a restart.
- Nothing is sent while the bot is off. Staff hear of a crash when it starts again.

## Two copies by mistake
- **On the same workspace** the second copy waits up to 20 seconds, in case the first one is just stopping. Then it stops with exit code 1, and
  the log says `THIS COPY OF THE BOT STOPS`. It has taken no message. The same happens when its port is taken.
- The mark is `<workspace>/.phoenix-intake/running.lock`. The system itself holds the lock for the running bot and lets it go when that bot ends, also
  after a crash or a reboot. The file stays, that is normal. **There is never a need to remove it.** If the lock cannot be used at all, the bot starts and
  the log says that it could not be checked.
- **Another folder or computer with the same bot token:** the second copy runs but takes no Telegram message. The log says
  `TELEGRAM MESSAGES ARE NOT TAKEN HERE`. It tries again about every 15 seconds and takes over when the other one is gone. Stop one of the two.
- To find out, a start asks Telegram for a second (four at most) before it takes messages. A start within three minutes after the last run in the same
  folder does not, so after a crash nobody waits for it. Another folder does not know what the first one answered in its last half second before a crash.
- **A bot that stood still for two seconds or more** (a frozen process, a computer that slept) looks first in the same way when it goes on, because
  another copy may have taken over. What an operator wrote meanwhile does not run, and they hear which, as at a start. Customers are answered.
- The `read` and `write` tools refuse `running.lock`: when the bot itself opens and closes that file, the system lets the lock go.

## Danger words
`src/danger-rules.js` decides, for the bot and the app. No list knows every word. The app also shows a fixed 911 line, and
the bot adds it to every limit notice, photo answer and error. How well the rules did on messages they had not seen is written in
`tests/fixtures/danger-messages.json`.

## Taking an operator off the list
Remove the ID from `operatorChatIds` in the active config file and save. It counts from that person's next message, about a second
later, with no restart. Check for `Configuration reloaded successfully` in the log: a file with a mistake in it is not loaded, and the
old list stays. If the list is set with `PHOENIX_TELEGRAM_OPERATOR_CHAT_IDS` or `PHOENIX_WHATSAPP_OPERATOR_CHAT_IDS`, that wins over the
file and needs a restart.
