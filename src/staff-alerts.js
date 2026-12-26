/**
 * Phoenix Echo Gateway - gets customer requests in front of a person
 *
 * Keeps trying until each alert is delivered, and counts the ones that are not.
 * Danger goes first: it never waits for other alerts, they wait for it, and it is tried
 * again within seconds. Telegram takes about 20 messages a minute into one group, so other
 * alerts are held to fewer than that and there is always room for danger.
 * After danger come the notes marked "please look", then the rest. Each of those two kinds
 * leaves some of every minute to the other, so neither can hold the other back. Within a kind
 * people take turns, so one chat that sends a lot does not hold back another customer.
 * Logs carry the reference number only, never customer details.
 */

import { getDefaultLogger } from './logger.js';

const logger = getDefaultLogger();
// Longer than the slowest send can take: Telegram's client gives up on each call after 45
// seconds, and one alert can be three calls. So a retry never overlaps the try before it.
const SEND_TIMEOUT_MS = 140_000;
const RETRY_MS = [500, 1500, 5000, 30_000, 120_000, 600_000];
// Danger does not wait that long for an answer. A second copy is better than a late one.
const DANGER_TIMEOUT_MS = 10_000;
const DANGER_RETRY_MS = [500, 1000, 2000, 3000, ...Array(24).fill(5000), 30_000];
const ALERTS_PER_MINUTE = 14;
const NOTE_SIZE = 3500; // Telegram takes 4096 characters
// How many of a minute's messages "please look" notes always leave for ordinary ones, and the other way round.
const mostOfOneKind = (limit) => Math.max(1, limit - Math.max(1, Math.floor(limit / 4)));

/** Everyone's first one, then everyone's second one, and so on. */
function inTurn(entries) {
  const turns = new Map();
  return entries
    .map((entry) => {
      const turn = turns.get(entry.alert.person) || 0;
      turns.set(entry.alert.person, turn + 1);
      return { entry, turn };
    })
    .sort((a, b) => a.turn - b.turn)
    .map(({ entry }) => entry);
}

export class StaffAlerts {
  /**
   * @param {object} options
   * @param {(alert: object, others: object[]) => Promise<void>} options.send sends one note. `others` go in the same note.
   * @param {() => (string|null)} options.problem why alerts cannot work right now, or null
   * @param {() => (string|null)} options.chatProblem what looks wrong with the staff chat. Only reported: an alert is always tried
   * @param {() => number} options.perMinute Telegram messages a minute for alerts that are not about danger
   */
  constructor({
    send, problem = () => null, chatProblem = () => null, perMinute = () => ALERTS_PER_MINUTE, retryMs = RETRY_MS, dangerRetryMs = DANGER_RETRY_MS,
    waitMs = 4000, sendTimeoutMs = SEND_TIMEOUT_MS, dangerTimeoutMs = DANGER_TIMEOUT_MS, minuteMs = 60_000
  }) {
    Object.assign(this, { send, problem, chatProblem, perMinute, retryMs, dangerRetryMs, waitMs, sendTimeoutMs, dangerTimeoutMs, minuteMs });
    this.waiting = new Map();
    this.sentAt = []; // each Telegram message of the last minute: { at, look }
    this.groups = new Map(); // group -> when its last notes were started
    this.pausedUntil = 0; // Telegram said to slow down. Danger does not wait for this.
    this.timer = null;
    this.lastError = null;
  }

