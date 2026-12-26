/**
 * Phoenix Echo Gateway - what staff see about a customer request
 *
 * `completeRequest` is what gets saved, `formatStaffNote` is what gets sent. Plain
 * text on purpose: customer input is never parsed as Telegram markup.
 */

import { dangerLevelOfAll, dangerPart, NOT_ANSWERED, POSSIBLE_DANGER, UNFINISHED, UNHEARD } from './emergency.js';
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
  homeSize: 20, preferredDate: 10, preferredTime: 20, coverage: 40, recommended: 60, alternative: 60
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
  if (data?.closeToRating === true) request.closeToRating = true;
  const { lat, lng } = data?.location || {};
  if (Number.isFinite(lat) && Number.isFinite(lng)) request.location = { lat, lng };
  return request;
}

/** 'certain', 'possible' or 'none', from the urgency the customer picked and every word they typed. */
export function requestDanger(data) {
  if (data?.urgency === 'emergency') return 'certain';
  return dangerLevelOfAll([data?.notes, data?.description, data?.text, data?.generatorModel, data?.model, data?.address].filter(Boolean).join('\n'));
}

export function isEmergencyRequest(data) {
  return requestDanger(data) === 'certain';
}

/** The same for a staff copy: the assistant may have seen danger in words the rules do not know. */
export function noteDanger(request) {
  const found = requestDanger(request);
  return found === 'none' && request?.what === POSSIBLE_DANGER ? 'possible' : found;
}

const HEADINGS = { certain: '🚨 POSSIBLE EMERGENCY: call now', possible: '👀 PLEASE LOOK: this may be about danger' };
const NOT_FINISHED = 'The bot stopped before this was finished. The customer may have had no answer. Please contact them.';
const LINE_TEXT = 100;
const LOOK_TEXT = 200;

/** The start of the message. When it holds danger the rules know, the part with those words, wherever it is. */
function lineText(text) {
  const all = clean(text, Infinity);
  if (all.length <= LINE_TEXT) return all;
  const level = dangerLevelOfAll(all);
  const part = level === 'none' ? '' : dangerPart(all, LOOK_TEXT);
  if (!part) return clean(all, level === 'none' ? LINE_TEXT : LOOK_TEXT);
  return `${all.startsWith(part) ? '' : '… '}${part}${all.endsWith(part) ? '' : ' …'}`;
}

/** One message in a note that gathers several. */
export const summaryLine = (request, reference) => {
  const from = [clean(request.name, 60), `${clean(request.channel, 40)} ${clean(request.chatId, 80)}`, request.username && `@${clean(request.username, 60)}`];
  return `• ${reference} ${from.filter(Boolean).join(', ')}: ${[clean(request.media, 60), lineText(request.text)].filter(Boolean).join(': ') || clean(request.what, 60)}`;
};

const HOME_SIZES = {
  over_4500: () => '⚠️ OVER 4,500 sq ft. The app gave no size: an electrician must size this one',
  unknown: (sqft) => `the customer did not know. The app counted ${sqft} sq ft, the largest it sizes`
};

function homeSizeText(data) {
  const sqft = Number(data.sqft);
  if (Object.hasOwn(HOME_SIZES, data.homeSize || '')) return HOME_SIZES[data.homeSize](sqft);
  return sqft > 0 ? `${sqft} sq ft${data.homeSize ? ' (the top of the range they picked)' : ''}` : 'not given';
}

function shownSize(data) {
  if (data.closeToRating) return 'no size and no price. The load comes close to what the nearest unit is rated for, and altitude, fuel and motor starting are not counted. An electrician must size it';
  if (data.exceedsTool) return `no size, the ${data.homeSize === 'over_4500' ? 'home' : 'load'} is larger than the app covers`;
  return `Generac ${data.recommended || 'unknown'}`;
}

