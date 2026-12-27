/**
 * Nothing is lost in a crash: every message is on the disk before Telegram hears that the bot has it,
 * and staff notes go out also while the bot keeps dying. Only stand-ins, no real service or person.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, mock, test } from 'node:test';

import { TelegramAdapter } from '../src/adapters/telegram-adapter.js';
import { DANGER_WORDS } from '../src/alert-rules.js';
import { createWhatsAppMessageHandler } from '../src/channel-handlers.js';
import { createMediaHandler, createStaffDesk, createStaffSender } from '../src/customer-messages.js';
import { IntakeLedger } from '../src/intake-ledger.js';
import { IntakeStore, SentStore } from '../src/intake-store.js';
import { OpenMessages } from '../src/open-messages.js';
import { StaffAlerts } from '../src/staff-alerts.js';
import { slowDisk } from './helpers/slow-disk.js';
import { startGateway, startStandInModel, startStandInRuntime, startStandInTelegram } from './helpers/stand-ins.js';

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, what, limitMs = 15_000) {
  const deadline = Date.now() + limitMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await pause(10);
  }
}
const newFolder = () => mkdtemp(join(tmpdir(), 'phoenix-crash-'));
const NO_REPLY = /customer may have had no answer/;

describe('through the running gateway', () => {
  let telegram;
  let runtime;
  let model;
  let gateway;
  const sentTo = (id) => telegram.state.sent.filter((m) => m.chat_id === String(id)).map((m) => m.text);
  const notes = (words) => sentTo(99).filter((note) => note.includes(words));
  const start = (workspace, env = {}) => startGateway({
    runtimeUrl: runtime.url, modelUrl: model.url, workspace,
    env: { PHOENIX_TELEGRAM_ENABLED: 'true', PHOENIX_TELEGRAM_API_BASE_URL: telegram.url, PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '99', ...env }
  });
  const stop = async () => {
    await gateway?.kill();
    await Promise.all([telegram, runtime, model].map((server) => server?.close()));
  };
  beforeEach(async () => {
    await stop();
    [telegram, runtime, model] = await Promise.all([startStandInTelegram(), startStandInRuntime(), startStandInModel()]);
  });
  after(stop);

  const form = (n) => JSON.stringify({
    type: 'service_request', category: 'panels', urgency: 'flexible', name: 'Sample', phone: '(720) 555-0100',
    address: '100 Example St, Denver', notes: `number ${n}.`, submissionId: `sample-form-${n}`
  });
  const kinds = [
    (n) => ({ photo: [{ file_id: 'f' }], caption: `number ${n}.` }),
    (n) => ({ contact: { phone_number: '1', first_name: `number ${n}.` } }),
    (n) => ({ document: { file_id: 'f' }, caption: `number ${n}.` }),
    (n) => ({ text: `do you do this, number ${n}.` }),
    (n) => ({ web_app_data: { data: form(n) } }),
    (n) => ({ voice: { file_id: 'f', duration: 3 }, caption: `number ${n}.` }),
    (n) => ({ text: `/service number ${n}.` })
  ];

  test('Telegram hears "I have these" only when every kind of message is on the disk. After kill -9 at that moment staff get each one', async () => {
    const workspace = await newFolder();
    const onDisk = () => ['requests', 'open-messages'].map((name) => {
      try { return readFileSync(join(workspace, '.phoenix-intake', `${name}.jsonl`), 'utf8'); } catch { return ''; }
    }).join('\n');
    const missing = [];
    let confirmed = 0;
    telegram.state.keepUntilConfirmed = true;
    model.state.delayMs = 30_000;
    telegram.state.onConfirmed = (updates) => {
      confirmed += updates.length;
      const saved = onDisk();
      missing.push(...updates.map(({ message }) => /number \d+\./.exec(JSON.stringify(message))[0]).filter((words) => !saved.includes(words)));
    };
    for (let n = 0; n < 96; n += 1) telegram.deliver(1000 + n, kinds[n % kinds.length](n));
    gateway = await start(workspace, slowDisk(20));
    await until(() => confirmed > 0, 'the bot to say that it has them');
    await gateway.kill();
    assert.deepEqual(missing, [], 'not on the disk when the bot said that it has them');

    gateway = await start(workspace);
    // Most are in a note at once. The rest is gathered, one note a minute, so for those the saved note counts.
    const notesOnDisk = () => readFileSync(join(workspace, '.phoenix-intake', 'requests.jsonl'), 'utf8');
    await until(() => Array.from({ length: 96 }, (_, n) => n).every((n) => notesOnDisk().includes(`number ${n}.`)), 'a note of every message');
    await until(() => notes('number').length >= 50, 'the notes in the staff chat');
  });

  test('the note for a photo, a contact or a form that waited over a crash says that the customer may have had no reply', async () => {
    telegram.state.keepUntilConfirmed = true;
    telegram.state.failFor = ['99'];
    let confirmed = 0;
    telegram.state.onConfirmed = (updates) => { confirmed += updates.length; };
    gateway = await start();
    telegram.deliver(501, { photo: [{ file_id: 'f' }], caption: 'number 1.' });
    telegram.deliver(502, { contact: { phone_number: '1', first_name: 'number 2.' } });
    telegram.deliver(503, { web_app_data: { data: form(3) } });
    await until(() => confirmed === 3, 'the messages to be taken');
    await gateway.kill(); // the replies wait up to 4 seconds for the staff note
    assert.equal(sentTo(501).length + sentTo(502).length + sentTo(503).length, 0);
    telegram.state.failFor = [];
    gateway = await start(gateway.workspace);
    for (const n of [1, 2, 3]) {
      await until(() => notes(`number ${n}.`).length > 0, `note ${n}`);
      assert.match(notes(`number ${n}.`)[0], NO_REPLY);
    }
    await until(() => telegram.state.forwarded.length === 1, 'the picture');
    await pause(300); // written down that staff have them
    // This one is answered, and the staff note goes out after the next crash: nothing of the kind is said.
    telegram.state.failFor = ['99'];
    telegram.deliver(504, { photo: [{ file_id: 'f' }], caption: 'number 4.' });
    await until(() => sentTo(504).length === 1, 'the reply');
    await pause(300);
    await gateway.kill();
    telegram.state.failFor = [];
    gateway = await start(gateway.workspace);
    await until(() => notes('number 4.').length > 0, 'the note');
    assert.doesNotMatch(notes('number 4.')[0], NO_REPLY);
    await pause(300);
    for (const n of [1, 2, 3, 4]) assert.deepEqual(notes(`number ${n}.`).slice(1), [], `${n} once`);
  });

  test('a photo that Telegram brings again after the crash is answered then, truthfully, and staff get one note', async () => {
    telegram.state.failFor = ['99'];
    gateway = await start();
    const photo = { message_id: 7, photo: [{ file_id: 'f' }], caption: 'number 1.' };
    telegram.deliver(501, photo);
    const journal = () => readFileSync(join(gateway.workspace, '.phoenix-intake', 'requests.jsonl'), 'utf8');
    await until(() => { try { return journal().includes('number 1.'); } catch { return false; } }, 'the record');
    await gateway.kill();
    telegram.state.failFor = [];
    gateway = await start(gateway.workspace);
    telegram.deliver(501, photo);
    await until(() => sentTo(501).length === 1, 'the reply');
    assert.match(sentTo(501)[0], /We saved your photo and alerted our staff/);
    await pause(300);
    assert.equal(notes('number 1.').length, 1);
  });
});

describe('an operator can run commands on the host, so nothing an operator asks for runs twice', () => {
  const OPERATOR = 42;
  let servers = [];
  let gateway;
  after(async () => { await gateway?.kill(); await Promise.all(servers.map((server) => server.close())); });

  for (const when of ['long after it was answered, while Telegram is slow to take the menu of a customer', 'before Telegram heard that the bot has it']) {
    test(`a crash ${when}`, async () => {
      await gateway?.kill();
      await Promise.all(servers.map((server) => server.close()));
      const [telegram, runtime, model] = servers = await Promise.all([startStandInTelegram(), startStandInRuntime(), startStandInModel()]);
      const start = (workspace) => startGateway({
        runtimeUrl: runtime.url, modelUrl: model.url, workspace,
        env: { PHOENIX_TELEGRAM_ENABLED: 'true', PHOENIX_TELEGRAM_API_BASE_URL: telegram.url, PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '99', PHOENIX_TELEGRAM_OPERATOR_CHAT_IDS: String(OPERATOR) }
      });
      const told = () => telegram.state.sent.filter((m) => m.chat_id === String(OPERATOR)).map((m) => m.text);
      telegram.state.keepUntilConfirmed = true;
      const slow = when.startsWith('long');
      gateway = await start();
      model.state.delayMs = slow ? 0 : 30_000; // the other one is killed before the answer
      if (slow) {
        telegram.state.hangFor = ['101'];
        telegram.deliver(101, { text: '/start' });
      }
      telegram.deliver(OPERATOR, { text: 'restart the printer' });
      await until(() => model.state.requests.length === 1, 'the request');
      if (slow) {
        await until(() => told().length === 1, 'the answer');
        await pause(1500);
      }
      await gateway.kill();
      assert.equal(telegram.state.updates.some(({ message }) => message.chat.id === OPERATOR), true, 'Telegram will bring it again');
      telegram.state.hangFor = [];
      telegram.state.sent.length = 0;
      model.state.delayMs = 0;
      gateway = await start(gateway.workspace);
      if (!slow) await until(() => told().length > 0, 'a word to the operator');
      await pause(1000);
      assert.equal(model.state.requests.length, 1, 'it ran once');
      // Answered: nothing more to say.
      assert.deepEqual(told(), slow ? [] : ['I stopped in the middle of your request. Check what was done, then send it again.']);
      assert.doesNotMatch(readFileSync(join(gateway.workspace, '.phoenix-intake', 'open-messages.jsonl'), 'utf8'), /printer/, 'its words are not kept');
      // The same words sent as a new message are a new request.
      await until(() => /TelegramAdapter initialized/.test(gateway.output()), 'the bot to listen');
      telegram.deliver(OPERATOR, { text: 'restart the printer' });
      await until(() => model.state.requests.length === 2, 'the new one');
    });
  }

  test('when it cannot be written down it does not run, and the operator is asked to send it again', async () => {
    const workspace = await newFolder();
    const openMessages = new OpenMessages({ workspace, ledger: new IntakeLedger({}), handOver: async () => ({ safe: true }) });
    openMessages.write = async () => { throw new Error('disk full'); };
    const heard = [];
    const ran = [];
    const bot = Object.assign(new EventEmitter(), { sendMessage: async (_chat, text) => { heard.push(text); } });
    new TelegramAdapter({ botToken: '1:x' }, async ({ text }) => { ran.push(text); return 'done'; }, { bot, openMessages, isStaff: () => true, isOperator: () => true });
    bot.emit('message', { message_id: 1, date: 1, chat: { id: OPERATOR }, from: { id: OPERATOR }, text: 'restart the printer' });
    await until(() => heard.length === 1, 'the reply');
    assert.deepEqual(ran, []);
    assert.match(heard[0], /was not run.*send it again/i);
  });
});

describe('what the bot tells Telegram', () => {
  /** The real adapter on a stand-in client that keeps its place in the list the way the real one does. */
  function adapter({ begin, mediaHandler = async () => 'ok' }) {
    const it = { asked: [], heard: [], updates: [] };
    const bot = Object.assign(new EventEmitter(), {
      getUpdates: async ({ offset }) => { it.asked.push(offset); return it.updates.filter(({ update_id: id }) => id >= offset); },
      sendMessage: async (_chat, text) => { it.heard.push(text); }
    });
    it.adapter = new TelegramAdapter({ botToken: '1:x' }, async () => 'answer', { bot, mediaHandler, openMessages: { begin } });
    let next = 0;
    it.poll = async () => {
      const updates = await bot.getUpdates({ offset: next, timeout: 30 });
      for (const update of updates) {
        next = update.update_id + 1;
        bot.emit('message', update.message);
      }
      return updates.map(({ update_id: id }) => id);
    };
    it.bring = (id) => it.updates.push({ update_id: id, message: { message_id: id, date: 1, chat: { id }, from: { id }, photo: [{ file_id: 'f' }] } });
    return it;
  }
  const track = (written) => ({ earlier: Promise.resolve(), saved: written, written, finish: async () => {}, failed: async () => {}, close() {} });

  test('a disk that does not take a message: new ones are still heard, and Telegram keeps the message until it was dealt with', async () => {
    let answer;
    const it = adapter({
      begin: ({ messageId }) => track(messageId === '1' ? new Promise(() => {}) : Promise.resolve(true)),
      mediaHandler: ({ messageId }) => (messageId === '1' ? new Promise((done) => { answer = () => done('late'); }) : 'ok')
    });
    it.bring(1);
    assert.deepEqual(await it.poll(), [1]);
    it.bring(2);
    assert.deepEqual(await it.poll(), [2], 'the new one is heard, and the first one is not handled twice');
    assert.equal(it.asked.at(-1), 1, 'Telegram was not told that the bot has number 1');
    answer();
    await until(() => it.heard.includes('late'), 'the answer');
    await pause(20);
    assert.deepEqual(await it.poll(), []);
    assert.equal(it.asked.at(-1), 3);
  });

  test('a message with nothing to write down, such as a plain /start, is kept by Telegram until it was answered', async () => {
    const it = adapter({ begin: () => { throw new Error('not for this one'); } });
    let send;
    it.adapter.bot.sendMessage = () => new Promise((done) => { send = done; });
    it.updates.push({ update_id: 5, message: { message_id: 5, date: 1, chat: { id: 5 }, from: { id: 5 }, text: '/start' } });
    await it.poll();
    await it.poll();
    assert.equal(it.asked.at(-1), 5);
    send();
    await pause(20);
    await it.poll();
    assert.equal(it.asked.at(-1), 6);
  });
});

