/**
 * The staff side is closed unless a good gateway token is set.
 *
 * WHO_MAY_USE below lists every route and message type with a decision about who may use it.
 * A new one without a decision fails here on purpose: decide, write it down, and it is tested.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import WebSocket from 'ws';

import {
  BOT_ROOT, TEST_BOT_TOKEN, TEST_GATEWAY_TOKEN, freePort, signInitData, startGateway, startStandInModel, startStandInRuntime
} from './helpers/stand-ins.js';

const WHO_MAY_USE = {
  routes: {
    'GET /health': 'anyone', // only that the bot is up; the details are for staff
    'GET /dashboard': 'staff page',
    'POST /api/messages': 'teams', // Microsoft signs it; see teams-access.test.js for who gets tools
    'OPTIONS /api/miniapp/submit': 'customer',
    'POST /api/miniapp/submit': 'customer',
    'OPTIONS /api/miniapp/chat': 'customer',
    'POST /api/miniapp/chat': 'customer',
    'GET /api/miniapp/products': 'staff',
    'GET /api/miniapp/nec': 'staff',
    'POST /api/miniapp/quotes': 'staff',
    'GET /api/miniapp/job-status': 'staff',
    'GET /api/miniapp/health': 'staff',
    'GET /api/cron/jobs': 'staff',
    'GET /api/channels/status': 'staff',
    'GET /api/recovery': 'staff',
    'GET /api/runbooks': 'staff',
    'GET /api/memory/health': 'staff',
    'GET /api/activity/recent': 'staff',
    'GET /api/brain/blueprint': 'staff',
    'POST /api/brain/checklist': 'staff',
    'GET /api/dashboard/overview': 'staff',
    'GET /api/sessions': 'staff',
    'GET /api/sessions/:sessionId': 'staff',
    'POST /api/sessions': 'staff',
    'POST /api/sessions/rename': 'staff',
    'POST /api/sessions/:sessionId/compact': 'staff',
    'POST /api/chat': 'staff'
  },
  socketMessages: {
    auth: 'anyone', // it is how staff sign in
    session: 'staff',
    new_session: 'staff',
    history: 'staff',
    list_sessions: 'staff',
    rename_session: 'staff',
    message: 'staff'
  },
  // Telegram and WhatsApp: a customer unless the exact ID is on the operator list (channel-handlers.js).
  channelEvents: {
    'src/adapters/telegram-adapter.js': ['edited_message', 'message', 'my_chat_member', 'polling_error'],
    'src/channels/whatsapp.js': ['auth_failure', 'authenticated', 'disconnected', 'error', 'message', 'message_create', 'qr', 'ready']
  },
  // Public menus, the same for everyone.
  telegramCommands: ['/chatid', '/generac', '/generator', '/help', '/maint', '/maintenance', '/service', '/start', '/support', '/terms'],
  // Started by the config file on the host, so by staff.
  scheduledJobs: ['agentTurn', 'systemEvent'],
  teamsActivities: ['message']
};

const source = (path) => readFile(join(BOT_ROOT, path), 'utf8');
const found = (text, pattern) => [...new Set([...text.matchAll(pattern)].map((match) => match[1]))].sort();
const staffRoutes = Object.entries(WHO_MAY_USE.routes).filter(([, who]) => who.startsWith('staff')).map(([route]) => route.split(' '));

describe('every way in has a decision about who may use it', () => {
  test('routes, and the assistant when nobody said who is asking', async () => {
    const model = await startStandInModel();
    const dir = await mkdtemp(join(tmpdir(), 'phoenix-echo-routes-'));
    try {
      const child = spawn(process.execPath, [join(BOT_ROOT, 'tests/helpers/list-routes.js')], {
        env: {
          PATH: process.env.PATH, HOME: dir, PHOENIX_CONFIG_PATH: join(dir, 'none.json'), PHOENIX_WORKSPACE: dir,
          PHOENIX_LOG_FILE: join(dir, 'gateway.log'), PHOENIX_PORT: String(await freePort()),
          PHOENIX_TEAMS_ENABLED: 'true', PHOENIX_TEAMS_APP_ID: 'stand-in', PHOENIX_TEAMS_APP_PASSWORD: 'stand-in',
          PHOENIX_MINIAPP_ENABLED: 'true', PHOENIX_TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
          ANTHROPIC_AUTH_TOKEN: 'stand-in-model-token', ANTHROPIC_BASE_URL: model.url
        }
      });
      let output = '';
      child.stdout.on('data', (chunk) => { output += chunk; });
      child.stderr.on('data', (chunk) => { output += chunk; });
      await new Promise((done) => child.once('close', done));
      const line = output.match(/^ROUTES (.*)$/m);
      assert.ok(line, output);
      const { routes, hidden } = JSON.parse(line[1]);
      assert.deepEqual(hidden, []);
      assert.deepEqual([...new Set(routes)].sort(), Object.keys(WHO_MAY_USE.routes).sort());
      assert.equal(model.state.requests.length, 1);
      assert.equal(model.state.requests[0].tools, undefined, 'no tools for someone nobody vouched for');
    } finally {
      await model.close();
    }
  });

  test('WebSocket messages', async () => {
    const text = await source('src/index.js');
    assert.deepEqual(found(text, /msg\??\.type === '([^']+)'/g), Object.keys(WHO_MAY_USE.socketMessages).sort());
    // Written any other way (a table, a switch) a new type would not be seen here.
    assert.equal(text.match(/\bmsg\??\.type\b/g).length, text.match(/\bmsg\??\.type === '/g).length);
    assert.equal(text.match(/\bnew WebSocketServer\(/g).length, 1);
    assert.equal(text.match(/\bws\.on\('message'/g).length, 1);
  });

  test('channel messages, commands and scheduled jobs', async () => {
    for (const [path, events] of Object.entries(WHO_MAY_USE.channelEvents)) {
      assert.deepEqual(found(await source(path), /\.on\('([^']+)'/g), events, path);
    }
    const commands = (await source('src/adapters/telegram-commands.js')).match(/COMMANDS = new Set\(\[([^\]]+)\]/)[1];
    assert.deepEqual(found(commands, /'([^']+)'/g), WHO_MAY_USE.telegramCommands);
    assert.deepEqual(found(await source('src/index.js'), /registerHandler\('([^']+)'/g), WHO_MAY_USE.scheduledJobs);
    assert.deepEqual(found(await source('src/adapters/teams-adapter.js'), /activity\.type === '([^']+)'/g), WHO_MAY_USE.teamsActivities);
  });
});

const call = (gateway, method, path, headers = {}) => fetch(`${gateway.url}${path.replace(':sessionId', 'main')}`, {
  method, redirect: 'manual', headers: { 'Content-Type': 'application/json', ...headers }, body: method === 'POST' ? '{}' : undefined
});

/** Everything the socket says until it closes, or until it has been quiet for a moment. */
function socketTalk(gateway, messages, { headers = {}, path = '/ws' } = {}) {
  return new Promise((done) => {
    const heard = [];
    let closed = null;
    const socket = new WebSocket(`${gateway.url.replace('http', 'ws')}${path}`, { headers });
    const finish = () => { socket.terminate(); done({ heard, closed }); };
    let quiet = setTimeout(finish, 3000);
    const again = (ms) => { clearTimeout(quiet); quiet = setTimeout(finish, ms); };
    socket.on('open', () => { messages.forEach((message) => socket.send(typeof message === 'string' ? message : JSON.stringify(message))); again(700); });
    socket.on('message', (data) => { heard.push(JSON.parse(String(data))); again(300); });
    socket.on('close', (code) => { closed = code; clearTimeout(quiet); done({ heard, closed }); });
    socket.on('error', () => {});
  });
}

