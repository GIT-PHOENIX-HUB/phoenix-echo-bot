import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';

import { TelegramAdapter } from '../src/adapters/telegram-adapter.js';
import { createTelegramMessageHandler, createWhatsAppMessageHandler } from '../src/channel-handlers.js';
import { loadConfig } from '../src/config.js';
import { CustomerLimits, REPEAT_NOTICE } from '../src/customer-limits.js';
import { createStaffDesk } from '../src/customer-messages.js';
import { DANGER_LINE, looksLikeEmergency } from '../src/emergency.js';
import { IntakeLedger } from '../src/intake-ledger.js';
import { formatStaffNote } from '../src/miniapp-notify.js';
import { TEST_GATEWAY_TOKEN, signInitData, startGateway, startStandInModel, startStandInRuntime, startStandInTelegram } from './helpers/stand-ins.js';

const HOUR = 60 * 60 * 1000;
async function until(check, limitMs = 5000) {
  const deadline = Date.now() + limitMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((done) => setTimeout(done, 20));
  }
}
const newDir = () => mkdtemp(join(tmpdir(), 'phoenix-limits-'));

async function limiter(settings = {}, extra = {}) {
  const clock = { now: Date.parse('2030-01-01T12:00:00Z') };
  const dir = extra.dir || await newDir();
  const limits = new CustomerLimits({
    workspace: dir,
    settings: () => ({ perPersonPerHour: 3, perPersonPerDay: 5, everyonePerDay: 100, maxMessageLength: 20, exemptIds: [], ...settings }),
    now: () => clock.now,
    ...extra
  });
  const say = (person, text = 'hi', more = {}) => limits.check({ channel: 'telegram', person, text, ...more });
  return { limits, clock, dir, say };
}

describe('counting', () => {
  test('a person over the hourly limit gets the full notice once, then the short 911 line every time, and is let back in later', async () => {
    const { say, clock } = await limiter();
    for (let i = 0; i < 3; i += 1) assert.equal((await say('1')).allow, true);
    const first = await say('1');
    assert.equal(first.allow, false);
    assert.match(first.notice, /\(720\) 441-7499/);
    assert.match(first.notice, /911/);
    for (let i = 0; i < 5; i += 1) assert.deepEqual(await say('1'), { allow: false, notice: REPEAT_NOTICE });
    assert.equal((await say('2')).allow, true, 'someone else is not affected');
    clock.now += HOUR;
    assert.equal((await say('1')).allow, true);
  });

  test('the daily limit for one person holds across hours', async () => {
    const { say, clock } = await limiter();
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await say('1')).allow, true);
      clock.now += HOUR;
    }
    assert.match((await say('1')).notice, /441-7499/);
    clock.now += HOUR;
    assert.deepEqual(await say('1'), { allow: false, notice: REPEAT_NOTICE }, 'the full notice is still sent once, hours later');
    clock.now += 24 * HOUR;
    assert.equal((await say('1')).allow, true);
  });

  test('everyone together stops at the daily ceiling, each told every time', async () => {
    const { say, limits, clock } = await limiter({ everyonePerDay: 4 });
    for (const person of ['1', '2', '3', '4']) assert.equal((await say(person)).allow, true);
    for (const person of ['5', '6']) {
      assert.match((await say(person)).notice, /441-7499/);
      assert.equal((await say(person)).notice, REPEAT_NOTICE);
    }
    assert.equal(limits.status().answered, 4);
    assert.equal(limits.status().ceiling, 4);
    clock.now += 24 * HOUR;
    assert.equal((await say('5')).allow, true);
  });

  test('messages sent at the same moment cannot slip past', async () => {
    const { say } = await limiter();
    const results = await Promise.all(Array.from({ length: 20 }, () => say('1')));
    assert.equal(results.filter((r) => r.allow).length, 3);
    assert.equal(results.filter((r) => /441-7499/.test(r.notice) && r.notice !== REPEAT_NOTICE).length, 1);
    assert.equal(results.filter((r) => r.notice === REPEAT_NOTICE).length, 16);
  });

  test('a message that is too long is not answered by the AI, is told why once, and still counts', async () => {
    const { say, limits } = await limiter();
    const long = 'x'.repeat(21);
    assert.equal((await say('1', 'x'.repeat(20))).allow, true);
    const told = await say('1', long);
    assert.equal(told.allow, false);
    assert.match(told.notice, /20 characters[\s\S]*441-7499/);
    assert.equal((await say('1', long)).notice, REPEAT_NOTICE, 'one paste split into parts gets the full notice once');
    assert.equal(limits.status().answered, 1);
    assert.match((await say('1')).notice, /cannot answer more/);
  });

  test('a shorter message earns a new notice for the next long one', async () => {
    const { say } = await limiter({ perPersonPerHour: 10 });
    const long = 'x'.repeat(21);
    assert.ok((await say('1', long)).notice);
    assert.equal((await say('1')).allow, true);
    assert.ok((await say('1', long)).notice);
  });

  test('counts and the one notice survive a restart', async () => {
    const one = await limiter({ everyonePerDay: 4 });
    for (let i = 0; i < 3; i += 1) await one.say('1');
    await one.say('1');
    const two = await limiter({ everyonePerDay: 4 }, { dir: one.dir });
    assert.deepEqual(await two.say('1'), { allow: false, notice: REPEAT_NOTICE });
    assert.equal((await two.say('2')).allow, true);
    assert.equal((await two.say('3')).allow, false);
  });

  test('the file is private and holds no phone number or chat ID', async () => {
    const { say, dir } = await limiter();
    await say('sample-person');
    const path = join(dir, '.phoenix-intake/limits.json');
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.doesNotMatch(await readFile(path, 'utf8'), /sample-person/);
  });

  test('a broken file or a full disk never stops customers or lets one through without end', async () => {
    const dir = await newDir();
    await mkdir(join(dir, '.phoenix-intake'));
    await writeFile(join(dir, '.phoenix-intake/limits.json'), '{"half');
    const broken = await limiter({}, { dir });
    for (let i = 0; i < 3; i += 1) assert.equal((await broken.say('1')).allow, true);
    assert.equal((await broken.say('1')).allow, false);

    const blocked = await newDir();
    await writeFile(join(blocked, '.phoenix-intake'), 'a file where the folder should be');
    const { say } = await limiter({}, { dir: blocked });
    for (let i = 0; i < 3; i += 1) assert.equal((await say('1')).allow, true);
    assert.equal((await say('1')).allow, false);
  });
});

