/**
 * Phoenix Echo Gateway - only one copy of the bot on one workspace
 *
 * Two copies on the same records would both answer the same person. The mark is a lock that the system itself holds for the
 * running process and lets go when that process ends, however it ends. So a killed copy, a reboot or a process number that
 * was used again leaves nothing behind that could keep the bot from starting. The file stays, and says nothing by itself.
 */

import { chmod, mkdir, stat, utimes } from 'fs/promises';
import { join } from 'path';

const BUSY = 5; // SQLITE_BUSY: another process has the lock
const LATELY_MS = 3 * 60_000;
const TRY_AGAIN_MS = 250;

export const lockPath = (workspace) => join(workspace, '.phoenix-intake', 'running.lock');

/**
 * `waitMs` is for a copy that is just stopping, which can take 13 seconds (gracefulShutdown in index.js). Resolves:
 * - `taken`: another copy is running on this workspace
 * - `problem`: the lock could not be used at all. Then the bot starts without it: customers without an answer are worse
 * - `lately`: a bot on this workspace took Telegram messages a moment ago, so this start goes on from there
 * - `mark()`: this one takes Telegram messages now
 */
export async function claimWorkspace(workspace, { waitMs = 20_000, onWait = () => {} } = {}) {
  const dir = join(workspace, '.phoenix-intake');
  const path = lockPath(workspace);
  const mark = (at = new Date()) => utimes(path, at, at).catch(() => {});
  let lately = false;
  let lock;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    lately = await stat(path).then(({ mtimeMs }) => Math.abs(Date.now() - mtimeMs) < LATELY_MS, () => false);
    const { DatabaseSync } = await import('node:sqlite');
    lock = new DatabaseSync(path);
    const deadline = Date.now() + waitMs;
    for (let tries = 0; ; tries += 1) {
      try {
        lock.exec('BEGIN EXCLUSIVE'); // nothing is ever written, so a full disk does not matter
        break;
      } catch (error) {
        if (error.errcode !== BUSY) throw error;
        if (Date.now() >= deadline) return { taken: true };
        if (tries === 0) onWait();
        await new Promise((done) => { setTimeout(done, TRY_AGAIN_MS); });
      }
    }
    await chmod(path, 0o600);
    // A file made just now is no sign of an earlier bot.
    if (!lately) await mark(new Date(0));
    return { lock, lately, mark };
  } catch (error) {
    return { lock, lately, mark, problem: error.code || error.name };
  }
}