const LOOKS_LOCAL = { 'X-Forwarded-For': '127.0.0.1', 'X-Real-IP': '127.0.0.1', Origin: 'http://localhost:18790' };

// Each of these is as good as no token at all.
const NOT_A_TOKEN = {
  missing: undefined,
  blank: '',
  'only spaces': '                              ',
  'an example': '<from env PHOENIX_GATEWAY_TOKEN>',
  short: 'abcdefghij0123456789xyz' // 23 characters
};

describe('without a good token', () => {
  let model;
  let runtime;
  before(async () => { [model, runtime] = await Promise.all([startStandInModel(), startStandInRuntime()]); });
  after(() => Promise.all([model.close(), runtime.close()]));

  for (const [name, value] of Object.entries(NOT_A_TOKEN)) {
    test(`${name}: staff routes and the WebSocket refuse, customers are served`, async () => {
      const gateway = await startGateway({
        modelUrl: model.url, runtimeUrl: runtime.url, env: { PHOENIX_GATEWAY_TOKEN: value, PHOENIX_AUTH_MODE: 'none' }
      });
      const asked = model.state.requests.length;
      try {
        const given = String(value ?? '').trim();
        for (const [method, path] of staffRoutes) {
          const headers = given ? { 'X-Phoenix-Token': given, ...LOOKS_LOCAL } : LOOKS_LOCAL;
          const response = await call(gateway, method, path, headers);
          assert.equal(response.status, 401, `${method} ${path}`);
          assert.doesNotMatch(await response.text(), /PHOENIX_|not set|missing/i, 'a stranger is not told what is missing');
        }
        assert.equal((await call(gateway, 'GET', '/')).status, 401);
        assert.equal((await call(gateway, 'GET', '/index.html')).status, 401);
        assert.equal((await call(gateway, 'POST', '/API/Chat/')).status, 401);

        for (const type of [...Object.keys(WHO_MAY_USE.socketMessages), 'something_new']) {
          const { heard, closed } = await socketTalk(gateway, [{ type, token: given, content: 'hello', toSessionId: 'x' }], {
            headers: given ? { 'X-Phoenix-Token': given, ...LOOKS_LOCAL } : LOOKS_LOCAL
          });
          assert.equal(closed, 1008, type);
          assert.deepEqual(heard.filter((event) => event.type !== 'typing').map((event) => event.type), ['error'], type);
        }
        assert.equal(model.state.requests.length, asked, 'the assistant was never asked');

        const health = await call(gateway, 'GET', '/health', LOOKS_LOCAL);
        assert.equal(health.status, 200);
        assert.deepEqual(await health.json(), { status: 'ok' });
        const customer = { 'X-Telegram-Init-Data': signInitData() };
        const answer = await fetch(`${gateway.url}/api/miniapp/chat`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', ...customer }, body: JSON.stringify({ message: 'Do you install EV chargers?' })
        });
        assert.equal(answer.status, 200);
        assert.equal((await call(gateway, 'GET', '/api/sessions', customer)).status, 401);

        assert.match(gateway.output(), /STAFF ROUTES ARE CLOSED[^\n]*PHOENIX_GATEWAY_TOKEN/);
        if (given) assert.ok(!gateway.output().includes(given), 'the value is not in the log');
      } finally {
        await gateway.close();
      }
    });
  }
});