  /**
   * Send an alert: { id, reference, since, onDelivered } plus what alertRules() says about it.
   * Resolves true once it is delivered, or false after `waitMs`; it stays queued and is retried either way.
   */
  async deliver(alert) {
    const entry = this.enqueue(alert);
    this.pump();
    if (this.problem()) return false;
    let timer;
    const tooLong = new Promise((resolve) => { timer = setTimeout(resolve, this.waitMs, false); });
    try {
      return await Promise.race([entry.delivered, tooLong]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Queue what an earlier run could not deliver. */
  restore(alerts) {
    for (const alert of alerts) this.enqueue(alert);
    this.pump();
  }

  /** What was in the way may be gone, so nothing waits for its next try. */
  retryNow() {
    for (const entry of this.waiting.values()) entry.readyAt = 0;
    this.pump();
  }

  enqueue(alert) {
    let entry = this.waiting.get(alert.id);
    if (!entry) {
      entry = { alert, attempts: 0, sending: false };
      entry.delivered = new Promise((resolve) => { entry.finish = resolve; });
      this.waiting.set(alert.id, entry);
    }
    entry.readyAt = 0;
    return entry;
  }

  /** Start every send that may go now, and come back when the next one may. */
  pump() {
    clearTimeout(this.timer);
    const now = Date.now();
    this.sentAt = this.sentAt.filter(({ at }) => now - at < this.minuteMs);
    for (const [group, times] of this.groups) {
      if (now - times.at(-1) >= this.minuteMs) this.groups.delete(group);
    }
    let next = Infinity;
    const start = (entry) => {
      if (entry.sending) return true;
      const at = Math.max(entry.readyAt, this.groupOpensAt(entry.alert, now));
      if (at > now) {
        next = Math.min(next, at);
        return false;
      }
      void this.attempt(this.gather(entry, now), now);
      return true;
    };

    const entries = [...this.waiting.values()];
    let holding = false;
    for (const entry of entries.filter(({ alert }) => alert.danger)) {
      const started = start(entry);
      // Others wait while danger is on its way, but not forever for one that can never arrive.
      if ((started || entry.attempts > 0) && entry.attempts < this.dangerRetryMs.length) holding = true;
    }
    if (!holding) {
      const others = entries.filter(({ alert, sending }) => !alert.danger && !sending);
      for (const kind of [others.filter(({ alert }) => alert.look), others.filter(({ alert }) => !alert.look)]) {
        for (const entry of inTurn(kind)) {
          if (entry.sending) continue; // it went along with the one before
          const opensAt = this.roomAt(entry.alert);
          if (opensAt > now) {
            next = Math.min(next, opensAt);
            break;
          }
          start(entry);
        }
      }
    }
    if (next < Infinity) {
      this.timer = setTimeout(() => this.pump(), Math.max(1, next - now));
      this.timer.unref?.();
    }
  }

  /** When this one fits within the number of messages a minute, for its kind and for all together. */
  roomAt({ cost = 1, look = false }) {
    const limit = this.perMinute();
    const most = mostOfOneKind(limit);
    const opens = (sent, max) => {
      const over = sent.length + Math.min(cost, max) - max;
      return over > 0 ? sent[over - 1].at + this.minuteMs : 0;
    };
    return Math.max(this.pausedUntil, opens(this.sentAt, limit), opens(this.ofKind(look), most));
  }

  ofKind(look) {
    return this.sentAt.filter((one) => Boolean(one.look) === Boolean(look));
  }

  groupOpensAt({ group, burst, gap }, now) {
    const times = (this.groups.get(group) || []).filter((at) => now - at < this.minuteMs);
    return !group || times.length < burst ? 0 : times.at(-1) + gap * this.minuteMs;
  }

  /**
   * The alerts that share this one's note: each person in turn, as many as fit. Their files are
   * copied one by one, so a note takes at most half of a minute's messages, and never more than are left.
   */
  gather(entry, now) {
    const { group } = entry.alert;
    if (!group) return [entry];
    const ready = inTurn([...this.waiting.values()]
      .filter((other) => other.alert.group === group && !other.sending && other.readyAt <= now));
    const limit = this.perMinute();
    const most = Math.min(limit / 2, limit - this.sentAt.length, mostOfOneKind(limit) - this.ofKind(entry.alert.look).length);
    const batch = [];
    let size = 0;
    let cost = 1;
    for (const other of ready) {
      size += other.alert.size || 0;
      cost += (other.alert.cost || 1) - 1;
      if (batch.length > 0 && (size > NOTE_SIZE || cost > most)) break;
      batch.push(other);
    }
    return batch;
  }

  async attempt(batch, now) {
    const [{ alert }] = batch;
    for (const entry of batch) entry.sending = true;
    // One note for the batch, and one more Telegram message for every file in it.
    const cost = (alert.cost || 1) + batch.slice(1).reduce((sum, entry) => sum + Math.max(0, (entry.alert.cost || 1) - 1), 0);
    for (let part = 0; part < cost; part += 1) this.sentAt.push({ at: now, look: alert.look });
    if (alert.group) this.groups.set(alert.group, [...(this.groups.get(alert.group) || []), now]);
    let timer;
    try {
      const problem = this.problem();
      if (problem) throw new Error(problem);
      // If a slow send succeeds after the timeout it still counts, so it is not repeated.
      const sent = Promise.resolve(this.send(alert, batch.slice(1).map((entry) => entry.alert)))
        .then(() => Promise.all(batch.map((entry) => this.complete(entry))));
      const tooLong = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Staff alert timed out')), alert.danger ? this.dangerTimeoutMs : this.sendTimeoutMs);
      });
      await Promise.race([sent, tooLong]);
    } catch (error) {
      this.failed(batch, error);
    } finally {
      clearTimeout(timer);
      for (const entry of batch) entry.sending = false;
      this.pump();
    }
  }

  failed(batch, error) {
    const [{ alert }] = batch;
    this.lastError = String(error.message).slice(0, 200);
    // Nothing arrived, so this try does not use up the group's turn.
    if (alert.group) this.groups.delete(alert.group);
    const slowDown = Number(error.response?.body?.parameters?.retry_after);
    if (slowDown > 0) this.pausedUntil = Date.now() + slowDown * 1000;
    const waits = alert.danger ? this.dangerRetryMs : this.retryMs;
    for (const entry of batch) {
      entry.attempts += 1;
      entry.readyAt = Date.now() + waits[Math.min(entry.attempts, waits.length) - 1];
    }
    logger.error('STAFF ALERT NOT DELIVERED, will retry', {
      reference: alert.reference,
      attempts: batch[0].attempts,
      undelivered: this.waiting.size,
      error: this.lastError
    });
  }

  async complete(entry) {
    if (this.waiting.get(entry.alert.id) !== entry) return;
    this.waiting.delete(entry.alert.id);
    await entry.alert.onDelivered?.();
    if (this.waiting.size === 0) this.lastError = null;
    entry.finish(true);
  }

  status() {
    const problem = this.problem() || this.chatProblem();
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
