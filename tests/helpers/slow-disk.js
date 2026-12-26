/**
 * Stand-in for a slow disk: loaded into the gateway before anything else, it makes every write and
 * every sync wait `SLOW_DISK_MS` first. Use `slowDisk(ms)` as part of the environment of `startGateway`.
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

export const slowDisk = (ms) => ({ SLOW_DISK_MS: String(ms), NODE_OPTIONS: `--import=${fileURLToPath(import.meta.url)}` });

const wait = Number(process.env.SLOW_DISK_MS);
if (wait > 0) {
  const { open } = fs.promises;
  fs.promises.open = async (...args) => {
    const file = await open(...args);
    for (const name of ['appendFile', 'writeFile', 'write', 'sync']) {
      const real = file[name].bind(file);
      file[name] = async (...rest) => {
        await new Promise((done) => { setTimeout(done, wait); });
        return real(...rest);
      };
    }
    return file;
  };
  syncBuiltinESMExports();
}
