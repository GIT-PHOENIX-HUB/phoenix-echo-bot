/**
 * Four ways a customer's words could be lost: the AI is down, WhatsApp brings something
 * unknown, and a "please look" that turns into an ordinary line in a gathered note.
 * (The fourth is in the mini app.) Nothing here reaches a real service or person.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, mock, test } from 'node:test';

import { TelegramAdapter } from '../src/adapters/telegram-adapter.js';
import { alertRules, NOT_ANSWERED, PAST_LIMIT, POSSIBLE_DANGER } from '../src/alert-rules.js';
import { createTelegramMessageHandler, createWhatsAppMessageHandler } from '../src/channel-handlers.js';
import { evaluateWhatsAppInbound } from '../src/channels/whatsapp-policy.js';
import { WhatsAppChannel } from '../src/channels/whatsapp.js';
import { askAssistant } from '../src/customer-answer.js';
import { createMediaHandler, createStaffDesk, createStaffSender } from '../src/customer-messages.js';
import { DANGER_LINE, IF_NOW } from '../src/emergency.js';
import { IntakeLedger } from '../src/intake-ledger.js';
import { formatStaffNotes } from '../src/miniapp-notify.js';
import { registerMiniAppRoutes } from '../src/miniapp-routes.js';
import { StaffAlerts } from '../src/staff-alerts.js';
import { startGateway, startStandInModel, startStandInRuntime, startStandInTelegram } from './helpers/stand-ins.js';

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, what, limitMs = 5000) {
  const deadline = Date.now() + limitMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await pause(10);
  }
}
const HOUR = 60 * 60 * 1000;
const down = async () => { throw new Error('secret model detail'); };

/** The real desk, record, queue and sender, with a stand-in staff chat and a short "minute". */
function staffSide({ minuteMs = 60_000, limit, retryMs = [20] } = {}) {
  const it = { notes: [], copied: [], saved: [], reachable: true, clock: Date.now() };
  const send = createStaffSender({
    staffChatId: () => '99',
    sendMessage: async (_chat, text) => { if (!it.reachable) throw new Error('chat not found'); it.notes.push(text); },
    forwardMessage: async (_to, _from, id) => { it.copied.push(id); }
  });
  it.alerts = new StaffAlerts({ send, minuteMs, retryMs, perMinute: () => 10_000, waitMs: 50 });
  const store = { load: async () => [], append: async (entry) => { it.saved.push(entry); } };
  it.passToStaff = createStaffDesk({ ledger: new IntakeLedger({ store, alerts: it.alerts }), limit, staffChatId: () => '99', now: () => it.clock });
  it.requests = () => it.saved.filter(({ event }) => event === 'request').map(({ request }) => request);
  it.unanswered = (n, more) => it.passToStaff({ channel: 'Telegram', chatId: `c${n}`, messageId: `m${n}`, what: NOT_ANSWERED, name: `Sample ${n}`, text: `words of customer ${n}.`, ...more });
  it.full = () => it.notes.filter((note) => !note.includes('saved in full'));
  it.lines = () => it.notes.filter((note) => note.includes('saved in full')).join('\n').split('\n').filter((line) => line.startsWith('•'));
  return it;
}

