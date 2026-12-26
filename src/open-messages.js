/**
 * Phoenix Echo Gateway - customer messages that are not finished yet
 *
 * Each message is written down before the assistant is asked, and crossed off once the
 * customer has an answer. What is still open when the bot starts was cut short by a stop or
 * a crash: staff get it, once, and the assistant is not asked about it any more.
 *
 * Kept in its own small file. Once staff have a note, or the customer an answer, the words
 * are left out the next time the file is written anew.
 */

import { chmod, mkdir, open, readFile, rename } from 'fs/promises';
import { join } from 'path';
import { DANGER_LINE, dangerLevelOfAll, UNFINISHED, warningFor } from './emergency.js';
import { getDefaultLogger } from './logger.js';
import { OFFICE_PHONE } from './office.js';

const logger = getDefaultLogger();
// Telegram keeps a message for a day at most, so nothing older is brought again.
const REMEMBER_MS = 48 * 60 * 60 * 1000;
// A disk that hangs may cost the record, never the answer.
const SAVE_WAIT_MS = 3000;
const READ_WAIT_MS = 1000; // the danger warning waits for this

export const within = (ms, work, otherwise) => {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, ms, otherwise); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
};

/** For a message the bot was stopped in the middle of. Staff have it, so nothing is promised here. */
export function cutShortReply(text) {
  return `${warningFor(dangerLevelOfAll(text)) || DANGER_LINE}\n\nSorry, we could not answer your message. Please call us at ${OFFICE_PHONE}.`;
}

export class OpenMessages {
  /**
   * @param {object} options
   * @param {object} options.ledger the record of staff notes
   * @param {(message: object) => Promise<{safe: boolean}>} options.handOver passes a message to staff
   */
  constructor({ workspace, ledger, handOver, now = Date.now, compactAt = 5_000_000 }) {
    Object.assign(this, { ledger, handOver, now, compactAt });
    this.dir = join(workspace, '.phoenix-intake');
    this.path = join(this.dir, 'open-messages.jsonl');
    this.entries = new Map(); // key -> its last line in the file
    this.before = new Map(); // key -> 'finished' or 'open', as an earlier run left it
    this.underWay = new Map(); // key -> how many times it is being answered right now
    this.queue = [];
    this.writing = null;
    this.size = 0;
    this.tidySize = 0; // what was left the last time it was written anew
    this.reading = null;
    this.loading = null;
    this.quiet = [];
    // A saved note that had not gone out says that the customer may have had no answer.
    ledger.unfinished = async () => {
      await this.read();
      return new Set([...this.before].filter(([, state]) => state === 'open').map(([key]) => key));
    };
  }

  /** What an earlier run left. Never throws: without it, customers are still answered. */
  read() {
    this.reading ??= (async () => {
      let content = '';
      try {
        content = await readFile(this.path, 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') {
          this.unreadable = true;
          logger.error('UNFINISHED CUSTOMER MESSAGES COULD NOT BE READ. Staff are not told about them', { error: error.code || error.name });
        }
      }
      this.size = content.length;
      for (const line of content.split('\n')) {
        let entry = null;
        try { entry = line && JSON.parse(line); } catch { /* a line cut short by a crash */ }
        if (!entry?.key) continue;
        this.entries.set(entry.key, entry);
        this.before.set(entry.key, entry.event);
      }
    })();
    return this.reading;
  }

  /** At the start: staff get what was never finished, unless they have a note of it already. */
  load() {
    this.loading ??= (async () => {
      await this.read();
      const left = [...this.before].filter(([, state]) => state === 'open').map(([key]) => this.entries.get(key));
      await this.ledger.load();
      const missed = left.filter(({ key, message }) => message && !this.ledger.earlierOrigins?.has(key));
      if (missed.length > 0) logger.warn('Customer messages were cut short when the bot stopped. Staff get them now', { count: missed.length });
      const safe = await Promise.all(missed.map(async ({ message, ts }) => {
        // One with its own kind of note, such as a photo, goes as that kind, with a word that the bot stopped.
        const how = message.what ? { interrupted: true } : { what: UNFINISHED };
        const { safe } = await this.handOver({ ...message, ...how, receivedAt: ts });
        return safe;
      }));
      for (const entry of left) {
        // Neither saved as a note nor delivered: it stays open. A second note is better than none.
        if (missed.includes(entry) && !safe[missed.indexOf(entry)]) continue;
        // Unless it was brought again and opened anew meanwhile.
        if (this.entries.get(entry.key) === entry) this.entries.set(entry.key, { event: 'open', key: entry.key, ts: entry.ts, handedOver: true });
      }
      if (this.unreadable) return;
      await this.compact();
      // On a full disk the file could not be written anew. A short line may still fit.
      if (this.untidy) await Promise.all([...this.entries.values()].filter((entry) => entry.handedOver).map(({ key, ts }) => this.append({ event: 'finished', key, ts })));
    })().catch((error) => {
      logger.error('Unfinished customer messages could not all be passed to staff', { error: error.code || error.message });
    });
    return this.loading;
  }

  keyOf({ channel, chatId, messageId, uid, origin }) {
    return this.ledger.key(`message:${channel}:${chatId}`, origin ?? uid ?? messageId);
  }

