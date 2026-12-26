import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';

import { TelegramAdapter } from '../src/adapters/telegram-adapter.js';
import { AgentRunner } from '../src/agent.js';
import { startGateway, startStandInModel, startStandInRuntime, startStandInTelegram } from './helpers/stand-ins.js';

const text = (value) => ({ type: 'text', text: value });

/** A runner whose model gives these answers in turn, then keeps repeating the last. */
function runner(answers, options = {}) {
  const calls = [];
  const logs = [];
  const agent = new AgentRunner({
    clientOptions: { authToken: 'stand-in' }, forCustomer: true,
    logger: (level, event, meta) => logs.push({ event, ...meta }), ...options
  });
  agent.client = {
    messages: {
      create: async (payload) => {
        calls.push(payload);
        return { usage: { input_tokens: 10, output_tokens: 5 }, ...answers[Math.min(calls.length, answers.length) - 1] };
      }
    }
  };
  return { agent, calls, logs, ask: () => agent.run([{ role: 'user', content: 'hi' }]) };
}

test('every finish that is not a tool call stops after one call and is answered kindly', async () => {
  for (const stop_reason of ['refusal', 'max_tokens', 'model_context_window_exceeded', 'pause_turn', 'end_turn', 'something_new', null]) {
    const { ask, calls } = runner([{ stop_reason, content: [] }]);
    const result = await ask();
    assert.equal(calls.length, 1, String(stop_reason));
    assert.match(result.text, /sorry/i, String(stop_reason));
    assert.match(result.text, /\(720\) 441-7499/, String(stop_reason));
    assert.doesNotMatch(result.text, /iteration|limit|token/i, String(stop_reason));
  }
});

test('a tool finish with no tool in it also stops', async () => {
  const { ask, calls } = runner([{ stop_reason: 'tool_use', content: [text('Let me see.')] }]);
  await ask();
  assert.equal(calls.length, 1);
});

test('a cut-off answer keeps its whole sentences and says where to get the rest', async () => {
  const { ask, calls } = runner([{ stop_reason: 'max_tokens', content: [text('We install chargers. Most take 2.5 hours. The next st')] }]);
  const result = await ask();
  assert.equal(calls.length, 1);
  assert.match(result.text, /^We install chargers\. Most take 2\.5 hours\.\n\n.*\(720\) 441-7499/);
  assert.doesNotMatch(result.text, /The next st/);
  assert.deepEqual(result.generatedTurns, [{ role: 'assistant', content: [text(result.text)] }]);
});

test('a cut-off answer always fits in one chat message', async () => {
  for (const stop_reason of ['max_tokens', 'end_turn']) {
    const { ask } = runner([{ stop_reason, content: [text('This is one sentence. '.repeat(800))] }]);
    const result = await ask();
    assert.ok(result.text.length <= 4096, `${stop_reason} ${result.text.length}`);
    assert.match(result.text, /441-7499/);
  }
});

test('an answer cut off inside a tool call never leaves half a tool call in the conversation', async () => {
  const { ask } = runner([{ stop_reason: 'max_tokens', content: [text('Checking. '), { type: 'tool_use', id: 't', name: 'x', input: {} }] }], { forCustomer: false });
  assert.doesNotMatch(JSON.stringify((await ask()).generatedTurns), /tool_use/);
});

test('what a declined answer had already said is not shown', async () => {
  const { ask } = runner([{ stop_reason: 'refusal', content: [text('Half of something. ')] }]);
  assert.doesNotMatch((await ask()).text, /Half/);
});

test('an operator is told what happened and keeps the whole cut-off text', async () => {
  const cut = runner([{ stop_reason: 'max_tokens', content: [text('One. Two thi')] }], { forCustomer: false });
  assert.match((await cut.ask()).text, /^One\. Two thi[\s\S]*cut off/);
  const declined = runner([{ stop_reason: 'refusal', content: [] }], { forCustomer: false });
  assert.match((await declined.ask()).text, /declined/);
});

test('spend is added up over every call, and tools still run', async () => {
  const { ask, calls, logs } = runner([
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'look', input: {} }] },
    { stop_reason: 'refusal', content: [], usage: { input_tokens: 7, output_tokens: 1, cache_read_input_tokens: 3 } }
  ], { executeToolCall: async () => 'seen' });
  const result = await ask();
  assert.equal(calls.length, 2);
  assert.deepEqual(result.usage, { calls: 2, inputTokens: 20, outputTokens: 6 });
  assert.equal(logs.filter((entry) => entry.event === 'agent_iteration_result')[0].inputTokens, 10);
});

test('an answer too long for one Telegram message is sent in parts with nothing lost', async () => {
  const handlers = new Map();
  const sent = [];
  const bot = { on: (name, handler) => handlers.set(name, handler), sendMessage: async (_chat, part) => { sent.push(part); } };
  const answer = `${'A line of an answer.\n'.repeat(400)}${'x'.repeat(5000)} 🔥 end`;
  new TelegramAdapter({ botToken: 'test' }, async () => answer, { bot });
  await handlers.get('message')({ chat: { id: 5 }, from: { id: 5 }, text: 'hi' });
  assert.ok(sent.length > 1);
  assert.ok(sent.every((part) => part.length <= 4096 && part.trim()));
  assert.equal(sent.join('').replace(/\s/g, ''), answer.replace(/\s/g, ''));
});

describe('through the running gateway', () => {
  let telegram;
  let runtime;
  let model;
  let gateway;
  before(async () => {
    [telegram, runtime, model] = await Promise.all([startStandInTelegram(), startStandInRuntime(), startStandInModel()]);
    gateway = await startGateway({
      runtimeUrl: runtime.url, modelUrl: model.url,
      env: { PHOENIX_TELEGRAM_ENABLED: 'true', PHOENIX_TELEGRAM_API_BASE_URL: telegram.url }
    });
  });
  after(async () => {
    await gateway?.close();
    await Promise.all([telegram, runtime, model].map((server) => server?.close()));
  });
  beforeEach(() => {
    telegram.state.sent.length = 0;
    model.state.requests.length = 0;
  });

  test('a declined question costs one call, and does not spoil the next one', async () => {
    Object.assign(model.state, { stopReason: 'refusal', text: '' });
    telegram.deliver(601, { text: 'a question it will not take' });
    const [sent] = await telegram.waitForSent(1);
    assert.match(sent.text, /441-7499/);
    assert.doesNotMatch(sent.text, /iteration/);
    assert.equal(model.state.requests.length, 1);

    Object.assign(model.state, { stopReason: 'end_turn', text: 'Yes, we do.' });
    telegram.deliver(601, { text: 'Do you install lights?' });
    await telegram.waitForSent(2);
    // A declined turn left in the conversation makes the model decline the rest too.
    assert.deepEqual(model.state.requests[1].messages, [{ role: 'user', content: 'Do you install lights?' }]);
    const kept = await readFile(join(gateway.workspace, '.phoenix-sessions/telegram-customer-601.jsonl'), 'utf8');
    assert.match(kept, /a question it will not take/);
  });
});
