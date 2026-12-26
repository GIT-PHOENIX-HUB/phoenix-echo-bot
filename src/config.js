import { readFile } from 'fs/promises';
import { existsSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, resolve } from 'path';
import { normalizeWhatsAppGroupIds } from './channels/whatsapp-policy.js';

const DEFAULT_CONFIG = {
  gateway: {
    port: 18790,
    bind: '127.0.0.1',
    auth: {
      mode: 'token',
      token: ''
    }
  },
  workspace: '',
  runtime: {
    baseUrl: 'http://127.0.0.1:9120',
    wsUrl: 'ws://127.0.0.1:9120/ws',
    token: '',
    timeoutMs: 10000
  },
  agent: {
    model: 'claude-sonnet-4-5-20250929',
    maxIterations: 25,
    maxToolErrors: 3,
    maxTokens: 4096
  },
  logging: {
    level: 'info',
    file: ''
  },
  channels: {
    whatsapp: {
      enabled: false,
      sessionDir: '~/.phoenix-echo/whatsapp-session',
      allowedGroupIds: []
    },
    telegram: {
      enabled: false,
      botToken: '',
      // The name of our bot, without the @. No default on purpose: Telegram stays off until it is set.
      botUsername: '',
      pollIntervalMs: 300,
      miniAppUrl: '',
      apiBaseUrl: '',
      operatorChatIds: []
    },
    teams: {
      enabled: false,
      appId: '',
      appPassword: '',
      appTenantId: '',
      serviceUrl: ''
    },
    miniApp: {
      enabled: false,
      allowedOrigin: '',
      notifyChatId: '',
      // Telegram takes about 20 a minute into one group. The rest is kept free for danger.
      staffAlertsPerMinute: 12,
      // Questions one signed-in person may send through the app in a minute.
      chatPerMinute: 30
    }
  },
  // How much customers may ask of the AI. Operators and the staff chat are never limited.
  customerLimits: {
    perPersonPerHour: 20,
    perPersonPerDay: 50,
    everyonePerDay: 300,
    // On a busy day (70% of the ceiling used) one person may have this many, so a few busy accounts cannot use it all up.
    busyDayPerPerson: 10,
    // A person's first messages of the day are answered even past the ceiling, from a reserve of a fifth of it.
    firstMessagesKept: 3,
    maxMessageLength: 2000,
    exemptIds: []
  },
  cron: {
    enabled: false,
    enableOvernightIntel: false,
    timezone: 'America/Denver',
    jobs: [
      {
        id: 'heartbeat',
        everyMs: 1800000,
        type: 'agent_turn',
        sessionId: 'main',
        message: 'Heartbeat check-in: summarize system health in 3 bullets and list blockers.'
      }
    ]
  },
  phoenixLocal: {
    gatewayRoot: '~/Phoenix_Local/_GATEWAY',
    fullSetupRoot: '~/Phoenix_Local/PHOENIX_ECHO FULL SET UP',
    aiCoreRoot: '~/GitHub/phoenix-ai-core-staging',
    masterPlanRoot: '~/Desktop/Master PLAN UPDATED'
  }
};

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepMerge(base, override) {
  const output = {};
  for (const [key, value] of Object.entries(base || {})) {
    if (isObject(value)) {
      output[key] = deepMerge(value, {});
    } else if (Array.isArray(value)) {
      output[key] = value.map((item) => (
        isObject(item) ? deepMerge(item, {}) : item
      ));
    } else {
      output[key] = value;
    }
  }
  for (const [key, value] of Object.entries(override || {})) {
    if (isObject(value) && isObject(output[key])) {
      output[key] = deepMerge(output[key], value);
    } else {
      output[key] = value;
    }
  }
  return output;
}

export function expandHome(inputPath) {
  if (!inputPath) return inputPath;
  if (inputPath === '~') return homedir();
  if (inputPath.startsWith('~/')) return resolve(homedir(), inputPath.slice(2));
  return inputPath;
}

function resolveEnvRef(value) {
  if (typeof value !== 'string') return value;
  if (!value.startsWith('env:')) return value;
  const envKey = value.slice(4).trim();
  if (!envKey) return '';
  return process.env[envKey] || '';
}

