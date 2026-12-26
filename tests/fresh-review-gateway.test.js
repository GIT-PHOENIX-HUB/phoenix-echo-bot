/**
 * The fresh independent review, through the running gateway: a crash, a stop, and a signed-in
 * customer turned away for someone else's requests. Only stand-ins, no real service or person.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';

import { DANGER_LINE } from '../src/emergency.js';
import { signInitData, startGateway, startStandInModel, startStandInRuntime, startStandInTelegram } from './helpers/stand-ins.js';

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, what, limitMs = 8000) {
  const deadline = Date.now() + limitMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await pause(10);
  }
}
const NO_ANSWER = /may have had no answer/;

describe('through the running gateway', () => {
  let telegram;
  let runtime;
  let model;
  let gateway;
  const sentTo = (id) => telegram.state.sent.filter((m) => m.chat_id === String(id)).map((m) => m.text);
  const notes = (words) => sentTo(99).filter((note) => note.includes(words));
  const start = (workspace) => startGateway({
    runtimeUrl: runtime.url, modelUrl: model.url, workspace,
    env: { PHOENIX_TELEGRAM_ENABLED: 'true', PHOENIX_TELEGRAM_API_BASE_URL: telegram.url, PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '99' }
  });
  const chat = (user, message, signed = true) => fetch(`${gateway.url}/api/miniapp/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(signed ? { 'X-Telegram-Init-Data': signInitData({ user: { id: user, first_name: 'Sample' } }) } : {}) },
    body: JSON.stringify({ message })
  });
  before(async () => {
    [telegram, runtime, model] = await Promise.all([startStandInTelegram(), startStandInRuntime(), startStandInModel()]);
  });
  beforeEach(async () => {
    // Two bots on one stand-in Telegram would take each other's messages.
    await gateway?.kill();
    telegram.state.sent.length = 0;
    telegram.state.updates.length = 0;
    model.state.requests.length = 0;
    Object.assign(model.state, { mode: 'ok', delayMs: 0 });
    gateway = await start();
  });
  after(async () => {
    await gateway?.kill();
    await Promise.all([telegram, runtime, model].map((server) => server?.close()));
  });

  test('kill -9 in the middle of an AI call, a restart, and the same message brought again', async () => {
    model.state.delayMs = 3000;
    const words = { message_id: 501, text: 'it is doing it again' };
    telegram.deliver(501, words);
    telegram.deliver(502, { message_id: 502, text: 'the basement is flooding' });
    const app = chat(503, 'a question in the app').catch(() => null);
    await until(() => model.state.requests.length === 3, 'the AI calls');
    await until(async () => (await readFile(join(gateway.workspace, '.phoenix-intake', 'requests.jsonl'), 'utf8').catch(() => '')).includes('"alerted"'), 'the note about the basement');
    await gateway.kill();
    await app;
    assert.deepEqual(sentTo(501), []);

    model.state.delayMs = 0;
    model.state.requests.length = 0;
    // Telegram brings it again before the bot has even read its own record.
    telegram.deliver(501, words);
    gateway = await start(gateway.workspace);
    await until(() => notes('it is doing it again').length > 0 && notes('a question in the app').length > 0 && sentTo(501).length > 0, 'the staff notes and a reply');
    telegram.deliver(501, words);
    await pause(700);
    assert.equal(notes('it is doing it again').length, 1);
    assert.match(notes('it is doing it again')[0], NO_ANSWER);
    assert.equal(notes('a question in the app').length, 1);
    assert.equal(notes('basement is flooding').length, 1, 'staff had this one before the crash');
    assert.equal(model.state.requests.length, 0, 'the AI is not asked about an old message');
    for (const reply of sentTo(501)) assert.ok(reply.includes(DANGER_LINE) && reply.includes('441-7499') && !/EV chargers/.test(reply), reply);

    // A new message is answered as always, and another restart brings nothing back.
    telegram.deliver(501, { message_id: 510, text: 'do you install ev chargers' });
    await until(() => sentTo(501).some((reply) => /EV chargers/.test(reply)), 'an answer');
    await gateway.close();
    gateway = await start(gateway.workspace);
    await pause(500);
    assert.equal(sentTo(99).filter((note) => NO_ANSWER.test(note)).length, 2);
  });

  test('answered before the crash, and brought again after it: no second answer and no note', async () => {
    const words = { message_id: 601, text: 'do you install ev chargers' };
    telegram.deliver(601, words);
    await until(() => sentTo(601).length === 1, 'the answer');
    await pause(150);
    await gateway.kill();
    telegram.deliver(601, words);
    gateway = await start(gateway.workspace);
    await pause(500);
    assert.equal(sentTo(601).length, 1);
    assert.deepEqual(sentTo(99), []);
    assert.equal(model.state.requests.length, 1);
  });

  test('a clean stop waits for an answer under way', async () => {
    model.state.delayMs = 1200;
    telegram.deliver(701, { text: 'do you install ev chargers' });
    await until(() => model.state.requests.length === 1, 'the AI call');
    await gateway.close();
    assert.equal(sentTo(701).length, 1);
    assert.match(sentTo(701)[0], /EV chargers/);
    gateway = await start(gateway.workspace);
    await pause(400);
    assert.deepEqual(sentTo(99), []);
  });

  test('a clean stop does not wait for ever: the customer gets the 911 line, and staff one note', async () => {
    model.state.delayMs = 30_000;
    telegram.deliver(801, { text: 'it is doing it again' });
    const app = chat(802, 'a question in the app').then((response) => response.json());
    await until(() => model.state.requests.length === 2, 'the AI calls');
    const stopped = Date.now();
    await gateway.close();
    assert.ok(Date.now() - stopped < 9000, `${Date.now() - stopped} ms`);
    assert.equal(sentTo(801).length, 1);
    assert.ok(sentTo(801)[0].includes(DANGER_LINE) && sentTo(801)[0].includes('441-7499'));
    assert.ok((await app).error.includes(DANGER_LINE));
    gateway = await start(gateway.workspace);
    await until(() => notes('it is doing it again').length > 0 && notes('a question in the app').length > 0, 'the notes');
    await pause(400);
    assert.equal(notes('it is doing it again').length, 1);
    assert.equal(notes('a question in the app').length, 1);
    assert.equal(sentTo(801).length, 1);
  });

  test('a signed-in person past the limit: the message is saved and passed on. A stranger past theirs: nothing is kept', async () => {
    let last;
    for (let n = 0; n < 125; n += 1) last = await fetch(`${gateway.url}/api/miniapp/health`);
    assert.equal(last.status, 429);
    for (const id of [901, 903]) {
      const headers = { 'X-Telegram-Init-Data': signInitData({ user: { id, first_name: 'Sample' } }) };
      for (let n = 0; n < 125; n += 1) last = await fetch(`${gateway.url}/api/miniapp/submit`, { method: 'POST', headers });
    }
    assert.equal(last.status, 429);
    const turnedAway = await chat(901, 'it is doing it again');
    assert.equal(turnedAway.status, 429);
    assert.ok(turnedAway.headers.get('retry-after'));
    const { error } = await turnedAway.json();
    assert.ok(error.includes(DANGER_LINE) && error.includes('441-7499'));
    await until(() => notes('it is doing it again').length === 1, 'the staff note');
    assert.match(notes('it is doing it again')[0], /Sample/);

    for (let n = 0; n < 20; n += 1) assert.equal((await chat(902, `stranger ${n}`, false)).status, 429);
    const forged = await fetch(`${gateway.url}/api/miniapp/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': signInitData({ botToken: 'another token' }) },
      body: JSON.stringify({ message: 'stranger with a made-up signature' })
    });
    assert.equal(forged.status, 429);
    await pause(300);
    assert.deepEqual(notes('stranger'), []);
    assert.doesNotMatch(await readFile(join(gateway.workspace, '.phoenix-intake', 'requests.jsonl'), 'utf8'), /stranger/);
    assert.equal(model.state.requests.length, 0);
    assert.equal(sentTo(99).length, 1);

    // One signed-in person cannot flood staff this way either: past the hourly number it is a line each.
    for (let n = 0; n < 40; n += 1) await chat(903, `question number ${n}.`);
    await pause(300);
    const saved = (await readFile(join(gateway.workspace, '.phoenix-intake', 'requests.jsonl'), 'utf8')).split('\n').filter((line) => line.includes('question number') && line.includes('"event":"request"'));
    assert.equal(saved.length, 40);
    assert.equal(saved.filter((line) => line.includes('"summaryOnly":true')).length, 10);
  });
});
