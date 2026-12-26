/**
 * The last check before merge, part by part (the running gateway is in last-check-gateway.test.js).
 * Only stand-ins, no real service or person.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { DANGER_WORDS, NOT_ANSWERED, PAST_LIMIT } from '../src/alert-rules.js';
import { createTelegramMessageHandler, createWhatsAppMessageHandler } from '../src/channel-handlers.js';
import { createMediaHandler, createStaffDesk, createStaffSender } from '../src/customer-messages.js';
import { IntakeLedger } from '../src/intake-ledger.js';
import { takeTelegramMiniAppFallback } from '../src/miniapp-fallback.js';
import { registerMiniAppRoutes } from '../src/miniapp-routes.js';
import { StaffAlerts } from '../src/staff-alerts.js';

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, what, limitMs = 15_000) {
  const deadline = Date.now() + limitMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await pause(5);
  }
}

const MINUTE = 1000; // a short "minute", with the real number of messages in it
const GROUP_TAKES = 20; // what Telegram takes into one group a minute

/** The real record, queue, desk and sender. `lines` is what an earlier run left on the disk, `takenBefore` what Telegram took from it just now. */
function staffSide({ minuteMs = MINUTE, lines = [], takenBefore = 0, options = {} } = {}) {
  const it = { sent: [], lines: [...lines], ready: true };
  let taken = Array(takenBefore).fill(Date.now());
  const telegram = (text) => {
    if (!it.ready) throw new Error('not reachable');
    taken = taken.filter((at) => Date.now() - at < minuteMs);
    if (taken.length >= GROUP_TAKES) {
      throw Object.assign(new Error('Too Many Requests'), { response: { body: { parameters: { retry_after: (taken[0] + minuteMs - Date.now()) / 1000 } } } });
    }
    taken.push(Date.now());
    it.sent.push({ at: Date.now(), text });
  };
  it.alerts = new StaffAlerts({
    minuteMs, waitMs: 20, retryMs: [20], dangerRetryMs: Array(200).fill(20),
    problem: () => (it.ready ? null : 'Telegram has not started yet'),
    send: createStaffSender({ staffChatId: () => '99', sendMessage: async (_chat, text) => telegram(text), forwardMessage: async () => telegram('(a copied file)') }),
    ...options
  });
  it.ledger = new IntakeLedger({ store: { load: async () => lines, append: async (line) => { it.lines.push(line); } }, alerts: it.alerts });
  it.passToStaff = createStaffDesk({ ledger: it.ledger, staffChatId: () => '99' });
  let id = 0;
  it.pass = (chatId, message) => it.passToStaff({ channel: 'Telegram', chatId, messageId: String(id += 1), what: 'photo', ...message });
  it.notes = (words) => it.sent.filter(({ text }) => text.includes(words));
  /** How long after `since` the first note with these words came, in "minutes". */
  it.waited = async (words, since) => {
    await until(() => it.notes(words).length > 0, words);
    return (it.notes(words)[0].at - since) / minuteMs;
  };
  return it;
}