test('WhatsApp: the note for a photo that waited over a crash says so too', async () => {
  const workspace = await newFolder();
  const run = (reachable) => {
    const it = { notes: [] };
    it.alerts = new StaffAlerts({
      waitMs: 2000, retryMs: [600_000],
      send: createStaffSender({ staffChatId: () => '99', sendMessage: async (_chat, text) => { if (!reachable) throw new Error('not reachable'); it.notes.push(text); }, forwardMessage: async () => {} })
    });
    it.ledger = new IntakeLedger({ store: new IntakeStore(workspace), alerts: it.alerts });
    it.pass = createStaffDesk({ ledger: it.ledger });
    it.open = new OpenMessages({ workspace, ledger: it.ledger, handOver: it.pass });
    it.handle = createWhatsAppMessageHandler(async () => 'answer', {}, { passToStaff: it.pass, openMessages: it.open, mediaHandler: createMediaHandler({ passToStaff: it.pass, isOperator: () => false }) });
    return it;
  };
  const first = run(false);
  void first.handle({ chatId: '5@c.us', from: '5', id: 'a', body: 'my old panel', mediaKind: 'photo', reply: async () => {} });
  await until(() => first.alerts.lastError, 'the first try');
  const second = run(true);
  await second.open.load();
  await until(() => second.notes.length === 1, 'the note');
  assert.match(second.notes[0], /photo[\s\S]*my old panel/);
  assert.match(second.notes[0], NO_REPLY);
  // All of it is over before the next tests put a stand-in clock in place, which could not clear a real timer.
  await until(() => readFileSync(join(workspace, '.phoenix-intake', 'requests.jsonl'), 'utf8').includes('"alerted"'), 'the record of it');
  await pause(50);
});