const CUSTOMER_LIMIT_ENV = {
  perPersonPerHour: 'PHOENIX_CUSTOMER_MESSAGES_PER_HOUR',
  perPersonPerDay: 'PHOENIX_CUSTOMER_MESSAGES_PER_DAY',
  everyonePerDay: 'PHOENIX_CUSTOMER_MESSAGES_ALL_PER_DAY',
  busyDayPerPerson: 'PHOENIX_CUSTOMER_MESSAGES_BUSY_DAY',
  firstMessagesKept: 'PHOENIX_CUSTOMER_FIRST_MESSAGES_KEPT',
  maxMessageLength: 'PHOENIX_CUSTOMER_MESSAGE_MAX_LENGTH'
};

/** A value that is not a whole number above zero gets the default, never "no limit". */
function normalizeCustomerLimits(value) {
  const limits = {};
  for (const [key, envKey] of Object.entries(CUSTOMER_LIMIT_ENV)) {
    const asked = Number(process.env[envKey] ?? value?.[key]);
    limits[key] = Number.isSafeInteger(asked) && asked > 0 ? asked : DEFAULT_CONFIG.customerLimits[key];
  }
  limits.exemptIds = normalizeWhatsAppGroupIds(process.env.PHOENIX_CUSTOMER_LIMIT_EXEMPT_IDS ?? value?.exemptIds);
  return limits;
}

function normalizeJobs(jobs) {
  if (!Array.isArray(jobs)) return [];
  return jobs
    .map((job) => {
      const rawSchedule = job?.schedule;
      const cronExpr = typeof job?.cron === 'string' ? job.cron.trim() : '';
      const explicitSchedule = typeof rawSchedule === 'string' ? rawSchedule.trim() : rawSchedule;
      const everyMs = Number(job?.everyMs);

      let schedule = null;
      if (Number.isFinite(everyMs) && everyMs > 0) {
        schedule = { everyMs: Math.floor(everyMs) };
      } else if (typeof explicitSchedule === 'string' && explicitSchedule) {
        schedule = explicitSchedule;
      } else if (explicitSchedule && typeof explicitSchedule === 'object') {
        if (Number.isFinite(Number(explicitSchedule.everyMs)) && Number(explicitSchedule.everyMs) > 0) {
          schedule = { everyMs: Math.floor(Number(explicitSchedule.everyMs)) };
        } else if (typeof explicitSchedule.at === 'string' && explicitSchedule.at.trim()) {
          schedule = { at: explicitSchedule.at.trim() };
        }
      } else if (cronExpr) {
        schedule = cronExpr;
      }

      if (!schedule) return null;
      return {
        id: String(job.id || `job_${Date.now()}`),
        name: String(job.name || ''),
        schedule,
        type: String(job.type || 'agent_turn'),
        sessionId: String(job.sessionId || 'main'),
        message: String(job.message || ''),
        payload:
          job.payload && typeof job.payload === 'object' && !Array.isArray(job.payload)
            ? { ...job.payload }
            : {},
        enabled: job.enabled !== false
      };
    })
    .filter(Boolean);
}

export function resolveGatewayToken(config) {
  const fromConfig = resolveEnvRef(config?.gateway?.auth?.token || '');
  const fromEnv = process.env.PHOENIX_GATEWAY_TOKEN || process.env.PHOENIX_AUTH_TOKEN || '';
  return String(fromEnv || fromConfig).trim();
}

export function resolveRuntimeToken(config) {
  const fromConfig = resolveEnvRef(config?.runtime?.token || '');
  const fromEnv = process.env.PHOENIX_RUNTIME_TOKEN || '';
  return String(fromEnv || fromConfig).trim();
}