function generatorLines(data) {
  const watts = Number(data.load_watts ?? data.totalLoadWatts ?? 0);
  const lines = [
    'GENERATOR LEAD (app estimate, an electrician must confirm)',
    `Customer was shown: ${shownSize(data)}`
  ];
  if (data.estimatedTotal) lines.push(`Total shown: $${data.estimatedTotal.toFixed(2)}`);
  if (!data.exceedsTool && data.recommendedKW * 1000 < watts) {
    lines.push('⚠️ That unit is smaller than the load below. Do not quote it.');
  }
  lines.push(
    `Load: ${data.homeSize === 'over_4500' ? 'at least ' : ''}${(watts / 1000).toFixed(1)} kW`,
    `Coverage: ${clean(data.coverage)}`,
    `Home size: ${homeSizeText(data)}`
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
  const lines = [`${clean(data.channel, 40)} MESSAGE: ${data.media ? `${clean(data.media, 60)}, ` : ''}${clean(data.what, 60)}`];
  if (data.interrupted || data.what === UNFINISHED) lines.push(NOT_FINISHED);
  if (data.whatsappType) lines.push(`WhatsApp calls it "${clean(data.whatsappType, 40)}". Please open the chat to see it.`);
  if (data.contact) lines.push(`Shared contact: ${clean(data.contact.name)} ${clean(data.contact.phone, 30)}`);
  if (data.lastCopied) lines.push('This person keeps writing. Later messages this hour are only copied here if they look like danger. Please check the chat.');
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
  if (data.summaryOnly) return formatStaffNotes([record]);
  const danger = noteDanger(data);
  if (HEADINGS[danger]) lines.push(HEADINGS[danger]);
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

/** One note for several messages, so a lot of them does not flood staff. */
export function formatStaffNotes(records) {
  if (records.every(({ request }) => request.summaryOnly)) {
    const line = ({ request, reference }) => summaryLine(request, reference);
    const flagged = records.filter(({ request }) => noteDanger(request) !== 'none');
    const others = records.filter((record) => !flagged.includes(record));
    const all = (what) => records.every(({ request }) => request.what === what);
    const [why, ending] = (all(NOT_ANSWERED) && ['the assistant is not answering customers', 'Nobody has answered these. Please check the chats.'])
      || (all(UNFINISHED) && ['the bot stopped before these were finished', 'These customers may have had no answer. Please contact them.'])
      || ['this chat passed the hourly number of notes', 'Please check the chat.'];
    const recordings = records.some(({ request }) => UNHEARD.has(request.media || request.what));
    return [
      ...(flagged.length > 0 ? [HEADINGS.possible, ...flagged.map(line), ''] : []),
      `${records.length === 1 ? '1 more message' : `${records.length} more messages`} saved in full on the bot. Only a line of each is sent, because ${why}${others.length > 0 ? ':' : '.'}`,
      ...others.map(line),
      ...(recordings ? ['Recordings are not copied here, and nobody has listened to them. Please contact these customers.'] : []),
      ...(records.some(({ request }) => request.interrupted) ? ['The bot stopped before some of these were finished, so the customer may have had no answer.'] : []),
      ending
    ].join('\n').slice(0, TELEGRAM_LIMIT);
  }
  if (records.length === 1) return formatStaffNote(records[0]);
  const danger = records.some(({ request }) => isEmergencyRequest(request));
  const look = !danger && records.some(({ request }) => noteDanger(request) === 'possible');
  const lines = [
    ...(danger ? [HEADINGS.certain] : []),
    ...(look ? [HEADINGS.possible] : []),
    danger ? `${records.length} more messages:` : `${records.length} messages past the limit, not answered by the assistant:`
  ];
  for (const { request, reference } of records) {
    const from = [clean(request.name, 100), clean(request.phone, 30), `${clean(request.channel, 40)} ${clean(request.chatId, 80)}`, request.username && `@${clean(request.username, 60)}`];
    lines.push('', `👤 ${from.filter(Boolean).join(', ')} (${reference})`, `💬 ${clean(request.text, 2000)}`);
    if (request.lastCopied) lines.push('This person keeps writing. Please check the chat.');
    if (request.interrupted) lines.push(NOT_FINISHED);
  }
  return lines.join('\n').slice(0, TELEGRAM_LIMIT);
}
