/**
 * What had to hold before going live, part by part (the running gateway is in before-live-gateway.test.js).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { DANGER_WORDS, NOT_ANSWERED } from '../src/alert-rules.js';
import { createStaffDesk, createStaffSender } from '../src/customer-messages.js';
import { IntakeLedger } from '../src/intake-ledger.js';
import { StaffAlerts } from '../src/staff-alerts.js';
import { BOT_ROOT } from './helpers/stand-ins.js';

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, what, limitMs = 20_000) {
  const deadline = Date.now() + limitMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await pause(5);
  }
}

const MINUTE = 500; // a short "minute", with the real number of messages in it
function staffSide() {
  const sent = [];
  const alerts = new StaffAlerts({
    minuteMs: MINUTE, retryMs: [20], waitMs: 20,
    send: createStaffSender({
      staffChatId: () => '99',
      sendMessage: async (_chat, text) => { sent.push({ at: Date.now(), text }); },
      forwardMessage: async () => { sent.push({ at: Date.now(), text: '' }); }
    })
  });
  const passToStaff = createStaffDesk({ ledger: new IntakeLedger({ store: { load: async () => [], append: async () => {} }, alerts }), staffChatId: () => '99' });
  let id = 0;
  const pass = (chatId, message) => passToStaff({ channel: 'Telegram', chatId, messageId: String(id += 1), name: `Sample ${chatId}`, ...message });
  /** How many "minutes" after `since` the first note with these words came. */
  const minutes = async (words, since) => {
    const note = () => sent.find(({ text }) => text.includes(words));
    await until(note, words);
    return (note().at - since) / MINUTE;
  };
  return { sent, passToStaff, pass, minutes };
}

describe('a flood from one chat', () => {
  const flood = (it) => {
    for (let n = 0; n < 60; n += 1) void it.pass('1', { what: 'photo', fileId: 'f' });
    for (let n = 0; n < 60; n += 1) void it.pass('1', { what: NOT_ANSWERED, text: `flood ${n}` });
  };

  for (const [name, message] of Object.entries({
    'an ordinary photo': { what: 'photo', fileId: 'f', text: 'here is my panel' },
    'a text the assistant did not answer': { what: NOT_ANSWERED, text: 'here is my panel' }
  })) {
    test(`${name} from another customer has its staff note within about a minute`, async () => {
      const it = staffSide();
      flood(it);
      await pause(MINUTE / 5);
      const since = Date.now();
      void it.pass('2', message);
      const waited = await it.minutes('here is my panel', since);
      assert.ok(waited < 1.6, `${waited.toFixed(1)} minutes`);
    });
  }

  test('danger still goes at once', async () => {
    const it = staffSide();
    flood(it);
    await pause(MINUTE / 5);
    const since = Date.now();
    void it.pass('2', { what: DANGER_WORDS, text: 'the panel is on fire' });
    assert.ok(await it.minutes('panel is on fire', since) < 0.2);
  });
});

test('one message number used for two different messages: staff get both', async () => {
  const it = staffSide();
  const message = { channel: 'Telegram', chatId: '3', messageId: '1', what: DANGER_WORDS };
  assert.equal((await it.passToStaff({ ...message, text: 'my outlet is sparking' })).ok, true);
  assert.equal((await it.passToStaff({ ...message, text: 'the panel is on fire' })).ok, true);
  assert.equal(it.sent.length, 2);
  await it.passToStaff({ ...message, text: 'the panel is on fire' });
  assert.equal(it.sent.length, 2, 'the same words again are one note');
});

test('no bot is named in the code, settings or documents', () => {
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: BOT_ROOT, encoding: 'utf8' }).split('\n')
    .filter((file) => /\.(js|json|md|sh|yml|ps1|html|example)$/.test(file) && !/^(tests\/|package-lock)/.test(file));
  assert.ok(files.length > 50);
  const named = files.flatMap((file) => {
    let text = '';
    try { text = readFileSync(join(BOT_ROOT, file), 'utf8'); } catch { /* moved away and not committed yet */ }
    return [...text.matchAll(/(?:\bt(?:elegram)?\.me\/|(?<![\w.])@)(?!BotFather\b)\w*bot\b/gi)].map(([found]) => `${file}: ${found}`);
  });
  assert.deepEqual(named, []);
});
