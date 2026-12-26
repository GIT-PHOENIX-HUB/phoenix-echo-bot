/**
 * Phoenix Echo Gateway - the file that holds customer requests
 *
 * Kept apart from chat sessions on purpose: the session API can list, compact and
 * rename those. Only the account running the bot can read this folder.
 */

import { chmod, mkdir, open, readFile, rename } from 'fs/promises';
import { join } from 'path';
import { getDefaultLogger } from './logger.js';

const logger = getDefaultLogger();

export class IntakeStore {
  constructor(workspace) {
    this.dir = join(workspace, '.phoenix-intake');
    this.path = join(this.dir, 'requests.jsonl');
    this.queue = [];
    this.busy = false;
    this.writing = Promise.resolve();
  }

  /** Every entry. Throws when the file exists but cannot be read. */
  async load() {
    let content;
    try {
      content = await readFile(this.path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    return content.split('\n').flatMap((line) => {
      try {
        return line ? [JSON.parse(line)] : [];
      } catch {
        return []; // a line cut short by a crash
      }
    });
  }

  /** Resolves only once the entry is on the disk, not just handed to the system. Entries that arrive together are written together. */
  append(entry) {
    const written = new Promise((resolve, reject) => { this.queue.push({ entry, resolve, reject }); });
    this.writing = written.catch(() => {});
    void this.writeAll();
    return written;
  }

  async writeAll() {
    if (this.busy) return;
    this.busy = true;
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0);
      try {
        await this.write(batch.map(({ entry }) => entry));
        for (const { resolve } of batch) resolve();
      } catch (error) {
        for (const { reject } of batch) reject(error);
      }
    }
    this.busy = false;
  }

  async write(entries) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700);
    const file = await open(this.path, 'a+', 0o600);
    try {
      await file.chmod(0o600);
      const { size } = await file.stat();
      const last = Buffer.alloc(1);
      if (size > 0) await file.read(last, 0, 1, size - 1);
      // A crash can leave half a line. Start a new one so these entries stay readable.
      const start = size > 0 && last.toString() !== '\n' ? '\n' : '';
      await file.appendFile(`${start}${entries.map((entry) => `${JSON.stringify(entry)}\n`).join('')}`, 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
  }
}

/**
 * Which Telegram messages went to the staff chat in the last minute, so a crash does not make the bot forget.
 * Written anew each time, so it stays small. It holds times and the codes of notes, nothing about a customer.
 */
export class SentStore {
  constructor(workspace) {
    this.dir = join(workspace, '.phoenix-intake');
    this.path = join(this.dir, 'staff-sent.json');
    this.next = null;
    this.saving = null;
  }

  /** The list, or null when there is none or it cannot be read. Never throws. */
  async load() {
    try {
      const list = JSON.parse(await readFile(this.path, 'utf8'));
      return Array.isArray(list) ? list.filter((one) => Number.isFinite(one?.at)) : null;
    } catch (error) {
      if (error.code !== 'ENOENT') logger.warn('What staff got lately could not be read', { error: error.code || error.name });
      return null;
    }
  }

  /** Resolves once this list, or a newer one, was written. Never throws: a note goes out without it too. */
  save(list) {
    this.next = list;
    this.saving ??= this.writeNext().finally(() => { this.saving = null; });
    return this.saving;
  }

  async writeNext() {
    while (this.next) {
      const text = JSON.stringify(this.next);
      this.next = null;
      try {
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        // Beside the real file first, so a crash never leaves half a file. Not synced: a minute later it says nothing any more.
        const file = await open(`${this.path}.next`, 'w', 0o600);
        try {
          await file.writeFile(text, 'utf8');
        } finally {
          await file.close();
        }
        await rename(`${this.path}.next`, this.path);
      } catch (error) {
        logger.warn('What staff got lately could not be written down', { error: error.code || error.name });
      }
    }
  }
}