describe('with a good token', () => {
  let gateway;
  let model;
  before(async () => {
    model = await startStandInModel();
    gateway = await startGateway({ modelUrl: model.url });
  });
  after(async () => { await gateway?.close(); await model.close(); });
  const signedIn = { 'X-Phoenix-Token': TEST_GATEWAY_TOKEN };

  test('staff routes open with the header and stay closed without it', async () => {
    for (const [method, path] of staffRoutes) {
      assert.equal((await call(gateway, method, path, LOOKS_LOCAL)).status, 401, `${method} ${path}`);
      assert.notEqual((await call(gateway, method, path, signedIn)).status, 401, `${method} ${path}`);
    }
    assert.equal((await call(gateway, 'GET', '/api/sessions', { Authorization: `Bearer ${TEST_GATEWAY_TOKEN}` })).status, 200);
    assert.equal((await call(gateway, 'GET', '/api/sessions', { 'X-Phoenix-Token': `${TEST_GATEWAY_TOKEN}x` })).status, 401);
  });

  test('a staff page can still be opened in a browser: it asks for the token as a password', async () => {
    const asked = await call(gateway, 'GET', '/dashboard');
    assert.match(asked.headers.get('www-authenticate'), /^Basic /);
    const basic = (password) => ({ Authorization: `Basic ${Buffer.from(`anyone:${password}`).toString('base64')}` });
    // The page itself is not in this repository, so "not found" is as far as it goes here.
    assert.notEqual((await call(gateway, 'GET', '/dashboard', basic(TEST_GATEWAY_TOKEN))).status, 401);
    assert.equal((await call(gateway, 'GET', '/dashboard', basic('wrong'))).status, 401);
    // A browser sends a saved password by itself, so it opens pages only and never does anything.
    assert.equal((await call(gateway, 'POST', '/api/chat', basic(TEST_GATEWAY_TOKEN))).status, 401);
  });

  test('the token does not work in a web address, and the log says what to do instead', async () => {
    const refused = await call(gateway, 'GET', `/api/sessions?token=${TEST_GATEWAY_TOKEN}`);
    assert.equal(refused.status, 401);
    assert.match((await refused.json()).error, /X-Phoenix-Token/);
    const { closed } = await socketTalk(gateway, [{ type: 'list_sessions' }], { path: `/ws?token=${TEST_GATEWAY_TOKEN}` });
    assert.equal(closed, 1008);
    assert.match(gateway.output(), /token_in_address_refused/);
  });

  test('the WebSocket opens with the header or a first message, and with nothing else', async () => {
    const list = { type: 'list_sessions' };
    const types = ({ heard }) => heard.map((event) => event.type);
    assert.ok(types(await socketTalk(gateway, [list], { headers: signedIn })).includes('sessions'));
    assert.ok(types(await socketTalk(gateway, [{ type: 'auth', token: TEST_GATEWAY_TOKEN }, list])).includes('sessions'));
    for (const first of [list, { type: 'auth', token: 'wrong' }, { type: 'auth' }, 'null', 'not json']) {
      const talk = await socketTalk(gateway, [first, list]);
      assert.equal(talk.closed, 1008, JSON.stringify(first));
      assert.ok(!types(talk).includes('sessions'));
    }
  });

  test('health tells a stranger only that the bot is up, and staff the details', async () => {
    assert.deepEqual(await (await call(gateway, 'GET', '/health')).json(), { status: 'ok' });
    assert.deepEqual(await (await call(gateway, 'GET', '/health', { 'X-Phoenix-Token': 'wrong' })).json(), { status: 'ok' });
    const details = await (await call(gateway, 'GET', '/health', signedIn)).json();
    for (const key of ['workspace', 'sessionsDir', 'sessionCount', 'authMode', 'staffAlerts']) assert.ok(key in details, key);
  });

  test('an error is answered in plain words', async () => {
    const response = await call(gateway, 'POST', '/api/chat', { 'Content-Encoding': 'made-up' });
    assert.equal(response.status, 415);
    assert.doesNotMatch(await response.text(), /node_modules|\.js|at /);
  });

  test('an error on one WebSocket stays with that WebSocket', async () => {
    const { port } = new URL(gateway.url);
    await new Promise((done) => {
      const raw = connect(Number(port), '127.0.0.1', () => raw.write('GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'
        + 'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'));
      raw.once('data', () => raw.write(Buffer.from([0xff, 0xff, 0xff, 0xff])));
      raw.on('close', done);
      raw.on('error', () => {});
    });
    await new Promise((done) => setTimeout(done, 200));
    assert.equal((await call(gateway, 'GET', '/health')).status, 200);
  });

  test('the token is never in the log, not even when staff type it or a message is cut short', async () => {
    await socketTalk(gateway, [`{"type":"auth","token":"${TEST_GATEWAY_TOKEN}"`]);
    await fetch(`${gateway.url}/api/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...signedIn }, body: JSON.stringify({ message: `is ${TEST_GATEWAY_TOKEN} right?` })
    });
    assert.ok(!gateway.output().includes(TEST_GATEWAY_TOKEN.slice(0, 12)));
  });
});
