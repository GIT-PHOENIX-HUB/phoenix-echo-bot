/**
 * Phoenix Echo Gateway - takes charge of every customer request
 *
 * Order matters: save the whole request, offer it to the runtime, then alert staff
 * unless the runtime really took it. Each step is written down, so a crash at any
 * point leaves a record that is picked up at the next start.
 *
 * The app sends the same submissionId every time it retries. A repeat gets the first
 * answer, and is never offered to the runtime again if the runtime might have it:
 * the runtime does not read Idempotency-Key, so a second copy would be a second job.
 */

import { createHash } from 'crypto';
import { alertRules } from './alert-rules.js';
import { getDefaultLogger } from './logger.js';

const logger = getDefaultLogger();
const LATELY_MS = 2 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const REFERENCE_LETTERS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // nothing that reads like another

const sha = (value) => createHash('sha256').update(value).digest('hex');

function referenceFor(key, fingerprint) {
  const bytes = createHash('sha256').update(`${key}\n${fingerprint}`).digest().subarray(0, 8);
  return `PE-${[...bytes].map((byte) => REFERENCE_LETTERS[byte % 32]).join('')}`;
}

export class DuplicateMismatchError extends Error {
  constructor() {
    super('This request ID was already used with different details');
    this.name = 'DuplicateMismatchError';
  }
}

/**
 * record.runtime is one of:
 *   'accepted'  - the runtime has it and gave a receipt
 *   'refused'   - it certainly does not have it, so it may be offered again
 *   'uncertain' - it may have it (a timeout, a crash, an unclear answer)
 *   'none'      - it was never meant to go there
 */
export class IntakeLedger {
  constructor({ store = null, alerts = null, ttlMs = DAY_MS, maxEntries = 5000, now = Date.now } = {}) {
    Object.assign(this, { store, alerts, ttlMs, maxEntries, now });
    this.records = new Map();
    this.running = new Map();
    this.loading = null;
    this.unfinished = null; // resolves the messages an earlier run did not finish, see open-messages.js
    this.earlierOrigins = null; // every message an earlier run made a note of
  }

  key(customerId, submissionId) {
    return sha(`${customerId}\n${submissionId}`);
  }

  /** Was this one taken before? */
  has(key) {
    return this.running.has(key) || this.records.has(key);
  }

  /** Is there a note for staff about this message already, whatever it is called? */
  async hasNoteOf(origin) {
    await this.load();
    return [...this.records.values()].some((record) => record.origin === origin);
  }

  /** Read earlier requests, and queue alerts for the ones no person was told about. */
  async load() {
    this.loading ??= (async () => {
      const found = new Map();
      const unfinished = await this.unfinished?.();
      let lastAt = 0;
      for (const entry of (await this.store?.load()) || []) {
        this.fold(found, entry);
        lastAt = Math.max(lastAt, Date.parse(entry?.ts) || 0);
      }
      this.earlierOrigins ??= new Set([...found.values()].map(({ origin }) => origin).filter(Boolean));
      for (const [key, record] of found) {
        if (!this.records.has(key) && !this.expired(record)) this.records.set(key, record);
      }
      const pending = [...found.keys()]
        .map((key) => this.records.get(key))
        .filter((record) => record && this.needsAlert(record) && !this.running.has(record.key));
      for (const record of pending) {
        if (unfinished?.has(record.origin)) record.request = { ...record.request, interrupted: true };
      }
      if (pending.length > 0) {
        logger.warn('Customer requests from an earlier run still need a staff alert', { count: pending.length });
      }
      const sent = [...found.values()]
        .filter(({ alertedAt }) => this.now() - alertedAt < LATELY_MS)
        .map((record) => ({ alert: this.alertFor(record), at: record.alertedAt }));
      if (pending.length > 0 || sent.length > 0) this.alerts?.restore(pending.map((record) => this.alertFor(record)), { sent, lastAt });
    })().catch((error) => {
      // Keep taking requests: refusing every customer is worse than a small chance
      // of a repeat right after a restart.
      this.loading = null; // read again on the next request
      logger.error('Customer request record could not be read', { error: error.message });
    });
    return this.loading;
  }

  fold(found, entry) {
    if (entry?.event === 'request' && entry.key && entry.fingerprint) {
      // No outcome was written yet, so if it was offered the runtime may have it.
      found.set(entry.key, { ...entry, saved: true, alerted: false });
      return;
    }
    const record = found.get(entry?.key);
    if (!record) return;
    if (entry.event === 'runtime') {
      Object.assign(record, { runtime: entry.runtime, receipt: entry.receipt, alertWanted: entry.alertWanted });
    } else if (entry.event === 'alerted') {
      record.alerted = true;
      record.alertedAt = Date.parse(entry.ts);
    }
  }