describe('after a restart', () => {
  /** What a run leaves that took `count` ordinary messages `ago` ms before now and told staff about none, as far as the disk knows. */
  async function leftBy(count, ago = 0) {
    const before = staffSide();
    before.ready = false;
    for (let n = 0; n < count; n += 1) await before.passToStaff({ channel: 'Telegram', chatId: `c${n}`, messageId: '1', what: 'contact', text: `ordinary ${n}.` });
    before.alerts.waiting.clear();
    clearTimeout(before.alerts.timer);
    const ts = new Date(Date.now() - ago).toISOString();
    return before.lines.map((line) => ({ ...line, ts, receivedAt: ts }));
  }

  test('a crash in a busy minute: danger goes to staff before the ordinary notes', async () => {
    const after = staffSide({ lines: await leftBy(80), takenBefore: 14 });
    const started = Date.now();
    await after.ledger.load();
    await pause(30);
    void after.pass('d', { what: DANGER_WORDS, text: 'the panel is on fire' });
    assert.ok(await after.waited('panel is on fire', started) < 0.3, 'danger does not wait for the next minute');
    assert.equal(after.notes('ordinary').length, 0, 'the ordinary ones wait: the group is nearly full already');
    await until(() => after.notes('ordinary').length >= 9, 'the ordinary notes, a minute later');
  });

  test('notes that staff got just before the crash are counted too', async () => {
    const lines = (await leftBy(9)).flatMap((line) => [line, { event: 'alerted', key: line.key, reference: line.reference, ts: line.ts }]);
    const after = staffSide({ lines });
    await after.ledger.load();
    for (let n = 0; n < 9; n += 1) void after.pass(`n${n}`, { what: 'contact', text: `new ${n}.` });
    await pause(MINUTE / 4);
    assert.ok(after.notes('new').length < 9, `${after.notes('new').length} of 9 at once`);
    await until(() => after.notes('new').length === 9, 'the rest');
  });

  test('a normal start holds nothing back: nothing left, or a few, or what waited since yesterday', async () => {
    const since = Date.now();
    const empty = staffSide();
    await empty.ledger.load();
    void empty.pass('1', { what: 'contact', text: 'my cousin' });
    assert.ok(await empty.waited('my cousin', since) < 0.2);

    for (const [count, ago] of [[3, 0], [9, 24 * 60 * 60 * 1000]]) {
      const after = staffSide({ lines: await leftBy(count, ago) });
      const started = Date.now();
      await after.ledger.load();
      await until(() => after.notes('ordinary').length === count, 'what was left');
      assert.ok(Date.now() - started < MINUTE / 4, `${count} left ${ago} ms ago took ${Date.now() - started} ms`);
    }
  });

  test('tries from before Telegram was connected take nobody\'s place', async () => {
    const after = staffSide({ lines: await leftBy(9, 24 * 60 * 60 * 1000), options: { retryMs: [60_000] } });
    after.ready = false;
    await after.ledger.load();
    await pause(50);
    after.ready = true;
    const connected = Date.now();
    after.alerts.retryNow();
    await until(() => after.notes('ordinary').length === 9, 'what was left');
    assert.ok(Date.now() - connected < MINUTE / 4, `${Date.now() - connected} ms`);
  });
});

