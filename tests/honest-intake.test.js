/**
 * What happens to a customer's request when the runtime does not really take it.
 * Unit tests of the record and the alerts, then the running gateway end to end.
 */
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';

import { IntakeLedger } from '../src/intake-ledger.js';
import { IntakeStore } from '../src/intake-store.js';
import { StaffAlerts } from '../src/staff-alerts.js';
import {
  BOT_ROOT, TEST_GATEWAY_TOKEN, signInitData, startGateway, startStandInModel, startStandInRuntime, startStandInTelegram
} from './helpers/stand-ins.js';

const fixtures = JSON.parse(await readFile(join(BOT_ROOT, 'tests/fixtures/miniapp-submissions.json'), 'utf8'));
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const until = async (check, what) => {
  const deadline = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await pause(20);
  }
};
const request = { name: 'Test Customer', phone: '(720) 555-0123' };
const memoryStore = () => {
  const entries = [];
  return { entries, load: async () => entries, append: async (entry) => { entries.push(structuredClone(entry)); } };
};
const quickAlerts = (options) => new StaffAlerts({ retryMs: [10], waitMs: 200, spacingMs: 1, ...options });
const refused = async () => ({ runtime: 'refused' });
const accepted = async () => ({ runtime: 'accepted', receipt: { receipt_id: 'R-1' } });

describe('the saved record', () => {
  test('only the owner can read the file, also when it already existed with loose permissions', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'phoenix-intake-'));
    const store = new IntakeStore(workspace);
    await mkdir(store.dir, { mode: 0o755 });
    await writeFile(store.path, '', { mode: 0o644 });
    await store.append({ event: 'request' });
    assert.equal((await stat(store.path)).mode & 0o777, 0o600);
    assert.equal((await stat(store.dir)).mode & 0o777, 0o700);
  });

  test('a line cut short by a crash does not spoil the next one', async () => {
    const store = new IntakeStore(await mkdtemp(join(tmpdir(), 'phoenix-intake-')));
    await store.append({ n: 1 });
    await appendFile(store.path, '{"n":2,"na');
    await store.append({ n: 3 });
    assert.deepEqual(await store.load(), [{ n: 1 }, { n: 3 }]);
  });

  test('a record that cannot be read is read again, not taken as empty for good', async () => {
    const store = memoryStore();
    const first = new IntakeLedger({ store });
    await first.take({ key: 'k', request }, accepted);
    let broken = true;
    const flaky = { ...store, load: async () => { if (broken) throw new Error('disk trouble'); return store.entries; } };
    const restarted = new IntakeLedger({ store: flaky });
    await restarted.load();
    broken = false;
    const repeat = await restarted.take({ key: 'k', request }, async () => assert.fail('sent twice'));
    assert.equal(repeat.duplicate, true);
    assert.equal(repeat.accepted, true);
  });

  test('two copies at once after an old record has expired still run once', async () => {
    let time = 0;
    let runs = 0;
    const ledger = new IntakeLedger({ ttlMs: 1000, now: () => time });
    const work = async () => { runs += 1; await pause(5); return accepted(); };
    await ledger.take({ key: 'k', request }, work);
    time = 5000;
    const results = await Promise.all([1, 2].map(() => ledger.take({ key: 'k', request }, work)));
    assert.equal(runs, 2);
    assert.deepEqual(results.map((r) => r.duplicate), [false, true]);
  });

  test('a request is on disk before the runtime is asked', async () => {
    const store = memoryStore();
    await new IntakeLedger({ store }).take({ key: 'k', request }, async () => {
      assert.deepEqual(store.entries[0].request, request);
      return refused();
    });
  });

  test('a crash while the runtime was asked is found at the next start and reaches staff once', async () => {
    const store = memoryStore();
    void new IntakeLedger({ store }).take({ key: 'k', request }, () => new Promise(() => {}));
    await until(() => store.entries.length === 1, 'the save');
    const sent = [];
    const alerts = quickAlerts({ send: async (alert) => { sent.push(alert.record); } });
    const restarted = new IntakeLedger({ store, alerts });
    await restarted.load();
    await until(() => sent.length === 1, 'the alert');
    assert.equal(sent[0].runtime, 'uncertain');
    assert.deepEqual(sent[0].request, request);
    await pause(20);
    const third = quickAlerts({ send: async () => assert.fail('alerted twice') });
    await new IntakeLedger({ store, alerts: third }).load();
    assert.equal(third.status().undelivered, 0);
  });

  test('an unalerted request is kept however old it is', async () => {
    let time = 0;
    const store = memoryStore();
    await new IntakeLedger({ store, now: () => time }).take({ key: 'k', request }, refused);
    time = 90 * 24 * 60 * 60 * 1000;
    const alerts = quickAlerts({ send: async () => { throw new Error('off'); } });
    await new IntakeLedger({ store, alerts, now: () => time }).load();
    assert.equal(alerts.status().undelivered, 1);
  });

  test('a repeat is offered to the runtime again only if it certainly does not have it', async () => {
    for (const [runtime, offers] of [['refused', 2], ['uncertain', 1]]) {
      let count = 0;
      const ledger = new IntakeLedger({ store: memoryStore() });
      const offer = async () => { count += 1; return { runtime }; };
      await ledger.take({ key: 'k', request }, offer);
      await ledger.take({ key: 'k', request }, offer);
      assert.equal(count, offers, runtime);
    }
  });

  test('a disk that refuses the save is reported, and staff are still told', async () => {
    const sent = [];
    const ledger = new IntakeLedger({
      store: { load: async () => [], append: async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); } },
      alerts: quickAlerts({ send: async (alert) => { sent.push(alert.record.saved); } })
    });
    const outcome = await ledger.take({ key: 'k', request }, refused);
    assert.deepEqual([outcome.saved, outcome.alerted], [false, true]);
    assert.deepEqual(sent, [false]);
  });
});

