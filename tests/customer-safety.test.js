import assert from 'node:assert/strict';
import test from 'node:test';

import { TelegramAdapter } from '../src/adapters/telegram-adapter.js';
import { createTelegramMessageHandler, createWhatsAppMessageHandler } from '../src/channel-handlers.js';
import { DANGER_LINE } from '../src/emergency.js';
import { formatStaffNote } from '../src/miniapp-notify.js';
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
  assert.deepEqual(bot.sent.map((m) => m.text), [`one answer\n\n${DANGER_LINE}`]);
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

test('the staff note carries everything needed to call the customer back', () => {
  const note = (request, rest) => formatStaffNote({ request, ...rest });
  const text = note({
    type: 'maintenance_request', service: 'Annual Maintenance Service', serviceCode: 'GEN_MAINT', ...person,
    notes: 'Call first', preferredDate: '2030-06-03', preferredTime: 'morning'
  }, { reference: 'PE-TEST2345', runtime: 'refused' });
  for (const part of ['MAINTENANCE REQUEST', 'Annual Maintenance Service', '720-555-0123', 'Call first', '2030-06-03', 'morning', 'PE-TEST2345', 'NOT in the runtime']) {
    assert.ok(text.includes(part), part);
  }
  for (const type of ['size', 'sizing', 'generator-lead']) {
    const lead = note({ type, coverage: 'managed', totalLoadWatts: 5300, circuits: ['Refrigerator'], ...person });
    assert.match(lead, /GENERATOR LEAD[\s\S]*Refrigerator/, type);
  }
  assert.ok(note({ type: 'service_request', notes: 'x'.repeat(9000), ...person }).length <= 4096);
  const tooSmall = note({ type: 'generator_lead', coverage: 'essential', totalLoadWatts: 9000, recommended: '7kW Guardian', recommendedKW: 7, ...person });
  assert.match(tooSmall, /smaller than the load/);
});
