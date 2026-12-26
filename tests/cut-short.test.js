/** What the AI gets about an operator's request that a crash or a stop cut short. Only stand-ins, no real service or person. */
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { CUT_SHORT, missingCutShortLines, withCutShortLines } from '../src/cut-short.js';
import { startGateway, startStandInModel, startStandInRuntime, startStandInTelegram } from './helpers/stand-ins.js';

const OPERATOR = 42;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, what, limitMs = 15_000) {
  const deadline = Date.now() + limitMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await pause(10);
  }
}

/** What the AI provider asks for: the user first, then by turns, and after each tool call its result. */
function assertAllowed(messages) {
  messages.forEach(({ role, content }, at) => {
    assert.equal(role, at % 2 === 0 ? 'user' : 'assistant', `the role of number ${at}: ${JSON.stringify(messages)}`);
    const blocks = (one, type) => (Array.isArray(one?.content) ? one.content.filter((block) => block.type === type) : []);
    const calls = blocks({ content }, 'tool_use').map(({ id }) => id);
    if (role === 'assistant') assert.deepEqual(blocks(messages[at + 1], 'tool_result').map((block) => block.tool_use_id), calls);
  });
  assert.equal(messages.at(-1).role, 'user');
}

describe('through the running gateway', { concurrency: false }, () => {
  let telegram;
  let runtime;
  let model;
  let gateway;
  async function start(workspace) {
    gateway = await startGateway({
      runtimeUrl: runtime.url, modelUrl: model.url, workspace,
      env: { PHOENIX_TELEGRAM_ENABLED: 'true', PHOENIX_TELEGRAM_API_BASE_URL: telegram.url, PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '99', PHOENIX_TELEGRAM_OPERATOR_CHAT_IDS: String(OPERATOR) }
    });
    await until(() => /TelegramAdapter initialized/.test(gateway.output()), 'the bot to listen');
  }
  const ask = (text) => telegram.deliver(OPERATOR, { date: Math.floor(Date.now() / 1000), text });
  const conversation = () => readFileSync(join(gateway.workspace, '.phoenix-sessions', `telegram-${OPERATOR}.jsonl`), 'utf8');
  const linesSaved = () => conversation().split(CUT_SHORT).length - 1;
  const said = (messages) => messages.map(({ role, content }) => [role, typeof content === 'string' ? content : content.map((block) => block.text).join('')]);
  /** Ask something else, and resolve what the AI got with it. */
  async function next() {
    model.state.delayMs = 0;
    const before = model.state.requests.length;
    ask('what is the weather');
    await until(() => model.state.requests.length > before, 'the next request');
    const { messages } = model.state.requests[before];
    assertAllowed(messages);
    return messages;
  }
  beforeEach(async () => {
    [telegram, runtime, model] = await Promise.all([startStandInTelegram(), startStandInRuntime(), startStandInModel()]);
    telegram.state.keepUntilConfirmed = true;
    model.state.delayMs = 30_000;
    await start();
  });
  afterEach(async () => {
    await gateway.kill();
    await Promise.all([telegram, runtime, model].map((server) => server.close()));
  });
  const CUT = [['user', 'restart the printer'], ['assistant', CUT_SHORT], ['user', 'what is the weather']];

  test('killed while the AI is thinking: the line is saved at the next start, once however often it starts', async () => {
    ask('restart the printer');
    await until(() => model.state.requests.length === 1 && telegram.state.updates.length === 0, 'the request');
    await gateway.kill();
    assert.equal(linesSaved(), 0);
    for (let starts = 0; starts < 2; starts += 1) {
      await start(gateway.workspace);
      await until(() => linesSaved() > 0, 'the line');
      if (starts === 0) await gateway.kill();
    }
    assert.deepEqual(said(await next()), CUT);
    await until(() => conversation().includes('Stand-in answer'), 'the answer');
    assert.equal((await next()).length, 5);
    assert.equal(linesSaved(), 1);
  });

  test('killed after the command ran: the AI is told that parts may have been done, and does not get the request as an open one', async () => {
    const done = join(gateway.workspace, 'done.txt');
    model.state.toolCalls = [`echo ran >> ${done}`];
    ask('restart the printer');
    await until(() => model.state.requests.length === 2, 'the request after the command');
    assert.ok(existsSync(done));
    await until(() => telegram.state.updates.length === 0, 'Telegram to hear that the bot has it');
    await gateway.kill();
    await start(gateway.workspace);
    assert.deepEqual(said(await next()), CUT);
    assert.equal(linesSaved(), 1);
    assert.equal(readFileSync(done, 'utf8'), 'ran\n');
  });

  test('a normal stop saves the line before the bot ends', async () => {
    ask('restart the printer');
    await until(() => model.state.requests.length === 1, 'the request');
    await gateway.close();
    assert.equal(linesSaved(), 1);
    await start(gateway.workspace);
    assert.deepEqual(said(await next()), CUT);
    assert.equal(linesSaved(), 1);
  });

  test('killed just before the line is saved, when the operator was told already: the AI gets it all the same, and it is saved then', async () => {
    ask('restart the printer');
    await until(() => model.state.requests.length === 1 && telegram.state.updates.length === 0, 'the request');
    await gateway.kill();
    const open = join(gateway.workspace, '.phoenix-intake', 'open-messages.jsonl');
    const { key, ts } = JSON.parse(readFileSync(open, 'utf8').trim().split('\n').find((line) => line.includes('"asked"')));
    appendFileSync(open, `${JSON.stringify({ event: 'finished', key, ts })}\n`);
    await start(gateway.workspace);
    await pause(300);
    assert.equal(linesSaved(), 0);
    assert.deepEqual(said(await next()), CUT);
    assert.equal(linesSaved(), 1);
  });
});