describe('staff notes while the bot keeps dying', () => {
  // The clock moves only when the test says so, so a busy computer changes nothing.
  const MINUTE = 60_000;
  const GROUP_TAKES = 20;
  const settle = async () => { for (let n = 0; n < 30; n += 1) await new Promise((done) => { setImmediate(done); }); };
  beforeEach((t) => { mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 }); t.after?.(() => mock.timers.reset()); });

  /** A staff chat, a disk, and one life of the bot after another. */
  function world({ sendMs = 200 } = {}) {
    const it = { sent: [], refused: 0, lines: [], sentLog: null, life: null, id: 0 };
    it.advance = async (ms) => {
      for (let gone = 0; gone < ms; gone += 100) { mock.timers.tick(100); await settle(); }
    };
    it.start = async () => {
      const life = { alive: true };
      const never = new Promise(() => {});
      const telegram = async (text) => {
        if (!life.alive) return never;
        const minute = it.sent.filter(({ at }) => Date.now() - at < MINUTE);
        if (minute.length >= GROUP_TAKES) {
          it.refused += 1;
          throw Object.assign(new Error('Too Many Requests'), { response: { body: { parameters: { retry_after: 5 } } } });
        }
        it.sent.push({ at: Date.now(), text });
        await new Promise((done) => { setTimeout(done, sendMs); });
        return life.alive ? undefined : never;
      };
      life.alerts = new StaffAlerts({
        send: createStaffSender({ staffChatId: () => '99', sendMessage: async (_chat, text) => telegram(text), forwardMessage: async () => telegram('(a copied file)') }),
        sentStore: { load: async () => it.sentLog, save: async (list) => { if (life.alive) it.sentLog = structuredClone(list); } }
      });
      const store = { load: async () => structuredClone(it.lines), append: async (line) => { if (!life.alive) await never; it.lines.push(structuredClone(line)); } };
      life.ledger = new IntakeLedger({ store, alerts: life.alerts });
      life.pass = createStaffDesk({ ledger: life.ledger });
      it.life = life;
      await life.ledger.load();
      await settle();
    };
    it.kill = () => { it.life.alive = false; clearTimeout(it.life.alerts.timer); it.life.alerts.pump = () => {}; };
    it.write = (text, what = 'contact') => { it.id += 1; void it.life.pass({ channel: 'Telegram', chatId: `c${it.id}`, messageId: '1', what, text }); };
    it.count = (words) => it.sent.filter(({ text }) => text.includes(words)).length;
    it.busiest = () => Math.max(...it.sent.map(({ at }) => it.sent.filter((one) => one.at >= at && one.at < at + MINUTE).length));
    /** What an older version, or a run that could not reach the staff chat, leaves behind. */
    it.leave = async (count) => {
      await it.start();
      it.life.alerts.problem = () => 'not reachable';
      for (let n = 0; n < count; n += 1) it.write(`waiting ${n}.`);
      await settle();
      it.kill();
    };
    return it;
  }

  test('30 notes wait and the bot dies every 25 seconds: all are out within 5 minutes, not over what Telegram takes, and danger at once', async () => {
    const it = world();
    await it.leave(30);
    const began = Date.now();
    let out = null;
    for (let life = 0; life < 20; life += 1) {
      await it.advance(1500); // until it is up again
      await it.start();
      await it.advance(10_000);
      it.write(`new ${life}.`);
      const wrote = Date.now();
      it.write(`there is a fire, danger ${life}.`, DANGER_WORDS);
      await it.advance(1000);
      assert.equal(it.count(`danger ${life}.`), 1, 'danger goes at once');
      assert.ok(it.sent.find(({ text }) => text.includes(`danger ${life}.`)).at - wrote <= 100);
      await it.advance(14_000);
      it.kill(); // 25 seconds
      if (!out && Array.from({ length: 30 }, (_, n) => it.count(`waiting ${n}.`)).every(Boolean)) out = Date.now() - began;
    }
    assert.ok(out !== null && out <= 5 * MINUTE, `out after ${out} ms, ${it.count('waiting')} notes`);
    for (let life = 0; life < 14; life += 1) assert.ok(it.count(`new ${life}.`) >= 1, `new ${life}`);
    assert.ok(it.busiest() <= GROUP_TAKES && it.refused === 0, `${it.busiest()} in one minute, ${it.refused} refused`);
    const copies = it.sent.length - new Set(it.sent.map(({ text }) => text)).size;
    assert.ok(copies <= 2, `${copies} second copies`);
  });

  test('it dies while notes are on their way, every time: the others still get their turn', async () => {
    const it = world({ sendMs: 1000 });
    await it.leave(18);
    for (let life = 0; life < 8; life += 1) {
      await it.start();
      await it.advance(500);
      it.kill();
      await it.advance(MINUTE);
    }
    for (let n = 0; n < 18; n += 1) assert.ok(it.count(`waiting ${n}.`) >= 1, `waiting ${n}`);
  });

  test('what went out just before the crash still counts, although nobody could write down that it arrived', async () => {
    const it = world({ sendMs: 1000 });
    await it.leave(40);
    for (let life = 0; life < 6; life += 1) {
      await it.start();
      await it.advance(300);
      it.kill();
    }
    assert.ok(it.sent.length > 0 && it.sent.length <= 12, `${it.sent.length} in 2 seconds`);
  });
});