describe('the AI gives no answer: who is told', () => {
  const ask = async (handle, { danger = 'none', isStaff = false, audience = 'customer', waitMs } = {}) => {
    const alerts = [];
    const asked = askAssistant(handle, {
      session: 's', text: 't', context: { audience }, danger, isStaff, waitMs, alertStaff: (what) => { alerts.push(what); }
    }).catch((error) => error);
    const said = await Promise.race([asked, pause(500).then(() => new Error('still waiting'))]);
    return { said, alerts };
  };

  test('it fails, or its answer is empty: staff get the message', async () => {
    for (const handle of [down, async () => '', async () => undefined]) {
      const { said, alerts } = await ask(handle);
      assert.ok(said instanceof Error);
      assert.deepEqual(alerts, [NOT_ANSWERED]);
    }
  });

  test('it said nothing and a fixed text stands in for the answer: staff get the message', async () => {
    const { said, alerts } = await ask(async (_s, _t, { onOwnWords }) => { onOwnWords(' '); return 'Please call us.'; });
    assert.equal(said, `Please call us.\n\n${DANGER_LINE}`);
    assert.deepEqual(alerts, [NOT_ANSWERED]);
  });

  test('it never comes back: given up in time, and danger in a late answer still reaches staff', async () => {
    let late;
    const { said, alerts } = await ask((_s, _t, { onOwnWords }) => { late = onOwnWords; return new Promise(() => {}); }, { waitMs: 20 });
    assert.match(said.message, /too long/);
    assert.deepEqual(alerts, [NOT_ANSWERED]);
    late('Yes, we do that.');
    assert.deepEqual(alerts, [NOT_ANSWERED], 'a calm late answer adds nothing');
    late(DANGER_LINE);
    assert.deepEqual(alerts, [NOT_ANSWERED, POSSIBLE_DANGER]);
  });

  test('one copy only when staff already have it, and none for an operator or a real answer', async () => {
    assert.deepEqual((await ask(down, { danger: 'certain' })).alerts, []);
    assert.deepEqual((await ask(down, { danger: 'possible' })).alerts, []);
    assert.deepEqual((await ask(down, { audience: 'operator' })).alerts, []);
    assert.deepEqual((await ask(down, { isStaff: true })).alerts, []);
    assert.deepEqual((await ask(async () => 'Yes.')).alerts, []);
    const raised = await ask(async (_s, _t, { onOwnWords }) => { onOwnWords(DANGER_LINE); throw new Error('disk full'); });
    assert.deepEqual(raised.alerts, [POSSIBLE_DANGER]);
  });
});

