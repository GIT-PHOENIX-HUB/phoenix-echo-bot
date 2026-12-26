/**
 * Phoenix Echo Gateway - conversations and records are for the account that runs the bot only
 *
 * New files are made private where they are written. This puts right what is there already.
 */

import { chmod as fsChmod, lstat, readdir, stat } from 'fs/promises';
import { basename, dirname, join } from 'path';

export const PRIVATE_DIR = 0o700;
export const PRIVATE_FILE = 0o600;

const RECORD_FOLDERS = ['.phoenix-sessions', '.phoenix-intake', '.phoenix-echo-memory'];

/**
 * Never throws: one that cannot be changed is counted and logged, and the bot still starts.
 * File names are not logged, because some hold a customer's phone number.
 */
export async function lockPrivateFiles({ workspace, whatsappDir = '', logFile = '', logger = null, chmod = fsChmod }) {
  const result = { changed: 0, failed: 0 };

  async function attempt(folder, work) {
    try {
      return await work();
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      result.failed += 1;
      result.problems ??= new Map();
      result.problems.set(`${folder} (${error.code || error.name})`, (result.problems.get(`${folder} (${error.code || error.name})`) || 0) + 1);
      return undefined;
    }
  }
  const lock = (folder, path, info, to) => attempt(folder, async () => {
    if ((info.mode & 0o777 & ~to) === 0) return;
    await chmod(path, to);
    result.changed += 1;
  });

  async function lockFolder(folder, path = folder, { inside = true } = {}) {
    const info = await attempt(folder, () => stat(path));
    if (!info?.isDirectory()) return;
    await lock(folder, path, info, PRIVATE_DIR);
    if (!inside) return;
    for (const name of await attempt(folder, () => readdir(path)) || []) {
      const child = join(path, name);
      const details = await attempt(folder, () => lstat(child));
      if (details?.isDirectory()) await lockFolder(folder, child);
      // A link may point at something that is not ours, so it is left alone.
      else if (details?.isFile()) await lock(folder, child, details, PRIVATE_FILE);
    }
  }

  for (const name of RECORD_FOLDERS) await lockFolder(join(workspace, name));
  // Its browser keeps thousands of files. With the folder closed nobody else can reach them.
  if (whatsappDir) await lockFolder(whatsappDir, whatsappDir, { inside: false });

  if (logFile) {
    const folder = dirname(logFile);
    const start = `${basename(logFile).replace(/\.log$/, '')}-`;
    const isOurs = (name) => name.startsWith(start) && /^\d{4}-\d{2}-\d{2}\.log$/.test(name.slice(start.length));
    const names = await attempt(folder, () => readdir(folder)) || [];
    for (const name of names.filter(isOurs)) {
      const details = await attempt(folder, () => lstat(join(folder, name)));
      if (details?.isFile()) await lock(folder, join(folder, name), details, PRIVATE_FILE);
    }
    // The folder can be one that other programs use, like /var/log. Then only our files change.
    if (names.length > 0 && names.every(isOurs)) await lockFolder(folder, folder, { inside: false });
  }

  if (result.failed > 0) {
    logger?.warn('Some conversation or record files could not be made private. Other accounts on this computer may be able to read them', {
      count: result.failed, where: [...result.problems].map(([where, count]) => `${where}: ${count}`)
    });
  }
  if (result.changed > 0) logger?.info('Conversation and record files made private', { count: result.changed });
  return result;
}