describe('who and what is limited', () => {
  const reach = async (settings, { operatorChatIds = ['42'], staffChatId = '99' } = {}) => {
    const { limits } = await limiter(settings);
    limits.isStaff = ({ ids }) => ids.some((id) => [...operatorChatIds, staffChatId].includes(String(id)));
    const asked = [];
    const alerts = [];
    const deps = { limits, staffChatId: () => staffChatId, passToStaff: async (message) => { alerts.push(message); return { ok: true }; } };
    const answer = async (_session, text) => { asked.push(text); return 'answer'; };
    const telegram = createTelegramMessageHandler(answer, { operatorChatIds }, deps);
    const whatsapp = createWhatsAppMessageHandler(answer, { operatorChatIds }, deps);
    const viaTelegram = async (chatId, text, userId = chatId) => {
      const replies = [];
      const last = await telegram({ chatId, userId, messageId: '1', text, reply: async (t) => { replies.push(t); } });
      return last ? [...replies, last] : replies;
    };
    const viaWhatsApp = async (chatId, body, from = chatId.split('@')[0], isGroup = false) => {
      const replies = [];
      await whatsapp({ chatId, from, isGroup, id: '1', body, reply: async (t) => { replies.push(t); } });
      return replies;
    };
    return { asked, alerts, viaTelegram, viaWhatsApp };
  };

  for (const channel of ['viaTelegram', 'viaWhatsApp']) {
    test(`${channel}: one full notice, then the 911 line, all passed to staff, no AI call`, async () => {
      const it = await reach({ perPersonPerHour: 1 });
      const send = it[channel];
      assert.deepEqual(await send('7@c.us', 'hi'), [`answer\n\n${DANGER_LINE}`]);
      const [notice, ...rest] = await send('7@c.us', 'hi');
      assert.match(notice, /441-7499/);
      assert.equal(rest.length, 0);
      assert.deepEqual(await send('7@c.us', 'hi'), [REPEAT_NOTICE]);
      assert.equal(it.asked.length, 1);
      assert.deepEqual(it.alerts.map(({ what }) => what), ['message past the limit', 'message past the limit']);
    });

    test(`${channel}: danger is always answered and always reaches staff, without an AI call past the limit`, async () => {
      for (const settings of [{ perPersonPerHour: 1 }, { everyonePerDay: 1 }]) {
        const it = await reach(settings);
        const send = it[channel];
        await send('7@c.us', 'hi');
        await send('7@c.us', 'hi');
        for (let i = 1; i <= 4; i += 1) {
          const replies = await send('7@c.us', 'smoke from panel');
          assert.equal(replies.length, 1);
          assert.match(replies[0], /Leave the area now and call 911 first/);
          assert.equal(it.alerts.filter(({ what }) => what === 'emergency words').length, i);
        }
        assert.equal(it.asked.length, 1);
      }
      const it = await reach({});
      const replies = await it[channel]('7@c.us', `${'x '.repeat(50)} my house is on fire`);
      assert.equal(replies.length, 1);
      assert.match(replies[0], /call 911 first/);
      assert.equal(it.alerts.length, 1);
      assert.equal(it.asked.length, 0);
    });
  }

  test('operators and the staff chat are never limited and use up nothing', async () => {
    const it = await reach({ perPersonPerHour: 1, everyonePerDay: 1 });
    for (let i = 0; i < 5; i += 1) {
      assert.deepEqual(await it.viaTelegram('42', 'x'.repeat(50)), ['answer']);
      assert.deepEqual(await it.viaTelegram('99', 'hi', '1234'), ['answer'], 'the staff chat');
      assert.deepEqual(await it.viaTelegram('-5', 'hi', '42'), ['answer'], 'an operator in another chat');
    }
    assert.deepEqual(await it.viaTelegram('7', 'hi'), [`answer\n\n${DANGER_LINE}`], 'the ceiling is still free for a customer');
    assert.match((await it.viaTelegram('8', 'hi'))[0], /441-7499/);
    assert.deepEqual(await it.viaTelegram('42', 'hi'), ['answer'], 'also after customers hit the ceiling');
  });

  test('one person has one limit across a group and a private chat', async () => {
    const it = await reach({ perPersonPerHour: 2 });
    await it.viaWhatsApp('111@c.us', 'hi');
    await it.viaWhatsApp('team@g.us', 'hi', '111', true);
    assert.match((await it.viaWhatsApp('team@g.us', 'hi', '111', true))[0], /441-7499/);
    assert.deepEqual(await it.viaWhatsApp('team@g.us', 'hi', '222', true), [`answer\n\n${DANGER_LINE}`]);
  });

  test('danger and unheard voice messages reach staff after the hourly limit on alerts', async () => {
    const taken = [];
    const alerts = { problem: () => null, deliver: async (alert) => { taken.push(alert.record); await alert.onDelivered(); } };
    const passToStaff = createStaffDesk({ ledger: new IntakeLedger({ store: { load: async () => [], append: async () => {} }, alerts }), limit: 1 });
    let id = 0;
    const pass = (more) => passToStaff({ channel: 'Telegram', chatId: '5', messageId: String(id += 1), what: 'photo', ...more });
    assert.equal((await pass()).ok, true);
    // Past the limit it is still saved, and staff get one line of it.
    assert.equal((await pass()).ok, true);
    assert.equal(taken.at(-1).request.summaryOnly, true);
    assert.equal((await pass({ what: 'emergency words', text: 'gas leak' })).ok, true);
    assert.equal((await pass({ text: 'my panel is smoking' })).ok, true);
    assert.equal((await pass({ what: 'voice message' })).ok, true);
    // Danger words at the end of a very long message must still be marked for staff.
    await pass({ what: 'emergency words', text: `${'word '.repeat(600)} there is a downed line` });
    const note = formatStaffNote(taken.at(-1));
    assert.match(note, /POSSIBLE EMERGENCY/);
    assert.match(note, /downed line/);
  });
});

