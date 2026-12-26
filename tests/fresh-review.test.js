/**
 * The fresh independent review, part by part (the running gateway is in fresh-review-gateway.test.js): who goes first in the staff chat, what a stop or a crash may
 * not lose, and what a line shows.
 * Nothing here reaches a real service or person.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { TelegramAdapter } from '../src/adapters/telegram-adapter.js';
import { DANGER_WORDS, NOT_ANSWERED, PAST_LIMIT, POSSIBLE_DANGER } from '../src/alert-rules.js';
import { createTelegramMessageHandler, createWhatsAppMessageHandler } from '../src/channel-handlers.js';
import { createMediaHandler, createStaffDesk, createStaffSender } from '../src/customer-messages.js';
import { dangerLevelOfAll } from '../src/emergency.js';
import { IntakeLedger } from '../src/intake-ledger.js';
import { IntakeStore } from '../src/intake-store.js';
import { formatStaffNotes } from '../src/miniapp-notify.js';
import { registerMiniAppRoutes } from '../src/miniapp-routes.js';
import { OpenMessages } from '../src/open-messages.js';
import { StaffAlerts } from '../src/staff-alerts.js';

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, what, limitMs = 8000) {
  const deadline = Date.now() + limitMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await pause(10);
  }
}
const NO_ANSWER = /may have had no answer/;
const newFolder = () => mkdtemp(join(tmpdir(), 'phoenix-fresh-review-'));

/** The real desk, record, queue and sender, with a stand-in staff chat, the real number a minute and a short "minute". */
function staffSide({ minuteMs = 600, perMinute = 14, store, limit } = {}) {
  const it = { sent: [], saved: [] };
  const send = createStaffSender({
    staffChatId: () => '99',
    sendMessage: async (_chat, text) => { it.sent.push({ at: Date.now(), text }); },
    forwardMessage: async (_to, from, id) => { it.sent.push({ at: Date.now(), copied: `${from} ${id}` }); }
  });
  it.alerts = new StaffAlerts({ send, minuteMs, retryMs: [20], perMinute: () => perMinute, waitMs: 20 });
  it.ledger = new IntakeLedger({ store: store || { load: async () => [], append: async (entry) => { it.saved.push(entry); } }, alerts: it.alerts });
  it.passToStaff = createStaffDesk({ ledger: it.ledger, limit, staffChatId: () => '99' });
  let id = 0;
  it.pass = (chatId, message) => it.passToStaff({ channel: 'Telegram', chatId, messageId: String(id += 1), what: 'photo', ...message });
  it.requests = () => it.saved.filter(({ event }) => event === 'request');
  it.notes = () => it.sent.filter(({ text }) => text).map(({ text }) => text);
  it.copies = () => it.sent.filter(({ copied }) => copied);
  it.whenSent = (words) => it.sent.find(({ text }) => text?.includes(words))?.at;
  return it;
}
const LOOK = { what: POSSIBLE_DANGER, text: 'El refri muerde.' };

