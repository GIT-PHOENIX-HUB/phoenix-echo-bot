import assert from 'node:assert/strict';
import { mkdtemp, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';

import { alertRules, PAST_LIMIT } from '../src/alert-rules.js';
import { TelegramAdapter } from '../src/adapters/telegram-adapter.js';
import { createTelegramMessageHandler, createWhatsAppMessageHandler } from '../src/channel-handlers.js';
import { LIMIT_NOTICE, REPEAT_NOTICE } from '../src/customer-limits.js';
import { createStaffDesk, mediaReply } from '../src/customer-messages.js';
import { DANGER_LINE, SAFETY_FIRST } from '../src/emergency.js';
import { IntakeLedger } from '../src/intake-ledger.js';
import { formatStaffNotes } from '../src/miniapp-notify.js';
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

test('every line about 911 is in English and Spanish', () => {
  for (const text of [SAFETY_FIRST, DANGER_LINE, LIMIT_NOTICE, REPEAT_NOTICE, mediaReply({ ok: false }, { what: 'photo' }), mediaReply({ ok: true }, { what: 'photo', text: 'hay humo' })]) {
    inBothLanguages(text);
  }
});

/** Alerts with a stand-in Telegram group that takes `max` messages a "minute" (`minuteMs` long). */
function alertsWithLimit({ max = 20, minuteMs = 1000, ...options } = {}) {
  const sent = [];
  let taken = [];
  const send = async (alert, others = []) => {
    const cost = alert.record.request.fileId ? 2 : 1;
    for (let part = 0; part < cost; part += 1) {
      taken = taken.filter((at) => Date.now() - at < minuteMs);
      if (taken.length >= max) {
        const retryAfter = (taken[0] + minuteMs - Date.now()) / 1000;
        throw Object.assign(new Error('Too Many Requests'), { response: { body: { parameters: { retry_after: retryAfter } } } });
      }
      taken.push(Date.now());
    }
    sent.push({ at: Date.now(), texts: [alert, ...others].map((one) => one.record.request.text || one.record.request.what) });
  };
  const alerts = new StaffAlerts({
    send, minuteMs, waitMs: 20, retryMs: [100, 300, 1000], dangerRetryMs: [20, 20, 50], ...options
  });
  const ledger = new IntakeLedger({ store: { load: async () => [], append: async () => {} }, alerts });
  const staffDesk = createStaffDesk({ ledger });
  let id = 0;
  const pass = (chatId, message) => staffDesk({ channel: 'Telegram', chatId, messageId: String(id += 1), what: 'emergency words', ...message });
  return { alerts, sent, pass };
}

describe('staff alerts', () => {
  test('danger goes ahead of a pile of photos and is not held up by the group limit', async () => {
    const { sent, pass } = alertsWithLimit();
    for (let i = 0; i < 30; i += 1) void pass('1', { what: 'photo', fileId: 'f' });
    await pause(80);
    const wrote = Date.now();
    void pass('2', { text: 'now there is smoke' });
    await until(() => sent.some((one) => one.texts[0] === 'now there is smoke'), 'the danger alert');
    const { at } = sent.find((one) => one.texts[0] === 'now there is smoke');
    assert.ok(at - wrote < 60, `took ${at - wrote} ms of a 1000 ms minute`);
    // The photos are late, never lost.
    await until(() => sent.length === 31, 'all photos', 8000);
  });

  test('a refused danger alert is tried again quickly, and other alerts wait for it', async () => {
    const order = [];
    let refusals = 5;
    const alerts = new StaffAlerts({
      waitMs: 10, dangerRetryMs: Array(8).fill(10), retryMs: [10],
      send: async (alert) => {
        if (alert.danger && refusals > 0) { refusals -= 1; throw new Error('refused'); }
        order.push(alert.id);
      }
    });
    void alerts.deliver({ id: 'danger', danger: true });
    await pause(1);
    void alerts.deliver({ id: 'photo' });
    await until(() => order.length === 2, 'both');
    assert.deepEqual(order, ['danger', 'photo']);
  });

  test('the real retry times for danger are seconds, not minutes', () => {
    const { dangerRetryMs } = new StaffAlerts({ send: async () => {} });
    assert.ok(dangerRetryMs.slice(0, 20).every((ms) => ms <= 5000), dangerRetryMs.join());
    assert.ok(dangerRetryMs.every((ms) => ms <= 30_000));
  });

  test('a danger alert Telegram never answers does not hold the next try for minutes', async () => {
    let tries = 0;
    const alerts = new StaffAlerts({
      waitMs: 10, dangerRetryMs: [5], dangerTimeoutMs: 20,
      send: () => { tries += 1; return tries === 1 ? new Promise(() => {}) : Promise.resolve(); }
    });
    void alerts.deliver({ id: 'd', danger: true });
    await until(() => alerts.status().undelivered === 0, 'the second try', 1000);
    assert.equal(tries, 2);
  });

  test('one danger alert that can never be delivered does not stop the others forever', async () => {
    const sent = [];
    const alerts = new StaffAlerts({
      waitMs: 10, dangerRetryMs: [5, 5], retryMs: [5],
      send: async (alert) => { if (alert.danger) throw new Error('never'); sent.push(alert.id); }
    });
    void alerts.deliver({ id: 'd', danger: true });
    void alerts.deliver({ id: 'photo' });
    await until(() => sent.length === 1, 'the photo', 1000);
  });

  test('many messages from one person in danger are gathered, and none is lost', async () => {
    const { sent, pass } = alertsWithLimit({ max: 1000, minuteMs: 400 });
    for (let i = 0; i < 40; i += 1) void pass('1', { text: `fire number ${i}` });
    await until(() => sent.flatMap((one) => one.texts).length === 40, 'every message');
    assert.ok(sent.length <= 8, `${sent.length} notes`);
    assert.equal(sent[0].texts.length, 1, 'the first goes at once');
  });

  test('messages past the limit reach staff in a few gathered notes, and nobody is crowded out', async () => {
    const { sent, pass } = alertsWithLimit({ max: 1000, minuteMs: 400 });
    const what = 'message past the limit';
    for (let i = 0; i < 25; i += 1) void pass('1', { what, text: `${'long text '.repeat(40)}${i}` });
    void pass('2', { what, text: 'from someone else' });
    await until(() => sent.flatMap((one) => one.texts).length === 26, 'every message');
    assert.ok(sent.length <= 6, `${sent.length} notes`);
    assert.ok(sent.slice(0, 2).some((one) => one.texts.includes('from someone else')), 'the second person is in the first or second note');
  });
});

describe('past the message limit', () => {
  const over = () => {
    const passed = [];
    const asked = [];
    let told = false;
    const deps = {
      passToStaff: async (message) => { passed.push(message); return { ok: true }; },
      limits: { check: async ({ quiet }) => {
        const notice = quiet ? null : told ? REPEAT_NOTICE : LIMIT_NOTICE;
        told = true;
        return { allow: false, notice };
      } }
    };
    const ask = async (_session, text) => { asked.push(text); return 'answer'; };
    return { passed, asked, telegram: createTelegramMessageHandler(ask, {}, deps), whatsapp: createWhatsAppMessageHandler(ask, {}, deps) };
  };

  test('every message is answered and passed to staff, without the AI', async () => {
    for (const channel of ['telegram', 'whatsapp']) {
      const it = over();
      const replies = [];
      for (const text of ['one', 'two', 'three']) {
        const last = await it[channel]({ chatId: '5', userId: '5', from: '5', messageId: text, id: text, text, body: text, reply: async (t) => { replies.push(t); } });
        if (channel === 'telegram') replies.push(last);
      }
      assert.equal(replies.length, 3, channel);
      replies.forEach(inBothLanguages);
      assert.deepEqual(it.passed.map(({ text, what }) => [text, what]), ['one', 'two', 'three'].map((text) => [text, 'message past the limit']));
      assert.equal(it.asked.length, 0);
    }
  });
});

test('staff notes: gathered messages name each person, and one who keeps writing is pointed out', async () => {
  const note = formatStaffNotes(['first words', 'second words'].map((text, i) => ({
    reference: `PE-${i}`, request: { channel: 'WhatsApp', chatId: `c${i}`, name: `Sample ${i}`, phone: '7204417499', what: PAST_LIMIT, text }
  })));
  for (const part of ['2 messages past the limit', 'Sample 0', 'first words', 'PE-1', 'Sample 1', 'second words', '7204417499']) assert.ok(note.includes(part), part);
  assert.doesNotMatch(note, /EMERGENCY/);

  const taken = [];
  const ledger = new IntakeLedger({ alerts: { problem: () => null, deliver: async ({ record }) => { taken.push(record.request); } } });
  const pass = createStaffDesk({ ledger, limit: 3 });
  for (let i = 0; i < 5; i += 1) await pass({ channel: 'Telegram', chatId: '5', messageId: String(i), what: PAST_LIMIT, text: `words ${i}` });
  assert.deepEqual(taken.map(({ lastCopied }) => Boolean(lastCopied)), [false, false, true, false, false]);
  assert.deepEqual(taken.map(({ summaryOnly }) => Boolean(summaryOnly)), [false, false, false, true, true], 'past the limit: saved, and a line each');
  await pass({ channel: 'Telegram', chatId: '5', messageId: '9', what: PAST_LIMIT, text: 'hay humo' });
  assert.equal(taken.at(-1).text, 'hay humo', 'danger always goes');
  assert.match(formatStaffNotes([{ request: taken[2] }]), /keeps writing/);
});

test('an alert from before a restart is still sent as danger, and still gathered', () => {
  assert.equal(alertRules({ urgency: 'emergency' }).danger, true);
  assert.equal(alertRules({ notes: 'huele a gas' }).danger, true);
  assert.equal(alertRules({ what: 'photo', fileId: 'f', channel: 'Telegram' }).cost, 2);
  assert.equal(alertRules({ what: PAST_LIMIT, text: 'hello' }).group, 'past the limit');
  assert.equal(alertRules({ notes: 'new outlet' }).group, undefined);
});

test('the office can tell a home over 4,500 sq ft and an unknown size from a real answer', () => {
  const note = (more) => formatStaffNotes([{ request: { type: 'generator_lead', coverage: 'managed', totalLoadWatts: 6752, ...more } }]);
  assert.match(note({ homeSize: 'over_4500', sqft: 4501, exceedsTool: true }), /no size, the home is larger[\s\S]*OVER 4,500 sq ft.*electrician must size/);
  assert.match(note({ homeSize: 'unknown', sqft: 4500 }), /did not know.*4500 sq ft/);
  assert.match(note({ homeSize: '1500_2500', sqft: 2500 }), /Home size: 2500 sq ft \(the top/);
  assert.match(note({}), /Home size: not given/);
});

test('/help is the menu, not a call for help; "/service" with danger words is danger', async () => {
  for (const [text, expected] of [['/help', /Commands:/], ['/service my panel is on fire', /passed to the assistant/]]) {
    const handlers = new Map();
    const sent = [];
    new TelegramAdapter({ botToken: 'test' }, async () => 'passed to the assistant', {
      bot: { on: (name, handler) => handlers.set(name, handler), sendMessage: async (_chat, answer) => { sent.push(answer); } }
    });
    await handlers.get('message')({ chat: { id: 5 }, from: { id: 5 }, message_id: 1, text });
    assert.match(sent[0], expected);
  }
});

test('the operator list is read for every message, on WhatsApp too', async () => {
  let operators = ['boss@c.us'];
  const seen = [];
  const handler = createWhatsAppMessageHandler(async (_session, _text, { audience }) => { seen.push(audience); return 'ok'; }, () => ({ operatorChatIds: operators }));
  await handler({ chatId: 'boss@c.us', body: 'hi' });
  operators = [];
  await handler({ chatId: 'boss@c.us', body: 'hi' });
  assert.deepEqual(seen, ['operator', 'customer']);
});

describe('voice messages', () => {
  test('a refused or stuck typing signal never stops the message', async () => {
    for (const sendChatAction of [
      async () => { throw new Error('refused'); }, () => { throw new Error('refused at once'); }, () => new Promise(() => {})
    ]) {
      const handlers = new Map();
      const passed = [];
      const sent = [];
      new TelegramAdapter({ botToken: 'test' }, async () => 'answer', {
        bot: {
          on: (name, handler) => handlers.set(name, handler), sendChatAction,
          sendMessage: async (_chat, text) => { sent.push(text); },
          getFile: async () => ({ file_path: 'voice/a.oga', file_size: 50 * 1024 * 1024 })
        },
        mediaHandler: async (media) => { passed.push(media.what); return 'passed on'; }
      });
      await Promise.race([
        handlers.get('message')({ chat: { id: 5 }, from: { id: 5 }, message_id: 1, voice: { file_id: 'v', duration: 2 } }),
        pause(300)
      ]);
      assert.deepEqual(passed, ['voice message']);
      assert.deepEqual(sent, ['passed on']);
    }
  });
});

describe('through the running gateway', () => {
  let telegram;
  let runtime;
  let model;
  let gateway;
  let configPath;
  let nextId = 900;
  const configFile = (operators) => JSON.stringify({ channels: { telegram: { operatorChatIds: operators } } });
  const repliesTo = (chat) => telegram.state.sent.filter((m) => m.chat_id === String(chat)).map((m) => m.text);

  before(async () => {
    const dir = await mkdtemp(join(tmpdir(), 'phoenix-second-review-'));
    configPath = join(dir, 'config.json');
    await writeFile(configPath, configFile(['42', '43']));
    [telegram, runtime, model] = await Promise.all([startStandInTelegram(), startStandInRuntime(), startStandInModel()]);
    gateway = await startGateway({
      runtimeUrl: runtime.url, modelUrl: model.url,
      env: {
        PHOENIX_CONFIG_PATH: configPath, PHOENIX_TELEGRAM_ENABLED: 'true', PHOENIX_TELEGRAM_API_BASE_URL: telegram.url,
        PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '99', PHOENIX_CUSTOMER_MESSAGES_PER_HOUR: '1', PHOENIX_STAFF_ALERTS_PER_MINUTE: ''
      }
    });
  });
  after(async () => {
    await gateway?.close();
    await Promise.all([telegram, runtime, model].map((server) => server?.close()));
  });
  beforeEach(() => {
    telegram.state.sent.length = 0;
    model.state.requests.length = 0;
    model.state.mode = 'ok';
  });

  test('a customer over the limit in danger is answered every time and staff get the words', async () => {
    const chat = nextId += 1;
    for (const text of ['hello', 'hello', 'zzz unknown words for danger', 'hay una fuga de gas']) {
      const count = repliesTo(chat).length;
      telegram.deliver(chat, { text });
      await until(() => repliesTo(chat).length > count, `an answer to: ${text}`);
    }
    repliesTo(chat).slice(1).forEach(inBothLanguages);
    await until(() => repliesTo(99).some((note) => /POSSIBLE EMERGENCY[\s\S]*fuga de gas/.test(note)), 'the danger alert');
    assert.ok(repliesTo(99).some((note) => /past the limit/i.test(note)));
    assert.equal(model.state.requests.length, 1);
  });

  test('the app chat over the limit also tells staff what was written', async () => {
    const chat = nextId += 1;
    const say = async (message) => (await (await fetch(`${gateway.url}/api/miniapp/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': signInitData({ user: { id: chat, first_name: 'Sample', username: 'sample_name' } }) },
      body: JSON.stringify({ message })
    })).json()).data.response;
    await say('one');
    inBothLanguages(await say('hay humo'));
    await until(() => repliesTo(99).some((note) => note.includes('hay humo')), 'the note');
    const note = repliesTo(99).find((text) => text.includes('hay humo'));
    assert.match(note, /Sample/, 'staff can see who to contact');
    assert.match(note, /@sample_name/);
    inBothLanguages(await say('something else'));
  });

  test('with the AI down, a message nobody recognised as danger still gets the 911 line', async () => {
    model.state.mode = 'down';
    const chat = nextId += 1;
    telegram.deliver(chat, { text: 'zzz unknown words for danger' });
    await until(() => repliesTo(chat).length > 0, 'an answer');
    inBothLanguages(repliesTo(chat)[0]);
  });

  test('the same request sent twice without an ID is one job; a different one, or another person, is a new job', async () => {
    const submit = async (notes, id) => (await (await fetch(`${gateway.url}/api/miniapp/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': signInitData({ user: { id, first_name: 'Sample' } }) },
      body: JSON.stringify({ type: 'service_request', category: 'lighting', name: 'Sample', phone: '7204417499', notes })
    })).json()).data;
    runtime.state.requests.length = 0;
    const first = await submit('two new lamps', 5001);
    const again = await submit('two new lamps', 5001);
    assert.equal(again.duplicate, true);
    assert.deepEqual(again.receipt, first.receipt);
    assert.equal(runtime.state.requests.length, 1);
    await submit('three new lamps', 5001);
    await submit('two new lamps', 5002);
    assert.equal(runtime.state.requests.length, 3);
  });

  test('a removed operator loses the staff tools without a restart, however the file is saved', async () => {
    const toolsFor = async (chat) => {
      model.state.requests.length = 0;
      telegram.deliver(chat, { text: 'status' });
      await until(() => model.state.requests.length > 0, 'the AI call');
      return (model.state.requests[0].tools || []).length;
    };
    assert.ok(await toolsFor(42) > 0);
    assert.ok(await toolsFor(43) > 0);
    // Saved the way many editors do it: a new file moved over the old one.
    await writeFile(`${configPath}.new`, configFile(['43']));
    await rename(`${configPath}.new`, configPath);
    await pause(900);
    assert.equal(await toolsFor(42), 0);
    assert.ok(await toolsFor(43) > 0);
    // And written in place, after the file was replaced once.
    await writeFile(configPath, configFile([]));
    await pause(900);
    assert.equal(await toolsFor(43), 0);
  });

  test('12 photos, then danger: staff hear of the danger within seconds under Telegram\'s real limit', async () => {
    telegram.state.perMinute = 20;
    const photos = nextId += 1;
    for (let i = 0; i < 12; i += 1) telegram.deliver(photos, { photo: [{ file_id: `p${i}` }] });
    await pause(1500);
    const wrote = Date.now();
    telegram.deliver(nextId += 1, { text: 'now there is smoke' });
    await until(() => repliesTo(99).some((note) => note.includes('now there is smoke')), 'the danger alert', 10_000);
    assert.ok(Date.now() - wrote < 4000, `${Date.now() - wrote} ms`);
    telegram.state.perMinute = Infinity;
  });
});
