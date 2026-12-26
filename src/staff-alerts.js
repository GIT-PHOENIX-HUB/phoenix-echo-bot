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
 * Danger takes turns between people as well: see `turn` in alert-rules.js.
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
const ALERTS_PER_MINUTE = 12;
const SAME_NOTE_MS = 1000;
const COUNT_WAIT_MS = 1000; // a disk that hangs may cost the count, never the note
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

/** The Telegram messages these took, or may have taken: { at, look, ids }. Alerts that shared a note took one for it. */
function messagesOf(alerts) {
  const noteAt = new Map();
  return alerts.flatMap(({ at, alert: { id, group, look, cost = 1 } }) => {
    const shared = group && Math.abs(at - noteAt.get(group)) < SAME_NOTE_MS;
    if (group) noteAt.set(group, at);
    return Array(shared ? cost - 1 : cost).fill({ at, look, ids: [id] });
  });
}

export class StaffAlerts {
  /**
   * @param {object} options
   * @param {(alert: object, others: object[]) => Promise<void>} options.send sends one note. `others` go in the same note.
   * @param {() => (string|null)} options.problem why alerts cannot work right now, or null
   * @param {() => (string|null)} options.chatProblem what looks wrong with the staff chat. Only reported: an alert is always tried
   * @param {object} [options.sentStore] keeps what was sent in the last minute over a crash, see SentStore in intake-store.js
   * @param {() => number} options.perMinute Telegram messages a minute for alerts that are not about danger
   */
  constructor({
    send, problem = () => null, chatProblem = () => null, perMinute = () => ALERTS_PER_MINUTE, retryMs = RETRY_MS, dangerRetryMs = DANGER_RETRY_MS,
    sentStore = null, waitMs = 4000, sendTimeoutMs = SEND_TIMEOUT_MS, dangerTimeoutMs = DANGER_TIMEOUT_MS, minuteMs = 60_000
  }) {
    Object.assign(this, { send, problem, chatProblem, perMinute, retryMs, dangerRetryMs, sentStore, waitMs, sendTimeoutMs, dangerTimeoutMs, minuteMs });
    this.waiting = new Map();
    this.sentAt = []; // each Telegram message of the last minute: { at, look, ids }, with the alerts in it
    this.turns = new Map(); // turn or group -> when its last notes were started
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

  /**
   * Queue what an earlier run could not deliver.
   * Telegram still counts what that run sent in its last minute, so this one does too. Otherwise the ordinary
   * notes found first would fill the group, and danger would wait. `sentStore` holds what that run sent or was sending.
   * Without it nobody knows which of `alerts` went out, so when the earlier run was busy until just now they all
   * count as sent. That is written down at once: the next start counts them from now, not anew, so a bot that keeps dying still sends.
   * @param {object[]} alerts
   * @param {object} [earlier]
   * @param {Array<{alert: object, at: number}>} [earlier.sent] what staff got lately
   * @param {number} [earlier.lastAt] when the earlier run last wrote anything down
   */
  async restore(alerts, { sent = [], lastAt = 0 } = {}) {
    const stored = await this.sentStore?.load();
    const now = Date.now();
    const lately = sent.map(({ alert, at }) => ({ alert, at: Math.min(at, now) })).filter(({ at }) => now - at < this.minuteMs);
    const counted = (stored || []).map((one) => ({ ...one, at: Math.min(one.at, now) })).filter(({ at }) => now - at < this.minuteMs);
    const known = new Set(counted.flatMap(({ ids = [] }) => ids));
    const guess = !stored && now - lastAt < 2 * this.minuteMs;
    // What may be danger does not wait for the count to be written, so the last of it may be missing there. It went out as soon as it came.
    const maybe = guess
      ? alerts.map((alert) => ({ alert, at: now }))
      : alerts.filter(({ danger, look, since }) => (danger || look) && now - Date.parse(since) < this.minuteMs).map((alert) => ({ alert, at: Math.min(Date.parse(alert.since), now) }));
    const uncounted = [...lately, ...maybe].filter(({ alert }) => !known.has(alert.id));
    this.sentAt = [...this.sentAt, ...counted, ...messagesOf(uncounted)].sort((a, b) => a.at - b.at);
    void this.saveCount();
    for (const { alert, at } of lately) if (alert.danger) this.takeTurn(alert, at);
    // One that was on its way when the bot died goes last. If it is the reason, or the bot dies again and again, the others still get out.
    const tried = new Set((stored || []).flatMap(({ ids = [] }) => ids));
    const last = (alert) => (tried.has(alert.id) ? 1 : 0);
    for (const alert of [...alerts].sort((a, b) => last(a) - last(b))) this.enqueue(alert);
    this.pump();
  }

  /** Write down what counts for this minute. Tries that never reached Telegram do not. */
  async saveCount() {
    if (!this.sentStore) return;
    let timer;
    const tooLong = new Promise((resolve) => { timer = setTimeout(resolve, COUNT_WAIT_MS); });
    const list = this.sentAt.filter(({ blocked }) => !blocked).map(({ at, look, ids }) => ({ at, look, ids }));
    await Promise.race([this.sentStore.save(list), tooLong]);
    clearTimeout(timer);
  }

  /** What was in the way may be gone, so nothing waits for its next try. */
  retryNow() {
    for (const entry of this.waiting.values()) entry.readyAt = 0;
    // Those never reached Telegram.
    this.sentAt = this.sentAt.filter(({ blocked }) => !blocked);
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
    for (const [turn, times] of this.turns) {
      if (times.every(({ at }) => now - at >= this.minuteMs)) this.turns.delete(turn);
    }
    let next = Infinity;
    const start = (entry) => {
      if (entry.sending) return true;
      const at = Math.max(entry.readyAt, this.turnOpensAt(entry.alert, now));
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
      const itsTurn = this.turnOpensAt(entry.alert, now) <= now;
      const started = start(entry);
      // Others wait while danger is on its way, but not for one that waits for its turn, and not forever for one that can never arrive.
      if ((started || (entry.attempts > 0 && itsTurn)) && entry.attempts < this.dangerRetryMs.length) holding = true;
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

  /** When a person or a group may send again. A person's share of danger alerts is a quarter of the setting when that is more than `burst`. */
  turnOpensAt({ turn, group, danger, burst, gap }, now) {
    const times = (this.turns.get(turn || group) || []).filter(({ at }) => now - at < this.minuteMs);
    const atOnce = danger ? Math.max(burst, Math.floor(this.perMinute() / 4)) : burst;
    return times.length < atOnce || times.length === 0 ? 0 : Math.max(...times.map(({ at }) => at)) + gap * this.minuteMs;
  }

  /** Returns what was taken, to give back when nothing arrived. */
  takeTurn({ turn, group, danger, cost = 1, gap }, now) {
    const key = turn || group;
    if (!key) return [];
    // A danger alert with a file is two messages, so it takes two turns: this one and the next.
    const taken = Array.from({ length: danger ? cost : 1 }, (_, n) => ({ at: now + n * gap * this.minuteMs }));
    this.turns.set(key, [...(this.turns.get(key) || []).filter(({ at }) => now - at < this.minuteMs), ...taken]);
    return taken;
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
    const problem = this.problem();
    for (let part = 0; part < cost; part += 1) this.sentAt.push({ at: now, look: alert.look, blocked: Boolean(problem), ids: batch.map((entry) => entry.alert.id) });
    const taken = this.takeTurn(alert, now);
    let timer;
    let late = false;
    try {
      if (problem) throw new Error(problem);
      const counted = this.saveCount();
      // What is or may be danger waits for nothing.
      if (this.sentStore && !alert.danger && !alert.look) await counted;
      // If a slow send succeeds after the timeout it still counts, so it is not repeated.
      const sent = Promise.resolve(this.send(alert, batch.slice(1).map((entry) => entry.alert)))
        .then(() => Promise.all(batch.map((entry) => this.complete(entry))));
      const tooLong = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          late = true;
          reject(new Error('Staff alert timed out'));
        }, alert.danger ? this.dangerTimeoutMs : this.sendTimeoutMs);
      });
      await Promise.race([sent, tooLong]);
    } catch (error) {
      // Nothing arrived, so this try does not use up the turn. A late one may still arrive.
      if (!late) this.giveBack(alert, taken);
      this.failed(batch, error);
    } finally {
      clearTimeout(timer);
      for (const entry of batch) entry.sending = false;
      this.pump();
    }
  }

  giveBack({ turn, group }, taken) {
    const key = turn || group;
    if (this.turns.has(key)) this.turns.set(key, this.turns.get(key).filter((one) => !taken.includes(one)));
  }

  failed(batch, error) {
    const [{ alert }] = batch;
    this.lastError = String(error.message).slice(0, 200);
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