  /**
   * Write one message down. Returns at once:
   * - `earlier`: resolves 'finished' or 'open' when an earlier run had this same message, or undefined
   * - `saved`: resolves true once it is on the disk. The assistant is asked after this.
   * - `written`: the same without a limit on the wait, for who must not be told otherwise
   * - `finish()`: the customer has an answer
   * - `failed(error)`: the customer was told there is no answer. Finished as well, once the staff note about it is saved
   * - `close()`: nothing more happens with it now. Without `finish` it is still open.
   */
  begin(message) {
    // `what` is set for a message that is not words, and `form` for an app form: { data, userId }.
    const { channel, chatId, person, messageId, uid, origin, name, username, phone, text, fileId, media, what, contact, location, whatsappType, form } = message;
    const key = this.keyOf(message);
    this.underWay.set(key, (this.underWay.get(key) || 0) + 1);
    const earlier = within(READ_WAIT_MS, this.read()).then(() => this.before.get(key));
    const line = {
      event: 'open', key, ts: new Date(this.now()).toISOString(),
      message: { channel, chatId, person, messageId, uid, origin, name, username, phone, text, fileId: fileId || undefined, media, what, contact: contact || undefined, location: location || undefined, whatsappType, form }
    };
    const written = earlier.then((state) => (state ? true : this.append(line)));
    let closed = false;
    const finish = async () => {
      if (await earlier) {
        // Only in memory: on the disk it stays open until staff have it.
        this.before.set(key, 'finished');
        return;
      }
      await within(SAVE_WAIT_MS, written, false);
      // A staff note of the same message is on the disk first.
      await within(SAVE_WAIT_MS, this.ledger.store?.writing);
      await within(SAVE_WAIT_MS, this.append({ event: 'finished', key, ts: new Date(this.now()).toISOString() }));
    };
    return {
      earlier,
      saved: within(SAVE_WAIT_MS, written, false),
      written,
      finish,
      failed: async (error) => { if ((await error?.noted)?.safe) await finish(); },
      close: () => {
        if (closed) return;
        closed = true;
        const left = this.underWay.get(key) - 1;
        if (left > 0) this.underWay.set(key, left);
        else this.underWay.delete(key);
        if (this.underWay.size === 0) this.quiet.splice(0).forEach((done) => done());
      }
    };
  }

  /**
   * For something that must never be done twice, such as what an operator asks for. Written down as finished before it is
   * done, without its words. Resolves 'new' when it may be done now, 'before' when it was written down already, and
   * 'unsaved' when nobody could tell later that it was done.
   */
  async once(message) {
    const key = this.keyOf(message);
    if (!await within(SAVE_WAIT_MS, this.read().then(() => true), false)) return 'unsaved';
    if (this.entries.has(key)) return 'before';
    const saved = await within(SAVE_WAIT_MS, this.append({ event: 'finished', key, ts: new Date(this.now()).toISOString() }), false);
    return saved ? 'new' : 'unsaved';
  }

  /** Resolves true once no message is under way, or false after `ms`. */
  idle(ms) {
    if (this.underWay.size === 0) return Promise.resolve(true);
    return within(ms, new Promise((resolve) => { this.quiet.push(() => resolve(true)); }), false);
  }

  /** Resolves true once the line is on the disk. Lines that arrive together are written together. */
  append(entry) {
    this.entries.set(entry.key, entry);
    return new Promise((resolve) => {
      this.queue.push({ text: `${JSON.stringify(entry)}\n`, resolve });
      this.startWriting();
    });
  }

  startWriting(first = async () => {}) {
    this.writing ??= first().then(() => this.writeAll()).finally(() => {
      this.writing = null;
      if (this.queue.length > 0) this.startWriting();
    });
    return this.writing;
  }

  async writeAll() {
    await this.read();
    while (this.queue.length > 0) {
      const lines = this.queue.splice(0);
      let saved = true;
      try {
        await this.write(lines.map(({ text }) => text).join(''));
      } catch (error) {
        saved = false;
        logger.error('A CUSTOMER MESSAGE COULD NOT BE WRITTEN DOWN. If the bot stops now, staff will not see it', { count: lines.length, error: error.code || error.name });
      }
      for (const { resolve } of lines) resolve(saved);
      if (this.size > Math.max(this.compactAt, 2 * this.tidySize) && !this.unreadable) await this.rewrite();
    }
  }

  async write(text) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700);
    const file = await open(this.path, 'a+', 0o600);
    try {
      await file.chmod(0o600);
      const { size } = await file.stat();
      const last = Buffer.alloc(1);
      if (size > 0) await file.read(last, 0, 1, size - 1);
      // A crash or a full disk can leave half a line. Start a new one so this entry stays readable.
      await file.appendFile(`${size > 0 && last.toString() !== '\n' ? '\n' : ''}${text}`, 'utf8');
      await file.sync();
      this.size = size + Buffer.byteLength(text);
    } finally {
      await file.close();
    }
  }

  /** Write the file anew, after what is being written now. */
  async compact() {
    while (this.writing) await this.writing;
    await this.startWriting(() => this.rewrite());
  }

  /** Only what is still open, and the bare IDs of what was finished lately. */
  async rewrite() {
    try {
      for (const [key, entry] of this.entries) {
        const over = entry.event === 'finished' || entry.handedOver;
        if (over && !(this.now() - Date.parse(entry.ts) < REMEMBER_MS)) this.entries.delete(key);
      }
      // An entry whose line is still waiting to be written is written twice, which does no harm.
      const text = [...this.entries.values()].map((entry) => `${JSON.stringify(entry)}\n`).join('');
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await chmod(this.dir, 0o700);
      // Written beside the real file first, so a crash never leaves half a file.
      const file = await open(`${this.path}.next`, 'w', 0o600);
      try {
        await file.appendFile(text, 'utf8');
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(`${this.path}.next`, this.path);
      this.size = this.tidySize = Buffer.byteLength(text);
      this.untidy = false;
    } catch (error) {
      // The old file is still there and still right.
      this.untidy = true;
      logger.error('Unfinished customer messages could not be tidied up', { error: error.code || error.name });
    }
  }
}