describe('alerts take turns between people', () => {
  const form = (n, more) => ({
    type: 'service_request', category: 'panels', urgency: 'emergency', name: `Sample ${n}`, phone: `(720) 555-01${String(n).padStart(2, '0')}`,
    address: '100 Example St, Denver', notes: `form number ${n}.`, submissionId: `sample-form-${n}`, ...more
  });
  /** The real app route, with a signed-in account. */
  function route(it) {
    let submit;
    const app = { get() {}, options() {}, post(path, ...rest) { if (path === '/api/miniapp/submit') submit = rest.at(-1); } };
    registerMiniAppRoutes(app, { ledger: it.ledger, runtime: { baseUrl: '' } });
    return async (account, body) => {
      const res = { setHeader() {}, status(code) { res.code = code; return res; }, json(answer) { res.body = answer; return res; } };
      await submit({ requestId: 'r', body, telegramUser: account ? { id: account } : undefined, get: () => '' }, res);
      return res.body;
    };
  }
  const ways = {
    'app form': (it) => { const send = route(it); return (account, n) => send(account, form(n)); },
    'form through the Telegram keyboard': (it) => (account, n) => takeTelegramMiniAppFallback(it.ledger, { data: JSON.stringify(form(n)), chatId: account, userId: account, uid: `u${n}` }),
    photo: (it) => {
      const handle = createMediaHandler({ passToStaff: it.passToStaff, isOperator: () => false });
      return (account, n) => handle({ channel: 'Telegram', chatId: account, person: `telegram ${account}`, messageId: String(n), what: 'photo', fileId: 'f', text: `the panel is on fire, form number ${n}.` });
    },
    words: (it) => (account, n) => it.passToStaff({ channel: 'Telegram', chatId: account, person: `telegram ${account}`, messageId: String(n), what: DANGER_WORDS, text: `the panel is on fire, form number ${n}.` })
  };

  for (const [name, start] of Object.entries(ways)) {
    test(`${name}: another person's alert goes at once, and every alert arrives`, async () => {
      const it = staffSide();
      const send = start(it);
      const began = Date.now();
      for (let n = 10; n < 22; n += 1) void send('1001', n);
      assert.ok(await it.waited('form number 10.', began) < 0.2, 'the first one of a person goes at once');
      await pause(MINUTE / 10);
      assert.ok(it.notes('form number').length <= 3, `${it.notes('form number').length} notes at once`);
      const since = Date.now();
      void send('1002', 50);
      assert.ok(await it.waited('form number 50.', since) < 0.2, 'another person does not wait');
      await until(() => Array.from({ length: 12 }, (_, n) => it.notes(`form number ${n + 10}.`).length).every(Boolean), 'every one');
      for (let n = 10; n < 22; n += 1) assert.equal(it.notes(`form number ${n}.`).length, 1, `number ${n} once`);
      if (name !== 'words') assert.equal(it.notes('form number').length, 13, 'each its own note');
    });
  }

  test('one person has one turn for all ways together', async () => {
    const it = staffSide();
    const sends = Object.values(ways).map((start) => start(it));
    sends.forEach((send, way) => { for (let n = 0; n < 3; n += 1) void send('1001', way * 10 + n); });
    await pause(MINUTE / 10);
    assert.ok(it.notes('form number').length <= 3, `${it.notes('form number').length} notes at once`);
  });

  test('the app counts by the account that is signed in, never by what is typed', async () => {
    const it = staffSide();
    const send = route(it);
    // The same phone number typed by five accounts: five people.
    const since = Date.now();
    for (let n = 0; n < 5; n += 1) void send(`20${n}`, form(n, { phone: '(720) 555-0100' }));
    await until(() => it.notes('form number').length === 5, 'all five');
    assert.ok(Date.now() - since < MINUTE / 5);
    // A detail with the name of an account in it changes nothing.
    for (let n = 10; n < 16; n += 1) void send('300', form(n, { person: `telegram 9${n}`, account: `9${n}`, chatId: `9${n}` }));
    await pause(MINUTE / 10);
    assert.equal(it.notes('form number').length, 8);
  });

  test('where the staff chat is set to take more, a person\'s share grows with it. It is never under three', async () => {
    for (const [perMinute, atOnce] of [[2, 3], [12, 3], [40, 10]]) {
      const it = staffSide({ options: { perMinute: () => perMinute } });
      const send = route(it);
      for (let n = 10; n < 25; n += 1) void send('1001', form(n));
      await pause(MINUTE / 10);
      assert.equal(it.notes('form number').length, atOnce, `set to ${perMinute}`);
    }
  });

  test('two people in one group chat are two people, on Telegram and on WhatsApp', async () => {
    for (const channel of ['telegram', 'whatsapp']) {
      const it = staffSide();
      const make = channel === 'telegram' ? createTelegramMessageHandler : createWhatsAppMessageHandler;
      const handle = make(async () => 'answer', {}, { passToStaff: it.passToStaff });
      const write = (from, n) => {
        const text = `the panel is on fire, number ${n}.`;
        return handle({ chatId: '-5', isGroup: true, userId: from, from, messageId: String(n), id: String(n), text, body: text, reply: async () => {} });
      };
      for (let n = 10; n < 16; n += 1) void write('7', n);
      await pause(MINUTE / 10);
      const since = Date.now();
      void write('8', 50);
      assert.ok(await it.waited('number 50.', since) < 0.15, channel);
    }
  });

  test('after a restart it is still the same person', async () => {
    const before = staffSide();
    before.ready = false;
    const send = route(before);
    for (let n = 10; n < 18; n += 1) await send('1001', form(n));
    await send('1002', form(50));
    before.alerts.waiting.clear();
    const after = staffSide({ lines: before.lines });
    const started = Date.now();
    await after.ledger.load();
    assert.ok(await after.waited('form number 50.', started) < 0.2);
    await pause(MINUTE / 10);
    assert.ok(after.notes('form number').length <= 4, `${after.notes('form number').length} notes at once`);
    await until(() => after.notes('form number').length === 9, 'every one');
  });

  test('an alert that keeps failing holds up neither the same person nor another', async () => {
    const sent = [];
    const alerts = new StaffAlerts({
      minuteMs: 400, waitMs: 5, dangerRetryMs: [5],
      send: async ({ id }) => { if (id === 'bad') throw new Error('refused'); sent.push(id); }
    });
    const turn = { danger: true, burst: 3, gap: 1 / 4 };
    for (const id of ['bad', 'a1', 'a2', 'a3', 'a4']) void alerts.deliver({ id, turn: 'a', ...turn });
    void alerts.deliver({ id: 'b1', turn: 'b', ...turn });
    await until(() => sent.length === 5, 'all but one', 3000);
    clearTimeout(alerts.timer);
    alerts.waiting.clear();
  });

  test('alerts that wait for their turn do not hold back ordinary notes, also when they were tried before Telegram was connected', async () => {
    const it = staffSide();
    it.ready = false;
    for (let n = 10; n < 22; n += 1) void ways.photo(it)('1001', n);
    await pause(60);
    it.ready = true;
    const since = Date.now();
    void it.pass('5', { what: 'contact', text: 'my cousin' });
    it.alerts.retryNow();
    assert.ok(await it.waited('my cousin', since) < 0.3);
  });

  test('a person with a full minute of ordinary notes and of alerts leaves room for the first alert of another', async () => {
    for (const way of ['photo', 'words']) {
      const it = staffSide();
      const send = ways[way](it);
      for (let n = 0; n < 29; n += 1) void it.pass('1001', { what: 'contact', text: `ordinary ${n}` });
      await until(() => it.sent.length >= 9, 'the ordinary notes');
      for (let n = 10; n < 30; n += 1) void send('1001', n);
      await pause(MINUTE * 0.8);
      const since = Date.now();
      void send('1002', 50);
      assert.ok(await it.waited('form number 50.', since) < 0.15, way);
    }
  });
});

