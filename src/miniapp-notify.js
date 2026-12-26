/**
 * Phoenix Echo Gateway - staff note for an accepted Mini App request
 *
 * Moved here from the mini app repository's server-handler.js. Plain text on
 * purpose: customer input is never parsed as Telegram markup.
 */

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

/** Everything the customer typed or chose that runtime intake has no field for. */
export function detailsNotInRuntime(data) {
  const details = {};
  const type = clean(data?.type).toLowerCase().replaceAll('-', '_');
  const keep = (key, value) => {
    if (value !== undefined && value !== null && value !== '') details[key] = value;
  };
  if (type.startsWith('maintenance')) {
    keep('notes', clean(data.notes, 2000));
    keep('preferredDate', clean(data.preferredDate, 10));
    keep('preferredTime', clean(data.preferredTime, 20));
  }
  if (type === 'generator_lead') {
    if (Array.isArray(data.circuits)) keep('circuits', data.circuits.slice(0, 40).map((c) => clean(c, 60)));
    keep('recommended', clean(data.recommended, 60));
    keep('alternative', clean(data.alternative, 60));
    if (data.exceedsTool === true) details.exceedsTool = true;
  }
  if (type === 'service_request' && clean(data.address) && data.location) {
    const { lat, lng } = data.location;
    if (Number.isFinite(lat) && Number.isFinite(lng)) details.location = { lat, lng };
  }
  return details;
}

export function formatIntakeNotification(data, receipt = {}) {
  const type = clean(data?.type).toLowerCase().replaceAll('-', '_');
  const details = detailsNotInRuntime(data);
  const lines = [];
  if (type === 'service_request') {
    lines.push(
      '🔥 NEW SERVICE REQUEST',
      CATEGORIES[data.category] || clean(data.category),
      URGENCIES[data.urgency] || URGENCIES.flexible,
      (data.property_type || data.property) === 'commercial' ? 'Commercial' : 'Residential'
    );
  } else if (type === 'generator_lead') {
    lines.push(
      '⛑️ GENERATOR LEAD (app estimate, needs an electrician to confirm)',
      details.exceedsTool
        ? 'Load is larger than the sizes the app covers'
        : `App suggested: Generac ${details.recommended || 'unknown'}`,
      `Load: ${(Number(data.load_watts ?? data.totalLoadWatts ?? 0) / 1000).toFixed(1)} kW`,
      `Coverage: ${clean(data.coverage)}`,
      `Home size: ${Number(data.sqft) > 0 ? `${Number(data.sqft)} sq ft` : 'not given'}`
    );
    if (details.circuits?.length) lines.push(`Circuits: ${details.circuits.join(', ')}`);
  } else {
    lines.push(
      '🔧 MAINTENANCE REQUEST',
      clean(data.service || data.service_key || data.serviceCode),
      `Generator: ${clean(data.generatorModel || data.model) || 'model not given'}`
    );
    if (details.preferredDate || details.preferredTime) {
      lines.push(`Prefers: ${[details.preferredDate, details.preferredTime].filter(Boolean).join(', ')} (not confirmed)`);
    }
  }
  lines.push(`👤 ${clean(data.name, 100)}`, `📱 ${clean(data.phone, 30)}`);
  if (clean(data.address)) lines.push(`📍 ${clean(data.address)}`);
  if (data.location && Number.isFinite(data.location.lat) && Number.isFinite(data.location.lng)) {
    lines.push(`🗺️ ${data.location.lat}, ${data.location.lng}`);
  }
  if (receipt.receipt_id || receipt.id) lines.push(`Receipt: ${receipt.receipt_id || receipt.id}`);
  const note = clean(data.notes || data.description, 2000);
  if (note) lines.push(`💬 ${note}`);
  return lines.join('\n').slice(0, TELEGRAM_LIMIT);
}