describe('staff alerts', () => {
  test('a failed alert is counted, retried and then clears', async () => {
    let up = false;
    const alerts = quickAlerts({ waitMs: 30, send: async () => { if (!up) throw new Error('chat not found'); } });
    assert.equal(await alerts.deliver({ id: 'a', reference: 'PE-A', since: '2030-01-01' }), false);
    assert.equal(alerts.status().undelivered, 1);
    assert.equal(alerts.status().oldestUndelivered, '2030-01-01');
    assert.equal(alerts.status().lastError, 'chat not found');
    up = true;
    await until(() => alerts.status().undelivered === 0, 'the retry');
    assert.equal(alerts.status().lastError, null);
  });

  test('a disk that fails after the alert went out does not lose the alert or its answer', async () => {
    let sends = 0;
    const alerts = new StaffAlerts({ send: async () => { sends += 1; }, waitMs: 500 });
    const store = { load: async () => [], append: async () => { throw new Error('disk full'); } };
    const outcome = await new IntakeLedger({ store, alerts }).take({ key: 'k', request: { a: 1 }, source: 'test' });
    assert.equal(outcome.alerted, true);
    assert.equal(sends, 1);
    assert.equal(alerts.status().undelivered, 0);
  });

  test('a slow send that arrives late counts once and is not repeated', async () => {
    let sends = 0;
    const alerts = quickAlerts({ sendTimeoutMs: 20, retryMs: [80], waitMs: 10, send: async () => { sends += 1; await pause(50); } });
    assert.equal(await alerts.deliver({ id: 'a' }), false);
    await until(() => alerts.status().undelivered === 0, 'the late answer');
    await pause(100);
    assert.equal(sends, 1);
  });
});

