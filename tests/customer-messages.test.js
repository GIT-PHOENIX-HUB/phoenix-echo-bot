import assert from 'node:assert/strict';
import test from 'node:test';

import { createWhatsAppMessageHandler } from '../src/channel-handlers.js';
import { createMediaHandler, createStaffDesk } from '../src/customer-messages.js';
import { looksLikeEmergency } from '../src/emergency.js';
import { IntakeLedger } from '../src/intake-ledger.js';
import { withoutPhone } from '../src/session.js';
import { StaffAlerts } from '../src/staff-alerts.js';
import { buildTelegramPollingOptions, describeTelegramMedia } from '../src/adapters/telegram-adapter.js';

const DANGER = [
  'my panel is smoking, help', 'I see smoke', 'the outlet caught fire', 'sparks from the breaker', 'I got shocked by the dryer',
  'there is a downed power line in the yard', 'the line is down', 'I smell gas', 'gas leak by the generator', 'smells like propane',
  'burning smell from the attic', 'the smoke alarm is going off', 'the carbon monoxide alarm is beeping',
  'CO detector going off', 'our CO alarm went off', 'smoke/CO alarm keeps beeping', 'gas alarm is sounding', 'hay humo en la cocina'
];
const SAFE = [
  'Install smoke detectors in 3 rooms', 'replace the fire alarm', 'add a CO detector', 'Colorado springs quote', 'my doorbell is ringing', 'EV charger quote', 'natural gas generator, 22kW',
  'annual service with spark plugs', 'outlet by the fireplace', 'two lights are burned out', 'Panel hums at night', '', null
];

test('danger words are caught and everyday words are not', () => {
  for (const text of DANGER) assert.equal(looksLikeEmergency(text), true, text);
  for (const text of SAFE) assert.equal(looksLikeEmergency(text), false, String(text));
});

test('a staff alert is never retried while Telegram may still be sending it', () => {
  // One alert can be three calls: the note, a copy of the customer's file, and word that the copy failed.
  const longest = 3 * buildTelegramPollingOptions().request.timeout;
  assert.ok(new StaffAlerts({ send: async () => {} }).sendTimeoutMs > longest);
});

function desk({ up = true, limit } = {}) {
  const sent = [];
  const alerts = new StaffAlerts({ waitMs: 50, send: async ({ record }) => { if (!up) throw new Error('off'); sent.push(record.request); } });
  const store = { load: async () => [], append: async () => {} };
  const passToStaff = createStaffDesk({ ledger: new IntakeLedger({ store, alerts }), limit, staffChatId: () => '99' });
  return { sent, passToStaff, mediaHandler: createMediaHandler({ passToStaff, staffChatId: () => '99', isOperator: (id) => id === 'boss@c.us' }) };
}
const incoming = (extra) => {
  const replies = [];
  return { replies, id: 'm1', chatId: 'someone@c.us', from: '17205550123', fromName: 'Sample', body: '', reply: async (text) => { replies.push(text); }, ...extra };
};

test('WhatsApp media with or without a caption is answered and reaches staff with the number to call', async () => {
  for (const body of ['', 'my panel is smoking']) {
    const { sent, ...handlers } = desk();
    const handler = createWhatsAppMessageHandler(async () => assert.fail('the assistant cannot see pictures'), {}, handlers);
    const message = incoming({ body, mediaKind: 'photo' });
    await handler(message);
    assert.match(message.replies[0], /call 911[\s\S]*alerted our staff/);
    assert.equal(sent[0].phone, '17205550123');
    assert.equal(sent[0].text, body);
  }
  const down = desk({ up: false });
  const message = incoming({ mediaKind: 'photo' });
  await createWhatsAppMessageHandler(async () => 'x', {}, down)(message);
  assert.match(message.replies[0], /could not get your photo to our staff yet.*441-7499/);
});

test('an operator caption still reaches the assistant, and a captionless picture is still answered', async () => {
  const handler = createWhatsAppMessageHandler(async (_id, text) => `did: ${text}`, { operatorChatIds: ['boss@c.us'] }, desk());
  const captioned = incoming({ chatId: 'boss@c.us', body: 'status', mediaKind: 'photo' });
  await handler(captioned);
  assert.deepEqual(captioned.replies, ['did: status']);
  const bare = incoming({ chatId: 'boss@c.us', mediaKind: 'photo' });
  await handler(bare);
  assert.match(bare.replies[0], /could not read/);
});

test('one chat cannot flood staff: past the hourly number each message is saved and staff get a line of it', async () => {
  const { sent, passToStaff } = desk({ limit: 2 });
  const results = [];
  for (const messageId of ['1', '2', '3']) results.push((await passToStaff({ channel: 'Telegram', chatId: '5', messageId, what: 'photo' })).ok);
  assert.deepEqual(results, [true, true, true]);
  assert.deepEqual(sent.map(({ summaryOnly }) => Boolean(summaryOnly)), [false, false, true]);
  assert.equal((await passToStaff({ channel: 'Telegram', chatId: '6', messageId: '1', what: 'photo' })).ok, true);
});

test('the staff chat never raises alerts about itself, and chat notices are not messages', async () => {
  const { sent, mediaHandler } = desk();
  assert.equal(await mediaHandler({ channel: 'Telegram', chatId: '99', messageId: '1', what: 'photo' }), null);
  assert.equal(sent.length, 0);
  assert.equal(describeTelegramMedia({ chat: { id: 1 }, new_chat_members: [{}] }), null);
});

test('WhatsApp session names lose their phone number in logs', () => {
  assert.equal(withoutPhone('whatsapp-customer-17205550123_c_us'), 'whatsapp-customer-***23_c_us');
  assert.equal(withoutPhone('telegram-customer-123456789'), 'telegram-customer-123456789');
});