describe('an outage', () => {
  test('200 customers at once: the first in full, the rest a line each, and nobody missing', async () => {
    const it = staffSide({ minuteMs: 40 });
    await Promise.all(Array.from({ length: 200 }, (_, n) => it.unanswered(n)));
    await until(() => it.full().length + it.lines().length >= 200, 'every customer');
    assert.equal(it.full().length, 5);
    assert.equal(it.lines().length, 195);
    assert.ok(it.notes.length <= 5 + 20, `${it.notes.length} notes`);
    for (let n = 0; n < 200; n += 1) assert.equal(it.notes.join('\n').split(`words of customer ${n}.`).length, 2, `customer ${n} once`);
    assert.equal(it.requests().length, 200);
    assert.ok(it.notes.every((note) => note.length <= 4096));
    assert.match(it.notes.find((note) => note.includes('saved in full')), /assistant (is|did) not answer/i);
    assert.doesNotMatch(it.notes.join('\n'), /hourly number/, 'no single chat wrote too much');
  });

  test('gathered messages go out once a minute, not one by one', async () => {
    const it = staffSide();
    for (let n = 0; n < 60; n += 1) await it.unanswered(n);
    assert.equal(it.notes.length, 6, 'five in full and one gathered note in the first minute');
    assert.equal(it.requests().length, 60);
  });

  test('a long message in a gathered note is saved in full', async () => {
    const it = staffSide();
    const text = `${'more words '.repeat(100)}the end`;
    for (let n = 0; n < 6; n += 1) await it.unanswered(n, { text });
    assert.equal(it.requests()[5].summaryOnly, true);
    assert.equal(it.requests()[5].text, text);
  });

  test('it ends, and one an hour later starts with full copies again', async () => {
    const it = staffSide();
    for (let n = 0; n < 8; n += 1) await it.unanswered(n);
    assert.deepEqual(it.requests().map(({ summaryOnly }) => Boolean(summaryOnly)), [false, false, false, false, false, true, true, true]);
    it.clock += HOUR + 1;
    await it.unanswered(9);
    assert.equal(it.requests().at(-1).summaryOnly, undefined);
  });

  test('it takes nothing from the notes one chat may raise, and other messages still go in full', async () => {
    const it = staffSide({ limit: 2 });
    for (let n = 0; n < 5; n += 1) await it.unanswered(n);
    for (let n = 5; n < 9; n += 1) await it.unanswered(n, { chatId: 'one' });
    for (const messageId of ['p1', 'p2']) await it.passToStaff({ channel: 'Telegram', chatId: 'one', messageId, what: 'photo' });
    assert.deepEqual(it.requests().slice(-2).map(({ summaryOnly }) => summaryOnly), [undefined, undefined]);
  });

  test('the same message brought again is one copy, and does not use up a place', async () => {
    const it = staffSide();
    for (let time = 0; time < 7; time += 1) assert.equal((await it.unanswered(1)).ok, true);
    assert.equal(it.notes.length, 1);
    for (let n = 2; n < 7; n += 1) await it.unanswered(n);
    // The sixth person is the first one gathered. Brought again, it is still that one line.
    assert.equal((await it.unanswered(6)).ok, true);
    assert.equal(it.requests().length, 6);
    assert.deepEqual([it.full().length, it.lines().length], [5, 1]);
  });

  test('the staff chat cannot be reached: nothing is lost, and all of it arrives once when it can be', async () => {
    const it = staffSide({ minuteMs: 40 });
    it.reachable = false;
    const results = await Promise.all(Array.from({ length: 30 }, (_, n) => it.unanswered(n)));
    assert.ok(results.every(({ ok }) => ok === false));
    assert.equal(it.requests().length, 30);
    assert.equal(it.notes.length, 0);
    it.reachable = true;
    await until(() => it.full().length + it.lines().length >= 30, 'every customer');
    await pause(100);
    assert.deepEqual([it.full().length, it.lines().length], [5, 25]);
  });

  test('a restart in the middle: what is still waiting is gathered the same way', () => {
    const waiting = { channel: 'Telegram', chatId: '5', what: NOT_ANSWERED, text: 'hello', summaryOnly: true };
    assert.ok(alertRules(waiting).group);
    assert.notEqual(alertRules(waiting).group, alertRules({ ...waiting, what: PAST_LIMIT }).group, 'each note says why');
    assert.equal(alertRules(waiting).danger, false);
  });

  test('the app chat: a tap on Try Again is the same message, and the same words an hour later are not', async () => {
    const it = staffSide();
    let chat;
    const app = { get() {}, options() {}, post(path, ...rest) { if (path === '/api/miniapp/chat') chat = rest.at(-1); } };
    registerMiniAppRoutes(app, { handleMessage: down, passToStaff: it.passToStaff, now: () => it.clock });
    let next = 0;
    const send = async (message) => {
      const res = { setHeader() {}, status() { return res; }, json(body) { res.body = body; return res; } };
      await chat({ requestId: `r${next += 1}`, body: { message }, telegramUser: { id: '5', name: 'Sample' }, get: () => '' }, res);
      return res.body.error;
    };
    it.clock = HOUR * 1000;
    for (const text of ['it is doing it again', 'it is doing it again', 'another question']) {
      const error = await send(text);
      assert.ok(error.includes(DANGER_LINE));
      assert.match(error, /441-7499/);
      assert.doesNotMatch(error, /alerted|staff|secret/i);
    }
    await until(() => it.notes.length === 2, 'two copies');
    it.clock += HOUR;
    await send('it is doing it again');
    await until(() => it.notes.length === 3, 'a new one');
  });

  test('a voice message turned into text: one copy with the recording, and no recordings past the first ones', async () => {
    const it = staffSide();
    const handlers = new Map();
    const replies = [];
    const adapter = new TelegramAdapter({ botToken: 'test' }, createTelegramMessageHandler(down, {}, { passToStaff: it.passToStaff }), {
      bot: { on: (name, on) => handlers.set(name, on), sendMessage: async (_chat, text) => { replies.push(text); }, sendChatAction: async () => {}, getFile: async () => ({ file_path: 'v.oga' }) },
      mediaHandler: createMediaHandler({ passToStaff: it.passToStaff, isOperator: () => false })
    });
    adapter._transcribeAudio = async () => 'the thing by the meter again';
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('sound');
    try {
      for (let n = 1; n <= 7; n += 1) await handlers.get('message')({ chat: { id: n }, from: { id: n, first_name: 'Sample' }, message_id: n, voice: { file_id: `f${n}`, duration: 2 } });
    } finally {
      globalThis.fetch = realFetch;
    }
    await until(() => it.requests().length === 7, 'every message');
    await pause(50);
    assert.equal(it.requests().length, 7, 'one copy each');
    assert.deepEqual(it.copied, ['1', '2', '3', '4', '5']);
    assert.equal(it.requests()[6].fileId, 'f7', 'the recording can still be found');
    assert.match(it.notes[0], /the thing by the meter again/);
    for (const reply of replies) assert.ok(reply.includes(DANGER_LINE) && reply.includes('441-7499') && !/alerted/.test(reply), reply);
    assert.equal(replies.length, 7);
  });
});

