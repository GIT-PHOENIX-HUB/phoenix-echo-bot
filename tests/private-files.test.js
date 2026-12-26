/** Conversations and records can be read only by the account that runs the bot. */
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { updateBrainChecklistStep, getBrainBlueprint } from '../src/brain-blueprint.js';
import { EchoPersistence } from '../src/echo-persistence.js';
import { createLogger } from '../src/logger.js';
import { lockPrivateFiles } from '../src/private-files.js';
import { SessionManager } from '../src/session.js';
import { TEST_GATEWAY_TOKEN, startGateway, startStandInModel } from './helpers/stand-ins.js';

const newDir = () => mkdtemp(join(tmpdir(), 'phoenix-echo-private-'));
const mode = async (path) => ((await stat(path)).mode & 0o777).toString(8);

async function assertPrivate(dir) {
  assert.equal(await mode(dir), '700', dir);
  const names = await readdir(dir);
  assert.ok(names.length > 0, `${dir} has files`);
  for (const name of names) assert.equal(await mode(join(dir, name)), '600', name);
}

test('new conversations, checkpoints, records and logs are private', async () => {
  const dir = await newDir();
  const sessions = new SessionManager(dir);
  await sessions.append('one', { role: 'user', content: 'hello' });
  await sessions.save('two', [{ role: 'user', content: 'hello' }]);
  await sessions.snapshot('two');
  await sessions.renameSession('two', 'three');
  const { steps } = await getBrainBlueprint(dir);
  await updateBrainChecklistStep(dir, { stepId: steps[0].id, status: 'completed', note: '' });
  await assertPrivate(join(dir, '.phoenix-sessions'));

  const memory = new EchoPersistence(dir);
  await memory.ensureDir();
  assert.equal(await mode(memory.persistDir), '700');

  await createLogger({ file: join(dir, 'logs/bot.log') }).writeToFile('line');
  await assertPrivate(join(dir, 'logs'));
});

/** Folders and files the way an earlier version left them. */
async function oldFiles() {
  const dir = await newDir();
  for (const folder of ['.phoenix-sessions/older', '.phoenix-intake', '.phoenix-echo-memory', 'whatsapp', 'logs']) {
    await mkdir(join(dir, folder), { recursive: true });
  }
  const files = ['.phoenix-sessions/a.jsonl', '.phoenix-sessions/older/b.jsonl', '.phoenix-intake/requests.jsonl', '.phoenix-echo-memory/user-x.jsonl',
    'logs/bot-2026-01-01.log', 'someone-elses.txt'];
  for (const file of files) {
    await writeFile(join(dir, file), 'x\n');
    await chmod(join(dir, file), 0o644);
  }
  for (const folder of ['', '.phoenix-sessions', '.phoenix-sessions/older', '.phoenix-intake', '.phoenix-echo-memory', 'whatsapp', 'logs']) await chmod(join(dir, folder), 0o755);
  return dir;
}

test('existing ones are made private at the start, and nothing else is touched', async () => {
  const dir = await oldFiles();
  await symlink(join(dir, 'someone-elses.txt'), join(dir, '.phoenix-sessions/link.jsonl'));
  const result = await lockPrivateFiles({ workspace: dir, whatsappDir: join(dir, 'whatsapp'), logFile: join(dir, 'logs/bot.log') });
  assert.equal(result.failed, 0);
  for (const folder of ['.phoenix-sessions', '.phoenix-sessions/older', '.phoenix-intake', '.phoenix-echo-memory', 'whatsapp', 'logs']) {
    assert.equal(await mode(join(dir, folder)), '700', folder);
  }
  for (const file of ['.phoenix-sessions/a.jsonl', '.phoenix-sessions/older/b.jsonl', '.phoenix-intake/requests.jsonl', '.phoenix-echo-memory/user-x.jsonl', 'logs/bot-2026-01-01.log']) {
    assert.equal(await mode(join(dir, file)), '600', file);
  }
  assert.equal(await mode(join(dir, 'someone-elses.txt')), '644');
  assert.ok((await lstat(join(dir, '.phoenix-sessions/link.jsonl'))).isSymbolicLink());
  assert.equal(await mode(dir), '755', 'the workspace itself is left alone');
});

test('a log folder that others use too keeps its rights: only our log files change', async () => {
  const dir = await oldFiles();
  await writeFile(join(dir, 'logs/other-program.txt'), 'x');
  await chmod(join(dir, 'logs/other-program.txt'), 0o644);
  await lockPrivateFiles({ workspace: dir, logFile: join(dir, 'logs/bot.log') });
  assert.equal(await mode(join(dir, 'logs')), '755');
  assert.equal(await mode(join(dir, 'logs/other-program.txt')), '644');
  assert.equal(await mode(join(dir, 'logs/bot-2026-01-01.log')), '600');
});

test('one that cannot be changed is counted, and the rest are still done', async () => {
  const dir = await oldFiles();
  const said = [];
  const result = await lockPrivateFiles({
    workspace: dir,
    logger: { warn: (message, details) => said.push([message, details]), info() {} },
    chmod: async (path, to) => {
      if (path.endsWith('a.jsonl')) throw Object.assign(new Error('not allowed'), { code: 'EPERM' });
      await chmod(path, to);
    }
  });
  assert.equal(result.failed, 1);
  assert.equal(await mode(join(dir, '.phoenix-intake/requests.jsonl')), '600');
  assert.equal(said.length, 1);
  assert.match(JSON.stringify(said), /EPERM/);
  assert.doesNotMatch(JSON.stringify(said), /a\.jsonl/, 'a file name can hold a phone number');
});

test('a workspace that holds nothing yet is fine', async () => {
  assert.equal((await lockPrivateFiles({ workspace: await newDir() })).failed, 0);
});

test('the running gateway does all of this', async () => {
  const dir = await oldFiles();
  const model = await startStandInModel();
  const gateway = await startGateway({ workspace: dir, modelUrl: model.url });
  try {
    assert.equal(await mode(join(dir, '.phoenix-sessions/a.jsonl')), '600');
    const response = await fetch(`${gateway.url}/api/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Phoenix-Token': TEST_GATEWAY_TOKEN }, body: '{"message":"hello","sessionId":"new-one"}'
    });
    assert.equal(response.status, 200);
    assert.equal(await mode(join(dir, '.phoenix-sessions/new-one.jsonl')), '600');
    assert.equal(await mode(join(dir, '.phoenix-sessions/new-one.checkpoint.json')), '600');
    const log = (await readdir(dir)).find((name) => /^gateway-.*\.log$/.test(name));
    assert.equal(await mode(join(dir, log)), '600');
  } finally {
    await gateway.close();
    await model.close();
  }
});