  needsAlert(record) {
    return !record.alerted && (record.runtime !== 'accepted' || record.alertWanted);
  }

  /** A request nobody was told about never expires. */
  expired(record) {
    return !this.needsAlert(record) && !(this.now() - Date.parse(record.receivedAt) < this.ttlMs);
  }

  async write(entry) {
    if (!this.store) return false;
    try {
      await this.store.append({ ...entry, ts: new Date(this.now()).toISOString() });
      return true;
    } catch (error) {
      logger.error('CUSTOMER REQUEST COULD NOT BE SAVED', { reference: entry.reference, error: error.code || error.name });
      return false;
    }
  }

  /**
   * Take one request. `offer(record)` hands it to the runtime and returns
   * { runtime, receipt }; leave it out for requests that only staff can handle.
   * `person` is the account it came from, never something typed: see alert-rules.js.
   * `origin` is the customer message it is about, and `receivedAt` when that came, if not now.
   * Resolves { accepted, saved, alerted, reference, receipt, duplicate }.
   */
  async take({ key, content, request, source, person, origin, receivedAt }, offer = null) {
    await this.load();
    const fingerprint = sha(JSON.stringify(content ?? request));
    const running = this.running.get(key);
    let record = this.records.get(key);
    if (record && this.expired(record)) {
      this.records.delete(key);
      record = undefined;
    }
    const previous = running || record;
    if (previous && previous.fingerprint !== fingerprint) throw new DuplicateMismatchError();
    if (running) return { ...await running.promise, duplicate: true };

    record ??= {
      key,
      fingerprint,
      reference: referenceFor(key, fingerprint),
      receivedAt: receivedAt || new Date(this.now()).toISOString(),
      source,
      person,
      origin,
      request,
      runtime: offer ? 'uncertain' : 'none',
      receipt: null,
      saved: false,
      alerted: false,
      fresh: true
    };
    const promise = this.handle(record, offer);
    this.running.set(key, { fingerprint, promise });
    try {
      return { ...await promise, duplicate: Boolean(previous) };
    } finally {
      this.running.delete(key);
    }
  }

  async handle(record, offer) {
    const { fresh } = record;
    delete record.fresh;
    this.remember(record);
    if (!record.saved && !record.alerted && record.runtime !== 'accepted') {
      const { key, fingerprint, reference, receivedAt, source, person, origin, request } = record;
      record.saved = await this.write({
        event: 'request', key, fingerprint, reference, receivedAt, source, person, origin, request,
        runtime: offer ? 'uncertain' : 'none'
      });
      // A line says the rest is saved. When it is not, staff get all of it.
      if (this.store && !record.saved && request.summaryOnly) record.request = { ...request, summaryOnly: false };
    }

    if (offer && this.needsAlert(record) && (fresh || record.runtime === 'refused')) {
      const { runtime, receipt = null } = await offer(record);
      // Not saved on the bot: staff are told even when the runtime took it, because nothing here can replay it.
      const alertWanted = runtime !== 'accepted' || Boolean(this.store && !record.saved) || Boolean(this.alerts && !this.alerts.problem());
      Object.assign(record, { runtime, receipt, alertWanted });
      await this.write({ event: 'runtime', key: record.key, reference: record.reference, runtime, receipt, alertWanted });
    }

    if (this.store && !record.saved && !this.alerts) {
      logger.error('A CUSTOMER REQUEST WAS NOT SAVED AND NO STAFF ALERT IS SET UP. Only the runtime may have it', { reference: record.reference, runtime: record.runtime });
    }
    if (this.needsAlert(record) && this.alerts) {
      const delivery = this.alerts.deliver(this.alertFor(record));
      // Once the runtime has it, the customer's answer does not wait for the note.
      if (record.runtime !== 'accepted') await delivery;
    }
    return {
      accepted: record.runtime === 'accepted',
      saved: record.saved,
      alerted: record.alerted,
      reference: record.reference,
      receipt: record.receipt
    };
  }

  alertFor(record) {
    return {
      ...alertRules(record.request, record.person),
      id: record.key,
      reference: record.reference,
      since: record.receivedAt,
      record,
      onDelivered: async () => {
        record.alerted = true;
        await this.write({ event: 'alerted', key: record.key, reference: record.reference });
      }
    };
  }

  remember(record) {
    this.records.delete(record.key);
    this.records.set(record.key, record);
    if (this.records.size <= this.maxEntries) return;
    for (const [key, old] of this.records) {
      if (this.records.size <= this.maxEntries) return;
      if (!this.needsAlert(old) && !this.running.has(key)) this.records.delete(key);
    }
  }
}
