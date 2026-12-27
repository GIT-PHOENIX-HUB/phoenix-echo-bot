/**
 * Stand-ins for everything the bot talks to. Nothing here reaches a real
 * service, a real customer or a real phone.
 */
import { createHmac, randomInt } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BOT_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const TEST_BOT_TOKEN = '1234567890:stand-in-bot-token';
export const TEST_BOT_USERNAME = 'stand_in_test_bot';
export const TEST_GATEWAY_TOKEN = 'stand-in-gateway-token-only-for-tests';
export const TEST_RUNTIME_TOKEN = 'stand-in-runtime-token';

/** Sign Telegram init data the way Telegram does, for a made-up customer. */
export function signInitData({
  botToken = TEST_BOT_TOKEN,
  user = { id: 1001, first_name: 'Test', username: 'test_customer' },
  authDate = Math.floor(Date.now() / 1000)
} = {}) {
  const values = new URLSearchParams({
    auth_date: String(authDate),
    query_id: 'stand-in-query',
    user: JSON.stringify(user)
  });
  const check = [...values.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  values.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  return values.toString();
}

function readJson(req) {
  return new Promise((resolveBody) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolveBody(null);
      }
    });
  });
}

async function listen(server) {
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return server.address().port;
}

function closer(server) {
  return () => new Promise((done) => {
    server.closeAllConnections();
    server.close(done);
  });
}

/**
 * Stand-in for the Phoenix runtime intake. The real runtime lives in another
 * repository; this copies its request shapes and its placeholder answers.
 * `mode`: 'scaffold' is what the runtime does today. 'ok' is a runtime that stores
 * requests, which does not exist yet. Also 'down' (500), 'reject' (422),
 * 'unauthorized' (401), 'slow' (accepts after the bot gave up) and 'hang'.
 */
const PLACEHOLDER_ANSWERS = {
  '/v1/intake/service-request': { queued: true, eta: '4 business hours' },
  '/v1/intake/generator-lead': { lead: true, sizing: {} },
  '/v1/intake/maintenance': { booked: true, catalog: [] }
};
export async function startStandInRuntime() {
  const state = { mode: 'ok', requests: [] };
  const required = {
    '/v1/intake/service-request': ['category', 'urgency', 'property_type', 'name', 'phone'],
    '/v1/intake/generator-lead': ['sqft', 'load_watts', 'coverage', 'name', 'phone'],
    '/v1/intake/size': ['sqft', 'load_watts', 'coverage'],
    '/v1/intake/maintenance': ['service_key', 'name', 'phone']
  };
  const server = createServer(async (req, res) => {
    const body = await readJson(req);
    state.requests.push({ url: req.url, headers: req.headers, body });
    const reply = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (state.mode === 'hang') return;
    if (state.mode === 'down') return reply(500, { error: 'stand-in runtime is down' });
    if (state.mode === 'unauthorized') return reply(401, { detail: 'bad Telegram initData' });
    if (state.mode === 'slow') await new Promise((done) => setTimeout(done, 900));
    if (state.mode === 'reject') return reply(422, { error: 'private runtime detail' });
    const fields = required[req.url];
    if (!fields) return reply(404, { error: 'no such intake' });
    if (!req.headers['x-telegram-init-data']) return reply(401, { error: 'no init data' });
    const missing = fields.filter((key) => body?.[key] === undefined || body[key] === '');
    if (missing.length > 0) return reply(422, { error: `missing ${missing.join(', ')}` });
    if (state.mode === 'scaffold') {
      return reply(200, { ...PLACEHOLDER_ANSWERS[req.url], _readiness: 'scaffold', _scaffold: true });
    }
    return reply(200, {
      receipt_id: `R-${state.requests.length}`,
      status: 'accepted',
      internal_note: 'must never reach the customer'
    });
  });
  const port = await listen(server);
  return { state, url: `http://127.0.0.1:${port}`, close: closer(server) };
}

/**
 * Stand-in for the AI model. Records what it was sent and answers a fixed line.
 * Set `state.stopReason` and `state.text` to end an answer another way, and `state.delayMs` to answer late.
 * `state.toolCalls` lists commands: each is asked for once, as a call of the `exec` tool, before the usual answer, after `state.toolDelayMs`.
 */
