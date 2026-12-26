import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { IntakeLedger, INTAKE_SESSION } from '../src/intake-ledger.js';
import { SessionManager } from '../src/session.js';
import { TelegramAdapter } from '../src/adapters/telegram-adapter.js';
import { createTelegramMessageHandler, createWhatsAppMessageHandler } from '../src/channel-handlers.js';
import { formatIntakeNotification } from '../src/miniapp-notify.js';
import { validateMiniAppSubmission } from '../src/miniapp-validate.js';

class FakeBot {
  constructor() { this.handlers = new Map(); this.sent = []; }
  on(name, handler) { this.handlers.set(name, handler); }
  async sendMessage(chatId, text, options) { this.sent.push({ chatId, text, options }); }
}

const say = (bot, id, text) => bot.handlers.get('message')({
  chat: { id }, from: { id, first_name: 'Test' }, text
});

test('a Telegram message gets exactly one reply', async () => {
  const bot = new FakeBot();
  new TelegramAdapter({ botToken: 'test' }, createTelegramMessageHandler(async () => 'one answer', {}), { bot });
  await say(bot, 5, 'hello');
  assert.deepEqual(bot.sent.map((m) => m.text), ['one answer']);
});

test('Telegram and WhatsApp strangers are customers; only listed chats are operators', async () => {
  const calls = [];
  const handleMessage = async (sessionId, text, context) => {
    calls.push({ sessionId, audience: context.audience });
    return 'ok';
  };
  const telegram = createTelegramMessageHandler(handleMessage, { operatorChatIds: ['42'] });
  await telegram({ chatId: '7', text: 'hi' });
  await telegram({ chatId: '42', text: 'hi' });
  const whatsapp = createWhatsAppMessageHandler(handleMessage, { operatorChatIds: ['boss@c.us'] });
  await whatsapp({ chatId: 'someone@c.us', body: 'hi' });
  await whatsapp({ chatId: 'boss@c.us', body: 'hi' });
  assert.deepEqual(calls, [
    { sessionId: 'telegram-customer-7', audience: 'customer' },
    { sessionId: 'telegram-42', audience: 'operator' },
    { sessionId: 'whatsapp-customer-someone@c.us', audience: 'customer' },
    { sessionId: 'whatsapp-boss@c.us', audience: 'operator' }
  ]);
});

test('people in one group chat each get their own conversation', async () => {
  const sessions = [];
  const handleMessage = async (sessionId) => { sessions.push(sessionId); return 'ok'; };
  const whatsapp = createWhatsAppMessageHandler(handleMessage, {});
  await whatsapp({ chatId: 'team@g.us', isGroup: true, from: '111', body: 'hi' });
  await whatsapp({ chatId: 'team@g.us', isGroup: true, from: '222', body: 'hi' });
  const bot = new FakeBot();
  new TelegramAdapter({ botToken: 'test' }, createTelegramMessageHandler(handleMessage, {}), { bot });
  for (const id of [333, 444]) {
    await bot.handlers.get('message')({ chat: { id: -5 }, from: { id, first_name: 'Test' }, text: 'hi' });
  }
  assert.equal(new Set(sessions).size, 4);
});

test('a record that cannot be read is reported and read again, not taken as empty for good', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'phoenix-ledger-'));
  const persistence = new SessionManager(workspace);
  // A folder where the file should be: reading it fails.
  await mkdir(persistence.getSessionPath(INTAKE_SESSION), { recursive: true });
  await assert.rejects(persistence.load(INTAKE_SESSION, { strict: true }));

  const entries = [];
  let broken = true;
  const flaky = {
    async load() { if (broken) throw new Error('disk trouble'); return entries; },
    async append(_session, entry) { entries.push(entry); }
  };
  const first = new IntakeLedger({ persistence: flaky });
  broken = false;
  await first.once({ key: 'k', content: 1 }, async () => 'receipt');
  broken = true;
  const restarted = new IntakeLedger({ persistence: flaky });
  await restarted.load();
  broken = false;
  const repeat = await restarted.once({ key: 'k', content: 1 }, async () => assert.fail('sent twice'));
  assert.equal(repeat.duplicate, true);
});

test('two copies at once after an old record has expired still run once', async () => {
  let time = 0;
  let runs = 0;
  const ledger = new IntakeLedger({ ttlMs: 1000, now: () => time });
  const work = async () => {
    runs += 1;
    await new Promise((done) => setTimeout(done, 5));
    return 'receipt';
  };
  await ledger.once({ key: 'k', content: 1 }, work);
  time = 5000;
  const results = await Promise.all([1, 2].map(() => ledger.once({ key: 'k', content: 1 }, work)));
  assert.equal(runs, 2);
  assert.deepEqual(results.map((r) => r.duplicate), [false, true]);
});

const fieldsOf = (data) => Object.keys(validateMiniAppSubmission(data)).sort();
const person = { name: 'Test Customer', phone: '720-555-0123' };

test('submission checks name every field that needs fixing', () => {
  assert.deepEqual(fieldsOf({ type: 'service_request' }), ['category', 'name', 'phone']);
  assert.deepEqual(fieldsOf({ type: 'service_request', category: 'panels', ...person }), []);
  assert.deepEqual(fieldsOf({ type: 'service_request', category: 'panels', ...person, urgency: 'whenever' }), ['urgency']);
  assert.deepEqual(fieldsOf({ type: 'service_request', category: 'panels', ...person, notes: 'x'.repeat(2001) }), ['notes']);
  assert.deepEqual(fieldsOf({ type: 'generator_lead', coverage: 'managed', ...person }), ['totalLoadWatts']);
  assert.deepEqual(fieldsOf({ type: 'maintenance_request', serviceCode: 'NOPE', ...person }), ['service']);
  assert.deepEqual(fieldsOf({ type: 'maintenance_request', serviceCode: 'GEN_BATT', ...person, preferredDate: '2030-02-31' }), ['preferredDate']);
});

test('phone check takes the ways people write a US number and refuses the rest', () => {
  const phoneOk = (phone) => !fieldsOf({ type: 'service_request', category: 'panels', name: 'T', phone }).includes('phone');
  for (const good of ['7205550123', '(720) 555-0123', '+1 720 555 0123', '1-720-555-0123', '720.555.0123']) {
    assert.equal(phoneOk(good), true, good);
  }
  for (const bad of ['555-0123', '0205550123', '7201550123', 'call me', '720555012345', '7205550123 <b>']) {
    assert.equal(phoneOk(bad), false, bad);
  }
});

test('the staff note carries the details the runtime cannot store', () => {
  const text = formatIntakeNotification({
    type: 'maintenance_request', service: 'Annual Maintenance Service', serviceCode: 'GEN_MAINT', ...person,
    notes: 'Call first', preferredDate: '2030-06-03', preferredTime: 'morning'
  }, { receipt_id: 'R-1' });
  for (const part of ['MAINTENANCE REQUEST', 'Annual Maintenance Service', '720-555-0123', 'Call first', '2030-06-03', 'morning', 'R-1']) {
    assert.ok(text.includes(part), part);
  }
  for (const type of ['size', 'sizing', 'generator-lead']) {
    const lead = formatIntakeNotification({ type, coverage: 'managed', totalLoadWatts: 5300, circuits: ['Refrigerator'], ...person });
    assert.match(lead, /GENERATOR LEAD[\s\S]*Refrigerator/, type);
  }
  assert.ok(formatIntakeNotification({ type: 'service_request', notes: 'x'.repeat(9000), ...person }, {}).length <= 4096);
});
