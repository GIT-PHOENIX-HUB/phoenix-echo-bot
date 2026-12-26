import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';

import { alertRules, DANGER_WORDS, PAST_LIMIT, POSSIBLE_DANGER } from '../src/alert-rules.js';
import { TelegramAdapter } from '../src/adapters/telegram-adapter.js';
import { createTelegramMessageHandler, createWhatsAppMessageHandler } from '../src/channel-handlers.js';
import { WhatsAppChannel } from '../src/channels/whatsapp.js';
import { CustomerLimits } from '../src/customer-limits.js';
import { createStaffDesk, createStaffSender } from '../src/customer-messages.js';
import { DANGER_LINE, dangerLevel, dangerLevelOfAll, IF_NOW, SAFETY_FIRST } from '../src/emergency.js';
import { IntakeLedger } from '../src/intake-ledger.js';
import { takeTelegramMiniAppFallback } from '../src/miniapp-fallback.js';
import { formatStaffNote, formatStaffNotes } from '../src/miniapp-notify.js';
import { StaffAlerts } from '../src/staff-alerts.js';
import { signInitData, startGateway, startStandInModel, startStandInRuntime, startStandInTelegram } from './helpers/stand-ins.js';

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, what, limitMs = 5000) {
  const deadline = Date.now() + limitMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await pause(10);
  }
}
const inBothLanguages = (text) => {
  assert.match(text, /call 911/i);
  assert.match(text, /llame (?:primero )?al 911/i);
};

describe('two levels of danger', () => {
  const telegram = (handleMessage = async () => 'the answer') => {
    const staff = [];
    const replies = [];
    const handler = createTelegramMessageHandler(handleMessage, {}, { passToStaff: async (message) => { staff.push(message); return { ok: true }; } });
    const send = async (text) => {
      const answer = await handler({ chatId: '5', userId: '5', messageId: String(staff.length + replies.length), text, reply: async (said) => { replies.push(said); } });
      return answer;
    };
    return { staff, replies, send };
  };

  test('certain danger: the full 911 message first and an urgent alert', async () => {
    const { staff, replies, send } = telegram();
    assert.equal(await send('there is smoke coming from the panel you installed last year'), 'the answer');
    assert.deepEqual(replies, [SAFETY_FIRST]);
    assert.equal(staff[0].what, DANGER_WORDS);
    assert.equal(alertRules({ what: staff[0].what, text: staff[0].text }).danger, true);
  });

  test('possible danger: the 911 line first, the assistant still answers, and staff get a copy marked "please look"', async () => {
    const { staff, replies, send } = telegram();
    assert.equal(await send('basement is flooding'), 'the answer');
    assert.deepEqual(replies, [IF_NOW]);
    inBothLanguages(IF_NOW);
    assert.equal(staff[0].what, POSSIBLE_DANGER);
    const rules = alertRules({ what: staff[0].what, text: staff[0].text, channel: 'Telegram', chatId: '5' });
    assert.equal(rules.danger, false, 'an ordinary alert: it never holds up certain danger');
    const note = formatStaffNote({ reference: 'PE-1', request: { channel: 'Telegram', chatId: '5', what: staff[0].what, text: staff[0].text } });
    assert.match(note, /PLEASE LOOK/);
    assert.doesNotMatch(note, /EMERGENCY/);
  });

  test('an ordinary message gets neither', async () => {
    const { staff, replies, send } = telegram();
    assert.equal(await send('I live on Smoky Hill Rd and need two outlets added'), `the answer\n\n${DANGER_LINE}`);
    assert.deepEqual(replies, []);
    assert.deepEqual(staff, []);
  });

  test('WhatsApp gets the same two levels', async () => {
    const staff = [];
    const handler = createWhatsAppMessageHandler(async () => 'the answer', {}, { passToStaff: async (message) => { staff.push(message.what); return { ok: true }; } });
    for (const [body, first, what] of [['the gas line is leaking', SAFETY_FIRST, DANGER_WORDS], ['is it dangerous if my outlet is a bit loose', IF_NOW, POSSIBLE_DANGER]]) {
      const replies = [];
      await handler({ id: body, chatId: '1@c.us', from: '1', body, reply: async (said) => { replies.push(said); } });
      assert.deepEqual(replies, [first, 'the answer']);
      assert.equal(staff.at(-1), what);
    }
  });

  test('danger anywhere in a long message is found, and reading it stays quick', () => {
    const filler = 'we talked about the remodel and the cabinets and the paint. '.repeat(300);
    assert.equal(dangerLevel(`my panel is on fire. ${filler}`), 'certain', 'in the first part');
    assert.equal(dangerLevel(`${filler} my panel is on fire`), 'certain', 'at the end');
    assert.equal(dangerLevel(`${filler} my panel is on fire ${filler}`), 'none', 'the rules alone read the start and the end');
    assert.equal(dangerLevelOfAll(`${filler} my panel is on fire ${filler}`), 'certain', 'a signed-in message is read in parts');
    const start = performance.now();
    for (let i = 0; i < 20; i += 1) dangerLevel(`${'x'.repeat(i)} ${'outlet word '.repeat(90_000)}`);
    assert.ok(performance.now() - start < 1500, `${performance.now() - start} ms for 20 messages of about 1 MB`);
  });
});

