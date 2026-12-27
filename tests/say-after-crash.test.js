/**
 * After a crash or a stop an operator hears once what became of a request, only one copy of the bot answers, and what an
 * operator wrote before the start does not run. Only stand-ins, no real service or person.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { TelegramAdapter } from '../src/adapters/telegram-adapter.js';
import { IntakeLedger } from '../src/intake-ledger.js';
import { OpenMessages } from '../src/open-messages.js';
import { TEST_BOT_USERNAME, startGateway, startStandInModel, startStandInRuntime, startStandInTelegram } from './helpers/stand-ins.js';

const OPERATOR = 42;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, what, limitMs = 15_000) {
  const deadline = Date.now() + limitMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await pause(10);
  }
}
const newFolder = () => mkdtemp(join(tmpdir(), 'phoenix-after-crash-'));
const STOPPED = 'I stopped in the middle of your request. Check what was done, then send it again.';
const now = () => Math.floor(Date.now() / 1000);

describe('through the running gateway', () => {
  let telegram;
  let runtime;
  let model;
  let running;
  const sentTo = (id) => telegram.state.sent.filter((m) => m.chat_id === String(id)).map((m) => m.text);
  const env = () => ({
    PHOENIX_TELEGRAM_ENABLED: 'true', PHOENIX_TELEGRAM_API_BASE_URL: telegram.url, PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '99', PHOENIX_TELEGRAM_OPERATOR_CHAT_IDS: String(OPERATOR)
  });
  async function start(workspace, more = {}) {
    const gateway = await startGateway({ runtimeUrl: runtime.url, modelUrl: model.url, workspace, env: { ...env(), ...more } });
    running.push(gateway);
    return gateway;
  }
  beforeEach(async () => {
    running = [];
    [telegram, runtime, model] = await Promise.all([startStandInTelegram(), startStandInRuntime(), startStandInModel()]);
    telegram.state.keepUntilConfirmed = true;
  });
  afterEach(async () => {
    await Promise.all(running.map((gateway) => gateway.kill()));
    await Promise.all([telegram, runtime, model].map((server) => server.close()));
  });

  test('kill -9 while the AI is thinking: the operator hears it once, and nothing runs again', async () => {
    model.state.delayMs = 30_000;
    let gateway = await start();
    telegram.deliver(OPERATOR, { date: now(), text: 'restart the printer' });
    await until(() => model.state.requests.length === 1, 'the request');
    await until(() => telegram.state.updates.length === 0, 'Telegram to hear that the bot has it');
    await gateway.kill();
    assert.deepEqual(sentTo(OPERATOR), []);
    for (let starts = 0; starts < 2; starts += 1) {
      gateway = await start(gateway.workspace);
      await until(() => sentTo(OPERATOR).length > 0, 'a word to the operator');
      await pause(700);
      await gateway.kill();
    }
    assert.deepEqual(sentTo(OPERATOR), [STOPPED]);
    assert.equal(JSON.parse(telegram.state.sent.find((m) => m.text === STOPPED).reply_parameters).message_id, 2, 'as a reply to the request');
    assert.equal(model.state.requests.length, 1, 'it ran once');
    assert.doesNotMatch(readFileSync(join(gateway.workspace, '.phoenix-intake', 'open-messages.jsonl'), 'utf8'), /printer/, 'its words are not kept');
  });

  test('killed while the answer is on its way: one word that is true whether it arrived or not. Answered long before: nothing', async () => {
    let gateway = await start();
    telegram.deliver(OPERATOR, { date: now(), text: 'restart the printer' });
    await until(() => sentTo(OPERATOR).length === 1, 'the answer');
    await pause(300);
    telegram.state.hangFor = [String(OPERATOR)];
    telegram.deliver(OPERATOR, { date: now(), text: 'restart the scanner' });
    await until(() => model.state.requests.length === 2, 'the second request');
    await pause(500);
    await gateway.kill();
    telegram.state.hangFor = [];
    gateway = await start(gateway.workspace);
    await until(() => sentTo(OPERATOR).length > 1, 'a word');
    await pause(700);
    assert.equal(sentTo(OPERATOR).length, 2);
    assert.match(sentTo(OPERATOR)[1], /could not finish sending you an answer. If you have all of it, nothing is missing. If not, check what was done/);
  });

  test('a normal stop waits for a quick answer, and says the same as after a crash when it takes long', async () => {
    model.state.delayMs = 1500;
    let gateway = await start();
    telegram.deliver(OPERATOR, { date: now(), text: 'restart the printer' });
    await until(() => model.state.requests.length === 1, 'the request');
    await gateway.close();
    assert.match(sentTo(OPERATOR).join(), /Stand-in answer/);

    model.state.delayMs = 30_000;
    gateway = await start(gateway.workspace);
    telegram.deliver(OPERATOR, { date: now(), text: 'restart the scanner' });
    await until(() => model.state.requests.length === 2, 'the second request');
    await gateway.close();
    assert.deepEqual(sentTo(OPERATOR).slice(1), [STOPPED], 'before it ends');
    gateway = await start(gateway.workspace);
    await pause(700);
    assert.deepEqual(sentTo(OPERATOR).slice(1), [STOPPED]);
    assert.equal(model.state.requests.length, 2);
  });

  test('what an operator wrote before the start does not run, and they hear which. A customer is answered, and so is what comes after', async () => {
    telegram.deliver(OPERATOR, { date: now() - 1, text: `restart the printer ${'x'.repeat(300)}` });
    telegram.deliver(501, { date: now() - 1, text: 'do you do this' });
    const gateway = await start();
    await until(() => sentTo(OPERATOR).length > 0 && sentTo(501).length > 0, 'the replies');
    assert.match(sentTo(OPERATOR)[0], /from before I started: "restart the printer x+"\. I may not have run it\. Check first\. If you still want it, send it again\./);
    assert.ok(sentTo(OPERATOR)[0].length < 350, 'shortened');
    assert.match(sentTo(501)[0], /Stand-in answer/);
    telegram.deliver(OPERATOR, { date: now(), text: 'restart the printer' });
    await until(() => sentTo(OPERATOR).length === 2, 'the answer');
    assert.match(sentTo(OPERATOR)[1], /Stand-in answer/);
    assert.doesNotMatch(gateway.output(), /printer x/, 'the words are not in the log');
    await pause(300); // crossed off
    await gateway.kill();
    // The same folder a moment later: no other copy can have taken it.
    telegram.deliver(OPERATOR, { date: now() - 1, text: 'restart the scanner' });
    await start(gateway.workspace);
    await until(() => sentTo(OPERATOR).length > 2, 'a word about the third');
    await pause(700);
    assert.equal(sentTo(OPERATOR).length, 3);
    assert.match(sentTo(OPERATOR)[2], /from before I started, so I did not run it: "restart the scanner"\. If you still want it/);
  });
});

describe('one copy on one folder', () => {
  test('no lock left behind, broken or impossible to use keeps the bot from starting', async () => {
    const { claimWorkspace } = await import('../src/one-copy.js');
    const workspace = await newFolder();
    const first = await claimWorkspace(workspace);
    assert.equal(first.taken, undefined);
    assert.equal(first.lately, false);
    first.lock.close();
    // The file is still there, as after a kill or a reboot.
    const second = await claimWorkspace(workspace, { waitMs: 0 });
    assert.equal(second.taken, undefined);
    assert.equal(second.lately, false, 'a file alone does not say that a bot was listening');
    await second.mark();
    second.lock.close();
    const copied = join(await newFolder(), 'copy');
    await cp(workspace, copied, { recursive: true });
    assert.equal((await claimWorkspace(copied, { waitMs: 0 })).taken, undefined);
    assert.equal((await claimWorkspace(workspace, { waitMs: 0 })).lately, true);

    const broken = await newFolder();
    await mkdir(join(broken, '.phoenix-intake'));
    await writeFile(join(broken, '.phoenix-intake', 'running.lock'), 'not a lock at all, only words '.repeat(100));
    const third = await claimWorkspace(broken, { waitMs: 0 });
    assert.equal(third.taken, undefined);
    assert.ok(third.problem);
    const noFolder = join(await newFolder(), 'file');
    await writeFile(noFolder, '');
    assert.ok((await claimWorkspace(noFolder, { waitMs: 0 })).problem);
  });
});

describe('the word to the operator', () => {
  const request = { channel: 'Telegram', chatId: '42', messageId: '7', uid: 'u7' };
  const records = (workspace) => new OpenMessages({ workspace, ledger: new IntakeLedger({}), handOver: async () => ({ safe: true }) });
  const refused = (statusCode) => Object.assign(new Error('refused'), statusCode ? { response: { statusCode } } : {});
  async function cutShort() {
    const workspace = await newFolder();
    assert.equal((await records(workspace).request(request)).state, 'new');
    return workspace;
  }

  test('Telegram did not take it: said again later. It may have arrived, or the bot is blocked: not again', async () => {
    for (const [error, again] of [[refused(500), true], [refused(429), true], [new Error('Error: connect ECONNREFUSED'), true], [refused(403), false], [new Error('Error: ESOCKETTIMEDOUT'), false]]) {
      const workspace = await cutShort();
      const open = records(workspace);
      assert.equal(await open.tellUntold(async () => { throw error; }), !again, error.message);
      for (const later of [open, records(workspace)]) {
        const heard = [];
        await later.tellUntold(async (about, words) => { heard.push([about.chatId, about.messageId, words]); });
        // The one that was told in this run has nothing left for the next.
        assert.deepEqual(heard, again && later === open ? [['42', '7', STOPPED]] : [], error.message);
      }
    }
  });

  test('it is not said while the disk cannot take it that it was said, or it would come at every start', async () => {
    const workspace = await cutShort();
    const open = records(workspace);
    const write = open.write.bind(open);
    open.write = async () => { throw new Error('disk full'); };
    const heard = [];
    const send = async (_about, words) => { heard.push(words); };
    assert.equal(await open.tellUntold(send), false);
    assert.deepEqual(heard, []);
    open.write = write;
    assert.equal(await open.tellUntold(send), true);
    assert.deepEqual(heard, [STOPPED]);
    await records(workspace).tellUntold(send);
    assert.equal(heard.length, 1);
  });

  test('answered while the disk was full: crossed off with the next line, so nobody hears that it was cut short', async () => {
    const workspace = await newFolder();
    const open = records(workspace);
    const one = await open.request(request);
    const write = open.write.bind(open);
    open.write = async () => { throw new Error('disk full'); };
    await one.finish();
    one.close();
    open.write = write;
    await (await open.request({ ...request, messageId: '8', uid: 'u8' })).finish();
    while (open.writing) await open.writing;
    const heard = [];
    await records(workspace).tellUntold(async (_about, words) => { heard.push(words); });
    assert.deepEqual(heard, []);
  });

  test('a clock that is a little off changes nothing for a message that comes in now', async () => {
    const heard = [];
    const ran = [];
    const bot = Object.assign(new EventEmitter(), { sendMessage: async (_chat, text) => { heard.push(text); } });
    new TelegramAdapter({ botToken: '1:x' }, async ({ text }) => { ran.push(text); return 'done'; }, {
      bot, openMessages: records(await newFolder()), isStaff: () => true, isOperator: () => true
    });
    const bring = (id, date, text) => bot.emit('message', { message_id: id, date, chat: { id: OPERATOR }, from: { id: OPERATOR }, text });
    bring(1, now() - 20, 'the clock of the bot is 20 seconds fast');
    bring(2, now() + 20, 'or slow');
    bring(3, now() - 600, 'ten minutes old');
    await until(() => heard.length === 3, 'the replies');
    assert.deepEqual(ran.sort(), ['or slow', 'the clock of the bot is 20 seconds fast']);
    assert.match(heard.find((text) => text !== 'done'), /did not run it: "ten minutes old"/);
  });

  test('a request that was not saved in time is crossed off, so nobody hears later that it was cut short', async () => {
    const workspace = await newFolder();
    const open = records(workspace);
    const write = open.write.bind(open);
    let diskGoesOn;
    const hangs = new Promise((resolve) => { diskGoesOn = resolve; });
    open.write = async (text) => { await hangs; await write(text); };
    assert.equal((await open.request(request)).state, 'unsaved');
    diskGoesOn();
    while (open.writing) await open.writing;
    const heard = [];
    await records(workspace).tellUntold(async (_about, words) => { heard.push(words); });
    assert.deepEqual(heard, []);
  });

  test('nothing is said about a request while it is still under way', async () => {
    const open = records(await newFolder());
    const one = await open.request(request, 'skipped');
    assert.equal(await one.tell(async () => { throw refused(500); }, 'not run'), false);
    const heard = [];
    const send = async (_about, words) => { heard.push(words); };
    await open.tellUntold(send);
    assert.deepEqual(heard, []);
    one.close();
    await open.tellUntold(send);
    assert.equal(heard.length, 1);
  });

  /** The adapter with a bot that is only an object. `failures` are thrown first, one for each message it is to send. */
  async function adapterWith({ failures = [], ...options }) {
    const heard = [];
    const bot = Object.assign(new EventEmitter(), {
      getMe: async () => ({ id: 1, username: TEST_BOT_USERNAME }), startPolling: async () => {}, stopPolling: async () => {},
      sendMessage: async (_chat, text) => {
        if (failures.length > 0) throw failures.shift();
        heard.push(text);
      }
    });
    const adapter = new TelegramAdapter({ botToken: '1:x', botUsername: TEST_BOT_USERNAME }, async () => 'done', {
      bot, openMessages: records(await newFolder()), isStaff: () => true, isOperator: () => true, ...options
    });
    return { adapter, heard, ask: (date = now()) => bot.emit('message', { message_id: 1, date, chat: { id: OPERATOR }, from: { id: OPERATOR }, text: 'restart the printer' }) };
  }
  const FAILED = /could not finish sending you an answer/;

  test('an answer that failed is never followed by "try again"', async () => {
    const { heard, ask } = await adapterWith({ failures: [refused(500)] });
    ask();
    await until(() => heard.length > 0, 'a word');
    assert.match(heard[0], FAILED);
    assert.doesNotMatch(heard[0], /try again/);
  });

  test('when nothing at all could be sent, the operator hears it a minute later, and when that fails a minute after that', async (t) => {
    const nothing = () => new Error('Error: connect ECONNREFUSED');
    const { adapter, heard, ask } = await adapterWith({ failures: [nothing(), nothing(), nothing()] });
    let planned = 0;
    const later = adapter._tellLater.bind(adapter);
    adapter._tellLater = () => { later(); planned += 1; };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    ask();
    const reached = async (check, what) => { // `until` would wait for a timer
      const deadline = Date.now() + 5000;
      while (!check()) {
        assert.ok(Date.now() < deadline, what);
        await new Promise((done) => setImmediate(done));
      }
    };
    for (const minute of [1, 2]) {
      await reached(() => planned >= minute && adapter.openMessages.underWay.size === 0, `plan ${minute}`);
      assert.deepEqual(heard, []);
      t.mock.timers.tick(60_000);
    }
    await reached(() => heard.length > 0, 'a word');
    assert.match(heard[0], FAILED);
  });

  test('staff who are not operators get an answer to what they wrote before the start', async () => {
    const { heard, ask } = await adapterWith({ isOperator: () => false });
    ask(now() - 600);
    await until(() => heard.length > 0, 'the answer');
    assert.deepEqual(heard, ['done']);
  });
});