describe('WhatsApp: something arrived that could not be read', () => {
  const UNREADABLE_TYPES = ['poll_creation', 'order', 'product', 'groups_v4_invite', 'payment', 'call_log', 'unknown', 'oversized', 'something_new', 'chat', undefined];
  const SILENT_TYPES = [
    'reaction', 'reaction_enc', 'revoked', 'protocol', 'debug', 'album', 'gp2', 'group_notification', 'notification',
    'notification_template', 'broadcast_notification', 'newsletter_notification', 'e2e_notification', 'ciphertext', 'poll_update', 'pinned_message', 'keep_in_chat'
  ];
  /** The real channel class, handler, media handler and desk. */
  async function open({ config = {}, ...options } = {}) {
    const it = staffSide(options);
    const replies = [];
    const wa = new WhatsAppChannel({ sessionDir: await mkdtemp(join(tmpdir(), 'phoenix-wa-test-')), ...config });
    const mediaHandler = createMediaHandler({ passToStaff: it.passToStaff, isOperator: () => false });
    let settled = Promise.resolve();
    const handler = createWhatsAppMessageHandler(async () => 'Yes.', {}, { passToStaff: it.passToStaff, mediaHandler });
    wa.onMessage((message) => { settled = handler(message); return settled; });
    let next = 0;
    const send = async (more = {}) => {
      const chatId = more.chatId || '17205550123@c.us';
      wa.client.emit('message', {
        fromMe: false, from: chatId, body: '', type: 'unknown', hasMedia: false, id: { _serialized: `m${next += 1}` }, timestamp: 1,
        getContact: async () => ({ number: '17205550123', pushname: 'Sample' }),
        getChat: async () => ({ id: { _serialized: chatId }, isGroup: chatId.endsWith('@g.us') }),
        reply: async (text) => { replies.push(text); }, ...more
      });
      await pause(5);
      await settled;
    };
    return { ...it, notes: it.notes, replies, send, it };
  }

  test('every unknown kind, and one with no kind at all: the 911 line, the office number and a staff copy', async () => {
    for (const type of UNREADABLE_TYPES) {
      const { send, replies, notes } = await open();
      await send({ type });
      assert.equal(replies.length, 1, String(type));
      assert.ok(replies[0].includes(DANGER_LINE));
      assert.match(replies[0], /We saved your message and alerted our staff[\s\S]*441-7499/);
      assert.equal(notes.length, 1, String(type));
      assert.match(notes[0], /could not be read/);
      assert.match(notes[0], /17205550123/);
      if (type) assert.ok(notes[0].includes(type), 'staff see what WhatsApp calls it');
    }
  });

  test('blank text counts as nothing to read', async () => {
    const { send, replies } = await open();
    await send({ type: 'chat', body: ' \n ' });
    assert.equal(replies.length, 1);
  });

  test('staff cannot be reached: the customer is not told that they were alerted', async () => {
    const { send, replies, it } = await open();
    it.reachable = false;
    await send();
    assert.ok(replies[0].includes(DANGER_LINE));
    assert.match(replies[0], /could not get your message to our staff yet\. Please call us at .*441-7499/);
    assert.doesNotMatch(replies[0], /alerted/);
    assert.equal(it.requests().length, 1, 'saved all the same');
  });

  test('without a staff desk it is still answered, in plain words', async () => {
    const replies = [];
    await createWhatsAppMessageHandler(async () => 'x')({ id: '1', chatId: '5', from: '5', body: '', ...evaluateWhatsAppInbound({ chatId: '5', type: 'order' }), reply: async (text) => { replies.push(text); } });
    assert.match(replies[0], /could not get your message to our staff/);
  });

  test('the same one brought twice reaches staff once', async () => {
    const { send, notes } = await open();
    for (let i = 0; i < 2; i += 1) await send({ id: { _serialized: 'same' } });
    assert.equal(notes.length, 1);
  });

  test('notices, reactions, deleted messages and joins stay silent, with or without words in them', async () => {
    const { send, replies, notes, requests } = await open({ config: { allowedGroupIds: ['team@g.us'] } });
    for (const type of SILENT_TYPES) {
      for (const body of ['', 'words the app put there']) {
        await send({ type, body });
        await send({ type, body, chatId: 'team@g.us' });
      }
    }
    assert.deepEqual([replies, notes, requests()], [[], [], []]);
  });

  test('our own messages, status posts, channels, broadcasts and other groups stay silent', async () => {
    const { send, replies, requests } = await open();
    await send({ fromMe: true });
    await send({ isStatus: true });
    for (const chatId of ['status@broadcast', '123@broadcast', '123@newsletter', '0@c.us', 'other@g.us']) await send({ chatId });
    assert.deepEqual([replies, requests()], [[], []]);
  });

  test('receipts and votes come as other events, which nothing here listens to', async () => {
    const wa = new WhatsAppChannel({ sessionDir: await mkdtemp(join(tmpdir(), 'phoenix-wa-test-')) });
    for (const event of ['message_ack', 'message_reaction', 'vote_update', 'group_join', 'group_leave', 'group_update']) assert.equal(wa.client.listenerCount(event), 0, event);
  });
});