describe('the lines', () => {
  const user = (requestId, content = `do ${requestId}`) => ({ role: 'user', content, requestId });
  const answer = (requestId) => ({ role: 'assistant', content: [{ type: 'text', text: `did ${requestId}` }], requestId });
  const call = (requestId) => ({ role: 'assistant', content: [{ type: 'tool_use', id: `t-${requestId}`, name: 'exec', input: {} }], requestId });
  const result = (requestId) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `t-${requestId}`, content: 'ok' }], requestId });
  const none = new Set();
  /** What the AI gets with one more request, now and after the lines are saved: the same. */
  function check(entries, running = none) {
    const lines = missingCutShortLines(entries, running);
    const saved = [...entries, ...lines];
    assert.deepEqual(missingCutShortLines(saved, running), [], 'once');
    assert.deepEqual(withCutShortLines(saved, running), withCutShortLines(entries, running));
    if (running.size === 0) assertAllowed([...withCutShortLines(saved, running), user('next')]);
    return lines.map(({ requestId }) => requestId);
  }

  test('one for each request without an answer, wherever it stands and wherever its answer broke off', () => {
    assert.deepEqual(check([]), []);
    assert.deepEqual(check([user('a'), answer('a')]), []);
    assert.deepEqual(check([user('a'), call('a'), result('a'), answer('a')]), []);
    assert.deepEqual(check([user('a')]), ['a']);
    assert.deepEqual(check([user('a'), user('b')]), ['a', 'b']);
    assert.deepEqual(check([user('a'), user('b'), answer('b'), user('c'), answer('c')]), ['a']);
    assert.deepEqual(check([user('a'), call('a')]), ['a']);
    assert.deepEqual(check([user('a'), call('a'), result('a')]), ['a']);
  });

  test('none for a request that is being answered now, for an error saved by an older version, and for one that was answered after its line', () => {
    assert.deepEqual(check([user('a'), user('b')], new Set(['b'])), ['a']);
    assert.deepEqual(check([user('a'), { role: 'assistant', content: 'Sorry', error: true }]), []);
    const [line] = missingCutShortLines([user('a')], none);
    assert.deepEqual(withCutShortLines([user('a'), line, answer('a')], none), [user('a'), answer('a')]);
  });
});
