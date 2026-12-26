/**
 * Phoenix Echo Gateway - settings from the .env file beside package.json
 *
 * Must be the first import of index.js: other modules read their settings while they load.
 * A setting that is already in the environment wins. PHOENIX_ENV_FILE names another file; blank means none.
 */
import { existsSync } from 'fs';
import { fileURLToPath } from 'url';

const named = process.env.PHOENIX_ENV_FILE;
const path = named === undefined ? fileURLToPath(new URL('../.env', import.meta.url)) : named.trim();

if (path && (named !== undefined || existsSync(path))) {
  try {
    process.loadEnvFile(path);
    console.log(`Settings read from ${path}`);
  } catch (error) {
    // What is in the environment still counts, so the bot starts and says what is missing.
    console.error(`[CRITICAL] THE SETTINGS FILE ${path} COULD NOT BE READ (${error.code || error.name}). Nothing in it counts`);
  }
}
