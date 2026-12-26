/**
 * Boots the real gateway and sends mini app requests through it to a stand-in
 * runtime and a stand-in AI model. Made-up customers only.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';

import {
  BOT_ROOT,
  TEST_GATEWAY_TOKEN,
  TEST_RUNTIME_TOKEN,
  signInitData,
  startGateway,
  startStandInModel,
  startStandInRuntime,
  startStandInTelegram
} from './helpers/stand-ins.js';

const fixtures = JSON.parse(
  await readFile(join(BOT_ROOT, 'tests/fixtures/miniapp-submissions.json'), 'utf8')
);

describe('mini app through the running gateway', () => {
  let runtime;
  let model;
  let gateway;
  let nextId = 0;

  before(async () => {
    runtime = await startStandInRuntime();
    model = await startStandInModel();
    gateway = await startGateway({ runtimeUrl: runtime.url, modelUrl: model.url });
  });
  after(async () => {
    await gateway?.close();
    await model?.close();
    await runtime?.close();
  });
  beforeEach(() => {
    runtime.state.mode = 'ok';
    runtime.state.requests.length = 0;
    model.state.mode = 'ok';
    model.state.requests.length = 0;
  });

  const freshId = () => `e2e-test-submission-${++nextId}`;
  const post = async (path, body, headers = { 'X-Telegram-Init-Data': signInitData() }) => {
    const response = await fetch(`${gateway.url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body)
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  const submit = (body, headers) => post('/api/miniapp/submit', body, headers);

  test('a service request reaches the runtime and the receipt comes back', async () => {
    const result = await submit(fixtures.service_request);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.data, {
      received: true,
      type: 'service_request',
      receipt: { receipt_id: 'R-1', status: 'accepted' }
    });
    const [sent] = runtime.state.requests;
    assert.equal(sent.url, '/v1/intake/service-request');
    assert.equal(sent.headers['x-phoenix-token'], TEST_RUNTIME_TOKEN);
    assert.equal(sent.headers['idempotency-key'].length, 64);
    assert.deepEqual(sent.body, {
      category: 'panels',
      urgency: 'this_week',
      property_type: 'commercial',
      description: 'Panel hums at night',
      name: 'Test Customer',
      phone: '(720) 555-0123',
      address: '100 Example St, Denver'
    });
  });

  test('a generator lead and a maintenance booking reach their own intake paths', async () => {
    assert.equal((await submit(fixtures.generator_lead)).status, 200);
    assert.equal((await submit(fixtures.maintenance_request)).status, 200);
    const [lead, booking] = runtime.state.requests;
    assert.equal(lead.url, '/v1/intake/generator-lead');
    assert.deepEqual(lead.body, {
      sqft: 2000,
      load_watts: 5300,
      coverage: 'managed_whole_home',
      name: 'Test Customer',
      phone: '(720) 555-0123'
    });
    assert.equal(booking.url, '/v1/intake/maintenance');
    assert.equal(booking.body.service_key, 'annual');
  });

  test('details the runtime has no field for are kept on the bot host', async () => {
    await submit({ ...fixtures.maintenance_request, submissionId: freshId() });
    const saved = await readFile(
      join(gateway.workspace, '.phoenix-sessions/miniapp-intake.jsonl'),
      'utf8'
    );
    const last = JSON.parse(saved.trim().split('\n').at(-1));
    assert.equal(last.details.notes, 'Gate code needed, please call first');
    assert.equal(last.details.preferredDate, '2030-06-03');
    assert.equal(last.details.preferredTime, 'morning');
  });

  test('a bad request is refused with a message per field and never forwarded', async () => {
    const result = await submit({
      ...fixtures.service_request,
      submissionId: freshId(),
      name: ' ',
      phone: '555',
      category: ''
    });
    assert.equal(result.status, 400);
    assert.equal(result.body.success, false);
    assert.deepEqual(Object.keys(result.body.data.fields).sort(), ['category', 'name', 'phone']);
    assert.equal(runtime.state.requests.length, 0);
  });

  test('broken JSON gets a clean 400, not a stack trace', async () => {
    const result = await submit('{"type":');
    assert.equal(result.status, 400);
    assert.equal(result.body.error, 'Request body is not valid JSON');
    assert.equal(runtime.state.requests.length, 0);
  });

  test('a repeated request is stored once and gets the same receipt', async () => {
    const body = { ...fixtures.service_request, submissionId: freshId() };
    const first = await submit(body);
    const second = await submit(body);
    assert.equal(second.status, 200);
    assert.equal(second.body.data.duplicate, true);
    assert.deepEqual(second.body.data.receipt, first.body.data.receipt);
    assert.equal(runtime.state.requests.length, 1);
  });

  test('two copies sent at the same moment are stored once', async () => {
    const body = { ...fixtures.service_request, submissionId: freshId() };
    const results = await Promise.all([submit(body), submit(body)]);
    assert.deepEqual(results.map((r) => r.status), [200, 200]);
    assert.equal(runtime.state.requests.length, 1);
  });

  test('a repeat after a restart is still recognised', async () => {
    const body = { ...fixtures.service_request, submissionId: freshId() };
    assert.equal((await submit(body)).status, 200);
    const again = await startGateway({
      runtimeUrl: runtime.url,
      modelUrl: model.url,
      workspace: gateway.workspace
    });
    try {
      const response = await fetch(`${again.url}/api/miniapp/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': signInitData() },
        body: JSON.stringify(body)
      });
      assert.equal((await response.json()).data.duplicate, true);
      assert.equal(runtime.state.requests.length, 1);
    } finally {
      await again.close();
    }
  });

  test('when the runtime is down the app is told so, and a retry then works', async () => {
    const body = { ...fixtures.service_request, submissionId: freshId() };
    runtime.state.mode = 'down';
    const failed = await submit(body);
    assert.equal(failed.status, 502);
    assert.equal(failed.body.success, false);
    assert.doesNotMatch(JSON.stringify(failed.body), /stand-in runtime/);
    runtime.state.mode = 'ok';
    const retried = await submit(body);
    assert.equal(retried.status, 200);
    assert.equal(retried.body.data.duplicate, undefined);
  });

  test('a runtime that never answers is cut off instead of hanging the app', async () => {
    runtime.state.mode = 'hang';
    const started = Date.now();
    const result = await submit({ ...fixtures.service_request, submissionId: freshId() });
    assert.equal(result.status, 502);
    assert.equal(result.body.error, 'Backend timeout');
    assert.ok(Date.now() - started < 5000);
  });

  test('requests without a real Telegram signature are refused', async () => {
    for (const headers of [
      {},
      { 'X-Telegram-Init-Data': 'hash=abc&user=1' },
      { 'X-Phoenix-Token': TEST_GATEWAY_TOKEN },
      { 'X-Phoenix-Token': TEST_GATEWAY_TOKEN, 'X-Telegram-Init-Data': 'hash=abc&user=1' },
      { 'X-Telegram-Init-Data': signInitData({ user: {} }) },
      { 'X-Telegram-Init-Data': signInitData({ botToken: '1:wrong' }) },
      { 'X-Telegram-Init-Data': signInitData({ authDate: Math.floor(Date.now() / 1000) - 7200 }) }
    ]) {
      for (const path of ['/api/miniapp/submit', '/api/miniapp/chat']) {
        assert.equal((await post(path, fixtures.service_request, headers)).status, 401);
      }
    }
    assert.equal(runtime.state.requests.length, 0);
    assert.equal(model.state.requests.length, 0);
  });

  test('a customer signature opens nothing but submit and chat', async () => {
    const headers = { 'X-Telegram-Init-Data': signInitData() };
    for (const path of ['/api/sessions', '/api/recovery', '/api/channels/status', '/api/miniapp/products']) {
      assert.equal((await fetch(`${gateway.url}${path}`, { headers })).status, 401, path);
    }
    assert.equal((await post('/api/chat', { message: 'hi' }, headers)).status, 401);
    const operator = await fetch(`${gateway.url}/api/channels/status`, {
      headers: { 'X-Phoenix-Token': TEST_GATEWAY_TOKEN }
    });
    assert.equal(operator.status, 200);
  });

  test('a customer question is answered without tools or private workspace notes', async () => {
    const result = await post('/api/miniapp/chat', { message: 'Do you install EV chargers?', sessionId: 'web-a' });
    assert.equal(result.status, 200);
    assert.match(result.body.data.response, /EV chargers/);
    const [sent] = model.state.requests;
    assert.equal(sent.tools, undefined);
    assert.match(sent.system, /customer/i);
    assert.doesNotMatch(sent.system, /executing commands/);
  });

  test('one customer can never land in another customer\'s conversation', async () => {
    const as = (id) => ({ 'X-Telegram-Init-Data': signInitData({ user: { id, first_name: 'T' } }) });
    await post('/api/miniapp/chat', { message: 'my private question', sessionId: 'same' }, as(2001));
    await post('/api/miniapp/chat', { message: 'hello', sessionId: 'same' }, as(2002));
    assert.doesNotMatch(JSON.stringify(model.state.requests.at(-1)), /my private question/);
  });

  test('bad and failed questions give an honest error with no internals', async () => {
    assert.equal((await post('/api/miniapp/chat', { message: '   ' })).status, 400);
    assert.equal((await post('/api/miniapp/chat', { message: 'x'.repeat(1001) })).status, 400);
    model.state.mode = 'down';
    const failed = await post('/api/miniapp/chat', { message: 'hello', sessionId: 'web-b' });
    assert.equal(failed.status, 502);
    assert.doesNotMatch(JSON.stringify(failed.body), /secret model detail/);
  });

  test('an allowed page on another origin can preflight and read errors', async () => {
    const cross = await startGateway({
      runtimeUrl: runtime.url,
      modelUrl: model.url,
      env: { PHOENIX_MINIAPP_ALLOWED_ORIGIN: 'https://miniapp.example' }
    });
    try {
      for (const path of ['/api/miniapp/submit', '/api/miniapp/chat']) {
        const preflight = await fetch(`${cross.url}${path}`, {
          method: 'OPTIONS',
          headers: { Origin: 'https://miniapp.example' }
        });
        assert.equal(preflight.status, 204);
        const refused = await fetch(`${cross.url}${path}`, {
          method: 'POST',
          headers: { Origin: 'https://miniapp.example', 'Content-Type': 'application/json' },
          body: '{}'
        });
        assert.equal(refused.status, 401);
        assert.equal(refused.headers.get('access-control-allow-origin'), 'https://miniapp.example');
      }
    } finally {
      await cross.close();
    }
  });
});

test('with the mini app switched off its routes do not exist', async () => {
  const gateway = await startGateway({
    runtimeUrl: 'http://127.0.0.1:9',
    env: { PHOENIX_MINIAPP_ENABLED: 'false' }
  });
  try {
    const signed = await fetch(`${gateway.url}/api/miniapp/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': signInitData() },
      body: JSON.stringify(fixtures.service_request)
    });
    assert.equal(signed.status, 401);
    const operator = await fetch(`${gateway.url}/api/miniapp/health`, {
      headers: { 'X-Phoenix-Token': TEST_GATEWAY_TOKEN }
    });
    assert.equal(operator.status, 404);
  } finally {
    await gateway.close();
  }
});

describe('Telegram through the running gateway', () => {
  let telegram;
  let runtime;
  let model;
  let gateway;
  before(async () => {
    [telegram, runtime, model] = await Promise.all([
      startStandInTelegram(), startStandInRuntime(), startStandInModel()
    ]);
    gateway = await startGateway({
      runtimeUrl: runtime.url,
      modelUrl: model.url,
      env: {
        PHOENIX_TELEGRAM_ENABLED: 'true',
        PHOENIX_TELEGRAM_API_BASE_URL: telegram.url,
        PHOENIX_TELEGRAM_MINIAPP_URL: 'https://miniapp.example/miniapp/',
        PHOENIX_TELEGRAM_OPERATOR_CHAT_IDS: '42',
        PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '99'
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

  test('channel status keeps its channel list under "channels"', async () => {
    const response = await fetch(`${gateway.url}/api/channels/status`, {
      headers: { 'X-Phoenix-Token': TEST_GATEWAY_TOKEN }
    });
    const status = await response.json();
    assert.deepEqual(status.channels, { telegram: { registered: true, ready: true } });
    assert.ok(Array.isArray(status.cronJobs));
  });

  test('a customer message gets one answer from an assistant with no tools', async () => {
    telegram.deliver(7, { text: 'Do you install EV chargers?' });
    const sent = await telegram.waitForSent(1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].chat_id, '7');
    assert.equal(model.state.requests[0].tools, undefined);
  });

  test('a listed operator keeps the full assistant', async () => {
    telegram.deliver(42, { text: 'status' });
    await telegram.waitForSent(1);
    assert.ok(model.state.requests[0].tools.some((tool) => tool.name === 'exec'));
  });

  test('a customer never sees why the assistant failed', async () => {
    model.state.mode = 'down';
    telegram.deliver(8, { text: 'hello' });
    const [sent] = await telegram.waitForSent(1);
    assert.match(sent.text, /Sorry/);
    assert.doesNotMatch(sent.text, /secret model detail/);
  });

  test('an accepted request sends one staff note, and a repeat sends none', async () => {
    const send = () => fetch(`${gateway.url}/api/miniapp/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': signInitData() },
      body: JSON.stringify(fixtures.maintenance_request)
    });
    assert.equal((await send()).status, 200);
    assert.equal((await send()).status, 200);
    const sent = await telegram.waitForSent(1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].chat_id, '99');
    assert.match(sent[0].text, /Gate code needed/);
  });

  test('a request sent from a keyboard-button launch is saved and confirmed', async () => {
    telegram.deliver(9, {
      web_app_data: { button_text: 'Open', data: JSON.stringify(fixtures.service_request) }
    });
    const sent = await telegram.waitForSent(2);
    assert.deepEqual(sent.map((message) => message.chat_id).sort(), ['9', '99']);
    const saved = await readFile(
      join(gateway.workspace, '.phoenix-sessions/miniapp-fallback-9.jsonl'), 'utf8'
    );
    assert.match(saved, /Panel hums at night/);
    // It is only saved: without signed data the runtime would refuse it.
    const reply = sent.find((message) => message.chat_id === '9').text;
    assert.match(reply, /saved/i);
    assert.match(reply, /not booked/i);
  });

  test('the same keyboard-button request delivered twice is saved and noted once', async () => {
    const data = JSON.stringify({ ...fixtures.maintenance_request, submissionId: 'keyboard-repeat-1' });
    telegram.deliver(10, { web_app_data: { button_text: 'Open', data } });
    await telegram.waitForSent(2);
    telegram.deliver(10, { web_app_data: { button_text: 'Open', data } });
    const sent = await telegram.waitForSent(3);
    assert.deepEqual(sent.map((message) => message.chat_id).sort(), ['10', '10', '99']);
    const saved = await readFile(
      join(gateway.workspace, '.phoenix-sessions/miniapp-fallback-10.jsonl'), 'utf8'
    );
    assert.equal(saved.trim().split('\n').length, 1);
  });

  test('a request only saved from the keyboard button does not block the real one', async () => {
    const body = { ...fixtures.service_request, submissionId: 'keyboard-then-signed-1' };
    telegram.deliver(1001, { web_app_data: { button_text: 'Open', data: JSON.stringify(body) } });
    await telegram.waitForSent(2);
    const before = runtime.state.requests.length;
    const response = await fetch(`${gateway.url}/api/miniapp/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': signInitData() },
      body: JSON.stringify(body)
    });
    const { data } = await response.json();
    assert.equal(data.duplicate, undefined);
    assert.equal(data.received, true);
    assert.equal(runtime.state.requests.length, before + 1);
  });

  test('a bad keyboard-button request is not saved and says what to fix', async () => {
    telegram.deliver(11, {
      web_app_data: { button_text: 'Open', data: JSON.stringify({ ...fixtures.service_request, phone: '555' }) }
    });
    const sent = await telegram.waitForSent(1);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /not sent.*10-digit phone number/is);
    await assert.rejects(readFile(
      join(gateway.workspace, '.phoenix-sessions/miniapp-fallback-11.jsonl'), 'utf8'
    ), { code: 'ENOENT' });
  });
});