describe('the answer could not be sent', () => {
  test('WhatsApp: staff get the message at once, once', async () => {
    const it = staffSide();
    const handle = createWhatsAppMessageHandler(async () => 'answer', {}, {
      passToStaff: it.passToStaff,
      openMessages: { begin: () => ({ earlier: Promise.resolve(), saved: Promise.resolve(true), finish: async () => {}, failed: async () => {}, close() {} }) }
    });
    const write = (text) => handle({ chatId: '5@c.us', from: '5', id: text, body: text, fromName: 'Sample', reply: async () => { throw new Error('refused'); } });
    await assert.rejects(write('do you install ev chargers'));
    await until(() => it.notes('ev chargers').length === 1, 'the note');
    assert.match(it.notes('ev chargers')[0].text, /could not send/);
    await assert.rejects(write('the panel is on fire'));
    await pause(50);
    assert.equal(it.notes('panel is on fire').length, 1, 'staff had this one already');
  });

  test('a message staff have already is not passed on again', async () => {
    const it = staffSide();
    const message = { channel: 'Telegram', chatId: '5', messageId: '1', text: 'hello there' };
    for (const what of [NOT_ANSWERED, PAST_LIMIT]) {
      const uid = `u ${what}`;
      await it.passToStaff({ ...message, uid, what });
      assert.equal((await it.passToStaff({ ...message, uid, what: 'another name for it', unlessNoted: true })).safe, true);
    }
    assert.equal(it.notes('hello there').length, 2);
    await it.passToStaff({ ...message, uid: 'new', what: 'another name for it', unlessNoted: true });
    assert.equal(it.notes('hello there').length, 3);
  });
});
