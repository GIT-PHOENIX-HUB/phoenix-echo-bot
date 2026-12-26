/**
 * Phoenix Echo Gateway - the file that holds customer requests
 *
 * Kept apart from chat sessions on purpose: the session API can list, compact and
 * rename those. Only the account running the bot can read this folder.
 */

import { chmod, mkdir, open, readFile } from 'fs/promises';
import { join } from 'path';

export class IntakeStore {
  constructor(workspace) {
    this.dir = join(workspace, '.phoenix-intake');
    this.path = join(this.dir, 'requests.jsonl');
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

  /** Resolves only once the entry is on the disk, not just handed to the system. */
  append(entry) {
    const written = this.writing.then(() => this.write(entry));
    this.writing = written.catch(() => {});
    return written;
  }

  async write(entry) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700);
    const file = await open(this.path, 'a+', 0o600);
    try {
      await file.chmod(0o600);
      const { size } = await file.stat();
      const last = Buffer.alloc(1);
      if (size > 0) await file.read(last, 0, 1, size - 1);
      // A crash can leave half a line. Start a new one so this entry stays readable.
      const start = size > 0 && last.toString() !== '\n' ? '\n' : '';
      await file.appendFile(`${start}${JSON.stringify(entry)}\n`, 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
  }
}