export async function loadConfig(options = {}) {
  const projectRoot = options.projectRoot || process.cwd();
  const configPath = expandHome(process.env.PHOENIX_CONFIG_PATH || '~/.phoenix-echo/config.json');

  let fromFile = {};
  if (existsSync(configPath)) {
    try {
      const raw = await readFile(configPath, 'utf-8');
      fromFile = JSON.parse(raw);
    } catch (error) {
      throw new Error(`Invalid config file at ${configPath}: ${error.message}`);
    }
  }

  let config = deepMerge(DEFAULT_CONFIG, fromFile);

  // Backward-compatibility for legacy top-level channel keys.
  if (!isObject(config.channels)) {
    config.channels = {};
  }
  if (isObject(config.whatsapp) && !isObject(config.channels.whatsapp)) {
    config.channels.whatsapp = { ...config.whatsapp };
  }
  if (isObject(config.telegram) && !isObject(config.channels.telegram)) {
    config.channels.telegram = { ...config.telegram };
  }
  if (isObject(config.teams) && !isObject(config.channels.teams)) {
    config.channels.teams = { ...config.teams };
  }

  // Before the environment settings, which write into these blocks.
  for (const [name, defaults] of Object.entries(DEFAULT_CONFIG.channels)) {
    if (!isObject(config.channels[name])) config.channels[name] = { ...defaults };
  }

  if (process.env.PHOENIX_PORT) {
    config.gateway.port = Number(process.env.PHOENIX_PORT);
  }
  if (process.env.PHOENIX_BIND) {
    config.gateway.bind = process.env.PHOENIX_BIND;
  }
  if (process.env.PHOENIX_WORKSPACE) {
    config.workspace = process.env.PHOENIX_WORKSPACE;
  }
  if (process.env.PHOENIX_MODEL) {
    config.agent.model = process.env.PHOENIX_MODEL;
  }
  if (process.env.PHOENIX_LOG_LEVEL) {
    config.logging.level = process.env.PHOENIX_LOG_LEVEL;
  }
  if (process.env.PHOENIX_LOG_FILE) {
    config.logging.file = process.env.PHOENIX_LOG_FILE;
  }
  if (!isObject(config.runtime)) {
    config.runtime = { ...DEFAULT_CONFIG.runtime };
  }
  if (process.env.PHOENIX_RUNTIME_URL) {
    config.runtime.baseUrl = process.env.PHOENIX_RUNTIME_URL;
  }
  if (process.env.PHOENIX_RUNTIME_WS_URL) {
    config.runtime.wsUrl = process.env.PHOENIX_RUNTIME_WS_URL;
  }
  if (process.env.PHOENIX_RUNTIME_TOKEN) {
    config.runtime.token = process.env.PHOENIX_RUNTIME_TOKEN;
  }
  if (process.env.PHOENIX_RUNTIME_TIMEOUT_MS) {
    config.runtime.timeoutMs = process.env.PHOENIX_RUNTIME_TIMEOUT_MS;
  }
  if (process.env.PHOENIX_AUTH_MODE) {
    config.gateway.auth.mode = process.env.PHOENIX_AUTH_MODE;
  }
  if (process.env.PHOENIX_WHATSAPP_ENABLED) {
    config.channels.whatsapp.enabled = process.env.PHOENIX_WHATSAPP_ENABLED === 'true';
  }
  if (process.env.PHOENIX_WHATSAPP_ALLOWED_GROUP_IDS !== undefined) {
    config.channels.whatsapp.allowedGroupIds = process.env.PHOENIX_WHATSAPP_ALLOWED_GROUP_IDS;
  }
  if (process.env.PHOENIX_TELEGRAM_ENABLED) {
    config.channels.telegram.enabled = process.env.PHOENIX_TELEGRAM_ENABLED === 'true';
  }
  if (process.env.PHOENIX_TELEGRAM_BOT_TOKEN) {
    config.channels.telegram.botToken = process.env.PHOENIX_TELEGRAM_BOT_TOKEN;
  }
  if (process.env.PHOENIX_TELEGRAM_BOT_USERNAME) {
    config.channels.telegram.botUsername = process.env.PHOENIX_TELEGRAM_BOT_USERNAME;
  }
  if (process.env.PHOENIX_TELEGRAM_POLL_INTERVAL_MS) {
    config.channels.telegram.pollIntervalMs = Number(process.env.PHOENIX_TELEGRAM_POLL_INTERVAL_MS);
  }
  if (process.env.PHOENIX_TELEGRAM_MINIAPP_URL) {
    config.channels.telegram.miniAppUrl = process.env.PHOENIX_TELEGRAM_MINIAPP_URL;
  }
  if (process.env.PHOENIX_MINIAPP_ENABLED) {
    config.channels.miniApp.enabled = process.env.PHOENIX_MINIAPP_ENABLED === 'true';
  }
  if (process.env.PHOENIX_MINIAPP_ALLOWED_ORIGIN !== undefined) {
    config.channels.miniApp.allowedOrigin = process.env.PHOENIX_MINIAPP_ALLOWED_ORIGIN;
  }
  if (process.env.PHOENIX_TELEGRAM_API_BASE_URL) {
    config.channels.telegram.apiBaseUrl = process.env.PHOENIX_TELEGRAM_API_BASE_URL;
  }
  // Blank counts for these two as well: it must clear what the config file says.
  if (process.env.PHOENIX_MINIAPP_NOTIFY_CHAT_ID !== undefined) {
    config.channels.miniApp.notifyChatId = process.env.PHOENIX_MINIAPP_NOTIFY_CHAT_ID;
  }
  // Blank counts here: clearing the setting must take the access away.
  if (process.env.PHOENIX_TELEGRAM_OPERATOR_CHAT_IDS !== undefined) {
    config.channels.telegram.operatorChatIds = process.env.PHOENIX_TELEGRAM_OPERATOR_CHAT_IDS;
  }
  if (process.env.PHOENIX_WHATSAPP_OPERATOR_CHAT_IDS !== undefined) {
    config.channels.whatsapp.operatorChatIds = process.env.PHOENIX_WHATSAPP_OPERATOR_CHAT_IDS;
  }
  if (process.env.PHOENIX_TEAMS_ENABLED) {
    config.channels.teams.enabled = process.env.PHOENIX_TEAMS_ENABLED === 'true';
  }
  if (process.env.PHOENIX_TEAMS_APP_ID) {
    config.channels.teams.appId = process.env.PHOENIX_TEAMS_APP_ID;
  }
  if (process.env.PHOENIX_TEAMS_APP_PASSWORD) {
    config.channels.teams.appPassword = process.env.PHOENIX_TEAMS_APP_PASSWORD;
  }
  if (process.env.PHOENIX_TEAMS_APP_TENANT_ID) {
    config.channels.teams.appTenantId = process.env.PHOENIX_TEAMS_APP_TENANT_ID;
  }
  if (process.env.PHOENIX_TEAMS_SERVICE_URL) {
    config.channels.teams.serviceUrl = process.env.PHOENIX_TEAMS_SERVICE_URL;
  }

  const port = Number(config.gateway.port);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid gateway port: ${config.gateway.port}`);
  }

  config.gateway.port = port;
  config.workspace = resolve(expandHome(config.workspace || projectRoot));
  config.logging.file = expandHome(config.logging.file || '');
  config.gateway.auth.mode = String(config.gateway.auth.mode || 'token').toLowerCase();
  config.gateway.auth.token = resolveGatewayToken(config);
  config.runtime.baseUrl = String(
    resolveEnvRef(config.runtime.baseUrl || '') || DEFAULT_CONFIG.runtime.baseUrl
  )
    .trim()
    .replace(/\/+$/, '');
  config.runtime.wsUrl = String(config.runtime.wsUrl || DEFAULT_CONFIG.runtime.wsUrl).trim();
  config.runtime.token = resolveRuntimeToken(config);
  const runtimeTimeoutMs = Math.floor(Number(config.runtime.timeoutMs));
  if (!Number.isFinite(runtimeTimeoutMs) || runtimeTimeoutMs <= 0 || runtimeTimeoutMs > 120000) {
    throw new Error(`Invalid runtime timeout: ${config.runtime.timeoutMs}`);
  }
  config.runtime.timeoutMs = runtimeTimeoutMs;

  config.channels.whatsapp.enabled = config.channels.whatsapp.enabled === true;
  config.channels.whatsapp.sessionDir = resolve(
    expandHome(config.channels.whatsapp.sessionDir || DEFAULT_CONFIG.channels.whatsapp.sessionDir)
  );
  config.channels.whatsapp.allowedGroupIds = normalizeWhatsAppGroupIds(
    config.channels.whatsapp.allowedGroupIds
  );
  config.channels.telegram.enabled = config.channels.telegram.enabled === true;
  config.channels.telegram.botToken = resolveEnvRef(config.channels.telegram.botToken || '');
  config.channels.telegram.botUsername = String(resolveEnvRef(config.channels.telegram.botUsername || '')).trim().replace(/^@/, '');
  config.channels.telegram.miniAppUrl = resolveEnvRef(config.channels.telegram.miniAppUrl || '');
  for (const name of ['telegram', 'whatsapp']) {
    config.channels[name].operatorChatIds = normalizeWhatsAppGroupIds(
      config.channels[name].operatorChatIds
    );
  }
  config.channels.miniApp.notifyChatId = String(
    resolveEnvRef(config.channels.miniApp.notifyChatId || '')
  ).trim();
  const chatPerMinute = Number(process.env.PHOENIX_MINIAPP_CHAT_PER_MINUTE ?? config.channels.miniApp.chatPerMinute);
  config.channels.miniApp.chatPerMinute = Number.isSafeInteger(chatPerMinute) && chatPerMinute > 0
    ? chatPerMinute
    : DEFAULT_CONFIG.channels.miniApp.chatPerMinute;
  const staffAlertsPerMinute = Number(process.env.PHOENIX_STAFF_ALERTS_PER_MINUTE ?? config.channels.miniApp.staffAlertsPerMinute);
  config.channels.miniApp.staffAlertsPerMinute = Number.isSafeInteger(staffAlertsPerMinute) && staffAlertsPerMinute > 1
    ? staffAlertsPerMinute
    : DEFAULT_CONFIG.channels.miniApp.staffAlertsPerMinute;
  const pollIntervalMs = Number(config.channels.telegram.pollIntervalMs);
  config.channels.telegram.pollIntervalMs =
    Number.isFinite(pollIntervalMs) && pollIntervalMs > 0
      ? Math.max(100, Math.floor(pollIntervalMs))
      : DEFAULT_CONFIG.channels.telegram.pollIntervalMs;
  config.channels.teams.enabled = config.channels.teams.enabled === true;
  config.channels.teams.appId = resolveEnvRef(config.channels.teams.appId || '');
  config.channels.teams.appPassword = resolveEnvRef(config.channels.teams.appPassword || '');
  config.channels.teams.appTenantId = resolveEnvRef(config.channels.teams.appTenantId || '');
  config.channels.teams.serviceUrl = resolveEnvRef(config.channels.teams.serviceUrl || '');
  config.channels.miniApp.enabled = config.channels.miniApp.enabled === true;
  config.channels.miniApp.allowedOrigin = resolveEnvRef(
    config.channels.miniApp.allowedOrigin || ''
  );

  config.customerLimits = normalizeCustomerLimits(config.customerLimits);

  const cronConfig = config?.cron && typeof config.cron === 'object' ? config.cron : {};
  config.cron = {
    enabled: cronConfig.enabled === true,
    enableOvernightIntel: cronConfig.enableOvernightIntel === true,
    timezone: String(cronConfig.timezone || 'America/Denver'),
    jobs: normalizeJobs(cronConfig.jobs)
  };

  for (const key of Object.keys(config.phoenixLocal || {})) {
    config.phoenixLocal[key] = expandHome(config.phoenixLocal[key]);
  }

  return {
    config,
    configPath
  };
}

/**
 * Config Hot-Reload Support
 * Watch config file and reload on change (debounced)
 */
import { watch } from 'fs';
import { EventEmitter } from 'events';

class ConfigWatcher extends EventEmitter {
  constructor(configPath, reloadFn) {
    super();
    this.configPath = configPath;
    this.reloadFn = reloadFn;
    this.watchers = [];
    this.debounceTimer = null;
    this.debounceMs = 500;
  }

  start() {
    if (this.watchers.length > 0 || !existsSync(this.configPath)) {
      return;
    }

    try {
      // The folder, not the file: many editors save by moving a new file over the old one,
      // and a watch on the old file never hears of that. A linked config is watched at both ends.
      this.watchers = [...new Set([this.configPath, realpathSync(this.configPath)])].map((path) => (
        watch(dirname(path), (_eventType, name) => {
          if (!name || name === basename(path)) this.scheduleReload();
        })
      ));
      for (const watcher of this.watchers) watcher.on('error', (error) => this.emit('error', error));
    } catch (error) {
      this.emit('error', error);
    }
  }

  scheduleReload() {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }

    this.debounceTimer = setTimeout(() => {
      this.performReload();
    }, this.debounceMs);
  }

  async performReload() {
    try {
      const result = await this.reloadFn();
      this.emit('reload', result);
    } catch (error) {
      this.emit('error', error);
    }
  }

  stop() {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
  }
}

export function createConfigWatcher(configPath, reloadFn) {
  return new ConfigWatcher(configPath, reloadFn);
}

export default {
  loadConfig,
  resolveGatewayToken,
  resolveRuntimeToken,
  expandHome,
  createConfigWatcher
};
