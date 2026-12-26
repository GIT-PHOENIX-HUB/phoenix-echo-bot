/**
 * Phoenix Echo Gateway - Mini App input checks
 *
 * Returns { field: message } for everything the customer needs to fix. The app
 * runs the same checks first; these are here because a request can be sent
 * without the app.
 */

const SERVICE_KEYS = ['annual', 'battery', 'wifi', 'load-shed', 'warranty', 'repair'];
const URGENCIES = ['emergency', 'this_week', 'soon', 'flexible'];
const PROPERTIES = ['residential', 'commercial'];
const TIMES = ['morning', 'afternoon', 'any'];

const text = (value) => (typeof value === 'string' ? value.trim() : '');

/** US numbers only: ten digits, optionally led by 1, in any common punctuation. */
export function isUsPhone(value) {
  const raw = text(value);
  if (!/^\+?[\d\s().-]+$/.test(raw)) return false;
  return /^1?[2-9]\d{2}[2-9]\d{6}$/.test(raw.replace(/\D/g, ''));
}

export function isCalendarDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const COVERAGES = {
  essential: 'essentials',
  essentials: 'essentials',
  managed: 'managed_whole_home',
  managed_whole_home: 'managed_whole_home',
  full: 'full_whole_home',
  full_whole_home: 'full_whole_home'
};

/** The runtime's word for a coverage choice, or undefined when it is not one. */
export function runtimeCoverage(value) {
  const key = text(value).toLowerCase();
  return Object.hasOwn(COVERAGES, key) ? COVERAGES[key] : undefined;
}

/** 'service', 'generator', 'maintenance' or '' for every spelling the intake accepts. */
export function submissionKind(data) {
  const type = text(data?.type).toLowerCase().replaceAll('-', '_');
  if (type === 'service_request') return 'service';
  if (['generator_lead', 'size', 'sizing'].includes(type)) return 'generator';
  return type.startsWith('maintenance') ? 'maintenance' : '';
}

export function validateMiniAppSubmission(data) {
  const fields = {};
  const kind = submissionKind(data);
  const tooLong = (key, max, label) => {
    if (text(data?.[key]).length > max) fields[key] = `${label} is too long (${max} characters at most).`;
  };

  if (!text(data?.name)) fields.name = 'Please enter your name.';
  else tooLong('name', 100, 'Name');
  if (!isUsPhone(data?.phone)) fields.phone = 'Please enter a 10-digit phone number.';
  tooLong('address', 200, 'Address');
  tooLong('notes', 2000, 'Your note');

  if (kind === 'service') {
    const category = text(data.category);
    if (!category || category.length > 40) fields.category = 'Please choose what you need.';
    if (data.urgency && !URGENCIES.includes(data.urgency)) fields.urgency = 'Please choose how urgent this is.';
    const property = data.property_type || data.property;
    if (property && !PROPERTIES.includes(property)) fields.property = 'Please choose a property type.';
    tooLong('description', 2000, 'Your note');
  }

  if (kind === 'generator') {
    if (!runtimeCoverage(data.coverage)) fields.coverage = 'Please choose a coverage option.';
    const watts = Number(data.load_watts ?? data.totalLoadWatts);
    if (!Number.isFinite(watts) || watts <= 0 || watts > 1_000_000) {
      fields.totalLoadWatts = 'Please calculate your generator size first.';
    }
    const sqft = Number(data.sqft ?? 0);
    if (!Number.isFinite(sqft) || sqft < 0 || sqft > 100_000) fields.sqft = 'Please choose your home size.';
  }

  if (kind === 'maintenance') {
    const key = data.service_key || data.serviceKey || MAINTENANCE_SERVICE_KEYS[data.serviceCode];
    if (!SERVICE_KEYS.includes(key)) fields.service = 'Please choose a service.';
    if (data.preferredDate && !isCalendarDate(text(data.preferredDate))) {
      fields.preferredDate = 'Please choose a real date.';
    }
    if (data.preferredTime && !TIMES.includes(data.preferredTime)) {
      fields.preferredTime = 'Please choose a time of day.';
    }
    tooLong('generatorModel', 100, 'Model');
    tooLong('model', 100, 'Model');
  }
  return fields;
}

export const MAINTENANCE_SERVICE_KEYS = {
  GEN_MAINT: 'annual',
  GEN_BATT: 'battery',
  GEN_WIFI: 'wifi',
  GEN_LOAD_SHED: 'load-shed',
  GEN_WARRANTY_EXT: 'warranty',
  GEN_REPAIR: 'repair'
};