export async function startStandInModel() {
  const state = { mode: 'ok', delayMs: 0, requests: [], toolCalls: [], toolDelayMs: 0, stopReason: 'end_turn', text: 'Stand-in answer: yes, we install EV chargers.' };
  const server = createServer(async (req, res) => {
    const body = await readJson(req);
    state.requests.push(body);
    const command = state.toolCalls.shift();
    if (command) {
      if (state.toolDelayMs > 0) await new Promise((done) => { setTimeout(done, state.toolDelayMs).unref(); });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        id: 'msg_stand_in', type: 'message', role: 'assistant', model: 'stand-in', stop_reason: 'tool_use', stop_sequence: null,
        content: [{ type: 'tool_use', id: `toolu_${state.requests.length}`, name: 'exec', input: { command } }], usage: { input_tokens: 1, output_tokens: 1 }
      }));
    }
    if (state.delayMs > 0) await new Promise((done) => { setTimeout(done, state.delayMs).unref(); });
    if (state.mode === 'down') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'secret model detail' } }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      id: 'msg_stand_in',
      type: 'message',
      role: 'assistant',
      model: 'stand-in',
      content: state.text ? [{ type: 'text', text: state.text }] : [],
      stop_reason: state.stopReason,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 }
    }));
  });
  const port = await listen(server);
  return { state, url: `http://127.0.0.1:${port}`, close: closer(server) };
}

/**
 * Stand-in for Telegram. `failFor` lists chats that cannot be reached. `deliver` queues a message from a made-up chat.
 * `username` is the name the token belongs to, and `membership` what the bot is in a chat ('member' unless set).
 * `keepUntilConfirmed`: as the real one, bring each message again until the bot asks for the ones after it.
 * `onConfirmed(updates)` is called when the bot says that it has these, so they are not brought again.
 * `hangFor` lists chats a message to which is never answered, as when Telegram is slow.
 * With `holdMs` set, a getUpdates waits that long for a message, and as with the real one a new one ends it with 409. `conflicts` counts them: two bots on one token.
 * `webhooksSet` counts setWebHook, which this bot never needs.
 * The bot looks before it listens, with a shorter timeout than its usual 30: that takes nothing off the list.
 * `failOnce` lists methods to refuse one time. `perMinute` limits how many messages one chat takes, as Telegram does for groups.
 */
export async function startStandInTelegram() {
  const state = { sent: [], forwarded: [], failFor: [], hangFor: [], forwardFails: [], failOnce: [], perMinute: Infinity, updates: [], nextUpdate: 1, username: TEST_BOT_USERNAME, membership: {}, polls: 0, keepUntilConfirmed: false, holdMs: 0, conflicts: 0, webhooksSet: 0 };
  const taken = new Map();
  let waiting = null;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
    const method = req.url.split('?')[0].split('/').at(-1);
    let result = true;
    if (state.hangFor.includes(form.chat_id)) return undefined;
    if (state.failFor.includes(form.chat_id)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }));
    }
    if (state.failOnce.includes(method)) {
      state.failOnce.splice(state.failOnce.indexOf(method), 1);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error_code: 500, description: 'stand-in: refused once' }));
    }
    if (method === 'sendMessage' || method === 'forwardMessage') {
      const recent = (taken.get(form.chat_id) || []).filter((at) => Date.now() - at < 60_000);
      if (recent.length >= state.perMinute) {
        const wait = Math.ceil((recent[0] + 60_000 - Date.now()) / 1000);
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: wait } }));
      }
      taken.set(form.chat_id, [...recent, Date.now()]);
    }
    if (method === 'setWebHook') state.webhooksSet += 1;
    if (method === 'getMe') {
      result = { id: 1234567890, is_bot: true, first_name: 'Stand-in', username: state.username };
    } else if (method === 'getChat') {
      result = { id: Number(form.chat_id), type: 'group' };
    } else if (method === 'getChatMember') {
      result = { status: state.membership[form.chat_id] || 'member', user: { id: Number(form.user_id) } };
    } else if (method === 'getUpdates') {
      state.polls += 1;
      if (state.holdMs > 0) waiting?.(true);
      waiting = null;
      if (Number(form.timeout) < 30) {
        result = [...state.updates];
      } else if (state.keepUntilConfirmed) {
        const confirmed = state.updates.filter((update) => update.update_id < Number(form.offset || 0));
        if (confirmed.length > 0) state.onConfirmed?.(confirmed);
        state.updates = state.updates.filter((update) => !confirmed.includes(update));
        result = [...state.updates];
      } else {
        result = state.updates.splice(0);
      }
      if (result.length === 0) {
        let mine;
        const ended = await new Promise((done) => {
          waiting = mine = done;
          setTimeout(done, Math.min(state.holdMs || 50, Number(form.timeout || 0) * 1000), false);
          res.on('close', () => done(false));
        });
        if (waiting === mine) waiting = null;
        if (ended) {
          state.conflicts += 1;
          res.writeHead(409, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running' }));
        }
      }
    } else if (method === 'getFile') {
      result = { file_path: 'voice/file.oga', file_size: 50 * 1024 * 1024 }; // too big, so nothing is downloaded
    } else if (method === 'forwardMessage' && state.forwardFails.length > 0) {
      const status = state.forwardFails.shift();
      res.writeHead(status, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error_code: status, description: 'stand-in: not copied' }));
    } else if (method === 'forwardMessage') {
      state.forwarded.push(form);
    } else if (method === 'sendMessage') {
      state.sent.push(form);
      result = { message_id: state.sent.length, date: 0, chat: { id: Number(form.chat_id) }, text: form.text };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, result }));
  });
  const port = await listen(server);
  return {
    state,
    url: `http://127.0.0.1:${port}`,
    close: closer(server),
    deliver(chatId, message) {
      state.updates.push({
        update_id: state.nextUpdate++,
        message: {
          message_id: state.nextUpdate,
          date: 0,
          chat: { id: chatId, type: 'private' },
          from: { id: chatId, first_name: 'Test' },
          ...message
        }
      });
      if (state.holdMs > 0) waiting?.(false); // the bot asks again at once
    },
    async waitForSent(count) {
      const deadline = Date.now() + 5000;
      while (state.sent.length < count && Date.now() < deadline) {
        await new Promise((done) => setTimeout(done, 25));
      }
      // Leave time for an unwanted extra message to show up.
      await new Promise((done) => setTimeout(done, 200));
      return state.sent;
    }
  };
}