describe('staff copies past the hourly number', () => {
  test('a message past it is saved in full, and staff get one line of it', async () => {
    const saved = [];
    const sent = [];
    const alerts = { problem: () => null, deliver: async (alert) => { sent.push(alert); await alert.onDelivered(); } };
    const ledger = new IntakeLedger({ store: { load: async () => [], append: async (entry) => { saved.push(entry); } }, alerts });
    const passToStaff = createStaffDesk({ ledger, limit: 2 });
    const long = `the thing by the meter is doing that again ${'and more words '.repeat(40)}`;
    const results = [];
    for (const messageId of ['1', '2', '3']) results.push(await passToStaff({ channel: 'Telegram', chatId: '5', messageId, what: PAST_LIMIT, text: long, name: 'Sample' }));
    assert.deepEqual(results.map(({ ok }) => ok), [true, true, true]);
    const requests = saved.filter(({ event }) => event === 'request');
    assert.equal(requests.length, 3, 'all three are on disk');
    assert.equal(requests[2].request.text, long.trim(), 'in full');
    assert.equal(sent[2].group, 'saved, a line each');
    const note = formatStaffNotes([sent[2].record]);
    assert.match(note, /saved in full/);
    assert.ok(note.includes(results[2].reference));
    assert.ok(note.length < 400, 'short');
    assert.ok(!note.includes(long.trim()));
  });

  test('certain danger past it still goes in full and at once', async () => {
    const sent = [];
    const alerts = { problem: () => null, deliver: async (alert) => { sent.push(alert); await alert.onDelivered(); } };
    const passToStaff = createStaffDesk({ ledger: new IntakeLedger({ store: { load: async () => [], append: async () => {} }, alerts }), limit: 1 });
    await passToStaff({ channel: 'Telegram', chatId: '5', messageId: '1', what: PAST_LIMIT, text: 'hello' });
    await passToStaff({ channel: 'Telegram', chatId: '5', messageId: '2', what: PAST_LIMIT, text: 'the gas line is leaking' });
    assert.equal(sent[1].danger, true);
    assert.equal(sent[1].record.request.summaryOnly, undefined);
  });
});