describe('a gathered note past the hourly number', () => {
  const record = (n, what = PAST_LIMIT, text = `ordinary ${n}`) => ({ reference: `PE-${n}`, request: { channel: 'Telegram', chatId: '5', messageId: String(n), what, text, summaryOnly: true } });

  test('one only the AI flagged keeps PLEASE LOOK and stands in front of the ordinary ones', () => {
    const note = formatStaffNotes([record(1), record(2), record(3, POSSIBLE_DANGER, 'El refri muerde.')]);
    assert.match(note, /^👀 PLEASE LOOK/);
    const at = (part) => note.indexOf(part);
    assert.ok(at('El refri muerde') < at('ordinary 1') && at('ordinary 1') < at('ordinary 2'), note);
    assert.equal(note.split('PLEASE LOOK').length, 2);
    assert.match(note, /3 more messages saved in full/);
    assert.match(formatStaffNotes([record(4, POSSIBLE_DANGER, 'El refri muerde.')]), /^👀 PLEASE LOOK[\s\S]*El refri muerde/);
    assert.doesNotMatch(formatStaffNotes([record(1), record(2)]), /PLEASE LOOK/);
  });

  test('from the hourly limit to the staff chat: it goes out in the next note, ahead of 60 that came first', async (t) => {
    // A real minute on a clock that moves only when the test says so, so a busy computer changes nothing.
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    t.after(() => mock.timers.reset());
    const advance = async (ms) => { mock.timers.tick(ms); for (let n = 0; n < 5; n += 1) await new Promise((done) => { setImmediate(done); }); };
    const it = staffSide({ minuteMs: 60_000, limit: 1 });
    const pass = (n, what, text) => it.passToStaff({ channel: 'Telegram', chatId: '5', messageId: String(n), what, text });
    // All at once, so they are still waiting when the flagged one comes.
    const taken = Promise.all([...Array.from({ length: 62 }, (_, n) => pass(n, PAST_LIMIT, `ordinary ${n} ${'and more words '.repeat(6)}`)), pass(100, POSSIBLE_DANGER, 'El refri muerde.')]).then(() => true);
    // Taking them in lasts a twentieth of a second at most: each waits that long for its note.
    for (let ms = 0; ms < 60; ms += 1) await advance(1);
    assert.equal(await Promise.race([taken, new Promise((done) => { setImmediate(done, false); })]), true, 'all are taken in');
    const flagged = () => it.notes.findIndex((note) => note.includes('El refri muerde'));
    const all = () => flagged() >= 0 && it.notes.join('\n').includes('ordinary 61');
    for (let seconds = 0; seconds < 600 && !all(); seconds += 1) await advance(1000);
    assert.ok(all(), 'every message');
    assert.ok(flagged() <= 2, `note ${flagged()}: right after the full one and the first line`);
    assert.match(it.notes[flagged()], /^👀 PLEASE LOOK.*\n• .*El refri muerde/);
    assert.ok(it.notes.length > flagged() + 2, 'ordinary ones are still behind it');
  });
});

