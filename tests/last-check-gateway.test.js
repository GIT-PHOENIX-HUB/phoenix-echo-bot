/**
 * The last check before merge, through the running gateway. Only stand-ins, no real service or person.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';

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
const OPERATOR = 42;

let telegram;
let runtime;
let model;
let gateway;
const sentTo = (id) => telegram.state.sent.filter((m) => m.chat_id === String(id)).map((m) => m.text);
const notes = (words) => sentTo(99).filter((note) => note.includes(words));
const start = (workspace, env = {}) => startGateway({
  runtimeUrl: runtime.url, modelUrl: model.url, workspace,
  env: {
    PHOENIX_TELEGRAM_ENABLED: 'true', PHOENIX_TELEGRAM_API_BASE_URL: telegram.url, PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '99',
    PHOENIX_TELEGRAM_OPERATOR_CHAT_IDS: String(OPERATOR), PHOENIX_TELEGRAM_MINIAPP_URL: 'https://app.example/miniapp/', ...env
  }
});

beforeEach(async () => {
  await gateway?.kill();
  await Promise.all([telegram, runtime, model].map((server) => server?.close()));
  // A new one each time: it counts how many messages the staff chat took in the last minute.
  [telegram, runtime, model] = await Promise.all([startStandInTelegram(), startStandInRuntime(), startStandInModel()]);
});
after(async () => {
  await gateway?.kill();
  await Promise.all([telegram, runtime, model].map((server) => server?.close()));
});

describe('a long message after a menu command', () => {
  const long = (length, command = '/service') => {
    const end = ' my number is 720-555-0123';
    return `${command} ${'please look at my lights '.repeat(200)}`.slice(0, length - end.length) + end;
  };

  test('past what staff can get: the customer is asked to send it shorter, and never told that staff have it', async () => {
    gateway = await start();
    telegram.deliver(101, { text: long(2100) });
    telegram.deliver(102, { text: long(4096, '/start') });
    await until(() => [101, 102].every((id) => sentTo(id).length === 2), 'the menus and the replies');
    for (const id of [101, 102]) {
      const reply = sentTo(id)[1];
      assert.match(reply, /too long.*send it again/s);
      assert.doesNotMatch(reply, /passed|saved|Reference/);
      assert.ok(reply.includes(DANGER_LINE) && reply.includes('441-7499'));
    }
    // Staff see the start of it, and that it is only the start.
    await until(() => notes('please look at my lights').length === 2, 'the notes');
    assert.match(notes('please look at my lights')[0], /start of a long message/);
  });

  test('up to there every word is in the staff note and in the record', async () => {
    gateway = await start();
    telegram.deliver(101, { text: long(2000) });
    await until(() => sentTo(101).length === 2 && notes('720-555-0123').length === 1, 'the note and the reply');
    assert.match(sentTo(101)[1], /passed .*to our staff/s);
    assert.ok(notes('720-555-0123')[0].includes(long(2000)));
    assert.ok((await readFile(join(gateway.workspace, '.phoenix-intake', 'requests.jsonl'), 'utf8')).includes(long(2000)));
  });
});

test('kill -9 in a busy minute: after the start staff get danger within seconds', async () => {
  const env = { PHOENIX_STAFF_ALERTS_PER_MINUTE: '' }; // the real number
  gateway = await start(undefined, env);
  telegram.state.perMinute = 20; // what Telegram takes into one group
  telegram.state.keepUntilConfirmed = true; // as the real one
  model.state.delayMs = 30_000;
  for (let n = 0; n < 80; n += 1) telegram.deliver(1000 + n, n % 2 ? { text: `/service ordinary ${n} please` } : { photo: [{ file_id: 'f' }], caption: `ordinary ${n}` });
  telegram.deliver(2000, { text: 'the panel is on fire' });
  for (let n = 0; n < 15; n += 1) telegram.deliver(3000 + n, { contact: { phone_number: '1', first_name: `later ${n}` } });
  await until(() => sentTo(99).length > 0, 'the first staff note');
  await gateway.kill();
  const before = sentTo(99).length;
  gateway = await start(gateway.workspace, env);
  const started = Date.now();
  await until(() => notes('panel is on fire').length > 0, 'the danger note', 20_000);
  assert.ok(Date.now() - started < 8000, `${Date.now() - started} ms after the start, ${before} notes before it`);
});

describe('neither the answer nor the "Sorry" could be sent', () => {
  test('staff get the message at once, once, and the customer is answered when it comes again', async () => {
    gateway = await start();
    telegram.state.failFor = ['601', '602', '603', String(OPERATOR)];
    const question = { message_id: 1, text: 'do you install ev chargers' };
    telegram.deliver(601, question);
    telegram.deliver(602, { message_id: 1, text: 'the panel is on fire' });
    telegram.deliver(603, { message_id: 1, web_app_data: { data: '{"type":"service_request","notes":"the light by the stairs"}' } });
    telegram.deliver(OPERATOR, { message_id: 1, text: 'list the files' });
    await until(() => notes('ev chargers').length === 1 && notes('light by the stairs').length === 1, 'the staff notes', 3000);
    assert.match(notes('ev chargers')[0], /could not send/);
    await until(() => notes('panel is on fire').length === 1, 'the alert');
    await pause(500);
    assert.equal(notes('panel is on fire').length, 1, 'staff had this one already');
    assert.equal(notes('list the files').length, 0, 'not a customer');

    telegram.state.failFor = [];
    telegram.deliver(601, question);
    await until(() => sentTo(601).length === 1, 'the answer');
    await gateway.kill();
    gateway = await start(gateway.workspace);
    await pause(700);
    assert.equal(notes('ev chargers').length, 1, 'no second note, also not after a restart');
  });
});

test('alerts take turns between people, through the app', async () => {
  gateway = await start(undefined, { PHOENIX_STAFF_ALERTS_PER_MINUTE: '' });
  telegram.state.perMinute = 20;
  const submit = async (user, n) => fetch(`${gateway.url}/api/miniapp/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': signInitData({ user: { id: user, first_name: 'Sample' } }) },
    body: JSON.stringify({
      type: 'service_request', category: 'panels', urgency: 'emergency', property: 'residential', name: `Sample ${n}`, phone: `(720) 555-01${n}`,
      address: '100 Example St, Denver', notes: `form number ${n}.`, submissionId: `sample-form-${n}`
    })
  });
  const all = Array.from({ length: 30 }, (_, n) => submit(701, n + 10));
  await until(() => notes('form number').length >= 3, 'the first notes');
  await pause(1000);
  const since = Date.now();
  const other = await submit(702, 90);
  assert.equal(other.status, 200);
  await until(() => notes('form number 90.').length === 1, 'the alert of the other person', 4000);
  assert.ok(Date.now() - since < 2000, `${Date.now() - since} ms`);
  await Promise.all(all);
  assert.ok(notes('form number').length <= 5);
  const saved = await readFile(join(gateway.workspace, '.phoenix-intake', 'requests.jsonl'), 'utf8');
  for (let n = 10; n < 40; n += 1) assert.ok(saved.includes(`form number ${n}.`), 'every one is saved until staff have it');
});