test('a voice message past the limit is not paid for: staff get the recording and the 911 line is sent', async () => {
  const handlers = new Map();
  const sent = [];
  const bot = {
    on: (name, handler) => handlers.set(name, handler),
    sendMessage: async (_chat, text) => { sent.push(text); },
    sendChatAction: async () => {},
    getFile: async () => ({ file_path: 'voice/a.oga', file_size: 10 })
  };
  const claims = [];
  let room = true;
  const passed = [];
  const heard = [];
  const adapter = new TelegramAdapter({ botToken: 'test' }, async (message) => { heard.push(message); return 'answer'; }, {
    bot,
    mediaHandler: async (media) => { passed.push(media.what); return 'call 911 first'; },
    claimVoice: async (message) => { claims.push(message); return room; }
  });
  let transcribed = 0;
  adapter._transcribeAudio = async () => { transcribed += 1; return 'hello'; };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('audio');
  try {
    const voice = { chat: { id: 5 }, from: { id: 5 }, message_id: 1, voice: { file_id: 'v', duration: 2 } };
    await handlers.get('message')(voice);
    assert.equal(heard[0].alreadyCounted, true, 'one voice message counts once');
    room = false;
    await handlers.get('message')({ ...voice, message_id: 2 });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(transcribed, 1);
  assert.deepEqual(claims[0], { chatId: '5', userId: '5' });
  assert.deepEqual(passed, ['voice message']);
  assert.deepEqual(sent, ['answer', 'call 911 first']);
});

test('limits come from config, and a bad value falls back to the safe default instead of no limit', async () => {
  const dir = await newDir();
  const file = join(dir, 'config.json');
  const keys = ['PHOENIX_CONFIG_PATH', 'PHOENIX_CUSTOMER_MESSAGES_PER_HOUR', 'PHOENIX_CUSTOMER_MESSAGES_PER_DAY',
    'PHOENIX_CUSTOMER_MESSAGES_ALL_PER_DAY', 'PHOENIX_CUSTOMER_MESSAGE_MAX_LENGTH', 'PHOENIX_CUSTOMER_LIMIT_EXEMPT_IDS',
    'PHOENIX_CUSTOMER_MESSAGES_BUSY_DAY', 'PHOENIX_CUSTOMER_FIRST_MESSAGES_KEPT'];
  const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const read = async (customerLimits, env = {}) => {
    for (const key of keys) delete process.env[key];
    Object.assign(process.env, { PHOENIX_CONFIG_PATH: file, ...env });
    await writeFile(file, JSON.stringify(customerLimits === undefined ? {} : { customerLimits }));
    return (await loadConfig({ projectRoot: dir })).config.customerLimits;
  };
  const defaults = { perPersonPerHour: 20, perPersonPerDay: 50, everyonePerDay: 300, busyDayPerPerson: 10, firstMessagesKept: 3, maxMessageLength: 2000, exemptIds: [] };
  try {
    assert.deepEqual(await read(undefined), defaults);
    for (const bad of [0, -1, '', 'lots', null]) {
      assert.deepEqual(await read({ perPersonPerHour: bad, perPersonPerDay: bad, everyonePerDay: bad, maxMessageLength: bad }), defaults, String(bad));
    }
    assert.deepEqual(await read(null), defaults);
    assert.equal((await read({ everyonePerDay: 12 })).everyonePerDay, 12);
    assert.equal((await read({ everyonePerDay: 12 }, { PHOENIX_CUSTOMER_MESSAGES_ALL_PER_DAY: '' })).everyonePerDay, 300, 'set but blank gives the default');
    assert.deepEqual(await read({ everyonePerDay: 12 }, {
      PHOENIX_CUSTOMER_MESSAGES_PER_HOUR: '1', PHOENIX_CUSTOMER_MESSAGES_PER_DAY: '2',
      PHOENIX_CUSTOMER_MESSAGES_ALL_PER_DAY: '3', PHOENIX_CUSTOMER_MESSAGE_MAX_LENGTH: '4', PHOENIX_CUSTOMER_LIMIT_EXEMPT_IDS: '5, 6'
    }), { perPersonPerHour: 1, perPersonPerDay: 2, everyonePerDay: 3, busyDayPerPerson: 10, firstMessagesKept: 3, maxMessageLength: 4, exemptIds: ['5', '6'] });
  } finally {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  }
});

describe('through the running gateway', () => {
  let telegram;
  let runtime;
  let model;
  let gateway;
  const start = (workspace) => startGateway({
    runtimeUrl: runtime.url, modelUrl: model.url, workspace,
    env: {
      PHOENIX_TELEGRAM_ENABLED: 'true', PHOENIX_TELEGRAM_API_BASE_URL: telegram.url,
      PHOENIX_TELEGRAM_OPERATOR_CHAT_IDS: '42', PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '99',
      PHOENIX_CUSTOMER_MESSAGES_PER_HOUR: '2', PHOENIX_CUSTOMER_LIMIT_EXEMPT_IDS: '77'
    }
  });
  const repliesTo = (chat) => telegram.state.sent.filter((m) => m.chat_id === String(chat)).map((m) => m.text);
  const appChat = async (id, message) => {
    const response = await fetch(`${gateway.url}/api/miniapp/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': signInitData({ user: { id, first_name: 'T' } }) },
      body: JSON.stringify({ message })
    });
    return { status: response.status, body: await response.json() };
  };
  before(async () => {
    [telegram, runtime, model] = await Promise.all([startStandInTelegram(), startStandInRuntime(), startStandInModel()]);
    gateway = await start();
  });
  after(async () => {
    await gateway?.close();
    await Promise.all([telegram, runtime, model].map((server) => server?.close()));
  });
  beforeEach(() => {
    telegram.state.sent.length = 0;
    model.state.requests.length = 0;
  });

  test('the limit holds, one notice is sent, danger still gets through, and a restart changes nothing', async () => {
    for (let i = 0; i < 6; i += 1) telegram.deliver(701, { text: 'hello' });
    await telegram.waitForSent(3);
    assert.equal(model.state.requests.length, 2);
    await until(() => repliesTo(701).length === 6);

    telegram.state.sent.length = 0;
    telegram.deliver(701, { text: 'there is smoke in my kitchen' });
    await telegram.waitForSent(2);
    assert.equal(repliesTo(701).length, 1);
    assert.match(repliesTo(701)[0], /Leave the area now and call 911 first/);
    assert.ok(repliesTo(99).some((note) => /POSSIBLE EMERGENCY[\s\S]*smoke in my kitchen/.test(note)));
    assert.equal(model.state.requests.length, 2);

    await gateway.close();
    gateway = await start(gateway.workspace);
    telegram.state.sent.length = 0;
    telegram.deliver(701, { text: 'hello again' });
    telegram.deliver(702, { text: 'hello' });
    await until(() => repliesTo(701).length > 0 && repliesTo(702).length > 0);
    assert.deepEqual(repliesTo(701), [REPEAT_NOTICE], 'still past the limit');
    assert.match(repliesTo(702)[0], /EV chargers/);
  });

  test('staff are not limited', async () => {
    for (let i = 0; i < 4; i += 1) for (const id of [42, 77]) telegram.deliver(id, { text: 'status' });
    await telegram.waitForSent(8);
    assert.equal(model.state.requests.length, 8);
  });

  test('the app chat shares the same limit and says so each time', async () => {
    telegram.deliver(703, { text: 'one' });
    await telegram.waitForSent(1);
    assert.match((await appChat(703, 'two')).body.data.response, /EV chargers/);
    for (let i = 0; i < 2; i += 1) {
      const over = await appChat(703, 'three');
      assert.equal(over.status, 200);
      assert.match(over.body.data.response, /441-7499/);
    }
    assert.match((await appChat(703, 'I smell gas')).body.data.response, /call 911 first/);
    assert.equal(model.state.requests.length, 2);
  });

  test('a danger message too long for the app chat still gets the warning and reaches staff', async () => {
    const { status, body } = await appChat(704, `${'word '.repeat(300)} the panel is on fire`);
    assert.equal(status, 200);
    assert.match(body.data.response, /call 911 first/);
    await telegram.waitForSent(1);
    assert.match(repliesTo(99)[0], /POSSIBLE EMERGENCY/);
    assert.equal(model.state.requests.length, 0);
  });

  test('the count shows in the operator status', async () => {
    const response = await fetch(`${gateway.url}/api/channels/status`, { headers: { 'X-Phoenix-Token': TEST_GATEWAY_TOKEN } });
    const { customerLimits } = await response.json();
    assert.equal(customerLimits.ceiling, 300);
    assert.ok(customerLimits.answered >= 4);
  });

  test('danger gets through the app chat even when the web address has sent too many requests', async () => {
    let busy;
    for (let i = 0; i < 125; i += 1) busy = await appChat(705, 'hello');
    assert.equal(busy.status, 429);
    telegram.state.sent.length = 0;
    const { status, body } = await appChat(705, 'there is a downed line in my yard');
    assert.equal(status, 200);
    assert.match(body.data.response, /call 911 first/);
    // An ordinary note from an earlier message may still be on its way, so look for this one.
    await until(() => repliesTo(99).some((note) => /POSSIBLE EMERGENCY[\s\S]*downed line/.test(note)));
  });
});

test('the words staff care about are all danger words', () => {
  for (const text of ['fire', 'smoke', 'shock', 'gas smell', 'downed line']) assert.equal(looksLikeEmergency(text), true, text);
});