describe('a request sent through the Telegram keyboard', () => {
  const send = async (notes) => {
    const handlers = new Map();
    const sent = [];
    const ledger = new IntakeLedger({ store: { load: async () => [], append: async () => {} }, alerts: { problem: () => null, deliver: async (alert) => { await alert.onDelivered(); return true; } } });
    new TelegramAdapter({ botToken: 'test' }, async () => 'answer', {
      bot: { on: (name, handler) => handlers.set(name, handler), sendMessage: async (_chat, text) => { sent.push(text); } },
      webAppDataHandler: (message) => takeTelegramMiniAppFallback(ledger, message)
    });
    const data = JSON.stringify({ type: 'service_request', category: 'panels', urgency: 'flexible', name: 'Test Customer', phone: '(720) 555-0123', address: '100 Example St, Denver', notes });
    await handlers.get('message')({ chat: { id: 5 }, from: { id: 5 }, message_id: 1, web_app_data: { data } });
    return sent.join('\n');
  };

  test('possible danger gets the 911 line, certain danger the full message, anything else neither', async () => {
    const possible = await send('basement is flooding');
    assert.ok(possible.startsWith(IF_NOW), possible);
    const certain = await send('the gas line is leaking');
    assert.ok(certain.startsWith(SAFETY_FIRST), certain);
    const ordinary = await send('need two outlets added');
    assert.doesNotMatch(ordinary, /911/);
  });
});

describe('files in a gathered staff note', () => {
  const photo = (id) => ({ record: { reference: `PE-${id}`, request: { channel: 'Telegram', chatId: '5', messageId: String(id), what: 'photo', fileId: `f${id}`, summaryOnly: true } } });

  test('every file in the note is copied to staff, not only the first, and a retry repeats nothing', async () => {
    const notes = [];
    const copied = [];
    let failOn = '2';
    const send = createStaffSender({
      staffChatId: () => '99',
      sendMessage: async (_chat, text) => { notes.push(text); },
      forwardMessage: async (_to, _from, messageId) => {
        if (messageId === failOn) { failOn = null; throw new Error('network'); }
        copied.push(messageId);
      }
    });
    const batch = [photo(1), photo(2), photo(3)];
    await assert.rejects(send(batch[0], batch.slice(1)), /network/);
    await send(batch[0], batch.slice(1));
    assert.equal(notes.length, 1, 'one note');
    assert.deepEqual(copied, ['1', '2', '3']);
  });

  test('a file Telegram refuses for good is reported, and the rest still go', async () => {
    const notes = [];
    const copied = [];
    const send = createStaffSender({
      staffChatId: () => '99',
      sendMessage: async (_chat, text) => { notes.push(text); },
      forwardMessage: async (_to, _from, messageId) => {
        if (messageId === '1') throw Object.assign(new Error('gone'), { response: { statusCode: 400 } });
        copied.push(messageId);
      }
    });
    await send(photo(1), [photo(2)]);
    assert.match(notes[1], /PE-1[\s\S]*could not be copied/);
    assert.deepEqual(copied, ['2']);
  });

  test('a gathered note counts every Telegram message it takes against the limit', async () => {
    const alerts = new StaffAlerts({ send: async () => {}, perMinute: () => 100 });
    const entries = [1, 2, 3].map((id) => ({ alert: { id, cost: 2, group: 'g' }, attempts: 0, sending: false, finish() {} }));
    await alerts.attempt(entries, Date.now());
    assert.equal(alerts.sentAt.length, 4, 'one note and three files');
  });
});

describe('edited Telegram messages', () => {
  const adapter = () => {
    const handlers = new Map();
    const sent = [];
    const seen = [];
    new TelegramAdapter({ botToken: 'test' }, async (message) => { seen.push(message); await message.reply(SAFETY_FIRST); return 'answer'; }, {
      bot: { on: (name, handler) => handlers.set(name, handler), sendMessage: async (_chat, text) => { sent.push(text); } }
    });
    return { edit: handlers.get('edited_message'), sent, seen };
  };

  test('one that turns into danger is handled as a new message', async () => {
    const { edit, sent, seen } = adapter();
    await edit({ chat: { id: 5 }, from: { id: 5 }, message_id: 7, edit_date: 100, text: 'panel is on fire' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].messageId, '7-edit-100', 'its own ID, so the staff note is not taken for a repeat');
    assert.deepEqual(sent, [SAFETY_FIRST, 'answer']);
  });

  test('any other edit was answered already and is left alone', async () => {
    const { edit, sent, seen } = adapter();
    await edit({ chat: { id: 5 }, from: { id: 5 }, message_id: 7, edit_date: 100, text: 'can you come thursday instead' });
    assert.deepEqual([seen.length, sent.length], [0, 0]);
  });
});

