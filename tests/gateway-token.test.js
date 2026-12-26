/** What counts as a good gateway token, and how it is compared. */
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';

import { GatewayClient } from '../src/gateway-client.js';
import { createGatewayGate, gatewayTokenProblem, sameToken } from '../src/gateway-token.js';
import { BOT_ROOT, TEST_GATEWAY_TOKEN, startGateway } from './helpers/stand-ins.js';

const GOOD = '3f9c1ab27de84056b1c2f7a98e6d5043'; // made up for this test

test('missing, blank, short and placeholder tokens are refused, and the reason never repeats the value', () => {
  for (const bad of [undefined, null, '', '   ', 'short-one', GOOD.slice(0, 23), 'x'.repeat(40), 'env:PHOENIX_GATEWAY_TOKEN',
    '$(openssl rand -hex 32)', 'openssl rand -hex 32 > token', '${PHOENIX_GATEWAY_TOKEN_VALUE}', 'change-me-change-me-change-me', 'replace_with_a_long_random_value']) {
    const problem = gatewayTokenProblem(bad);
    assert.ok(problem, String(bad));
    if (String(bad ?? '').trim()) assert.ok(!problem.includes(String(bad)));
  }
  assert.equal(gatewayTokenProblem(GOOD.slice(0, 24)), null);
  assert.equal(gatewayTokenProblem(GOOD), null);
});

test('a token made the way the runbook says is always good', () => {
  for (let n = 0; n < 20; n += 1) {
    const token = execFileSync('openssl', ['rand', '-hex', '32'], { encoding: 'utf8' });
    assert.equal(gatewayTokenProblem(token), null);
  }
});

test('no example value written anywhere in this repository opens the staff side', async () => {
  const files = execFileSync('git', ['ls-files', '*.md', '*.json', '.env.example', '*.yml', '*.sh'], { cwd: BOT_ROOT, encoding: 'utf8' })
    .split('\n').filter((path) => path && !/^(archive|tests)\/|package-lock/.test(path));
  const seen = [];
  for (const path of files) {
    const text = await readFile(join(BOT_ROOT, path), 'utf8');
    for (const pattern of [
      /PHOENIX_(?:GATEWAY|AUTH)_TOKEN=["']?([^"'\n]*)/g,
      /PHOENIX_GATEWAY_TOKEN<\/key>\s*<string>([^<]*)/g,
      /"auth":\s*\{[^}]*"token":\s*"([^"]*)"/g,
      /X-Phoenix-Token: ([^"'`\n]+)/gi
    ]) for (const [, value] of text.matchAll(pattern)) seen.push([path, value]);
  }
  assert.ok(seen.length >= 10, 'the search still finds the examples');
  for (const [path, value] of seen) assert.ok(gatewayTokenProblem(value), `${path}: ${value}`);
});

test('the gate reads the token each time, and is closed for a bad one even when it matches', () => {
  let token = 'short';
  const gate = createGatewayGate(() => token);
  assert.equal(gate.accepts('short'), false);
  assert.equal(gate.accepts(''), false);
  token = '';
  assert.equal(gate.accepts(''), false);
  assert.equal(gate.accepts(undefined), false);
  token = GOOD;
  assert.equal(gate.accepts(GOOD), true);
  assert.equal(gate.accepts(`${GOOD} `), true);
  assert.equal(gate.accepts(GOOD.slice(1)), false);
});

test('tokens are compared in constant time, whatever their length', async () => {
  assert.equal(sameToken('a', 'a'), true);
  assert.equal(sameToken('a', 'ab'), false);
  assert.equal(sameToken('é', 'e'), false);
  const source = await readFile(join(BOT_ROOT, 'src/gateway-token.js'), 'utf8');
  assert.match(source, /timingSafeEqual/);
  // One place compares it. A second one would need the same care.
  assert.doesNotMatch(await readFile(join(BOT_ROOT, 'src/index.js'), 'utf8'), /timingSafeEqual|[=!]== getGatewayToken|getGatewayToken\(\) [=!]==/);
});

test('the gateway client signs in with a header, not in the address', async () => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((done) => server.once('listening', done));
  const arrived = new Promise((done) => server.once('connection', (_socket, req) => done(req)));
  const client = new GatewayClient({ url: `ws://127.0.0.1:${server.address().port}/ws`, token: GOOD });
  try {
    await client.connect();
    const req = await arrived;
    assert.equal(req.url, '/ws');
    assert.equal(req.headers['x-phoenix-token'], GOOD);
  } finally {
    await client.cleanup();
    for (const socket of server.clients) socket.terminate();
    await new Promise((done) => server.close(done));
  }
});

test('the gateway client works with the real gateway', async () => {
  const gateway = await startGateway();
  const heard = [];
  const client = new GatewayClient({ url: `${gateway.url.replace('http', 'ws')}/ws`, token: TEST_GATEWAY_TOKEN, onMessage: (msg) => heard.push(msg.type) });
  try {
    await client.connect();
    for (let n = 0; n < 100 && client.getState().status !== 'OPEN'; n += 1) await new Promise((done) => setTimeout(done, 20));
    client._send({ type: 'list_sessions' });
    for (let n = 0; n < 100 && !heard.includes('sessions'); n += 1) await new Promise((done) => setTimeout(done, 20));
    assert.ok(heard.includes('sessions'));
  } finally {
    await client.cleanup();
    await gateway.close();
  }
});

test('a token taken out of the config file closes sockets that were signed in with it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'phoenix-echo-token-'));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify({ gateway: { auth: { token: GOOD } } }));
  const gateway = await startGateway({ workspace: dir, env: { PHOENIX_GATEWAY_TOKEN: undefined, PHOENIX_CONFIG_PATH: path } });
  const { default: WebSocket } = await import('ws');
  const socket = new WebSocket(`${gateway.url.replace('http', 'ws')}/ws`, { headers: { 'X-Phoenix-Token': GOOD } });
  try {
    const heard = [];
    socket.on('message', (data) => heard.push(JSON.parse(String(data)).type));
    await new Promise((done) => socket.once('open', done));
    socket.send('{"type":"list_sessions"}');
    for (let n = 0; n < 100 && !heard.includes('sessions'); n += 1) await new Promise((done) => setTimeout(done, 20));
    assert.ok(heard.includes('sessions'));
    await writeFile(path, JSON.stringify({ gateway: { auth: { token: '' } } }));
    for (let n = 0; n < 200 && !/STAFF ROUTES ARE CLOSED/.test(gateway.output()); n += 1) await new Promise((done) => setTimeout(done, 25));
    const closed = new Promise((done) => { socket.once('close', done); setTimeout(done, 2000, 'still open').unref(); });
    socket.send('{"type":"list_sessions"}');
    assert.equal(await closed, 1008);
  } finally {
    socket.terminate();
    await gateway.close();
  }
});

test('the example settings and the runbook say how to make a token and what happens without one', async () => {
  for (const path of ['.env.example', 'runbooks/ROTATE-GATEWAY-TOKEN.md']) {
    const text = await readFile(join(BOT_ROOT, path), 'utf8');
    assert.match(text, /openssl rand -hex 32/, path);
    assert.match(text, /24\s+characters/, path);
    assert.match(text, /stays \**closed/, path);
    assert.match(text, /Customers are still served/, path);
  }
});