describe('the running gateway with the runtime as it is today', () => {
  let runtime;
  let model;
  let telegram;
  let gateway;
  let nextId = 0;
  const secrets = /Test Customer|555-0123|7205550123|100 Example St|Panel hums|Gate code|smoking/;
  const startWith = (env = {}, workspace) => startGateway({
    runtimeUrl: runtime.url,
    modelUrl: model.url,
    workspace,
    env: {
      PHOENIX_TELEGRAM_ENABLED: 'true', PHOENIX_TELEGRAM_API_BASE_URL: telegram.url,
      PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '99', ...env
    }
  });
  const submit = async (body, to = gateway) => {
    const response = await fetch(`${to.url}/api/miniapp/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': signInitData() },
      body: JSON.stringify(body)
    });
    return { status: response.status, ...await response.json() };
  };
  const fresh = (body) => ({ ...body, submissionId: `honest-test-${++nextId}` });
  const status = async (to = gateway) => (await (await fetch(`${to.url}/api/channels/status`, {
    headers: { 'X-Phoenix-Token': TEST_GATEWAY_TOKEN }
  })).json()).staffAlerts;
  const saved = async (to) => (await readFile(join(to.workspace, '.phoenix-intake/requests.jsonl'), 'utf8'))
    .trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.event === 'request');

  before(async () => {
    [runtime, model, telegram] = await Promise.all([startStandInRuntime(), startStandInModel(), startStandInTelegram()]);
    gateway = await startWith();
  });
  after(async () => {
    await gateway?.close();
    await Promise.all([runtime, model, telegram].map((server) => server?.close()));
  });
  beforeEach(() => {
    runtime.state.mode = 'scaffold';
    runtime.state.requests.length = 0;
    model.state.mode = 'ok';
    telegram.state.sent.length = 0;
    telegram.state.forwarded.length = 0;
    telegram.state.failFor = [];
  });

  test('a placeholder answer is never called received; the whole request is saved and staff are told', async () => {
    for (const body of [fixtures.service_request, fixtures.generator_lead, fixtures.maintenance_request].map(fresh)) {
      telegram.state.sent.length = 0;
      const answer = await submit(body);
      assert.equal(answer.status, 200);
      assert.equal(answer.data.received, false);
      assert.deepEqual([answer.data.saved, answer.data.alerted], [true, true]);
      assert.match(answer.data.reference, /^PE-\w{8}$/);
      const record = (await saved(gateway)).find((entry) => entry.reference === answer.data.reference);
      assert.ok(record.receivedAt);
      // Nothing the app sent is missing. Only empty answers are left out.
      const given = Object.fromEntries(Object.entries(body).filter(([, value]) => value !== null && value !== false));
      assert.deepEqual(record.request, given);
      const [note] = telegram.state.sent;
      assert.equal(note.chat_id, '99');
      for (const part of [body.name, body.phone, answer.data.reference, 'NOT in the runtime']) assert.ok(note.text.includes(part), part);
    }
  });

  test('a runtime that is down, refuses or never answers is handled the same way', async () => {
    for (const [mode, words] of [['down', /MAY also have it/], ['reject', /NOT in the runtime/], ['unauthorized', /NOT in the runtime/], ['hang', /MAY also have it/]]) {
      runtime.state.mode = mode;
      telegram.state.sent.length = 0;
      const answer = await submit(fresh(fixtures.service_request));
      assert.deepEqual([answer.status, answer.data.received, answer.data.saved, answer.data.alerted], [200, false, true, true], mode);
      assert.match(telegram.state.sent[0].text, words, mode);
    }
    assert.match(gateway.output(), /Set the same PHOENIX_TELEGRAM_BOT_TOKEN on the runtime/);
  });

  test('a runtime that accepts after the bot gave up gets one copy, however often the customer retries', async () => {
    runtime.state.mode = 'slow';
    telegram.state.failFor = ['99'];
    const body = fresh(fixtures.service_request);
    for (let round = 0; round < 2; round += 1) await submit(body);
    assert.equal(runtime.state.requests.length, 1);
    telegram.state.failFor = [];
    assert.equal((await submit(body)).data.alerted, true);
    assert.equal(runtime.state.requests.length, 1);
  });

  test('when staff cannot be reached the customer is told to call, the count shows it, and a restart still delivers', async () => {
    const other = await startWith();
    try {
      telegram.state.failFor = ['99'];
      const answer = await submit(fresh(fixtures.maintenance_request), other);
      assert.equal(answer.status, 503);
      assert.equal(answer.success, false);
      assert.match(answer.error, /\(720\) 441-7499/);
      assert.deepEqual([answer.data.received, answer.data.saved, answer.data.alerted], [false, true, false]);
      assert.equal((await status(other)).undelivered, 1);
      assert.deepEqual((await (await fetch(`${other.url}/health`, { headers: { 'X-Phoenix-Token': TEST_GATEWAY_TOKEN } })).json()).staffAlerts, { configured: true, undelivered: 1 });
      assert.match(other.output(), /STAFF ALERT NOT DELIVERED/);
      await other.close();
      telegram.state.failFor = [];
      const again = await startWith({}, other.workspace);
      try {
        const sent = await telegram.waitForSent(1);
        assert.match(sent[0].text, new RegExp(`${answer.data.reference}[\\s\\S]*Gate code needed`));
        assert.equal((await status(again)).undelivered, 0);
      } finally {
        await again.close();
      }
    } finally {
      await other.close();
    }
  });

  test('with staff alerts off or wrong the bot says so loudly at startup and never claims staff know', async () => {
    await Promise.all([
      [{ PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '' }, /NOTIFY_CHAT_ID is not set/],
      [{ PHOENIX_MINIAPP_NOTIFY_CHAT_ID: 'the office' }, /is not a Telegram chat ID/],
      [{ PHOENIX_TELEGRAM_ENABLED: 'false' }, /Telegram is switched off/]
    ].map(async ([env, reason]) => {
      const quiet = await startWith(env);
      try {
        await until(() => /STAFF ALERTS ARE NOT WORKING/.test(quiet.output()), 'the warning');
        assert.match(quiet.output(), reason);
        await until(() => /NO PERSON IS TOLD/.test(quiet.output()), 'the start banner');
        const answer = await submit(fresh(fixtures.service_request), quiet);
        assert.deepEqual([answer.status, answer.data.received, answer.data.alerted], [503, false, false]);
        assert.equal((await saved(quiet))[0].request.phone, '(720) 555-0123');
        assert.equal((await status(quiet)).configured, false);
      } finally {
        await quiet.close();
      }
    }));
    telegram.state.failFor = ['98'];
    const unreachable = await startWith({ PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '98' });
    try {
      await until(() => /cannot open the staff chat/.test(unreachable.output()), 'the warning');
    } finally {
      await unreachable.close();
    }
  });

  test('when the file cannot be written the customer is told to call', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'phoenix-blocked-'));
    await writeFile(join(workspace, '.phoenix-intake'), 'a file where the folder should be');
    const blocked = await startWith({}, workspace);
    try {
      const answer = await submit(fresh(fixtures.service_request), blocked);
      assert.deepEqual([answer.status, answer.data.saved, answer.data.received], [503, false, false]);
      assert.match(telegram.state.sent[0].text, /could NOT be saved[\s\S]*Panel hums/);
    } finally {
      await blocked.close();
    }
  });

  test('photos, captions, contacts, places and files are all answered and reach staff', async () => {
    const photo = [{ file_id: 'small' }, { file_id: 'large' }];
    const cases = [
      [{ photo, caption: 'my panel is smoking, help' }, /POSSIBLE EMERGENCY[\s\S]*my panel is smoking/],
      [{ photo }, /photo/],
      [{ contact: { phone_number: '7205550123', first_name: 'Sample' } }, /Shared contact: Sample 7205550123/],
      [{ location: { latitude: 39.7, longitude: -104.9 } }, /39\.7, -104\.9/],
      [{ document: { file_id: 'd' } }, /file/],
      [{ voice: { file_id: 'v', duration: 2 } }, /voice message/],
      [{ dice: { value: 3 } }, /message/]
    ];
    let chat = 500;
    for (const [message, expected] of cases) {
      chat += 1;
      telegram.state.sent.length = 0;
      telegram.deliver(chat, message);
      const sent = await telegram.waitForSent(2);
      const reply = sent.find((m) => m.chat_id === String(chat));
      const note = sent.find((m) => m.chat_id === '99');
      assert.match(reply.text, /call 911/);
      assert.match(reply.text, /llame (primero )?al 911/);
      assert.match(reply.text, /saved your .* and alerted our staff/);
      assert.match(note.text, expected);
    }
    // The file itself goes too: two photos, the document and the voice message.
    assert.deepEqual(telegram.state.forwarded.map((f) => f.chat_id), ['99', '99', '99', '99']);
  });

  test('a file that could not be copied is tried again without a second note; one that never can be is reported', async () => {
    telegram.state.sent.length = 0;
    telegram.state.forwarded.length = 0;
    const photo = [{ file_id: 'p' }];
    telegram.state.forwardFails.push(500);
    telegram.deliver(540, { photo });
    await until(() => telegram.state.forwarded.length === 1, 'the second try');
    await until(() => telegram.state.sent.some((m) => m.chat_id === '540'), 'the reply');
    assert.equal(telegram.state.sent.filter((m) => m.chat_id === '99').length, 1);

    telegram.state.sent.length = 0;
    telegram.state.forwardFails.push(400);
    telegram.deliver(541, { photo });
    await until(() => telegram.state.sent.some((m) => m.chat_id === '541'), 'the reply');
    const notes = telegram.state.sent.filter((m) => m.chat_id === '99').map((m) => m.text);
    assert.equal(notes.length, 2);
    assert.match(notes[1], /PE-\w+[\s\S]*could not be copied/);
    assert.equal((await status()).undelivered, 0);
  });

  test('an album gets one reply; a photo that cannot reach staff says to call', async () => {
    for (const id of ['a', 'b']) telegram.deliver(520, { photo: [{ file_id: id }], media_group_id: 'g' });
    await telegram.waitForSent(3);
    assert.equal(telegram.state.sent.filter((m) => m.chat_id === '520').length, 1);
    telegram.state.sent.length = 0;
    telegram.state.failFor = ['99'];
    telegram.deliver(521, { photo: [{ file_id: 'c' }] });
    await until(() => telegram.state.sent.length === 1, 'the reply');
    assert.match(telegram.state.sent[0].text, /could not get your photo to our staff.*\(720\) 441-7499/);
  });

  test('danger words are answered with 911 first, even with the assistant down', async () => {
    model.state.mode = 'down';
    telegram.deliver(530, { text: 'There are sparks coming from my outlet' });
    await telegram.waitForSent(3);
    const replies = telegram.state.sent.filter((m) => m.chat_id === '530').map((m) => m.text);
    assert.match(replies[0], /Leave the area now and call 911 first/);
    assert.ok(telegram.state.sent.some((m) => m.chat_id === '99' && /POSSIBLE EMERGENCY/.test(m.text)));
    telegram.state.sent.length = 0;
    telegram.deliver(531, { text: '/service my panel is on fire' });
    await until(() => telegram.state.sent.some((m) => m.chat_id === '531'), 'the warning');
    assert.match(telegram.state.sent.find((m) => m.chat_id === '531').text, /call 911 first/);
    const chat = await fetch(`${gateway.url}/api/miniapp/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': signInitData() },
      body: JSON.stringify({ message: 'I smell gas near the generator' })
    });
    assert.equal(chat.status, 200);
    assert.match((await chat.json()).data.response, /call 911 first/);
  });

  test('no customer detail is ever written to the log', async () => {
    assert.ok(gateway.output().length > 1000);
    assert.doesNotMatch(gateway.output(), secrets);
  });
});