describe('WhatsApp', () => {
  const channel = async () => new WhatsAppChannel({ sessionDir: await mkdtemp(join(tmpdir(), 'phoenix-wa-test-')) });
  const incoming = (more) => {
    const replies = [];
    return {
      replies,
      message: {
        fromMe: false, from: '17205550123@c.us', body: 'the gas line is leaking', type: 'chat', hasMedia: false, isStatus: false,
        id: { _serialized: 'm1' }, timestamp: 1,
        getContact: async () => ({ number: '17205550123', pushname: 'Sample' }),
        getChat: async () => ({ id: { _serialized: '17205550123@c.us' }, isGroup: false }),
        reply: async (text) => { replies.push(text); },
        ...more
      }
    };
  };

  test('a failed contact or chat lookup does not cost the customer an answer', async () => {
    for (const broken of [{ getContact: async () => { throw new Error('lookup failed'); } }, { getChat: async () => { throw new Error('lookup failed'); } }]) {
      const wa = await channel();
      const staff = [];
      wa.onMessage(createWhatsAppMessageHandler(async () => 'the answer', {}, { passToStaff: async (message) => { staff.push(message); return { ok: true }; } }));
      const { message, replies } = incoming(broken);
      wa.client.emit('message', message);
      await until(() => replies.length === 2, 'both replies');
      assert.deepEqual(replies, [SAFETY_FIRST, 'the answer']);
      assert.equal(staff[0].phone, '17205550123');
      assert.equal(staff[0].chatId, '17205550123@c.us');
    }
  });

  test('if handling fails before anything was said, the customer still gets the 911 line and the number', async () => {
    const wa = await channel();
    wa.onMessage(async () => { throw new Error('broke early'); });
    const { message, replies } = incoming({ body: 'hello' });
    wa.client.emit('message', message);
    await until(() => replies.length === 1, 'the reply');
    inBothLanguages(replies[0]);
    assert.match(replies[0], /441-7499/);
  });
});

describe('the shared daily ceiling', () => {
  const limitsWith = async (settings) => new CustomerLimits({
    workspace: await mkdtemp(join(tmpdir(), 'phoenix-limits-')),
    settings: () => ({ perPersonPerHour: 1000, perPersonPerDay: 50, everyonePerDay: 20, busyDayPerPerson: 3, firstMessagesKept: 2, maxMessageLength: 2000, exemptIds: [], ...settings })
  });
  const ask = async (limits, person) => (await limits.check({ channel: 'telegram', person, text: 'hi' })).allow;

  test('a few busy accounts cannot use it all up: on a busy day each is held to fewer', async () => {
    const limits = await limitsWith();
    let answered = 0;
    for (let i = 0; i < 50; i += 1) if (await ask(limits, 'busy-1')) answered += 1;
    for (let i = 0; i < 50; i += 1) if (await ask(limits, 'busy-2')) answered += 1;
    // The first reaches 70% of the ceiling (14) and stops there. The second gets the busy-day share.
    assert.equal(answered, 14 + 3);
    assert.equal(await ask(limits, 'someone new'), true);
  });

  test('past the ceiling, a first-time customer still gets their first messages, from a reserve with an end', async () => {
    const limits = await limitsWith({ busyDayPerPerson: 50 });
    for (let i = 0; i < 30; i += 1) await ask(limits, 'busy');
    assert.equal(limits.status().answered, 20, 'the ceiling holds for the busy one');
    assert.deepEqual([await ask(limits, 'new'), await ask(limits, 'new'), await ask(limits, 'new')], [true, true, false]);
    // The reserve is a fifth of the ceiling: 4 here.
    assert.deepEqual([await ask(limits, 'new 2'), await ask(limits, 'new 2'), await ask(limits, 'new 3')], [true, true, false]);
    assert.equal(limits.status().answered, 24);
  });
});

