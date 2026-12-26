/**
 * After a crash or a stop an operator hears once what became of a request, only one copy of the bot answers, and what an
 * operator wrote before the start does not run. Only stand-ins, no real service or person.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { TelegramAdapter } from '../src/adapters/telegram-adapter.js';
import { IntakeLedger } from '../src/intake-ledger.js';
import { OpenMessages } from '../src/open-messages.js';
import { TEST_BOT_TOKEN, TEST_BOT_USERNAME, freePort, startGateway, startStandInModel, startStandInRuntime, startStandInTelegram } from './helpers/stand-ins.js';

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
  /** One that is not expected to stay. */
  async function runUntilExit(workspace, port) {
    const child = spawn(process.execPath, ['src/index.js'], {
      cwd: new URL('..', import.meta.url),
      env: {
        PATH: process.env.PATH, HOME: workspace, PHOENIX_CONFIG_PATH: join(workspace, 'none.json'), PHOENIX_ENV_FILE: '', PHOENIX_WORKSPACE: workspace,
        PHOENIX_PORT: String(port), PHOENIX_LOG_FILE: join(workspace, 'second.log'), PHOENIX_TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
        PHOENIX_TELEGRAM_BOT_USERNAME: TEST_BOT_USERNAME, ANTHROPIC_AUTH_TOKEN: 'x', ANTHROPIC_BASE_URL: model.url, ...env()
      }
    });
    let said = '';
    for (const out of [child.stdout, child.stderr]) out.on('data', (chunk) => { said += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    const code = await new Promise((done) => { child.once('exit', done); });
    clearTimeout(timer);
    return { code, said };
  }
  const listens = (gateway) => until(() => /TelegramAdapter initialized/.test(gateway.output()), 'the bot to listen');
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
    assert.match(sentTo(OPERATOR)[1], /could not finish sending you an answer. If you have it, nothing is missing. If not, check what was done/);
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
    assert.match(sentTo(OPERATOR)[0], /from before I started, so I did not run it: "restart the printer x+"\. If you still want it, send it again\./);
    assert.ok(sentTo(OPERATOR)[0].length < 350, 'shortened');
    assert.match(sentTo(501)[0], /Stand-in answer/);
    telegram.deliver(OPERATOR, { date: now(), text: 'restart the printer' });
    await until(() => sentTo(OPERATOR).length === 2, 'the answer');
    assert.match(sentTo(OPERATOR)[1], /Stand-in answer/);
    assert.doesNotMatch(gateway.output(), /printer x/, 'the words are not in the log');
    await pause(300); // crossed off
    await gateway.kill();
    await start(gateway.workspace);
    await pause(700);
    assert.equal(sentTo(OPERATOR).length, 2);
  });

  test('a second copy on the same folder stops, says why, and takes nothing. A killed copy never keeps the next one from starting', async () => {
    let gateway = await start();
    await listens(gateway);
    const { code, said } = await runUntilExit(gateway.workspace, await freePort());
    assert.equal(code, 1, said);
    assert.match(said, /THIS COPY OF THE BOT STOPS: another copy is already running on the same workspace/);
    assert.doesNotMatch(said, /TelegramAdapter initialized/);
    // Another folder, but the port of the first one, as when the whole folder was copied.
    const onPort = await runUntilExit(await newFolder(), new URL(gateway.url).port);
    assert.equal(onPort.code, 1, onPort.said);
    assert.match(onPort.said, /THIS COPY OF THE BOT STOPS: port \d+ cannot be used \(EADDRINUSE\)/);
    assert.equal(telegram.state.conflicts, 0, 'neither asked for messages');
    telegram.deliver(501, { date: now(), text: 'do you do this' });
    await until(() => sentTo(501).length > 0, 'the answer');

    await gateway.kill();
    const began = Date.now();
    gateway = await start(gateway.workspace);
    await listens(gateway);
    assert.ok(Date.now() - began < 5000, 'at once');
  });

  test('two folders with one token: the first one goes on, the second one waits and says so, and takes over when it is alone', async () => {
    telegram.state.holdMs = 5000;
    const first = await start();
    await listens(first);
    const second = await start();
    await until(() => /TELEGRAM MESSAGES ARE NOT TAKEN HERE/.test(second.output()), 'the second one to say so');
    for (let n = 0; n < 3; n += 1) {
      telegram.deliver(501 + n, { date: now(), text: 'do you do this' });
      await until(() => sentTo(501 + n).length > 0, 'an answer');
    }
    assert.doesNotMatch(second.output(), /TelegramAdapter initialized/);
    await until(() => telegram.state.updates.length === 0, 'Telegram to hear that the first one has them');
    await first.kill();
    await until(() => /TelegramAdapter initialized/.test(second.output()), 'the second one to take over', 30_000);
    telegram.deliver(510, { date: now(), text: 'do you do this' });
    await until(() => sentTo(510).length > 0, 'an answer from the second one');
    await pause(500);
    assert.deepEqual([501, 502, 503, 510].map((id) => sentTo(id).length), [1, 1, 1, 1], 'nobody gets two');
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
    await open.compact();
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
});
