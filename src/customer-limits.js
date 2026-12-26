/**
 * Phoenix Echo Gateway - how much customers may ask of the AI
 *
 * Each person has an hourly and a daily limit, and everyone together has a daily
 * ceiling. The ceiling is shared fairly: once most of it is used, each person's daily
 * limit drops, and a person's first messages of the day are still answered from a reserve. Counts are on disk before the AI is asked, so a restart does not reset them.
 * Staff are never limited. Danger words are handled by the caller before this is asked.
 */

import { createHash } from 'crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'fs/promises';
import { join } from 'path';
import { DANGER_LINE } from './emergency.js';
import { getDefaultLogger } from './logger.js';
import { OFFICE_PHONE } from './office.js';

const logger = getDefaultLogger();
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_PEOPLE = 10_000;
const BUSY = 0.7; // of the ceiling
const RESERVE = 0.2; // of the ceiling, on top of it, for people who have not asked much today

export const LIMIT_NOTICE = 'Sorry, I cannot answer more messages right now. '
  + `Please call us at ${OFFICE_PHONE} and our staff will help you. `
  + `\n\n${DANGER_LINE}`;

/** Every later message past a limit. Short, but never silence: the person may be in danger. */
export const REPEAT_NOTICE = `${DANGER_LINE}\n\n${OFFICE_PHONE}`;

export const tooLongNotice = (max) => `Sorry, that message is too long for me. Please send it again in ${max} characters or fewer, `
  + `or call us at ${OFFICE_PHONE}.\n\n${DANGER_LINE}`;

const STAFF = Object.freeze({ allow: true, notice: null });

/** A window opens with its first message and starts over once `length` has passed. */
function windowAt(window, length, now) {
  return window && now >= window.start && now < window.start + length ? window : { start: now, count: 0 };
}

export class CustomerLimits {
  /**
   * @param {object} options
   * @param {() => object} options.settings the `customerLimits` part of the config, read each time
   * @param {(who: {channel: string, ids: string[]}) => boolean} options.isStaff
   */
  constructor({ workspace, settings, isStaff = () => false, now = Date.now }) {
    Object.assign(this, { settings, isStaff, now });
    this.dir = join(workspace, '.phoenix-intake');
    this.path = join(this.dir, 'limits.json');
    this.everyone = null;
    this.people = new Map();
    this.loading = null;
    this.writing = Promise.resolve();
  }

  load() {
    this.loading ??= (async () => {
      try {
        const { everyone, people } = JSON.parse(await readFile(this.path, 'utf8'));
        this.people = new Map(Object.entries(people));
        this.everyone = everyone;
      } catch (error) {
        if (error.code === 'ENOENT') return;
        // Count from zero. Turning every customer away would be worse.
        logger.error('Customer message counts could not be read, starting again from zero', { error: error.code || error.name });
      }
    })();
    return this.loading;
  }

  /**
   * May this message go to the AI? Counts it if so.
   * Resolves { allow, notice }. `notice` is what to tell the customer: the full notice once,
   * then a short 911 line every time. It is null only when `quiet` is set.
   * When `allow` is false the caller also passes the message to staff.
   * @param {object} message
   * @param {string} message.person the same for one person in every chat on a channel
   * @param {string[]} [message.ids] every ID this could be staff under
   * @param {boolean} [message.alreadyCounted] a voice message, counted before it was turned into text
   * @param {boolean} [message.quiet] the caller answers in another way, so no notice is used up
   */
  async check({ channel, person, ids = [person], text = '', alreadyCounted = false, quiet = false }) {
    const limits = this.settings();
    if (ids.some((id) => limits.exemptIds.includes(String(id))) || this.isStaff({ channel, ids })) return STAFF;
    await this.load();

    // Nothing below waits until the count is taken, so messages sent together cannot slip past.
    const now = this.now();
    const key = createHash('sha256').update(`${channel}\n${person}`).digest('hex').slice(0, 32);
    const one = this.people.get(key) || {};
    one.hour = windowAt(one.hour, HOUR_MS, now);
    one.day = windowAt(one.day, DAY_MS, now);
    this.everyone = windowAt(this.everyone, DAY_MS, now);
    this.remember(key, one, now);

    if (!alreadyCounted) {
      const ceiling = limits.everyonePerDay;
      // A busy day: a few accounts may not use up what is left.
      const perDay = this.everyone.count >= ceiling * BUSY
        ? Math.min(limits.perPersonPerDay, limits.busyDayPerPerson || limits.perPersonPerDay)
        : limits.perPersonPerDay;
      // Past the ceiling, a person's first messages of the day are still answered, from the reserve.
      const fromReserve = one.day.count < (limits.firstMessagesKept || 0) && this.everyone.count < ceiling + Math.ceil(ceiling * RESERVE);
      const opensAt = Math.max(
        one.hour.count >= limits.perPersonPerHour ? one.hour.start + HOUR_MS : 0,
        one.day.count >= perDay ? one.day.start + DAY_MS : 0,
        this.everyone.count >= ceiling && !fromReserve ? this.everyone.start + DAY_MS : 0
      );
      if (opensAt > 0) {
        if (quiet) return { allow: false, notice: null };
        if (now < one.toldUntil) return { allow: false, notice: REPEAT_NOTICE };
        one.toldUntil = opensAt;
        await this.save();
        return { allow: false, notice: LIMIT_NOTICE };
      }
      one.hour.count += 1;
      one.day.count += 1;
    }

    const tooLong = text.length > limits.maxMessageLength;
    // Only what reaches the AI uses up the ceiling.
    if (!tooLong && !alreadyCounted) {
      this.everyone.count += 1;
      if (this.everyone.count === limits.everyonePerDay) {
        logger.warn('DAILY CUSTOMER MESSAGE CEILING REACHED. Customers are asked to call until it resets', {
          ceiling: limits.everyonePerDay, resetsAt: new Date(this.everyone.start + DAY_MS).toISOString()
        });
      }
    }
    // A long paste arrives in several parts. The full notice covers them all.
    let notice = null;
    if (tooLong && !quiet) notice = one.toldTooLong ? REPEAT_NOTICE : tooLongNotice(limits.maxMessageLength);
    if (!tooLong) one.toldTooLong = false;
    else if (!quiet) one.toldTooLong = true;
    await this.save();
    return { allow: !tooLong, notice };
  }

  remember(key, one, now) {
    this.people.delete(key);
    this.people.set(key, one);
    // Oldest first, so this stops at the first person still inside their day.
    for (const [old, { day }] of this.people) {
      if (this.people.size <= MAX_PEOPLE && now < day.start + DAY_MS) return;
      this.people.delete(old);
    }
  }

  save() {
    this.writing = this.writing.then(() => this.write()).catch((error) => {
      // The counts in memory still hold until a restart.
      logger.error('Customer message counts could not be saved', { error: error.code || error.name });
    });
    return this.writing;
  }

  async write() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700);
    // Written beside the real file first, so a crash never leaves half a file.
    const next = `${this.path}.next`;
    await writeFile(next, JSON.stringify({ everyone: this.everyone, people: Object.fromEntries(this.people) }), { mode: 0o600 });
    await rename(next, this.path);
  }

  status() {
    const { everyonePerDay: ceiling } = this.settings();
    const today = windowAt(this.everyone, DAY_MS, this.now());
    return { answered: today.count, ceiling, resetsAt: today.count ? new Date(today.start + DAY_MS).toISOString() : null };
  }
}