describe('who goes first in the staff chat', () => {
  test('60 voice notes from one chat and one flagged note from another: the flagged one is there at once', async () => {
    // The first reading of the danger rules is slow on a busy computer, and is not what this measures.
    await staffSide().pass('0', LOOK);
    const it = staffSide();
    for (let n = 0; n < 60; n += 1) void it.pass('1', { what: 'voice message', fileId: `f${n}` });
    await pause(50);
    const wrote = Date.now();
    void it.pass('2', LOOK);
    await until(() => it.whenSent('El refri muerde'), 'the flagged note');
    assert.ok(it.whenSent('El refri muerde') - wrote < 300, `${it.whenSent('El refri muerde') - wrote} ms of a 600 ms minute`);
    // Nothing is lost: each is saved with its recording, and staff see a reference for each.
    await until(() => it.requests().every(({ reference }) => it.notes().join('\n').includes(reference)), 'every reference', 20_000);
    assert.equal(it.requests().length, 61);
    assert.ok(it.requests().filter(({ request }) => request.what === 'voice message').every(({ request }) => request.fileId));
    assert.equal(it.copies().length, 10, 'the first ten of the hour come with the recording');
    assert.match(it.notes().find((note) => note.includes('saved in full')), /recordings? (?:is|are) not copied/i);
  });

  test('the cap on voice and audio is for each chat, and certain danger in the words still goes in full', async () => {
    const it = staffSide({ perMinute: 10_000 });
    for (let n = 0; n < 12; n += 1) await it.pass('1', { what: n % 2 ? 'voice message' : 'audio file', fileId: 'f' });
    await it.pass('2', { what: 'voice message', fileId: 'f' });
    await it.pass('1', { what: 'voice message', fileId: 'f', text: 'the panel is on fire' });
    assert.deepEqual(it.requests().map(({ request }) => Boolean(request.summaryOnly)), [...Array(10).fill(false), true, true, false, false]);
  });

  test('30 photos from one chat do not hold a flagged note', async () => {
    const it = staffSide();
    for (let n = 0; n < 30; n += 1) void it.pass('1', { fileId: 'f' });
    await pause(50);
    const wrote = Date.now();
    void it.pass('2', LOOK);
    await until(() => it.whenSent('El refri muerde'), 'the flagged note');
    assert.ok(it.whenSent('El refri muerde') - wrote < 300);
    await until(() => it.copies().length === 30, 'every photo', 15_000);
  });

  test('30 accounts past the limit, each with a long message: a flagged note goes first, and all of them still arrive', async () => {
    const it = staffSide({ minuteMs: 200 });
    for (let n = 0; n < 30; n += 1) void it.pass(`c${n}`, { what: PAST_LIMIT, text: `customer ${n}. ${'word '.repeat(395)}` });
    await pause(10);
    void it.pass('2', LOOK);
    await until(() => it.whenSent('El refri muerde'), 'the flagged note');
    assert.ok(it.notes().findIndex((note) => note.includes('El refri muerde')) <= 1, 'behind one gathered note at most');
    await until(() => Array.from({ length: 30 }, (_, n) => n).every((n) => it.whenSent(`customer ${n}.`)), 'everyone', 15_000);
  });

  test('a flagged line past the hourly number does not wait for the gathered note of the others', async () => {
    const it = staffSide({ limit: 1 });
    for (let n = 0; n < 40; n += 1) void it.pass('1', { what: PAST_LIMIT, text: `ordinary ${n}` });
    await pause(50);
    const wrote = Date.now();
    void it.pass('1', LOOK);
    await until(() => it.whenSent('El refri muerde'), 'the flagged line');
    assert.ok(it.whenSent('El refri muerde') - wrote < 300, `${it.whenSent('El refri muerde') - wrote} ms`);
  });

  test('certain danger goes ahead of flagged notes', async () => {
    const it = staffSide({ perMinute: 4 });
    for (let n = 0; n < 10; n += 1) void it.pass(`c${n}`, LOOK);
    await pause(20);
    const wrote = Date.now();
    void it.pass('2', { what: DANGER_WORDS, text: 'there is smoke in here' });
    await until(() => it.whenSent('smoke in here'), 'the danger alert');
    assert.ok(it.whenSent('smoke in here') - wrote < 200);
    assert.ok(it.notes().length <= 5);
  });

  test('a pile of flagged notes does not make an ordinary one wait for ever, at the lowest setting too', async () => {
    for (const perMinute of [14, 2]) {
      const it = staffSide({ minuteMs: 200, perMinute });
      for (let n = 0; n < 60; n += 1) void it.pass(`c${n}`, LOOK);
      await pause(10);
      const wrote = Date.now();
      void it.pass('2', { what: 'contact', text: 'my cousin' });
      await until(() => it.whenSent('my cousin'), 'the ordinary note');
      assert.ok(it.whenSent('my cousin') - wrote < 600, `${it.whenSent('my cousin') - wrote} ms at ${perMinute} a minute`);
      await until(() => it.notes().length === 61, 'all of them', 15_000);
    }
  });

  test('one chat with many flagged photos does not hold the flagged note of another', async () => {
    const it = staffSide();
    for (let n = 0; n < 30; n += 1) void it.pass('1', { fileId: 'f', text: 'the breaker keeps tripping and it buzzes' });
    await pause(50);
    const wrote = Date.now();
    void it.pass('2', LOOK);
    await until(() => it.whenSent('El refri muerde'), 'the flagged note');
    assert.ok(it.whenSent('El refri muerde') - wrote < 900, 'in the next minute at the latest');
  });

  test('hundreds of photos from one chat, past its number, leave room for the ordinary message of another', async () => {
    const it = staffSide({ minuteMs: 300, limit: 1 });
    for (let n = 0; n < 200; n += 1) void it.pass('1', { fileId: 'f' });
    await until(() => it.copies().length > 8, 'the pile to be under way');
    const wrote = Date.now();
    void it.pass('2', { what: 'contact', text: 'my cousin' });
    await until(() => it.whenSent('my cousin'), 'the ordinary note');
    assert.ok(it.whenSent('my cousin') - wrote < 700, `${it.whenSent('my cousin') - wrote} ms`);
  });
});

