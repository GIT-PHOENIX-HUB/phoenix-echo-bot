/**
 * Phoenix Echo Gateway - gets customer requests in front of a person
 *
 * Keeps trying until each alert is delivered, and counts the ones that are not.
 * Logs carry the reference number only, never customer details.
 */

import { getDefaultLogger } from './logger.js';

const logger = getDefaultLogger();
// Longer than the slowest send can take: Telegram's client gives up on each call after 45
// seconds, and one alert can be three calls. So a retry never overlaps the try before it.
const SEND_TIMEOUT_MS = 140_000;
const RETRY_MS = [500, 1500, 5000, 30_000, 120_000, 600_000];

export class StaffAlerts {
  /**
   * @param {object} options
   * @param {(alert: object) => Promise<void>} options.send
   * @param {() => (string|null)} options.problem why alerts cannot work right now, or null
   */
  constructor({ send, problem = () => null, retryMs = RETRY_MS, waitMs = 4000, sendTimeoutMs = SEND_TIMEOUT_MS, spacingMs = 1100 }) {
    Object.assign(this, { send, problem, retryMs, waitMs, sendTimeoutMs, spacingMs });
    this.waiting = new Map();
    this.lastError = null;
  }

  /**
   * Send an alert: { id, reference, since, onDelivered }. Resolves true once it is
   * delivered, or false after `waitMs`; it stays queued and is retried either way.
   */
  async deliver(alert) {
    const entry = this.enqueue(alert, 0);
    if (this.problem()) return false;
    let timer;
    const tooLong = new Promise((resolve) => { timer = setTimeout(resolve, this.waitMs, false); });
    try {
      return await Promise.race([entry.delivered, tooLong]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Queue what an earlier run could not deliver, spaced out for Telegram's limits. */
  restore(alerts) {
    alerts.forEach((alert, index) => this.enqueue(alert, index * this.spacingMs));
  }

  enqueue(alert, delayMs) {
    let entry = this.waiting.get(alert.id);
    if (!entry) {
      entry = { alert, attempts: 0, sending: false, timer: null };
      entry.delivered = new Promise((resolve) => { entry.finish = resolve; });
      this.waiting.set(alert.id, entry);
    }
    if (!entry.sending) this.schedule(entry, delayMs);
    return entry;
  }

  schedule(entry, delayMs) {
    clearTimeout(entry.timer);
    if (delayMs === 0) {
      entry.timer = null;
      void this.attempt(entry);
      return;
    }
    entry.timer = setTimeout(() => void this.attempt(entry), delayMs);
    entry.timer.unref?.();
  }

  async attempt(entry) {
    entry.sending = true;
    let timer;
    try {
      const problem = this.problem();
      if (problem) throw new Error(problem);
      // If a slow send succeeds after the timeout it still counts, so it is not repeated.
      const sent = Promise.resolve(this.send(entry.alert)).then(() => this.complete(entry));
      const tooLong = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Staff alert timed out')), this.sendTimeoutMs);
      });
      await Promise.race([sent, tooLong]);
    } catch (error) {
      entry.attempts += 1;
      this.lastError = String(error.message).slice(0, 200);
      logger.error('STAFF ALERT NOT DELIVERED, will retry', {
        reference: entry.alert.reference,
        attempts: entry.attempts,
        undelivered: this.waiting.size,
        error: this.lastError
      });
      if (this.waiting.get(entry.alert.id) === entry) {
        this.schedule(entry, this.retryMs[Math.min(entry.attempts, this.retryMs.length) - 1]);
      }
    } finally {
      clearTimeout(timer);
      entry.sending = false;
    }
  }

  async complete(entry) {
    if (this.waiting.get(entry.alert.id) !== entry) return;
    clearTimeout(entry.timer);
    this.waiting.delete(entry.alert.id);
    await entry.alert.onDelivered?.();
    if (this.waiting.size === 0) this.lastError = null;
    entry.finish(true);
  }

  status() {
    const problem = this.problem();
    const since = [...this.waiting.values()].map(({ alert }) => alert.since).filter(Boolean).sort();
    return {
      configured: !problem,
      problem,
      undelivered: this.waiting.size,
      oldestUndelivered: since[0] || null,
      lastError: this.lastError
    };
  }
}
