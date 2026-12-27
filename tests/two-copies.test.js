/** Two copies of the bot with one token, and one that stood still. Only stand-ins, no real service or person. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { TelegramAdapter } from '../src/adapters/telegram-adapter.js';
import { claimWorkspace, lockPath } from '../src/one-copy.js';
import { configureToolRuntime, executeToolCall } from '../src/tools.js';
import { TEST_BOT_TOKEN, TEST_BOT_USERNAME, freePort, startGateway, startStandInModel, startStandInRuntime, startStandInTelegram } from './helpers/stand-ins.js';

const OPERATOR = 42;
const now = () => Math.floor(Date.now() / 1000);
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, what, limitMs = 15_000) {
  const deadline = Date.now() + limitMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await pause(10);
  }
}
const newFolder = () => mkdtemp(join(tmpdir(), 'phoenix-two-copies-'));

/** The real adapter in this process, on a stand-in Telegram of its own. */
async function adapterOn(t, options = {}, state = {}) {
  const telegram = await startStandInTelegram();
  Object.assign(telegram.state, { keepUntilConfirmed: true, holdMs: 5000 }, state);
  const heard = [];
  const adapter = new TelegramAdapter(
    { botToken: TEST_BOT_TOKEN, botUsername: TEST_BOT_USERNAME, apiBaseUrl: telegram.url, pollIntervalMs: 100 },
    async ({ text }) => { heard.push(text); return 'done'; },
    options
  );
  t.after(async () => {
    adapter.stopReceiving();
    await telegram.close();
  });
  /** Another copy, which never gives way: it asks again a moment after it was cut off. */
  const other = () => {
    let on = true;
    t.after(() => { on = false; });
    void (async () => {
      while (on) {
        await fetch(`${telegram.url}/bot/getUpdates`, { method: 'POST', body: new URLSearchParams({ timeout: '30' }) }).then((res) => res.text()).catch(() => {});
        await pause(150);
      }
    })();
  };
  return { telegram, adapter, heard, other };
}

/** Stand-ins of its own for one test, and real gateways on them. */
async function gateways(t) {
  const [telegram, runtime, model] = await Promise.all([startStandInTelegram(), startStandInRuntime(), startStandInModel()]);
  Object.assign(telegram.state, { keepUntilConfirmed: true, holdMs: 5000 });
  const running = [];
  t.after(async () => {
    await Promise.all(running.map((gateway) => gateway.kill()));
    await Promise.all([telegram, runtime, model].map((server) => server.close()));
  });
  const env = { PHOENIX_TELEGRAM_ENABLED: 'true', PHOENIX_TELEGRAM_API_BASE_URL: telegram.url, PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '99', PHOENIX_TELEGRAM_OPERATOR_CHAT_IDS: String(OPERATOR) };
  const sentTo = (id) => telegram.state.sent.filter((m) => m.chat_id === String(id));
  async function start(workspace) {
    const gateway = await startGateway({ runtimeUrl: runtime.url, modelUrl: model.url, workspace, env });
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
        PHOENIX_TELEGRAM_BOT_USERNAME: TEST_BOT_USERNAME, ANTHROPIC_AUTH_TOKEN: 'x', ANTHROPIC_BASE_URL: model.url, ...env
      }
    });
    let said = '';
    for (const out of [child.stdout, child.stderr]) out.on('data', (chunk) => { said += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 40_000);
    const code = await new Promise((done) => { child.once('exit', done); });
    clearTimeout(timer);
    return { code, said };
  }
  const listens = (gateway) => until(() => /TelegramAdapter initialized/.test(gateway.output()), 'the bot to listen');
  return { telegram, model, sentTo, start, runUntilExit, listens };
}