describe('what a gathered line shows', () => {
  const filler = 'We moved in last spring and we like the house a lot. ';
  const line = (text, what = NOT_ANSWERED) => formatStaffNotes([{ reference: 'PE-1', request: { channel: 'Telegram', chatId: '5', messageId: '1', what, text, summaryOnly: true } }]);

  test('possible danger late in a long message: the heading, and the part with the words', () => {
    for (const danger of ['The basement is flooding.', 'the breaker keeps tripping and it buzzes']) {
      const text = `${filler.repeat(20)}${danger} ${filler.repeat(10)}`;
      assert.equal(dangerLevelOfAll(text), 'possible', danger);
      const note = line(text);
      assert.match(note, /^👀 PLEASE LOOK/);
      assert.ok(note.includes(danger), note);
      assert.ok(note.length < 900);
    }
  });

  test('several messages past the limit with possible danger keep the heading too', () => {
    const one = (n) => ({ reference: `PE-${n}`, request: { channel: 'Telegram', chatId: String(n), messageId: '1', what: PAST_LIMIT, text: 'The basement is flooding.' } });
    assert.match(formatStaffNotes([one(1), one(2)]), /^👀 PLEASE LOOK/);
  });

  test('without danger it is still the first 100 characters', () => {
    const note = line(filler.repeat(20));
    assert.doesNotMatch(note, /PLEASE LOOK/);
    assert.ok(note.includes(filler.repeat(2).slice(0, 100)) && !note.includes(filler.repeat(3).slice(0, 130)));
  });

  test('an outage, through the desk: many long messages with danger late in them, and every one of them is readable', async () => {
    const it = staffSide({ minuteMs: 60, perMinute: 10_000 });
    for (let n = 0; n < 40; n += 1) void it.pass(`c${n}`, { what: NOT_ANSWERED, text: `${filler.repeat(12)}Number ${n}, the basement is flooding.` });
    await until(() => Array.from({ length: 40 }, (_, n) => n).every((n) => it.whenSent(`Number ${n}, the basement is flooding`)), 'every one');
    assert.ok(it.notes().every((note) => note.length <= 4096 && note.startsWith('👀 PLEASE LOOK')));
  });
});

