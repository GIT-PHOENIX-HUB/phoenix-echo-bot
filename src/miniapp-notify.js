/**
 * Phoenix Echo Gateway - what staff see about a customer request
 *
 * `completeRequest` is what gets saved, `formatStaffNote` is what gets sent. Plain
 * text on purpose: customer input is never parsed as Telegram markup.
 */

import { looksLikeEmergency } from './emergency.js';
import { submissionKind } from './miniapp-validate.js';

const CATEGORIES = {
  lighting: 'Lighting',
  circuits: 'Circuits',
  panels: 'Panel / Service',
  devices: 'Outlets / Switches',
  generators: 'Generator',
  specialty: 'Specialty / EV'
};
const URGENCIES = {
  emergency: '🚨 EMERGENCY',
  this_week: '⚡ This week',
  soon: '⚡ This week',
  flexible: '📅 Flexible'
};
const TELEGRAM_LIMIT = 4096;

const clean = (value, max = 200) => String(value ?? '').trim().slice(0, max);

const LIMITS = {
  submissionId: 64, type: 40, name: 100, phone: 30, address: 200, notes: 2000, description: 2000,
  category: 40, urgency: 20, property: 20, property_type: 20,
  service: 60, service_key: 40, serviceKey: 40, serviceCode: 40, generatorModel: 100, model: 100,
  preferredDate: 10, preferredTime: 20, coverage: 40, recommended: 60, alternative: 60
};
const NUMBERS = ['sqft', 'load_watts', 'totalLoadWatts', 'pickedWatts', 'requiredKW', 'recommendedKW', 'estimatedTotal'];

/** Every detail the customer gave, bounded in size, and nothing the app does not send. */
export function completeRequest(data) {
  const request = {};
  for (const [key, max] of Object.entries(LIMITS)) {
    const value = data?.[key];
    if (typeof value === 'string' && value.trim()) request[key] = clean(value, max);
  }
  for (const key of NUMBERS) {
    if (data?.[key] !== null && data?.[key] !== '' && Number.isFinite(Number(data?.[key]))) request[key] = Number(data[key]);
  }
  if (Array.isArray(data?.circuits)) request.circuits = data.circuits.slice(0, 40).map((item) => clean(item, 60));
  if (data?.exceedsTool === true) request.exceedsTool = true;
  const { lat, lng } = data?.location || {};
  if (Number.isFinite(lat) && Number.isFinite(lng)) request.location = { lat, lng };
  return request;
}

export function isEmergencyRequest(data) {
  return data?.urgency === 'emergency' || looksLikeEmergency(`${data?.notes || ''}\n${data?.description || ''}\n${data?.text || ''}`);
}

function generatorLines(data) {
  const watts = Number(data.load_watts ?? data.totalLoadWatts ?? 0);
  const lines = [
    'GENERATOR LEAD (app estimate, an electrician must confirm)',
    data.exceedsTool
      ? 'Customer was shown: no size, the load is larger than the app covers'
      : `Customer was shown: Generac ${data.recommended || 'unknown'}`
  ];
  if (data.estimatedTotal) lines.push(`Total shown: $${data.estimatedTotal.toFixed(2)}`);
  if (!data.exceedsTool && data.recommendedKW * 1000 < watts) {
    lines.push('⚠️ That unit is smaller than the load below. Do not quote it.');
  }
  lines.push(
    `Load: ${(watts / 1000).toFixed(1)} kW`,
    `Coverage: ${clean(data.coverage)}`,
    `Home size: ${Number(data.sqft) > 0 ? `${Number(data.sqft)} sq ft` : 'not given'}`
  );
  if (data.circuits?.length) lines.push(`Items: ${data.circuits.join(', ')}`);
  return lines;
}

function requestLines(data) {
  const kind = submissionKind(data);
  if (kind === 'service') {
    return [
      'SERVICE REQUEST',
      CATEGORIES[data.category] || clean(data.category),
      URGENCIES[data.urgency] || URGENCIES.flexible,
      (data.property_type || data.property) === 'commercial' ? 'Commercial' : 'Residential'
    ];
  }
  if (kind === 'generator') return generatorLines(data);
  if (kind === 'maintenance') {
    const lines = [
      'MAINTENANCE REQUEST',
      clean(data.service || data.service_key || data.serviceKey || data.serviceCode),
      `Generator: ${clean(data.generatorModel || data.model) || 'model not given'}`
    ];
    if (data.preferredDate || data.preferredTime) {
      lines.push(`Prefers: ${[data.preferredDate, data.preferredTime].filter(Boolean).join(', ')} (not confirmed)`);
    }
    return lines;
  }
  const lines = [`${clean(data.channel, 40)} MESSAGE: ${clean(data.what, 60)}`];
  if (data.contact) lines.push(`Shared contact: ${clean(data.contact.name)} ${clean(data.contact.phone, 30)}`);
  lines.push(`Chat: ${clean(data.chatId, 80)}${data.username ? ` (@${clean(data.username, 60)})` : ''}`);
  return lines;
}

function whereItIs({ runtime, receipt, saved }) {
  const lines = [];
  if (runtime === 'accepted') lines.push(`The runtime has it. Receipt: ${clean(Object.values(receipt || {})[0], 80)}`);
  if (runtime === 'refused') lines.push('NOT in the runtime. This note is how you find out: please call the customer.');
  if (runtime === 'none') lines.push('NOT in the runtime. Please contact the customer.');
  if (runtime === 'uncertain') lines.push('The runtime MAY also have it: check before creating a second job. Please call the customer.');
  if (saved === false) lines.push('⚠️ It could NOT be saved on the bot. This note is the only copy.');
  return lines;
}

/** @param record { request, reference, receivedAt, runtime, receipt, saved } */
export function formatStaffNote(record) {
  const data = record.request;
  const lines = [];
  if (isEmergencyRequest(data)) lines.push('🚨 POSSIBLE EMERGENCY: call now');
  // Who to call and the receipt come first, so a long note can never push them out.
  if (record.reference) lines.push(`Reference: ${record.reference}`);
  if (data.name) lines.push(`👤 ${clean(data.name, 100)}`);
  if (data.phone) lines.push(`📱 ${clean(data.phone, 30)}`);
  if (data.address) lines.push(`📍 ${clean(data.address)}`);
  if (data.location) lines.push(`🗺️ ${data.location.lat}, ${data.location.lng}`);
  lines.push(...whereItIs(record), ...requestLines(data));
  if (record.receivedAt) {
    lines.push(`Sent: ${new Date(record.receivedAt).toLocaleString('en-US', { timeZone: 'America/Denver' })} Denver time`);
  }
  const note = clean(data.notes || data.description || data.text, 2000);
  if (note) lines.push(`💬 ${note}`);
  return lines.join('\n').slice(0, TELEGRAM_LIMIT);
}
