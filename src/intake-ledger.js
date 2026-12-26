/**
 * Phoenix Echo Gateway - remembers which Mini App requests were accepted
 *
 * The app sends the same submissionId every time it retries one request. This
 * makes a retry, a double tap or a repeat after a restart return the first
 * receipt instead of creating a second job.
 */

import { createHash } from 'crypto';
import { getDefaultLogger } from './logger.js';

const logger = getDefaultLogger();

export const INTAKE_SESSION = 'miniapp-intake';
const DAY_MS = 24 * 60 * 60 * 1000;

const sha = (value) => createHash('sha256').update(value).digest('hex');

export class DuplicateMismatchError extends Error {
  constructor() {
    super('This request ID was already used with different details');
    this.name = 'DuplicateMismatchError';
  }
}

export class IntakeLedger {
  constructor({ persistence, ttlMs = DAY_MS, maxEntries = 5000, now = Date.now } = {}) {
    this.persistence = persistence;
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.done = new Map();
    this.running = new Map();
    this.loading = null;
  }

  key(customerId, submissionId) {
    return sha(`${customerId}\n${submissionId}`);
  }

  async load() {
    this.loading ??= (async () => {
      if (typeof this.persistence?.load !== 'function') return;
      for (const entry of await this.persistence.load(INTAKE_SESSION, { strict: true })) {
        if (entry?.key && entry.fingerprint) this.remember(entry);
      }
    })().catch((error) => {
      // Keep taking requests: refusing every customer is worse than the small chance
      // of a repeat right after a restart, which the runtime may also catch.
      this.loading = null; // read again on the next request
      logger.error('MiniApp intake record could not be read', { error: error.message });
    });
    return this.loading;
  }

  remember({ key, fingerprint, result, ts }) {
    const at = Date.parse(ts);
    if (!(this.now() - at < this.ttlMs)) return;
    this.done.delete(key);
    this.done.set(key, { fingerprint, result, at });
    while (this.done.size > this.maxEntries) this.done.delete(this.done.keys().next().value);
  }

  /**
   * Run `work` once per key. `work` returns the result to hand back on repeats.
   * A failure is not remembered, so the customer can try again.
   */
  async once({ key, content, details = {} }, work) {
    await this.load();
    const fingerprint = sha(JSON.stringify(content));
    const previous = this.done.get(key) || this.running.get(key);
    const expired = previous?.at !== undefined && this.now() - previous.at >= this.ttlMs;
    if (previous && !expired) {
      if (previous.fingerprint !== fingerprint) throw new DuplicateMismatchError();
      return { result: previous.promise ? await previous.promise : previous.result, duplicate: true };
    }

    const promise = work();
    this.running.set(key, { fingerprint, promise });
    try {
      const result = await promise;
      await this.record({ key, fingerprint, result, details });
      return { result, duplicate: false };
    } finally {
      this.running.delete(key);
    }
  }

  async record({ key = null, fingerprint = null, result, details = {} }) {
    const entry = {
      role: 'system',
      type: 'miniapp_intake',
      key,
      fingerprint,
      result,
      details,
      ts: new Date(this.now()).toISOString()
    };
    if (key) this.remember(entry);
    if (typeof this.persistence?.append !== 'function') return;
    try {
      await this.persistence.append(INTAKE_SESSION, entry);
    } catch (error) {
      // The runtime already has the request; failing the customer here would
      // make them send it twice.
      logger.error('MiniApp intake record could not be written', { error: error.message });
    }
  }
}
