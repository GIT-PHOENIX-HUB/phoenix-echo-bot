# Set up the bot, from start to finish

For a person who does not program. Do the steps in order. Each ends with what you should see. If you see something else, stop there.
Nothing reaches customers until you give them the link.

Upgrading a bot that already runs? Read [Upgrading](#upgrading-a-bot-that-already-runs) first.

**You need:** a computer or server with Node.js 22, this folder on it, Telegram on your phone, and the sign-in for the AI (`ANTHROPIC_AUTH_TOKEN`).
Type the commands in a terminal, inside this folder. `<...>` means: put your own value there, without the `<` and `>`.

## 1. Install
```bash
PUPPETEER_SKIP_DOWNLOAD=1 npm ci
cp .env.example .env
chmod 600 .env
```
`.env` is now your settings file. The bot reads it at every start. It holds passwords, so never send it to anyone or put it on GitHub.

**You should see:** a file named `.env` when you type `ls -a`.

## 2. Make the bot in Telegram
1. In Telegram, open **@BotFather**, the one with the blue check mark. Send `/newbot` and follow it. For a bot you have, send `/mybots`.
2. Write down the bot's **name** (it ends in `bot`) and its **token** (a number, a colon, then letters).

## 3. Fill in the first settings
Open `.env` in a text editor. Each setting is one line, `NAME=value`, with no spaces around the `=`. Fill in these lines and save:

| Line | What to put there |
|---|---|
| `ANTHROPIC_AUTH_TOKEN=` | The sign-in for the AI |
| `PHOENIX_GATEWAY_TOKEN=` | What `openssl rand -hex 32` prints. It opens the staff side |
| `PHOENIX_TELEGRAM_ENABLED=` | `true` |
| `PHOENIX_TELEGRAM_BOT_TOKEN=` | The token from step 2 |
| `PHOENIX_TELEGRAM_BOT_USERNAME=` | The bot's name from step 2. Telegram stays off without it, or when the token belongs to another bot |

Start the bot:
```bash
npm start
```
**You should see:** a box with `Telegram: on, as @<your bot's name>`. `Staff alerts: OFF` is right for now. Leave it running.

## 4. Connect the staff chat
This is how the office hears about customers. Do it before anything else.

1. In Telegram, make a group for staff only. Everyone in it sees customers' names, numbers and addresses.
2. Add the bot to the group: group name, Add Members, the bot's name.
3. In the group, send `/chatid@<your bot's name>`. The bot answers with the number of the chat. It usually starts with a minus sign, and that is part of it.
4. For your own number, open a private chat with the bot and send `/chatid`.
5. In the terminal press Ctrl+C to stop the bot. In `.env` fill in:

| Line | What to put there |
|---|---|
| `PHOENIX_MINIAPP_NOTIFY_CHAT_ID=` | The number of the staff group |
| `PHOENIX_TELEGRAM_OPERATOR_CHAT_IDS=` | Your own number. **Whoever is listed here can run commands on this computer through the bot**, so never list a group. Leave it blank if nobody should |

6. Start it again with `npm start`.

**You should see:** `Staff alerts: on` in the box. If it says OFF, the log line `STAFF ALERTS ARE NOT WORKING` gives the reason.
The bot checks again every few minutes. If Telegram later changes the group's number, for example when its settings change, do this step again.

Try it: from a phone that is not on the list above, send the bot `/service this is a test`. The staff group gets a note with a `PE-` number.

## 5. Switch on the app
1. Put the app's files on the web server: steps 1 and 2 of `miniapp/DEPLOYMENT.md` in the phoenix-electric-miniapp repository.
2. Stop the bot and fill in:

| Line | What to put there |
|---|---|
| `PHOENIX_MINIAPP_ENABLED=` | `true` |
| `PHOENIX_TELEGRAM_MINIAPP_URL=` | The full address of the app, such as `https://echo.phoenixelectric.life/miniapp/` |
| `PHOENIX_MINIAPP_ALLOWED_ORIGIN=` | The same address up to the first single `/`, such as `https://echo.phoenixelectric.life` |

3. If the Phoenix runtime runs too, put its address in `PHOENIX_RUNTIME_URL=`, and give the runtime the **same** bot token.
4. Start the bot again.

**You should see:** `Mini App routes enabled` in the log. Send `/service` to the bot: the button opens the app. Then do the checks in
[MINI-APP.md](channels/MINI-APP.md#verify).

## 6. Keep it running
`npm start` stops when the terminal closes. On a server a service starts the bot instead. Ask whoever looks after the server to
restart that service after every change to `.env`, and to allow 15 seconds for a stop. The account that runs the service must be able to read `.env`.
**A setting the service itself gives the bot wins over the same line in `.env`.**

## Upgrading a bot that already runs
Set these **before** you start the new version:

1. `PHOENIX_TELEGRAM_BOT_USERNAME`, the name of your bot. It is new, and it has no default. **Without it Telegram stays off: no customer message is answered.**
2. `PHOENIX_GATEWAY_TOKEN`, at least 24 characters. A shorter one no longer opens the staff side.
3. `PHOENIX_MINIAPP_NOTIFY_CHAT_ID`, and the bot must be in that chat (step 4).
4. `PHOENIX_TELEGRAM_OPERATOR_CHAT_IDS`. Everyone who is not listed is a customer, you too.
5. For Teams, `PHOENIX_TEAMS_APP_TENANT_ID`.

**Look for an old `.env` in this folder.** Earlier versions never read it. This one does, so a forgotten line in it now counts.
**Look at `PHOENIX_WORKSPACE` first.** It names the folder with the saved customer requests and conversations. It must be the folder the bot
uses today. With another folder there, or after copying that line from `.env.example`, the bot starts with an empty one and the saved requests
seem gone. They are still in the old folder: put the old folder in that line and start again. If the bot never had this setting, leave the line out.
If you use a config file as well, do not copy the whole of `.env.example`: a line there with nothing after the `=` can clear what the
config file says. Add only the lines you need.

Programs that send `?token=` in an address must send the `X-Phoenix-Token` header instead ([ROTATE-GATEWAY-TOKEN.md](ROTATE-GATEWAY-TOKEN.md)).
