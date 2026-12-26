/**
 * What had to hold before going live, through the running gateway. Only stand-ins, no real service or person.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import WebSocket from 'ws';

import { DANGER_LINE, SAFETY_FIRST } from '../src/emergency.js';
import {
  BOT_ROOT, TEST_BOT_TOKEN, TEST_BOT_USERNAME, TEST_GATEWAY_TOKEN, signInitData, startGateway, startStandInModel, startStandInRuntime, startStandInTelegram
} from './helpers/stand-ins.js';

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, what, limitMs = 8000) {
  const deadline = Date.now() + limitMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await pause(10);
  }
}
const STAFF = { 'X-Phoenix-Token': TEST_GATEWAY_TOKEN };
const OPERATOR = 42;

let telegram;
let runtime;
let model;
let gateway;
const sentTo = (id) => telegram.state.sent.filter((m) => m.chat_id === String(id)).map((m) => m.text);
const notes = (words) => sentTo(99).filter((note) => note.includes(words));
const start = (workspace, env = {}) => startGateway({
  runtimeUrl: runtime.url, modelUrl: model.url, workspace,
  env: {
    PHOENIX_TELEGRAM_ENABLED: 'true', PHOENIX_TELEGRAM_API_BASE_URL: telegram.url, PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '99',
    PHOENIX_TELEGRAM_OPERATOR_CHAT_IDS: String(OPERATOR), PHOENIX_TELEGRAM_MINIAPP_URL: 'https://app.example/miniapp/', ...env
  }
});
const status = async (one = gateway) => (await (await fetch(`${one.url}/api/channels/status`, { headers: STAFF })).json());
const chat = (user, message) => fetch(`${gateway.url}/api/miniapp/chat`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': signInitData({ user: { id: user, first_name: 'Sample' } }) },
  body: JSON.stringify({ message })
});

before(async () => {
  [telegram, runtime, model] = await Promise.all([startStandInTelegram(), startStandInRuntime(), startStandInModel()]);
});
beforeEach(async () => {
  // Two bots on one stand-in Telegram would take each other's messages.
  await gateway?.kill();
  Object.assign(telegram.state, { username: TEST_BOT_USERNAME, membership: {}, polls: 0, failFor: [], keepUntilConfirmed: false });
  telegram.state.sent.length = 0;
  telegram.state.forwarded.length = 0;
  telegram.state.updates.length = 0;
  model.state.requests.length = 0;
  Object.assign(model.state, { mode: 'ok', delayMs: 0 });
});
after(async () => {
  await gateway?.kill();
  await Promise.all([telegram, runtime, model].map((server) => server?.close()));
});

describe('words after a menu command', () => {
  const WORDS = 'my kitchen lights are out, please call me back today';

  test('staff get them, they are saved, and the customer gets the menu and hears what happened', async () => {
    gateway = await start();
    telegram.deliver(101, { text: `/service ${WORDS}` });
    await until(() => notes(WORDS).length === 1 && sentTo(101).length === 2, 'the note, the menu and the reply');
    await pause(200);
    assert.match(sentTo(101)[0], /service request below/);
    assert.match(sentTo(101)[1], /passed .*to our staff.*Reference: PE-/s);
    assert.ok(sentTo(101).every((text) => text.includes(DANGER_LINE)));
    assert.equal(model.state.requests.length, 0);
    assert.match(await readFile(join(gateway.workspace, '.phoenix-intake', 'requests.jsonl'), 'utf8'), /kitchen lights/);
  });

  test('without a staff chat the customer is asked to call, and the words are still saved', async () => {
    gateway = await start(undefined, { PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '' });
    telegram.deliver(101, { text: `/help ${WORDS}` });
    await until(() => sentTo(101).length === 2, 'the menu and the reply');
    assert.match(sentTo(101)[1], /441-7499/);
    assert.doesNotMatch(sentTo(101)[1], /passed .*to our staff/s);
    assert.match(await readFile(join(gateway.workspace, '.phoenix-intake', 'requests.jsonl'), 'utf8'), /kitchen lights/);
  });

  test('a bare command, and the code Telegram adds to /start, are only the menu', async () => {
    gateway = await start();
    telegram.deliver(101, { text: '/service' });
    telegram.deliver(101, { text: '/start spring_mailer-7' });
    await until(() => sentTo(101).length === 2, 'both menus');
    await pause(300);
    assert.equal(sentTo(101).length, 2);
    assert.deepEqual(sentTo(99), []);
  });
});

describe('a new message is never taken for an old one', () => {
  test('the token of another bot on the same folder: the same chat and message number is a new message', async () => {
    gateway = await start();
    telegram.deliver(201, { message_id: 7, text: 'do you install ev chargers' });
    telegram.deliver(201, { message_id: 8, text: 'my outlet is sparking' });
    await until(() => sentTo(201).length >= 3 && notes('sparking').length === 1, 'the answers');
    await pause(200);
    await gateway.kill();
    telegram.state.sent.length = 0;
    gateway = await start(gateway.workspace, { PHOENIX_TELEGRAM_BOT_TOKEN: '9876543210:another-stand-in-token' });
    telegram.deliver(201, { message_id: 7, text: 'the panel is on fire' });
    telegram.deliver(201, { message_id: 8, text: 'my outlet is sparking' });
    await until(() => sentTo(201).filter((text) => text.includes(SAFETY_FIRST)).length === 2, 'both 911 messages');
    await until(() => notes('panel is on fire').length === 1 && notes('sparking').length === 1, 'both staff alerts');
  });

  test('the same number with other words, after a restart of the same bot, is a new message too', async () => {
    gateway = await start();
    telegram.deliver(202, { message_id: 7, text: 'do you install ev chargers' });
    await until(() => sentTo(202).length === 1, 'the answer');
    await pause(200);
    await gateway.kill();
    gateway = await start(gateway.workspace);
    telegram.deliver(202, { message_id: 7, text: 'the panel is on fire' });
    await until(() => sentTo(202).some((text) => text.includes(SAFETY_FIRST)) && notes('panel is on fire').length === 1, 'the 911 message and the alert');
  });
});

describe('what the bot says about staff alerts', () => {
  test('not a member of the staff chat: the banner, the status and the log say so, until it is added', async () => {
    telegram.state.membership['99'] = 'left';
    gateway = await start();
    await until(() => /Staff alerts: /.test(gateway.output()), 'the banner');
    assert.match(gateway.output(), /Staff alerts: OFF/);
    assert.match(gateway.output(), /STAFF ALERTS ARE NOT WORKING/);
    const { staffAlerts } = await status();
    assert.equal(staffAlerts.configured, false);
    assert.match(staffAlerts.problem, /not a member of the staff chat/);

    telegram.state.membership['99'] = 'member';
    telegram.state.updates.push({ update_id: 90_001, my_chat_member: { chat: { id: 99, type: 'group' }, new_chat_member: { status: 'member' } } });
    await until(async () => (await status()).staffAlerts.configured, 'the status to notice');
  });

  test('a member: on. The check is never a reason to hold back an alert', async () => {
    gateway = await start();
    await until(() => /Staff alerts: on/.test(gateway.output()), 'the banner');
    assert.equal((await status()).staffAlerts.configured, true);
    await gateway.kill();
    telegram.state.membership['99'] = 'left';
    gateway = await start();
    telegram.deliver(301, { text: 'the panel is on fire' });
    await until(() => notes('panel is on fire').length === 1, 'the alert, which the chat did take');
  });
});

describe('strangers', () => {
  test('requests without a sign-in do not use up the limit of staff or signed-in customers at the same address', async () => {
    gateway = await start();
    let last;
    for (let n = 0; n < 130; n += 1) last = await fetch(`${gateway.url}/api/${n % 2 ? 'chat' : 'sessions'}`, n % 2 ? { method: 'POST' } : {});
    assert.equal(last.status, 429, 'they are still limited themselves');
    assert.equal((await fetch(`${gateway.url}/api/sessions`, { headers: STAFF })).status, 200);
    const answer = await fetch(`${gateway.url}/api/chat`, { method: 'POST', headers: { ...STAFF, 'Content-Type': 'application/json' }, body: '{"message":"hello"}' });
    assert.equal(answer.status, 200);
    const customer = await chat(401, 'do you install ev chargers');
    assert.equal(customer.status, 200);
    assert.match((await customer.json()).data.response, /EV chargers/);
    // One signed-in customer has a limit too, and it is only theirs.
    for (let n = 0; n < 125; n += 1) last = await fetch(`${gateway.url}/api/miniapp/submit`, { method: 'POST', headers: { 'X-Telegram-Init-Data': signInitData({ user: { id: 402 } }) } });
    assert.equal(last.status, 429);
    assert.equal((await chat(401, 'do you install ev chargers')).status, 200);
  });

  test('a very large WebSocket message is cut off before sign-in, and staff can still send a long one', async () => {
    gateway = await start();
    const { port } = new URL(gateway.url);
    const taken = await new Promise((done) => {
      const raw = connect(Number(port), '127.0.0.1', () => raw.write('GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'
        + 'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'));
      let sent = 0;
      let timer;
      raw.once('data', () => {
        const header = Buffer.alloc(14); // one text message of 900,000 bytes, under the limit for staff
        header[0] = 0x81; header[1] = 0xff; header.writeUInt32BE(900_000, 6);
        raw.write(header);
        timer = setInterval(() => { sent += 2000; raw.write(Buffer.alloc(2000)); if (sent > 400_000) raw.destroy(); }, 2);
      });
      raw.on('close', () => { clearInterval(timer); done(sent); });
      raw.on('error', () => {});
    });
    assert.ok(taken < 60_000, `${taken} bytes taken from someone who did not sign in`);

    const heard = await new Promise((done, fail) => {
      const socket = new WebSocket(`${gateway.url.replace('http', 'ws')}/ws`);
      socket.on('open', () => {
        socket.send(JSON.stringify({ type: 'auth', token: TEST_GATEWAY_TOKEN }));
        socket.send(JSON.stringify({ type: 'message', content: 'long '.repeat(30_000) }));
      });
      socket.on('message', (data) => { const event = JSON.parse(String(data)); if (event.type === 'response') { socket.terminate(); done(event.content); } });
      socket.on('close', () => fail(new Error('closed')));
      socket.on('error', fail);
    });
    assert.match(heard, /EV chargers/);
    // For staff there is a limit too, the same as for other requests.
    const code = await new Promise((done) => {
      const socket = new WebSocket(`${gateway.url.replace('http', 'ws')}/ws`, { headers: STAFF });
      socket.on('open', () => socket.send('x'.repeat(2_000_000)));
      socket.on('close', done);
      socket.on('error', () => {});
    });
    assert.equal(code, 1009);
  });

  test('malformed Telegram updates do not stop the bot, and danger in one still reaches staff', async () => {
    gateway = await start();
    const push = (update) => telegram.state.updates.push({ update_id: 80_000 + telegram.state.updates.length, ...update });
    push({ message: { message_id: 1, text: 'no chat, smoke in the attic' } });
    push({ message: { message_id: 2, text: '/service no chat here' } });
    push({ message: { message_id: 3, photo: [{ file_id: 'f' }] } });
    push({ message: { message_id: 4, web_app_data: { data: '{}' } } });
    push({ message: { message_id: 5, chat: null, from: { id: 501, first_name: 'Sample' }, text: 'the panel is on fire' } });
    push({ message: 'words' });
    push({ message: { chat: { id: 502 }, from: null, text: 12 } });
    push({ message: { chat: {}, text: ['a'] } });
    push({ edited_message: { message_id: 6, text: 'the panel is on fire' } });
    push({ my_chat_member: {} });
    await pause(600);
    telegram.deliver(503, { text: 'do you install ev chargers' });
    await until(() => sentTo(503).length === 1, 'an answer for the next customer');
    assert.match(sentTo(503)[0], /EV chargers/);
    assert.doesNotMatch(gateway.output(), /shutdown_start/);
    await until(() => notes('smoke in the attic').length === 1, 'the staff alert');
    await until(() => sentTo(501).some((text) => text.includes(SAFETY_FIRST)), 'the 911 message to the person it came from');
  });
});

describe('the same thing twice', () => {
  test('one Telegram update brought twice without a restart is handled once, of every kind', async () => {
    gateway = await start();
    await until(() => /TelegramAdapter initialized/.test(gateway.output()), 'the bot to listen');
    const twice = async (chatId, message) => {
      telegram.deliver(chatId, message);
      telegram.deliver(chatId, message);
      await pause(500);
      telegram.deliver(chatId, message);
      await pause(400);
    };
    await Promise.all([
      twice(601, { message_id: 1, text: 'do you install ev chargers' }),
      twice(602, { message_id: 1, text: '/service' }),
      twice(603, { message_id: 1, photo: [{ file_id: 'f' }] }),
      twice(604, { message_id: 1, text: 'the panel is on fire' }),
      twice(OPERATOR, { message_id: 1, text: 'list the files' })
    ]);
    assert.deepEqual([601, 602, 603, OPERATOR].map((id) => sentTo(id).length), [1, 1, 1, 1]);
    assert.equal(sentTo(604).filter((text) => text.includes(SAFETY_FIRST)).length, 1);
    assert.equal(notes('panel is on fire').length, 1);
    // The same words sent again by the person are another message.
    telegram.deliver(601, { message_id: 2, text: 'do you install ev chargers' });
    await until(() => sentTo(601).length === 2, 'an answer');
  });

  test('brought again after nothing could be said the first time: it is answered then', async () => {
    gateway = await start();
    telegram.state.failFor = ['605'];
    telegram.deliver(605, { message_id: 1, text: 'the panel is on fire' });
    await until(() => notes('panel is on fire').length === 1, 'the alert');
    await pause(500);
    telegram.state.failFor = [];
    telegram.deliver(605, { message_id: 1, text: 'the panel is on fire' });
    await until(() => sentTo(605).some((text) => text.includes(SAFETY_FIRST)), 'the 911 message');
  });

  test('an operator edits a message: nothing is run again, and they are told', async () => {
    gateway = await start();
    telegram.deliver(OPERATOR, { message_id: 1, text: 'write a note about the fire at the panel' });
    await until(() => sentTo(OPERATOR).length === 1, 'the answer');
    const edit = (chatId) => telegram.state.updates.push({ update_id: 70_000 + chatId, edited_message: {
      message_id: 1, date: 0, edit_date: 50, chat: { id: chatId, type: 'private' }, from: { id: chatId, first_name: 'Test' }, text: 'the panel is on fire'
    } });
    edit(OPERATOR);
    await until(() => sentTo(OPERATOR).length === 2, 'the notice');
    await pause(300);
    assert.equal(model.state.requests.length, 1);
    assert.ok(sentTo(OPERATOR)[1].includes(SAFETY_FIRST));
    assert.match(sentTo(OPERATOR)[1], /not run again/);
    edit(606); // for a customer it is a new message, as before
    await until(() => sentTo(606).some((text) => text.includes(SAFETY_FIRST)) && notes('panel is on fire').length === 1, 'the 911 message and the alert');
  });
});

describe('the name of the bot is a setting', () => {
  test('without it Telegram stays off and the bot says why. The rest works', async () => {
    gateway = await start(undefined, { PHOENIX_TELEGRAM_BOT_USERNAME: undefined });
    await until(() => /Telegram: +OFF/.test(gateway.output()), 'the banner');
    assert.match(gateway.output(), /TELEGRAM IS OFF[^\n]*PHOENIX_TELEGRAM_BOT_USERNAME is not set/);
    await pause(300);
    assert.equal(telegram.state.polls, 0);
    assert.equal((await status()).staffAlerts.configured, false);
    assert.equal((await chat(701, 'do you install ev chargers')).status, 200);
  });

  test('a token that belongs to another name: no message is taken or sent', async () => {
    telegram.state.username = 'another_stand_in_bot';
    gateway = await start();
    await until(() => /TELEGRAM IS OFF[^\n]*another bot/.test(gateway.output()), 'the reason');
    telegram.deliver(702, { text: 'hello' });
    await chat(703, 'the panel is on fire');
    await pause(500);
    assert.equal(telegram.state.polls, 0);
    assert.deepEqual(telegram.state.sent, []);
  });

  test('written with an @ or in capitals it is the same name, and Telegram out of reach at the start is tried again', async () => {
    telegram.state.failOnce.push('getMe');
    gateway = await start(undefined, { PHOENIX_TELEGRAM_BOT_USERNAME: `@${TEST_BOT_USERNAME.toUpperCase()}` });
    telegram.deliver(704, { text: 'do you install ev chargers' });
    await until(() => sentTo(704).length === 1, 'an answer');
  });
});

describe('the setup instructions', () => {
  test('/chatid tells the number of the chat it is typed in', async () => {
    gateway = await start(undefined, { PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '' });
    telegram.deliver(-100123, { text: `/chatid@${TEST_BOT_USERNAME}`, chat: { id: -100123, type: 'supergroup' }, from: { id: 801 } });
    await until(() => sentTo(-100123).length === 1, 'the number');
    assert.match(sentTo(-100123)[0], /-100123/);
  });

  test('.env.example copied to .env and filled in as runbooks/SETUP.md says: the bot runs with staff alerts on', async () => {
    const guide = await readFile(join(BOT_ROOT, 'runbooks/SETUP.md'), 'utf8');
    const example = await readFile(join(BOT_ROOT, '.env.example'), 'utf8');
    const values = {
      ANTHROPIC_AUTH_TOKEN: 'stand-in-model-token', PHOENIX_GATEWAY_TOKEN: TEST_GATEWAY_TOKEN,
      PHOENIX_TELEGRAM_ENABLED: 'true', PHOENIX_TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN, PHOENIX_TELEGRAM_BOT_USERNAME: TEST_BOT_USERNAME,
      PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '99', PHOENIX_TELEGRAM_OPERATOR_CHAT_IDS: String(OPERATOR),
      PHOENIX_MINIAPP_ENABLED: 'true', PHOENIX_TELEGRAM_MINIAPP_URL: 'https://app.example/miniapp/', PHOENIX_MINIAPP_ALLOWED_ORIGIN: 'https://app.example'
    };
    let filled = example;
    for (const [name, value] of Object.entries(values)) {
      assert.match(guide, new RegExp(name), `the guide names ${name}`);
      const line = new RegExp(`^${name}=.*$`, 'm');
      assert.match(filled, line, `${name} has a line to fill in`);
      filled = filled.replace(line, `${name}=${value}`);
    }
    const dir = await mkdtemp(join(tmpdir(), 'phoenix-env-file-'));
    await writeFile(join(dir, '.env'), filled);
    // Everything from the file, except what points the bot at the stand-ins and the test's own folder.
    const fromFile = Object.fromEntries([...Object.keys(values), 'PHOENIX_RUNTIME_TOKEN', 'PHOENIX_RUNTIME_TIMEOUT_MS'].map((name) => [name, undefined]));
    gateway = await start(dir, { ...fromFile, PHOENIX_ENV_FILE: join(dir, '.env') });
    await until(() => /Staff alerts: on/.test(gateway.output()), 'the banner');
    telegram.deliver(802, { text: '/service please call me back' });
    await until(() => notes('please call me back').length === 1, 'the staff note');
    const asked = (origin) => fetch(`${gateway.url}/api/miniapp/chat`, { method: 'OPTIONS', headers: { Origin: origin } });
    assert.equal((await asked('https://app.example')).status, 204);
    assert.equal((await asked('https://other.example')).status, 403);
  });

  test('a setting already in the environment wins over the file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'phoenix-env-file-'));
    await writeFile(join(dir, 'settings'), 'PHOENIX_MINIAPP_NOTIFY_CHAT_ID=55\nPHOENIX_MINIAPP_CHAT_PER_MINUTE=1\n');
    gateway = await start(dir, { PHOENIX_ENV_FILE: join(dir, 'settings') });
    telegram.deliver(803, { text: 'the panel is on fire' });
    await until(() => notes('panel is on fire').length === 1, 'the alert in the chat from the environment');
    assert.equal((await chat(804, 'one')).status, 200);
    assert.equal((await chat(804, 'two')).status, 429, 'and the rest comes from the file');
  });
});

test('kill -9 at eight bad moments, with every kind of message under way: none is lost', async () => {
  telegram.state.keepUntilConfirmed = true;
  model.state.delayMs = 150;
  gateway = await start();
  const sent = [];
  for (const [round, moment] of [0, 5, 15, 30, 60, 120, 200, 350].entries()) {
    for (const [n, [kind, message]] of Object.entries({
      danger: { text: `the panel is on fire, ${round}.` },
      words: { text: `/service my lights are out, ${round}.` },
      plain: { text: `do you install ev chargers, ${round}.` },
      photo: { photo: [{ file_id: 'f' }], caption: `my panel, ${round}.` }
    }).entries()) {
      const chatId = 9000 + round * 10 + n;
      sent.push({ kind, chatId, words: message.text || message.caption });
      telegram.deliver(chatId, message);
    }
    // From the moment the bot takes them.
    const polls = telegram.state.polls;
    await until(() => telegram.state.polls > polls, 'the bot to ask');
    await pause(moment);
    await gateway.kill();
    gateway = await start(gateway.workspace);
  }
  await until(() => telegram.state.updates.length === 0, 'everything to be taken');
  for (const { kind, chatId, words } of sent) {
    const told = () => sentTo(chatId).some((text) => (kind === 'danger' ? text.includes(SAFETY_FIRST) : text.includes(DANGER_LINE)));
    if (kind === 'plain') await until(() => told() || notes(words).length > 0, `an answer or a note: ${words}`);
    else await until(() => notes(words).length > 0, `the staff note: ${words}`);
  }
  assert.doesNotMatch(gateway.output(), /shutdown_start/);
});