test('the count of what was sent is on the disk, and holds nothing about a customer', async () => {
  const workspace = await newFolder();
  const store = new SentStore(workspace);
  assert.equal(await store.load(), null);
  await Promise.all([store.save([{ at: 1, ids: ['a'] }]), store.save([{ at: 1, ids: ['a'] }, { at: 2, look: true, ids: ['b'] }])]);
  assert.deepEqual(await new SentStore(workspace).load(), [{ at: 1, ids: ['a'] }, { at: 2, look: true, ids: ['b'] }]);
});

test('notes that come together are written together, so on a slow disk a danger note does not wait for 95 others', async () => {
  const store = new IntakeStore(await newFolder());
  const real = store.write.bind(store);
  let writes = 0;
  store.write = async (...what) => { writes += 1; await pause(20); return real(...what); };
  await Promise.all(Array.from({ length: 96 }, (_, n) => store.append({ n })));
  assert.ok(writes <= 2, `${writes} writes`);
  assert.deepEqual((await store.load()).map(({ n }) => n), Array.from({ length: 96 }, (_, n) => n), 'all of them, in order');
  store.write = async () => { throw new Error('disk full'); };
  const results = await Promise.allSettled([store.append({ n: 1 }), store.append({ n: 2 }), store.append({ n: 3 })]);
  assert.deepEqual(results.map(({ status }) => status), Array(3).fill('rejected'), 'nobody is told that it was saved');
  store.write = real;
  await store.append({ n: 96 });
  assert.equal((await store.load()).length, 97);
});