/**
 * From below the numbers the system hands out by itself (32768 and up on Linux). One of those can be
 * taken by another test between this check and the moment the gateway starts on it.
 * And above 10080, the highest number that fetch refuses to open.
 */
export async function freePort() {
  for (;;) {
    const port = randomInt(11_000, 32_000);
    const server = createServer();
    const free = await new Promise((done) => {
      server.once('error', () => done(false));
      server.listen(port, '127.0.0.1', () => done(true));
    });
    if (!free) continue;
    await new Promise((done) => server.close(done));
    return port;
  }
}

/** Start the real gateway (src/index.js) pointed only at stand-ins. */
export async function startGateway({ runtimeUrl, modelUrl, env = {}, workspace } = {}) {
  const port = await freePort();
  const dir = workspace || await mkdtemp(join(tmpdir(), 'phoenix-echo-test-'));
  const child = spawn(process.execPath, [join(BOT_ROOT, 'src/index.js')], {
    cwd: BOT_ROOT,
    // A clean environment: no real token on the host can leak into a test.
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      PHOENIX_CONFIG_PATH: join(dir, 'no-config.json'),
      PHOENIX_ENV_FILE: '', // never a real .env file of this computer
      PHOENIX_WORKSPACE: dir,
      PHOENIX_PORT: String(port),
      PHOENIX_LOG_FILE: join(dir, 'gateway.log'),
      PHOENIX_GATEWAY_TOKEN: TEST_GATEWAY_TOKEN,
      PHOENIX_TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
      PHOENIX_TELEGRAM_BOT_USERNAME: TEST_BOT_USERNAME,
      PHOENIX_MINIAPP_ENABLED: 'true',
      PHOENIX_RUNTIME_URL: runtimeUrl,
      PHOENIX_RUNTIME_TOKEN: TEST_RUNTIME_TOKEN,
      PHOENIX_RUNTIME_TIMEOUT_MS: '700',
      PHOENIX_MODEL_RETRIES: '0',
      // The stand-in Telegram takes any number of messages, and tests send many at once.
      PHOENIX_STAFF_ALERTS_PER_MINUTE: '10000',
      ANTHROPIC_AUTH_TOKEN: 'stand-in-model-token',
      ANTHROPIC_BASE_URL: modelUrl || 'http://127.0.0.1:9',
      ...env
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`gateway exited early:\n${output}`);
    try {
      if ((await fetch(`${url}/health`)).ok) break;
    } catch { /* still starting */ }
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error(`gateway did not start:\n${output}`);
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  return {
    url,
    workspace: dir,
    output: () => output,
    /** kill -9: the bot gets no chance to finish anything. */
    kill: () => new Promise((done) => {
      if (child.exitCode !== null || child.signalCode) return done();
      child.once('exit', done);
      child.kill('SIGKILL');
    }),
    close: () => new Promise((done) => {
      if (child.exitCode !== null || child.signalCode) return done();
      child.once('exit', done);
      child.kill('SIGTERM');
    }),
    /** Stand still, as on a computer that sleeps, and go on. */
    freeze: () => child.kill('SIGSTOP'),
    wake: () => child.kill('SIGCONT')
  };
}
