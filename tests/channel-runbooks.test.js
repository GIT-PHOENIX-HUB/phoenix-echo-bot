import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildTelegramPollingOptions } from '../src/adapters/telegram-adapter.js';
import {
  evaluateWhatsAppInbound,
  normalizeWhatsAppGroupIds
} from '../src/channels/whatsapp-policy.js';
import { loadConfig } from '../src/config.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

async function text(relativePath) {
  return readFile(join(ROOT, relativePath), 'utf8');
}

test('channel flags control WhatsApp startup and Mini App route registration', async () => {
  const source = await text('src/index.js');

  assert.match(source, /import \{ createWhatsAppChannel \} from '\.\/channels\/whatsapp\.js';/);
  assert.match(source, /if \(whatsappConfig\.enabled\)/);
  assert.match(source, /const whatsappChannel = createWhatsAppChannel\(\s*whatsappConfig/);
  assert.doesNotMatch(source, /await createWhatsAppChannel\(/);
  assert.match(source, /messageRouter\.registerAdapter\('whatsapp', whatsappChannel\)/);
  assert.match(source, /createWhatsAppMessageHandler\(handleMessage, channelSettings\('whatsapp'\),/);

  assert.match(source, /if \(miniAppConfig\.enabled\)/);
  assert.match(source, /registerMiniAppRoutes\(app,/);
  assert.match(source, /Mini App routes disabled by configuration/);
});

test('config keeps Mini App rollback explicit and honors the documented WhatsApp env flag', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'phoenix-channel-config-'));
  const configPath = join(directory, 'config.json');
  const previousPath = process.env.PHOENIX_CONFIG_PATH;
  const previousWhatsApp = process.env.PHOENIX_WHATSAPP_ENABLED;
  const previousAllowedGroups = process.env.PHOENIX_WHATSAPP_ALLOWED_GROUP_IDS;

  try {
    await writeFile(
      configPath,
      JSON.stringify({
        channels: {
          miniApp: { enabled: false },
          whatsapp: { enabled: false }
        }
      })
    );
    process.env.PHOENIX_CONFIG_PATH = configPath;
    process.env.PHOENIX_WHATSAPP_ENABLED = 'true';
    process.env.PHOENIX_WHATSAPP_ALLOWED_GROUP_IDS =
      '120363000000000000@g.us, 120363111111111111@g.us, 120363000000000000@g.us';

    const result = await loadConfig({ projectRoot: ROOT });
    assert.equal(result.config.channels.miniApp.enabled, false);
    assert.equal(result.config.channels.whatsapp.enabled, true);
    assert.deepEqual(result.config.channels.whatsapp.allowedGroupIds, [
      '120363000000000000@g.us',
      '120363111111111111@g.us'
    ]);
    assert.equal(result.configPath, configPath);
  } finally {
    if (previousPath === undefined) delete process.env.PHOENIX_CONFIG_PATH;
    else process.env.PHOENIX_CONFIG_PATH = previousPath;
    if (previousWhatsApp === undefined) delete process.env.PHOENIX_WHATSAPP_ENABLED;
    else process.env.PHOENIX_WHATSAPP_ENABLED = previousWhatsApp;
    if (previousAllowedGroups === undefined) {
      delete process.env.PHOENIX_WHATSAPP_ALLOWED_GROUP_IDS;
    } else {
      process.env.PHOENIX_WHATSAPP_ALLOWED_GROUP_IDS = previousAllowedGroups;
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test('only a real true in the config file switches the Mini App on', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'phoenix-miniapp-flag-'));
  const configPath = join(directory, 'config.json');
  const previous = [process.env.PHOENIX_CONFIG_PATH, process.env.PHOENIX_MINIAPP_ENABLED];
  delete process.env.PHOENIX_MINIAPP_ENABLED;
  process.env.PHOENIX_CONFIG_PATH = configPath;
  try {
    for (const [value, expected] of [[true, true], [false, false], ['false', false], ['off', false], [null, false], [0, false]]) {
      await writeFile(configPath, JSON.stringify({ channels: { miniApp: { enabled: value } } }));
      const { config } = await loadConfig({ projectRoot: ROOT });
      assert.equal(config.channels.miniApp.enabled, expected, JSON.stringify(value));
    }
  } finally {
    for (const [index, key] of ['PHOENIX_CONFIG_PATH', 'PHOENIX_MINIAPP_ENABLED'].entries()) {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    }
  }
});

test('a blank operator setting removes operators, and a broken runtime block does not stop startup', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'phoenix-operators-'));
  const configPath = join(directory, 'config.json');
  const keys = [
    'PHOENIX_CONFIG_PATH', 'PHOENIX_TELEGRAM_OPERATOR_CHAT_IDS',
    'PHOENIX_WHATSAPP_OPERATOR_CHAT_IDS', 'PHOENIX_RUNTIME_URL'
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  process.env.PHOENIX_CONFIG_PATH = configPath;
  const channels = { telegram: { operatorChatIds: ['42'] }, whatsapp: { operatorChatIds: ['43'] } };
  try {
    await writeFile(configPath, JSON.stringify({ channels, runtime: null }));
    process.env.PHOENIX_RUNTIME_URL = 'http://runtime.test';
    const { config: kept } = await loadConfig({ projectRoot: ROOT });
    assert.deepEqual(kept.channels.telegram.operatorChatIds, ['42']);
    assert.equal(kept.runtime.baseUrl, 'http://runtime.test');
    process.env.PHOENIX_TELEGRAM_OPERATOR_CHAT_IDS = '';
    process.env.PHOENIX_WHATSAPP_OPERATOR_CHAT_IDS = '';
    const { config: cleared } = await loadConfig({ projectRoot: ROOT });
    assert.deepEqual(cleared.channels.telegram.operatorChatIds, []);
    assert.deepEqual(cleared.channels.whatsapp.operatorChatIds, []);
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('the VPS template takes the Telegram token from either name, the documented one first', async () => {
  const keys = ['PHOENIX_CONFIG_PATH', 'PHOENIX_TELEGRAM_BOT_TOKEN', 'TELEGRAM_BOT_TOKEN'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  process.env.PHOENIX_CONFIG_PATH = join(ROOT, 'config-vps.json');
  const token = async () => (await loadConfig({ projectRoot: ROOT })).config.channels.telegram.botToken;
  try {
    process.env.TELEGRAM_BOT_TOKEN = 'older-name';
    assert.equal(await token(), 'older-name');
    process.env.PHOENIX_TELEGRAM_BOT_TOKEN = 'documented-name';
    assert.equal(await token(), 'documented-name');
    delete process.env.TELEGRAM_BOT_TOKEN;
    assert.equal(await token(), 'documented-name');
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('a blank staff chat or origin setting clears the one in the config file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'phoenix-blank-'));
  const configPath = join(directory, 'config.json');
  const keys = ['PHOENIX_CONFIG_PATH', 'PHOENIX_MINIAPP_NOTIFY_CHAT_ID', 'PHOENIX_MINIAPP_ALLOWED_ORIGIN'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  process.env.PHOENIX_CONFIG_PATH = configPath;
  const miniApp = async () => (await loadConfig({ projectRoot: ROOT })).config.channels.miniApp;
  try {
    await writeFile(configPath, JSON.stringify({
      channels: { miniApp: { notifyChatId: '99', allowedOrigin: 'https://old.example' } }
    }));
    assert.equal((await miniApp()).notifyChatId, '99');
    process.env.PHOENIX_MINIAPP_NOTIFY_CHAT_ID = '';
    process.env.PHOENIX_MINIAPP_ALLOWED_ORIGIN = '';
    const cleared = await miniApp();
    assert.equal(cleared.notifyChatId, '');
    assert.equal(cleared.allowedOrigin, '');
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('no checked-in config opens the Mini App to customers by itself', async () => {
  for (const file of ['config-vps.json', 'config-studio.json', 'config.example.json']) {
    assert.equal(JSON.parse(await text(file)).channels.miniApp.enabled, false, file);
  }
});

test('WhatsApp inbound policy takes text, media and explicit group allowlisting', () => {
  assert.deepEqual(normalizeWhatsAppGroupIds('group-a@g.us, group-b@g.us, group-a@g.us'), [
    'group-a@g.us',
    'group-b@g.us'
  ]);
  assert.deepEqual(
    evaluateWhatsAppInbound(
      { chatId: 'customer@c.us', isGroup: false, body: '  Need service  ' },
      []
    ),
    { accepted: true, text: 'Need service' }
  );
  assert.deepEqual(
    evaluateWhatsAppInbound(
      { chatId: 'customer@c.us', isGroup: false, body: '', type: 'image', hasMedia: true },
      []
    ),
    { accepted: true, text: '', mediaKind: 'photo' }
  );
  assert.equal(evaluateWhatsAppInbound({ chatId: 'c@c.us', type: 'vcard', body: 'BEGIN:VCARD' }).mediaKind, 'contact');
  assert.equal(evaluateWhatsAppInbound({ chatId: 'c@c.us', type: 'e2e_notification', body: '' }).accepted, false);
  assert.equal(evaluateWhatsAppInbound({ chatId: 'status@broadcast', type: 'image', hasMedia: true }).accepted, false);
  assert.deepEqual(
    evaluateWhatsAppInbound(
      { chatId: 'group-a@g.us', isGroup: true, body: 'private group message' },
      []
    ),
    { accepted: false, reason: 'group_not_allowed' }
  );
  assert.deepEqual(
    evaluateWhatsAppInbound(
      { chatId: 'group-a@g.us', isGroup: true, body: 'approved group message' },
      ['group-a@g.us']
    ),
    { accepted: true, text: 'approved group message' }
  );
});

test('the live Telegram adapter applies its configured polling interval', () => {
  assert.deepEqual(buildTelegramPollingOptions({ pollIntervalMs: 725 }), {
    polling: {
      interval: 725,
      params: { timeout: 30 }
    },
    request: { timeout: 45000 }
  });
  assert.equal(buildTelegramPollingOptions({ pollIntervalMs: 10 }).polling.interval, 100);
  assert.equal(buildTelegramPollingOptions({ pollIntervalMs: 'invalid' }).polling.interval, 300);
});

test('operator runbooks name the live surfaces and executable verification paths', async () => {
  const [overview, whatsapp, miniApp, teams, telegram, commandApp, outlook, envExample] =
    await Promise.all([
    text('runbooks/channels/README.md'),
    text('runbooks/channels/WHATSAPP.md'),
    text('runbooks/channels/MINI-APP.md'),
    text('runbooks/channels/TEAMS.md'),
    text('runbooks/channels/TELEGRAM.md'),
    text('runbooks/channels/COMMAND-APP.md'),
    text('runbooks/channels/OUTLOOK.md'),
    text('.env.example')
  ]);
  const combined = [
    overview,
    whatsapp,
    miniApp,
    teams,
    telegram,
    commandApp,
    outlook,
    envExample
  ].join('\n');

  assert.match(overview, /startup log entry `Phoenix Echo Gateway starting` records the resolved `configPath`/);
  assert.match(whatsapp, /`src\/index\.js` starts and registers `src\/channels\/whatsapp\.js`/);
  assert.match(whatsapp, /Group messages are rejected by default/);
  assert.match(whatsapp, /PHOENIX_WHATSAPP_ALLOWED_GROUP_IDS/);
  assert.match(miniApp, /401 without valid Telegram init data/);
  assert.match(teams, /`src\/adapters\/teams-adapter\.js`/);
  assert.match(teams, /PHOENIX_TEAMS_APP_TENANT_ID/);
  assert.match(teams, /not enforced by the live adapter/);
  assert.match(telegram, /`src\/adapters\/telegram-adapter\.js`/);
  assert.match(telegram, /PHOENIX_TELEGRAM_MINIAPP_URL/);
  assert.match(telegram, /localhost:18790\/health/);
  assert.match(commandApp, /does not read `channels\.commandApp\.enabled`/);
  assert.match(outlook, /does not read `channels\.outlook\.enabled`/);

  assert.doesNotMatch(combined, /PHOENIX_TEAMS_TENANT_ID/);
  assert.doesNotMatch(telegram, /localhost:18790\/healthz/);
  assert.doesNotMatch(commandApp, /Enabling logs one init line/);
  assert.doesNotMatch(outlook, /enabling logs `\[Outlook\] Channel initialized`/);
});