describe('when the disk cannot save a request', () => {
  const brokenStore = { load: async () => [], append: async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); } };

  test('it is still offered to the runtime, and staff are told even when the runtime took it', async () => {
    const delivered = [];
    // Alerts report a problem, which used to mean "do not alert for a request the runtime took".
    const alerts = { problem: () => 'Telegram is switched off or did not start', deliver: async (alert) => { delivered.push(alert); return false; } };
    const ledger = new IntakeLedger({ store: brokenStore, alerts });
    let offered = 0;
    const outcome = await ledger.take({ key: 'k', request: { type: 'service_request', name: 'Sample' } }, async () => { offered += 1; return { runtime: 'accepted', receipt: { id: 'r1' } }; });
    assert.equal(offered, 1, 'still offered');
    assert.deepEqual([outcome.accepted, outcome.saved], [true, false]);
    assert.equal(delivered.length, 1, 'queued for staff, and retried until Telegram is back');
    assert.match(formatStaffNote({ ...delivered[0].record }), /could NOT be saved/);
  });
});

describe('through the running gateway', () => {
  let telegram;
  let runtime;
  let model;
  let gateway;
  let nextUser = 7000;
  const staffNotes = () => telegram.state.sent.filter((m) => m.chat_id === '99').map((m) => m.text);
  const ask = (user, message, headers = {}) => fetch(`${gateway.url}/api/miniapp/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': signInitData({ user: { id: user, first_name: 'Test' } }), ...headers },
    body: JSON.stringify({ message, sessionId: 's' })
  });

  before(async () => {
    [telegram, runtime, model] = await Promise.all([startStandInTelegram(), startStandInRuntime(), startStandInModel()]);
    gateway = await startGateway({
      runtimeUrl: runtime.url, modelUrl: model.url,
      env: { PHOENIX_TELEGRAM_ENABLED: 'true', PHOENIX_TELEGRAM_API_BASE_URL: telegram.url, PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '99', PHOENIX_MINIAPP_CHAT_PER_MINUTE: '2' }
    });
  });
  after(async () => {
    await gateway?.close();
    await Promise.all([telegram, runtime, model].map((server) => server?.close()));
  });
  beforeEach(() => {
    telegram.state.sent.length = 0;
    model.state.mode = 'ok';
  });

  test('past the per-minute limit: the 911 line, the office number, and a copy for staff', async () => {
    const user = nextUser += 1;
    for (let i = 0; i < 2; i += 1) assert.equal((await ask(user, 'do you install ev chargers')).status, 200);
    const refused = await ask(user, 'the thingamajig by the stairs is acting up real bad');
    assert.equal(refused.status, 429);
    const { error } = await refused.json();
    inBothLanguages(error);
    assert.match(error, /441-7499/);
    await until(() => staffNotes().some((note) => note.includes('thingamajig')), 'the staff copy');
  });

  test('people who share an internet address do not block each other', async () => {
    const [first, second] = [nextUser += 1, nextUser += 1];
    for (let i = 0; i < 3; i += 1) await ask(first, 'hello');
    assert.equal((await ask(second, 'hello')).status, 200);
  });

  test('past it, certain danger gets the full message and possible danger the 911 line, and staff get both', async () => {
    const user = nextUser += 1;
    for (let i = 0; i < 3; i += 1) await ask(user, 'hello');
    const certain = await (await ask(user, 'the gas line is leaking')).json();
    assert.equal(certain.data.response, SAFETY_FIRST);
    const possible = await (await ask(user, 'basement is flooding')).json();
    assert.ok(possible.data.response.startsWith(IF_NOW));
    assert.match(possible.data.response, /441-7499/);
    await until(() => staffNotes().some((note) => /POSSIBLE EMERGENCY/.test(note) && note.includes('gas line')), 'the urgent alert');
    await until(() => staffNotes().some((note) => /PLEASE LOOK/.test(note) && note.includes('flooding')), 'the please-look copy');
  });

  test('possible danger in the app chat: the 911 line comes before the answer', async () => {
    const answer = await (await ask(nextUser += 1, 'is it dangerous if the outlet is loose')).json();
    assert.ok(answer.data.response.startsWith(IF_NOW));
    assert.match(answer.data.response, /Stand-in answer/);
    assert.equal(answer.data.danger, 'possible');
  });

  test('possible danger with the assistant down still gets the 911 line and the number', async () => {
    model.state.mode = 'down';
    const answer = await (await ask(nextUser += 1, 'is it dangerous if the outlet is loose')).json();
    assert.ok(answer.data.response.startsWith(IF_NOW));
    assert.match(answer.data.response, /441-7499/);
  });

  test('a message edited in Telegram to say danger gets the 911 message and an alert', async () => {
    const chat = nextUser += 1;
    telegram.state.updates.push({
      update_id: telegram.state.nextUpdate++,
      edited_message: { message_id: 5, date: 0, edit_date: 50, chat: { id: chat, type: 'private' }, from: { id: chat, first_name: 'Test' }, text: 'panel is on fire' }
    });
    await until(() => telegram.state.sent.some((m) => m.chat_id === String(chat) && m.text === SAFETY_FIRST), 'the 911 message');
    await until(() => staffNotes().some((note) => note.includes('panel is on fire')), 'the staff alert');
  });

  test('huge bodies from people who are not signed in do not tie the bot up', async () => {
    const body = JSON.stringify({ message: `${'outlet word '.repeat(70_000)} fire` });
    const started = Date.now();
    const answers = await Promise.all(Array.from({ length: 10 }, () => fetch(`${gateway.url}/api/miniapp/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })));
    const health = await fetch(`${gateway.url}/health`);
    const took = Date.now() - started;
    assert.ok(answers.every((answer) => answer.status === 401));
    assert.equal(health.status, 200);
    assert.ok(took < 1500, `${took} ms`);
  });

  test('a signed-in danger at the start of a very long message is still certain', async () => {
    const answer = await (await ask(nextUser += 1, `my panel is on fire ${'and more words '.repeat(5000)}`)).json();
    assert.ok(answer.data.response.startsWith(SAFETY_FIRST));
  });

  test('danger words from someone who is not signed in do not get round the address limit', async () => {
    const statuses = [];
    for (let i = 0; i < 125; i += 1) {
      const answer = await fetch(`${gateway.url}/api/miniapp/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'my panel is on fire' }) });
      statuses.push(answer.status);
      if (answer.status === 429) break;
    }
    assert.equal(statuses.at(-1), 429, 'limited like any other request');
    assert.ok(statuses.slice(0, -1).every((status) => status === 401));
    // A signed-in person in danger still gets through from the same address.
    const signedIn = await (await ask(nextUser += 1, 'my panel is on fire')).json();
    assert.ok(signedIn.data.response.startsWith(SAFETY_FIRST));
  });

  test('the address limit answers an app request with the 911 line too', async () => {
    let last;
    for (let i = 0; i < 125; i += 1) {
      last = await fetch(`${gateway.url}/api/miniapp/health`);
      if (last.status === 429) break;
    }
    assert.equal(last.status, 429);
    const { error } = await last.json();
    assert.ok(error.includes(DANGER_LINE));
    assert.match(error, /441-7499/);
  });
});