describe('two copies', { concurrency: true }, () => {
  test('one that did not look first gives way at the first clash. The clash never makes the library remove a webhook', async (t) => {
    const { telegram, adapter, other } = await adapterOn(t, { wasHereLately: true });
    await adapter.start();
    await until(() => adapter.listening, 'it to listen');
    other();
    await until(() => adapter.waiting, 'it to give way', 5000);
    assert.equal(adapter.listening, false);
    assert.ok(telegram.state.conflicts > 0);
    assert.equal(telegram.state.webhooksSet, 0);
  });

  test('the one that was here first goes on after a clash, but gives way to one that never does', async (t) => {
    const { telegram, adapter, other } = await adapterOn(t);
    await adapter.start();
    await until(() => adapter.listening, 'it to listen');
    other();
    await until(() => adapter.conflicts.length >= 3, 'three clashes');
    assert.equal(adapter.listening, true);
    await until(() => adapter.waiting, 'it to give way');
    assert.equal(telegram.state.webhooksSet, 0);
  });

  test('a message that goes away while a new copy looks was taken by another one, so the new one waits', async (t) => {
    const { telegram, adapter } = await adapterOn(t);
    telegram.deliver(501, { date: now(), text: 'do you do this' });
    await adapter.start();
    await until(() => telegram.state.polls >= 2, 'it to look');
    telegram.state.updates.shift();
    await until(() => adapter.waiting || adapter.listening, 'it to decide');
    assert.equal(adapter.waiting, true);
  });

  test('when the first look fails it looks again, and what waited is still from before the start', async (t) => {
    const { telegram, adapter } = await adapterOn(t, {}, { failOnce: ['getUpdates'] });
    telegram.deliver(501, { date: now(), text: 'do you do this' });
    await adapter.start();
    await until(() => adapter.listening, 'it to listen');
    assert.equal(adapter.waitedUpTo, 1);
  });

  test('nothing is asked before the bot has its port', async (t) => {
    let havePort;
    const { telegram, adapter } = await adapterOn(t, { mayListen: new Promise((resolve) => { havePort = resolve; }) });
    await adapter.start();
    await pause(300);
    assert.equal(telegram.state.polls, 0);
    havePort();
    await until(() => adapter.listening, 'it to listen');
  });

  test('while it listens, the mark that it was here is made again every minute', async (t) => {
    let marks = 0;
    const { adapter } = await adapterOn(t, { onListening: () => { marks += 1; } });
    await adapter.start();
    await until(() => marks === 1, 'the first mark');
    adapter.lastMark -= 60_000;
    await until(() => marks === 2, 'the second mark', 3000);
    await pause(700);
    assert.equal(marks, 2);
  });

  test('a start waits for a copy that takes 14 seconds to stop', async () => {
    const workspace = await newFolder();
    const first = await claimWorkspace(workspace);
    setTimeout(() => first.lock.close(), 14_000);
    let waits = 0;
    const second = await claimWorkspace(workspace, { onWait: () => { waits += 1; } });
    assert.equal(second.taken, undefined);
    assert.equal(waits, 1);
  });

  test('a second copy on the same folder stops, says why, and takes nothing. A killed copy never keeps the next one from starting', async (t) => {
    const { telegram, sentTo, start, runUntilExit, listens } = await gateways(t);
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

  test('two folders with one token: the first one goes on, the second one waits and says so, and takes over when it is alone', async (t) => {
    const { telegram, sentTo, start, listens } = await gateways(t);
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

describe('a copy that stood still', { concurrency: true }, () => {
  test('what Telegram answered before it stood still is not taken: another copy may have it', async () => {
    let adapter;
    let still = 0;
    let failure = null;
    const bot = Object.assign(new EventEmitter(), {
      getUpdates: async () => {
        adapter.lastBeat -= still;
        if (failure) throw failure;
        return [{ update_id: 7, message: { message_id: 1, chat: { id: OPERATOR }, text: 'restart the printer' } }];
      }
    });
    adapter = new TelegramAdapter({ botToken: '1:x' }, async () => 'done', { bot });
    assert.equal((await bot.getUpdates({ timeout: 30 })).length, 1);
    still = 5000;
    await assert.rejects(bot.getUpdates({ timeout: 30 }), /stood still/);
    // Cut off by the other copy meanwhile. With the 409 itself the library would ask again at once, and take messages.
    failure = Object.assign(new Error('409 Conflict'), { response: { statusCode: 409 } });
    await assert.rejects(bot.getUpdates({ timeout: 30 }), (error) => !error.response);
  });

  test('a request it had in hand meanwhile does not run, and the operator hears it. A customer is answered', async (t) => {
    const told = [];
    let adapter;
    const openMessages = {
      request: async () => {
        adapter.lastBeat -= 5000; // as if the process had been stopped here
        return { state: 'new', tell: async (_send, words) => { told.push(words); return true; }, close: () => {} };
      },
      begin: () => ({ finish: async () => {}, close: () => {} })
    };
    const isOperator = (id) => String(id) === String(OPERATOR);
    const { heard, telegram, ...made } = await adapterOn(t, { openMessages, isStaff: isOperator, isOperator });
    adapter = made.adapter;
    await adapter.start();
    await until(() => adapter.listening, 'it to listen');
    telegram.deliver(OPERATOR, { date: now(), text: 'restart the printer' });
    await until(() => told.length === 1, 'a word');
    assert.match(told[0], /"restart the printer"\. I may not have run it\. Check first\./);
    await until(() => adapter.listening, 'it to listen again');
    telegram.deliver(501, { date: now(), text: 'do you do this' });
    await until(() => telegram.state.sent.some((m) => m.chat_id === '501'), 'an answer');
    assert.deepEqual(heard, ['do you do this']);
  });

  test('it looks at once, and does not wait for the question that was under way', async (t) => {
    const { adapter } = await adapterOn(t, {}, { holdMs: 20_000 });
    await adapter.start();
    await until(() => adapter.listening, 'it to listen');
    await pause(300);
    adapter.lastBeat -= 5000;
    await until(() => !adapter.listening, 'it to notice');
    await until(() => adapter.listening, 'it to listen again', 8000);
  });

  test('SIGSTOP, another copy takes over, SIGCONT: it gives way, and no command runs twice', async (t) => {
    const { telegram, model, sentTo, start, listens } = await gateways(t);
    const first = await start();
    await listens(first);
    first.freeze();
    await listens(await start());
    for (let n = 0; n < 24; n += 1) {
      if (n === 6) first.wake();
      telegram.deliver(OPERATOR, { date: now(), text: `job ${n}` });
      telegram.deliver(501 + n, { date: now(), text: `question ${n}` });
      await pause(300);
    }
    await until(() => telegram.state.updates.length === 0, 'all to be taken');
    await pause(1000);
    const asked = model.state.requests.map(({ messages }) => messages.at(-1).content);
    for (let n = 0; n < 24; n += 1) {
      assert.equal(asked.filter((text) => text === `job ${n}`).length, 1, `job ${n}`);
      assert.equal(sentTo(501 + n).length, 1, `question ${n}`);
    }
    assert.match(first.output(), /stood still for a while/);
    assert.match(first.output(), /TELEGRAM MESSAGES ARE NOT TAKEN HERE/);
  });
});

test('the read and write tools refuse the lock of the running bot, by any name', async () => {
  const workspace = await newFolder();
  const { lock } = await claimWorkspace(workspace);
  configureToolRuntime({ workspace });
  await symlink(lockPath(workspace), join(workspace, 'other-name'));
  await writeFile(join(workspace, 'note.txt'), 'hello');
  for (const path of [lockPath(workspace), '.phoenix-intake/../.phoenix-intake/running.lock', 'other-name']) {
    await assert.rejects(executeToolCall('read', { path }), /lock of the running bot/, path);
    await assert.rejects(executeToolCall('write', { path, content: 'x' }), /lock of the running bot/, path);
  }
  assert.match(await executeToolCall('read', { path: 'note.txt' }), /hello/);
  lock.close();
});