describe('a message is on disk before the AI is asked', () => {
  /** One run of the bot on a folder. Starting another one on the same folder is what a kill -9 leaves behind. */
  function run(workspace, { passToStaff, ...options } = {}) {
    const it = staffSide({ minuteMs: 60, perMinute: 10_000, store: new IntakeStore(workspace), ...options });
    it.open = new OpenMessages({ workspace, ledger: it.ledger, handOver: passToStaff || it.passToStaff });
    return it;
  }
  const message = (n, more) => ({ channel: 'Telegram', chatId: `c${n}`, messageId: `m${n}`, name: `Sample ${n}`, text: `words of customer ${n}.`, ...more });
  const journal = async (workspace) => readFile(join(workspace, '.phoenix-intake', 'open-messages.jsonl'), 'utf8').catch(() => '');

  test('a crash with 40 customers waiting: staff get each one once, and never again', async () => {
    const workspace = await newFolder();
    const first = run(workspace);
    await first.open.load();
    const tracks = Array.from({ length: 41 }, (_, n) => first.open.begin(message(n)));
    await Promise.all(tracks.map(({ saved }) => saved));
    await tracks[40].finish();

    const second = run(workspace);
    await second.open.load();
    const all = () => second.notes().join('\n');
    await until(() => Array.from({ length: 40 }, (_, n) => n).every((n) => all().includes(`words of customer ${n}.`)), 'everyone');
    await pause(150);
    for (let n = 0; n < 40; n += 1) assert.equal(all().split(`words of customer ${n}.`).length, 2, `customer ${n} once`);
    assert.ok(!all().includes('words of customer 40.'), 'that one was answered');
    assert.ok(second.notes().every((note) => NO_ANSWER.test(note)));
    assert.ok(second.notes().length <= 10, 'gathered, not one by one');

    const third = run(workspace);
    await third.open.load();
    await pause(150);
    assert.deepEqual(third.notes(), []);
    assert.doesNotMatch(await journal(workspace), /words of customer/, 'no words are kept there once staff have them');
  });

  test('danger the rules know keeps its place and heading after the crash', async () => {
    const workspace = await newFolder();
    const first = run(workspace);
    await first.open.begin(message(1, { text: 'the basement is flooding' })).saved;
    await first.open.begin(message(2, { text: 'there is smoke' })).saved;
    const second = run(workspace);
    await second.open.load();
    await until(() => second.notes().length === 2, 'both');
    assert.match(second.notes().find((note) => note.includes('smoke')), /^🚨 POSSIBLE EMERGENCY/);
    assert.match(second.notes().find((note) => note.includes('flooding')), /^👀 PLEASE LOOK/);
  });

  test('staff had a note of it before the crash: no second one', async () => {
    const workspace = await newFolder();
    const first = run(workspace);
    await first.open.begin(message(1, { text: 'the basement is flooding' })).saved;
    await first.passToStaff({ ...message(1, { text: 'the basement is flooding' }), what: POSSIBLE_DANGER });
    assert.equal(first.notes().length, 1);
    const second = run(workspace);
    await second.open.load();
    await pause(100);
    assert.deepEqual(second.notes(), []);
  });

  test('the note was saved but had not gone out: it goes once, and says so', async () => {
    const workspace = await newFolder();
    const first = run(workspace);
    first.alerts.problem = () => 'the staff chat is out of reach';
    first.alerts.retryMs = [600_000];
    await first.open.begin(message(1, { text: 'the basement is flooding' })).saved;
    await first.passToStaff({ ...message(1, { text: 'the basement is flooding' }), what: POSSIBLE_DANGER });
    const second = run(workspace);
    await second.open.load();
    await until(() => second.notes().length > 0, 'the note');
    await pause(100);
    assert.equal(second.notes().length, 1);
    assert.match(second.notes()[0], /^👀 PLEASE LOOK/);
    assert.match(second.notes()[0], NO_ANSWER);
  });

  test('a crash while the handing over is under way loses nothing and repeats nothing that went out', async () => {
    const workspace = await newFolder();
    const first = run(workspace);
    await first.open.begin(message(1)).saved;
    const second = run(workspace, { passToStaff: async () => new Promise(() => {}) });
    void second.open.load();
    await pause(50);
    const third = run(workspace);
    await third.open.load();
    await until(() => third.notes().length === 1, 'the note');
  });

  test('the disk is full: the message still goes on to the AI, and a note that could not be saved goes in full', async () => {
    const full = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    const workspace = await newFolder();
    const it = run(workspace, { store: { load: async () => [], append: async () => { throw full; } } });
    it.open.write = async () => { throw full; };
    const track = it.open.begin(message(1));
    assert.equal(await track.saved, false);
    await track.finish();
    const text = `${'long words '.repeat(30)}the end`;
    for (let n = 0; n < 8; n += 1) await it.pass(`c${n}`, { what: NOT_ANSWERED, text: `${text} ${n}` });
    await until(() => it.notes().length === 8, 'every note');
    for (let n = 0; n < 8; n += 1) {
      const note = it.notes().find((one) => one.includes(`the end ${n}`));
      assert.match(note, /could NOT be saved on the bot/);
    }
  });

  test('staff got the note, only its record could not be saved: not sent again after the next restart', async () => {
    const workspace = await newFolder();
    await run(workspace).open.begin(message(1)).saved;
    const broken = { load: async () => [], append: async () => { throw new Error('no space'); } };
    const second = run(workspace, { store: broken });
    await second.open.load();
    assert.equal(second.notes().length, 1);
    const third = run(workspace, { store: broken });
    await third.open.load();
    await pause(100);
    assert.deepEqual(third.notes(), []);
  });

  test('a full disk that has room again: later messages are saved, and half a line does no harm', async () => {
    const workspace = await newFolder();
    await mkdir(join(workspace, '.phoenix-intake'), { recursive: true });
    await writeFile(join(workspace, '.phoenix-intake', 'open-messages.jsonl'), '{"event":"open","key":"cut sho');
    const first = run(workspace);
    assert.equal(await first.open.begin(message(1)).saved, true);
    const second = run(workspace);
    await second.open.load();
    await until(() => second.notes().length === 1, 'the note');
  });

  test('the record does not grow for ever while the bot keeps running', async () => {
    const workspace = await newFolder();
    const it = run(workspace);
    it.open.compactAt = 20_000;
    const waiting = it.open.begin(message(0));
    for (let n = 1; n < 100; n += 1) {
      const track = it.open.begin(message(n, { text: 'x'.repeat(2000) }));
      await track.saved;
      await track.finish();
    }
    await waiting.saved;
    assert.ok((await journal(workspace)).length < 60_000);
    assert.match(await journal(workspace), /words of customer 0\./, 'the one still waiting is kept');
  });

  test('WhatsApp: on disk while the AI is thinking, off it once answered, and kept when the reply did not go out', async () => {
    const workspace = await newFolder();
    const it = run(workspace);
    let during;
    const handler = createWhatsAppMessageHandler(async () => { during = await journal(workspace); return 'Yes.'; }, {}, { passToStaff: it.passToStaff, openMessages: it.open });
    const incoming = (id, reply = async () => {}) => ({ id, chatId: '5@c.us', from: '17205550123', fromName: 'Sample', body: `hello ${id}`, reply });
    await handler(incoming('a'));
    assert.match(during, /hello a/);
    const closed = async () => { throw new Error('page closed'); };
    await handler(incoming('b', closed)).catch(() => {});
    await until(() => it.notes().length > 0, 'the note, without a restart');
    assert.match(it.notes()[0], /hello b/);
    assert.match(it.notes()[0], /17205550123/, 'staff can see who to call');
    // Staff could not be told about this one, so they get it at the next start.
    const unheard = createWhatsAppMessageHandler(async () => 'Yes.', {}, { passToStaff: async () => ({ ok: false }), openMessages: it.open });
    await unheard(incoming('c', closed)).catch(() => {});
    const second = run(workspace);
    await second.open.load();
    await until(() => second.notes().length > 0, 'the note');
    await pause(100);
    assert.equal(it.notes().length, 1);
    assert.equal(second.notes().length, 1, 'and not the first one again');
    assert.match(second.notes()[0], /hello c/);
    assert.match(second.notes()[0], /17205550123/, 'staff can see who to call');
  });

  test('a disk that hangs costs nobody the danger warning', async () => {
    const it = run(await newFolder());
    it.open.reading = new Promise(() => {});
    const replies = [];
    const handler = createWhatsAppMessageHandler(async () => 'Yes.', {}, { passToStaff: it.passToStaff, openMessages: it.open });
    void handler({ id: 'a', chatId: '5@c.us', from: '17205550123', body: 'there is smoke', reply: async (text) => { replies.push(text); } });
    await until(() => replies.length > 0, 'the warning', 2500);
    assert.match(replies[0], /call 911 first/);
  });

  test('the AI fails and staff have the message: crossed off, so no old note comes back days later', async () => {
    const workspace = await newFolder();
    const it = run(workspace);
    const down = async () => { throw new Error('down'); };
    const whatsapp = createWhatsAppMessageHandler(down, {}, { passToStaff: it.passToStaff, openMessages: it.open });
    await whatsapp({ id: 'a', chatId: '5@c.us', from: '17205550123', body: 'hello', reply: async () => {} }).catch(() => {});
    let chat;
    const app = { get() {}, options() {}, post(path, ...rest) { if (path === '/api/miniapp/chat') chat = rest.at(-1); } };
    registerMiniAppRoutes(app, { handleMessage: down, passToStaff: it.passToStaff, openMessages: it.open });
    for (const requestId of ['r1', 'r2', 'r3']) {
      const res = { setHeader() {}, status() { return res; }, json() { return res; } };
      await chat({ requestId, body: { message: 'the same words' }, telegramUser: { id: '5', name: 'Sample' }, get: () => '' }, res);
    }
    const states = Object.fromEntries((await journal(workspace)).split('\n').filter(Boolean).map((line) => JSON.parse(line)).map(({ key, event }) => [key, event]));
    assert.deepEqual(Object.values(states), ['finished', 'finished', 'finished', 'finished']);
    assert.equal(it.notes().length, 2, 'the same words are one note');
  });

  test('a voice message is on disk before anything is asked to turn it into text', async () => {
    const workspace = await newFolder();
    const first = run(workspace);
    const handlers = new Map();
    let asked = false;
    new TelegramAdapter({ botToken: 'test' }, createTelegramMessageHandler(async () => 'Yes.', {}, { passToStaff: first.passToStaff }), {
      bot: { on: (name, on) => handlers.set(name, on), sendMessage: async () => {}, sendChatAction: async () => {}, getFile: () => { asked = true; return new Promise(() => {}); } },
      openMessages: first.open,
      mediaHandler: createMediaHandler({ passToStaff: first.passToStaff, isOperator: () => false })
    });
    void handlers.get('message')({ chat: { id: 7 }, from: { id: 7, first_name: 'Sample' }, message_id: 1, voice: { file_id: 'f1', duration: 2 } });
    await until(() => asked, 'the download');
    const second = run(workspace);
    await second.open.load();
    await until(() => second.copies().length === 1, 'the recording');
    assert.equal(second.notes().length, 1);
    assert.match(second.notes()[0], /voice message/);
    assert.match(second.notes()[0], NO_ANSWER);
  });
});