describe('through the running gateway', () => {
  let telegram;
  let runtime;
  let model;
  let gateway;
  const sentTo = (id) => telegram.state.sent.filter((m) => m.chat_id === String(id)).map((m) => m.text);
  before(async () => {
    [telegram, runtime, model] = await Promise.all([startStandInTelegram(), startStandInRuntime(), startStandInModel()]);
    gateway = await startGateway({
      runtimeUrl: runtime.url, modelUrl: model.url,
      env: {
        PHOENIX_TELEGRAM_ENABLED: 'true', PHOENIX_TELEGRAM_API_BASE_URL: telegram.url, PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '99',
        PHOENIX_CUSTOMER_MESSAGES_ALL_PER_DAY: '5000'
      }
    });
  });
  after(async () => {
    await gateway?.close();
    await Promise.all([telegram, runtime, model].map((server) => server?.close()));
  });
  beforeEach(() => { telegram.state.sent.length = 0; telegram.state.failFor = []; model.state.mode = 'ok'; });

  test('the AI goes down, 200 customers write at once, and it comes back', async () => {
    model.state.mode = 'down';
    for (let n = 0; n < 200; n += 1) telegram.deliver(20_000 + n, { text: `it is doing it again, number ${n}.` });
    await until(() => telegram.state.sent.filter((m) => m.chat_id !== '99').length === 200, '200 replies', 30_000);
    for (let n = 0; n < 200; n += 1) {
      const replies = sentTo(20_000 + n);
      assert.equal(replies.length, 1);
      assert.ok(replies[0].includes(DANGER_LINE) && replies[0].includes('441-7499'));
      assert.doesNotMatch(replies[0], /alerted|our staff/i);
    }
    const saved = async () => (await readFile(join(gateway.workspace, '.phoenix-intake', 'requests.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter(({ event }) => event === 'request');
    await pause(1500);
    const texts = new Set((await saved()).map(({ request }) => request.text));
    for (let n = 0; n < 200; n += 1) assert.ok(texts.has(`it is doing it again, number ${n}.`), `${n} is saved`);
    assert.equal(sentTo(99).length, 6, 'five in full and one gathered note');

    model.state.mode = 'ok';
    telegram.deliver(30_000, { text: 'do you install ev chargers' });
    await until(() => sentTo(30_000).length === 1, 'an answer');
    assert.match(sentTo(30_000)[0], /EV chargers/);
    await pause(200);
    assert.equal(sentTo(99).length, 6, 'an answered message is not copied');
  });

  test('the AI and the staff chat are both down: no claim that staff know, and the danger rules still work', async () => {
    model.state.mode = 'down';
    telegram.state.failFor = ['99'];
    telegram.deliver(40_001, { text: 'it is doing it again' });
    telegram.deliver(40_002, { text: 'basement is flooding' });
    await until(() => sentTo(40_001).length === 1 && sentTo(40_002).length === 2, 'the replies');
    assert.ok(sentTo(40_001)[0].includes(DANGER_LINE));
    assert.ok(sentTo(40_002)[0].startsWith(IF_NOW));
    assert.doesNotMatch([...sentTo(40_001), ...sentTo(40_002)].join('\n'), /alerted/);
  });
});
