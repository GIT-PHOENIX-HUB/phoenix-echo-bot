/**
 * Phoenix Echo Gateway v1.0.0
 *
 * Hardening update:
 * - OAuth-first auth
 * - deterministic workspace/session storage
 * - session recovery API (list/load/create)
 * - crash-safe checkpoints per session
 * - real session switching support over WebSocket
 * - the staff side (API, pages, WS) stays closed until a gateway token is set
 * - correlation IDs in logs and responses
 */

import express from 'express';
import rateLimit from 'express-rate-limit';
import { WebSocketServer } from 'ws';
import { createServer } from 'http';
import { randomUUID } from 'crypto';
import { existsSync } from 'fs';
import { readdir, stat } from 'fs/promises';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { SessionManager, withoutPhone } from './session.js';
import { AgentRunner } from './agent.js';
import { loadSystemPrompt } from './prompt.js';
import { tools, executeToolCall, configureToolRuntime } from './tools.js';
import { resolveAnthropicAuth } from './auth.js';
import { loadConfig, createConfigWatcher } from './config.js';
import { configureDefaultLogger, getDefaultLogger, hideInLogs } from './logger.js';
import { MessageRouter } from './message-router.js';
import { TeamsAdapter } from './adapters/teams-adapter.js';
import { TelegramAdapter } from './adapters/telegram-adapter.js';
import { createWhatsAppChannel } from './channels/whatsapp.js';
import { CronScheduler, createOvernightIntelJobs } from './cron.js';
import { takeTelegramMiniAppFallback } from './miniapp-fallback.js';
import { IntakeLedger } from './intake-ledger.js';
import { IntakeStore } from './intake-store.js';
import { OpenMessages } from './open-messages.js';
import { StaffAlerts } from './staff-alerts.js';
import { CustomerLimits } from './customer-limits.js';
import { createMediaHandler, createStaffDesk, createStaffSender } from './customer-messages.js';
import { DANGER_LINE, dangerLevel } from './emergency.js';
import { OFFICE_PHONE } from './office.js';
import { createMiniAppCors, registerMiniAppRoutes } from './miniapp-routes.js';
import { createApiAuthMiddleware, createStaffPageMiddleware, enabledMiniAppLaunchUrl, validateTelegramInitData } from './http-auth.js';
import { createGatewayGate, hasTokenInAddress, tokenFromHeaders } from './gateway-token.js';
import { lockPrivateFiles } from './private-files.js';
import { createTeamsMessageHandler, createTelegramMessageHandler, createWhatsAppMessageHandler, isOperatorChat } from './channel-handlers.js';
import { CUSTOMER_PROMPT, recentCustomerHistory } from './customer-prompt.js';
import { envelope } from './contracts/rest-contracts.js';
import { loadRunbookOverview } from './runbooks.js';
import { getBrainBlueprint, updateBrainChecklistStep } from './brain-blueprint.js';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(SCRIPT_DIR, '..');

// Load configuration
let config, configPath, configWatcher;
try {
  const configResult = await loadConfig({ projectRoot: PROJECT_ROOT });
  config = configResult.config;
  configPath = configResult.configPath;
} catch (error) {
  console.error('[FATAL] Failed to load configuration:', error.message);
  process.exit(1);
}

// Logger defaults should follow resolved config when env overrides are not present.
if (!process.env.PHOENIX_LOG_LEVEL && config?.logging?.level) {
  process.env.PHOENIX_LOG_LEVEL = String(config.logging.level);
}
if (!process.env.PHOENIX_LOG_FILE && config?.logging?.file) {
  process.env.PHOENIX_LOG_FILE = String(config.logging.file);
}

configureDefaultLogger({
  level: process.env.PHOENIX_LOG_LEVEL || config?.logging?.level || 'info',
  file: process.env.PHOENIX_LOG_FILE || config?.logging?.file || '/tmp/phoenix-echo/phoenix-echo.log',
  component: 'gateway'
});

// Initialize logger
const logger = getDefaultLogger();
const getGatewayToken = () => String(config?.gateway?.auth?.token || '').trim();
hideInLogs(() => [getGatewayToken()]);
const gatewayGate = createGatewayGate(getGatewayToken);

/** At the start and after each reload of the config file. */
function reportGatewayToken() {
  const problem = gatewayGate.problem();
  if (problem) {
    logger.critical(`STAFF ROUTES ARE CLOSED: PHOENIX_GATEWAY_TOKEN ${problem}. Customers are still served. `
      + 'How to make a token: runbooks/ROTATE-GATEWAY-TOKEN.md');
  }
}
logger.info('Phoenix Echo Gateway starting', { 
  version: '1.0.0',
  workspace: config.workspace,
  configPath 
});
reportGatewayToken();

const PORT = config.gateway.port;
const BIND = String(config.gateway.bind || '127.0.0.1').trim();
const activeSessionIds = new Set(['main']);
let isShuttingDown = false;

// Start config watcher for hot-reload
configWatcher = createConfigWatcher(configPath, async () => {
  logger.info('Config file changed, reloading...', { configPath });
  const reloaded = await loadConfig({ projectRoot: PROJECT_ROOT });
  config = reloaded.config;
  return config;
});

configWatcher.on('reload', (newConfig) => {
  logger.info('Configuration reloaded successfully', { 
    port: newConfig.gateway.port,
    bind: newConfig.gateway.bind,
    logLevel: newConfig.logging.level 
  });
  reportGatewayToken();
  if (newConfig.gateway.port !== PORT) {
    logger.warn('gateway_port_change_detected_restart_required', {
      activePort: PORT,
      configuredPort: newConfig.gateway.port
    });
  }
  if (newConfig.gateway.bind !== BIND) {
    logger.warn('gateway_bind_change_detected_restart_required', {
      activeBind: BIND,
      configuredBind: newConfig.gateway.bind
    });
  }
});

configWatcher.on('error', (error) => {
  logger.error('Config watcher error', { message: error.message });
});

configWatcher.start();

// Legacy logEvent function for compatibility (wraps logger)
function logEvent(level, event, meta = {}) {
  const message = event;
  const context = meta;
  
  switch (level) {
    case 'debug':
      logger.debug(message, context);
      break;
    case 'info':
      logger.info(message, context);
      break;
    case 'warn':
      logger.warn(message, context);
      break;
    case 'error':
      logger.error(message, context);
      break;
    case 'critical':
      logger.critical(message, context);
      break;
    default:
      logger.info(message, context);
  }
}

/** The log says that it happened, never the address itself. */
function noteTokenInAddress(req, details = {}) {
  if (hasTokenInAddress(req)) logEvent('warn', 'token_in_address_refused', { ...details, use: 'the X-Phoenix-Token header' });
}

function normalizeSessionId(value) {
  const raw = String(value || 'main').trim();
  const safe = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
  return safe || 'main';
}

const WORKSPACE = config.workspace;
const DAILY_MEMORY_FILE_PATTERN = /^\d{4}-\d{2}-\d{2}.*\.md$/i;

let authConfig;
try {
  authConfig = await resolveAnthropicAuth();
} catch (error) {
  logEvent('error', 'auth_configuration_failed', { message: error.message });
  process.exit(1);
}

// Initialize components
const sessionManager = new SessionManager(WORKSPACE);
const app = express();
app.set('trust proxy', 'loopback');
const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

configureToolRuntime({
  workspace: WORKSPACE,
  maxExecTimeoutSec: Number(process.env.PHOENIX_MAX_EXEC_TIMEOUT_SEC ?? 0),
  execAllowPattern: String(process.env.PHOENIX_EXEC_ALLOW || '')
});

// Initialize message router and adapters
const messageRouter = new MessageRouter();
const miniAppConfig = config.channels?.miniApp || { enabled: false, allowedOrigin: '' };

const staffChatId = () => String(config.channels?.miniApp?.notifyChatId || '');

function staffAlertProblem() {
  if (!staffChatId()) return 'PHOENIX_MINIAPP_NOTIFY_CHAT_ID is not set';
  if (!/^(-?\d{1,20}|@\w{4,})$/.test(staffChatId())) return 'PHOENIX_MINIAPP_NOTIFY_CHAT_ID is not a Telegram chat ID';
  if (!messageRouter.adapters.get('telegram')?.isReady()) return 'Telegram is switched off or did not start';
  return null;
}

const staffAlerts = new StaffAlerts({
  problem: staffAlertProblem,
  perMinute: () => config.channels?.miniApp?.staffAlertsPerMinute,
  send: createStaffSender({
    staffChatId,
    sendMessage: (chat, text) => messageRouter.sendMessage('telegram', chat, text),
    forwardMessage: (...where) => messageRouter.adapters.get('telegram').forwardMessage(...where)
  })
});
// One record for every way a customer request can arrive.
const intakeLedger = new IntakeLedger({ store: new IntakeStore(WORKSPACE), alerts: staffAlerts });
const passToStaff = createStaffDesk({ ledger: intakeLedger, staffChatId });
// Customer messages that have no answer yet. What a stop or a crash cuts short goes to staff at the next start.
const openMessages = new OpenMessages({ workspace: WORKSPACE, ledger: intakeLedger, handOver: passToStaff });
const customerLimits = new CustomerLimits({
  workspace: WORKSPACE,
  settings: () => config.customerLimits,
  isStaff: ({ channel, ids }) => ids.some((id) => id && (
    String(id) === staffChatId() || isOperatorChat(id, config.channels?.[channel]?.operatorChatIds)
  ))
});
// Read each time: someone taken off the operator list in the config file loses access at once.
const channelSettings = (name) => () => config.channels?.[name] || {};
const isTelegramStaff = (id) => String(id) === staffChatId() || isOperatorChat(id, channelSettings('telegram')().operatorChatIds);
const mediaHandlerFor = (name) => createMediaHandler({
  passToStaff,
  staffChatId,
  isOperator: (chatId) => isOperatorChat(chatId, channelSettings(name)().operatorChatIds)
});

/** Say loudly at startup when customers can write in but no person would hear of it. */
async function checkStaffAlerts() {
  const customersCanWrite = miniAppConfig.enabled || telegramConfig.enabled || whatsappConfig.enabled;
  if (!customersCanWrite) return;
  let problem = staffAlertProblem();
  if (!problem) {
    try {
      await messageRouter.adapters.get('telegram').checkChat(staffChatId());
    } catch (error) {
      problem = `the bot cannot open the staff chat (${error.message})`;
    }
  }
  if (!problem) {
    logger.info('Staff alerts are on');
    return;
  }
  logger.critical('STAFF ALERTS ARE NOT WORKING. Customer requests will be saved but no person is told, '
    + 'and customers are asked to call instead', { problem });
}

// Initialize WhatsApp adapter if configured.
const whatsappConfig = config.channels?.whatsapp || { enabled: false };
if (whatsappConfig.enabled) {
  try {
    const whatsappChannel = createWhatsAppChannel(
      whatsappConfig,
      createWhatsAppMessageHandler(handleMessage, channelSettings('whatsapp'), {
        passToStaff,
        limits: customerLimits,
        openMessages,
        mediaHandler: mediaHandlerFor('whatsapp')
      })
    );
    messageRouter.registerAdapter('whatsapp', whatsappChannel);
    logger.info('WhatsApp channel initialized and registered');
  } catch (error) {
    logger.error('Failed to initialize WhatsApp channel', { error: error.message });
  }
}

// Initialize Teams adapter if configured
let teamsAdapter = null;
const teamsConfig = config.channels?.teams || { enabled: false };
if (teamsConfig.enabled && teamsConfig.appId) {
  try {
    teamsAdapter = new TeamsAdapter(teamsConfig, createTeamsMessageHandler(handleMessage, { passToStaff }), {
      tenantId: () => channelSettings('teams')().appTenantId
    });
    messageRouter.registerAdapter('teams', teamsAdapter);
    logger.info('Teams adapter initialized and registered');
  } catch (error) {
    logger.error('Failed to initialize Teams adapter', { error: error.message });
  }
}

// Initialize Telegram adapter if configured (with voice support)
const telegramConfig = config.channels?.telegram || { enabled: false };
if (telegramConfig.enabled && telegramConfig.botToken) {
  try {
    const telegramAdapter = new TelegramAdapter({
      ...telegramConfig,
      miniAppUrl: enabledMiniAppLaunchUrl(
        miniAppConfig.enabled,
        telegramConfig.miniAppUrl
      ),
      whisperApiKey: process.env.OPENAI_API_KEY || telegramConfig.whisperApiKey,
      whisperModel: telegramConfig.whisperModel || 'whisper-1'
    }, createTelegramMessageHandler(handleMessage, channelSettings('telegram'), { passToStaff, limits: customerLimits, staffChatId }), {
      isStaff: isTelegramStaff,
      openMessages,
      mediaHandler: mediaHandlerFor('telegram'),
      // Without a key nothing is transcribed or paid for, so nothing is counted.
      claimVoice: process.env.OPENAI_API_KEY || telegramConfig.whisperApiKey
        ? async ({ chatId, userId }) => (await customerLimits.check({
            channel: 'telegram', person: userId || chatId, ids: [chatId, userId], quiet: true
          })).allow
        : null,
      webAppDataHandler: miniAppConfig.enabled
        ? (message) => takeTelegramMiniAppFallback(intakeLedger, message)
        : null
    });
    messageRouter.registerAdapter('telegram', telegramAdapter);
    logger.info('Telegram adapter initialized with voice support');
  } catch (error) {
    logger.error('Failed to initialize Telegram adapter', { error: error.message });
  }
}

void checkStaffAlerts();
void intakeLedger.load();
void openMessages.load();
void customerLimits.load();
{
  const { exemptIds, ...limits } = config.customerLimits;
  logger.info('Customer message limits', { ...limits, exempt: exemptIds.length });
}

// Initialize cron scheduler standalone
const cronScheduler = new CronScheduler({
  timezone: config.cron?.timezone || 'America/Denver'
});

cronScheduler.registerHandler('systemEvent', async (job, payload) => {
  logger.info('Executing systemEvent job', { jobId: job.id, payload });
});

cronScheduler.registerHandler('agentTurn', async (job, payload) => {
  logger.info('Executing agentTurn job', { jobId: job.id, sessionId: payload.sessionId });
  return await handleMessage(payload.sessionId, payload.message, {
    audience: 'operator', source: 'cron', jobId: job.id, jobName: job.name
  });
});

const cronJobs = Array.isArray(config.cron?.jobs) ? config.cron.jobs : [];
if (config.cron?.enabled && cronJobs.length > 0) {
  for (const job of cronJobs) {
    try {
      cronScheduler.scheduleJob({
        id: job.id,
        name: job.name || job.id,
        schedule: job.schedule,
        type: String(job.type || 'agentTurn').trim(),
        payload: {
          ...(job.payload || {}),
          sessionId: job.payload?.sessionId || job.sessionId || 'main',
          message: job.payload?.message || job.message || ''
        },
        enabled: job.enabled !== false,
        timezone: config.cron?.timezone || 'America/Denver'
      });
    } catch (error) {
      logger.error('Failed to schedule cron job', { jobId: job?.id, error: error.message });
    }
  }
}

if (config.cron?.enableOvernightIntel === true) {
  createOvernightIntelJobs(cronScheduler, async (sessionId, message) => {
    return await handleMessage(sessionId, message, { audience: 'operator', source: 'cron' });
  });
}

logger.info('Message router and cron scheduler initialized', {
  adapters: Array.from(messageRouter.adapters.keys()),
  cronJobs: cronScheduler.listJobs().length
});

// Middleware
app.use((req, res, next) => {
  req.requestId = randomUUID();
  res.setHeader('x-request-id', req.requestId);
  next();
});
app.use(express.json({ limit: '1mb' }));
app.use((error, req, res, next) => {
  if (error?.type !== 'entity.parse.failed' && error?.type !== 'entity.too.large') return next(error); // answered at the end
  return res.status(error.status).json(envelope({
    success: false,
    error: error.status === 413 ? 'Request body is too large' : 'Request body is not valid JSON',
    requestId: req.requestId
  }));
});

// Rate limiting (protects AI spend + reduces abuse). WebSocket message-rate should be handled separately.
// A danger message in the app chat always gets through. Past the customer limits it costs no AI call.
// Only for a request with a real, fresh Telegram signature: someone who is not signed in gets no way
// round the limit by sending danger words, and their message is never read here.
// Nobody may make this slow either: only the first part of the message is read, and once.
const DANGER_CHECK_MAX = 4000;
const isAppChat = (req) => req.method === 'POST' && /^\/api\/miniapp\/chat\/?$/i.test(req.originalUrl.split('?')[0]);
function dangerInAppChat(req) {
  if (req.appChatDanger === undefined) {
    const message = req.body?.message;
    req.appChatDanger = isAppChat(req) && typeof message === 'string'
      && validateTelegramInitData(req.get('X-Telegram-Init-Data'), telegramConfig.botToken)
      && dangerLevel(message.slice(0, DANGER_CHECK_MAX)) !== 'none';
  }
  return req.appChatDanger;
}
// An answer a customer may see always carries the 911 line.
const tooManyFrom = (req, error) => (/^\/api\/miniapp\//i.test(req.originalUrl)
  ? { success: false, error: `${error}, or call us at ${OFFICE_PHONE}.\n\n${DANGER_LINE}` }
  : { error });
// Everyone behind one internet address shares this limit, signed in or not. So a signed-in app chat message
// past it still goes on, marked: miniapp-routes.js does not ask the AI, and passes it to staff the way it does
// past the limit for each person. Without a real, fresh signature it ends here, and nothing is read or kept.
const generalApiLimiter = rateLimit({
  windowMs: 60 * 1000,
  skip: dangerInAppChat,
  handler: (req, res, next, options) => {
    if (miniAppConfig.enabled && isAppChat(req)
      && validateTelegramInitData(req.get('X-Telegram-Init-Data'), telegramConfig.botToken)) {
      req.addressIsBusy = true;
      return next();
    }
    return res.status(options.statusCode).json(options.message(req));
  },
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: (req) => tooManyFrom(req, 'Too many requests, please try again later')
});

// For the operator chat. The app chat has its own limit for each signed-in person, in miniapp-routes.js:
// customers who share an internet address must not block each other, and staff see what was turned away.
const chatLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many chat messages, please try again later' }
});

// Before the limiters and sign-in, so the app can read a 401 or 429 from another origin.
const miniAppCors = createMiniAppCors(() => config.channels?.miniApp || miniAppConfig);
if (miniAppConfig.enabled) {
  app.use(['/api/miniapp/submit', '/api/miniapp/chat'], miniAppCors);
}
app.use('/api', generalApiLimiter);
app.use('/api/chat', chatLimiter);
const teamsRouteHandler = teamsAdapter ? teamsAdapter.createRouteHandler() : null;

const logReject = (req, event) => {
  logEvent('warn', event, {
    requestId: req.requestId,
    path: req.path,
    method: req.method,
    remote: req.socket?.remoteAddress || null
  });
  noteTokenInAddress(req, { requestId: req.requestId });
};
app.use('/api', createApiAuthMiddleware({
  teamsRouteEnabled: Boolean(teamsRouteHandler),
  miniAppEnabled: miniAppConfig.enabled,
  botToken: telegramConfig.botToken,
  hasValidGatewayToken: (req) => gatewayGate.accepts(tokenFromHeaders(req)),
  onReject: logReject
}));

// The reason staff alerts do not work is in /api/channels/status. Here only the counts.
function staffAlertCounts() {
  const { configured, undelivered } = staffAlerts.status();
  return { configured, undelivered };
}

// Health check. A stranger hears only that the bot is up; the details are for staff.
app.get('/health', async (req, res) => {
  if (!gatewayGate.accepts(tokenFromHeaders(req))) return res.json({ status: 'ok' });
  try {
    const sessions = await sessionManager.list();
    res.json({
      status: 'ok',
      version: '1.0.0',
      name: 'Phoenix Echo Gateway',
      uptime: process.uptime(),
      workspace: WORKSPACE,
      sessionsDir: sessionManager.sessionsDir,
      sessionCount: sessions.length,
      authMode: authConfig.authMode,
      authSource: authConfig.authSource,
      gatewayAuthRequired: true,
      staffAlerts: staffAlertCounts(),
      requestId: req.requestId
    });
  } catch (error) {
    logEvent('error', 'health_check_error', { requestId: req.requestId, message: error.message });
    res.status(500).json({ 
      status: 'error', 
      error: error.message, 
      requestId: req.requestId 
    });
  }
});

// Everything that is not /health or /api is for staff, new pages too.
app.use(createStaffPageMiddleware({ accepts: gatewayGate.accepts, onReject: logReject }));
app.use(express.static(join(PROJECT_ROOT, 'public')));

// Dashboard route
app.get('/dashboard', (req, res) => {
  res.sendFile(join(PROJECT_ROOT, 'public', 'dashboard.html'));
});

// Teams Bot Framework endpoint
if (teamsRouteHandler) {
  app.post('/api/messages', teamsRouteHandler);
  logger.info('Teams /api/messages endpoint registered');
}

// Register Mini App routes only while the owned channel flag is enabled.
if (miniAppConfig.enabled) {
  registerMiniAppRoutes(app, {
    handleMessage,
    pluginManager: null,
    persistence: sessionManager,
    ledger: intakeLedger,
    runtime: () => config.runtime,
    passToStaff,
    limits: customerLimits,
    openMessages,
    isStaff: isTelegramStaff,
    chatPerMinute: () => config.channels?.miniApp?.chatPerMinute,
    miniApp: () => config.channels?.miniApp || miniAppConfig
  });
  logger.info('Mini App routes enabled', {
    allowedOrigin: miniAppConfig.allowedOrigin || 'same-origin-only'
  });
} else {
  logger.info('Mini App routes disabled by configuration');
}

// Cron jobs API
app.get('/api/cron/jobs', async (req, res) => {
  try {
    const jobs = cronScheduler.listJobs();
    res.json({ jobs, requestId: req.requestId });
  } catch (error) {
    logger.error('Failed to list cron jobs', { error: error.message });
    res.status(500).json({ error: error.message, requestId: req.requestId });
  }
});

// Channel status API
app.get('/api/channels/status', (req, res) => {
  try {
    const routerStatus = { channels: messageRouter.getStatus() };
    const jobs = cronScheduler.listJobs();
    res.json({ ...routerStatus, staffAlerts: staffAlerts.status(), customerLimits: customerLimits.status(), cronJobs: jobs, requestId: req.requestId });
  } catch (error) {
    logger.error('Failed to load channel status', { error: error.message });
    res.status(500).json({ error: error.message, requestId: req.requestId });
  }
});

// Recovery details for operators
app.get('/api/recovery', async (req, res) => {
  try {
    const sessions = await sessionManager.listDetailed();
    res.json({
      workspace: WORKSPACE,
      sessionsDir: sessionManager.sessionsDir,
      authMode: authConfig.authMode,
      authSource: authConfig.authSource,
      sessions,
      requestId: req.requestId
    });
  } catch (error) {
    logEvent('error', 'recovery_details_error', { requestId: req.requestId, message: error.message });
    res.status(500).json({ error: error.message, requestId: req.requestId });
  }
});

async function listMarkdownFiles(targetDir) {
  try {
    const entries = await readdir(targetDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

async function getMemoryHealthSummary() {
  const memoryRootFile = join(WORKSPACE, 'MEMORY.md');
  const memoryDir = join(WORKSPACE, 'memory');

  const [workspaceMarkdown, memoryMarkdown] = await Promise.all([
    listMarkdownFiles(WORKSPACE),
    listMarkdownFiles(memoryDir)
  ]);

  const dailyFiles = memoryMarkdown.filter((file) => DAILY_MEMORY_FILE_PATTERN.test(file));
  const memoryPathCandidates = [memoryRootFile, ...dailyFiles.map((file) => join(memoryDir, file))];
  let memorySize = 0;
  let lastModified = null;

  for (const path of memoryPathCandidates) {
    try {
      const details = await stat(path);
      if (path === memoryRootFile) {
        memorySize = details.size;
      }
      if (!lastModified || details.mtime > new Date(lastModified)) {
        lastModified = details.mtime.toISOString();
      }
    } catch {
      // Best effort. Missing files should not fail health endpoint.
    }
  }

  return {
    memorySize,
    dailyFiles: dailyFiles.length,
    workspaceFiles: workspaceMarkdown.length + memoryMarkdown.length,
    lastModified
  };
}

async function getRecentActivity(limit = 10) {
  const maxItems = Number.isFinite(limit) ? Math.max(1, Math.min(50, Math.floor(limit))) : 10;
  const items = [];

  try {
    const sessions = await sessionManager.listDetailed();
    for (const session of sessions) {
      if (!session?.updatedAt) continue;
      items.push({
        timestamp: session.updatedAt,
        type: 'session',
        text: `Session ${session.sessionId} updated (${session.messageCount || 0} messages)`
      });
    }
  } catch {
    // Ignore session read failures for activity feed.
  }

  try {
    const memory = await getMemoryHealthSummary();
    if (memory.lastModified) {
      items.push({
        timestamp: memory.lastModified,
        type: 'memory',
        text: `Workspace memory sync refreshed (${memory.dailyFiles} daily files)`
      });
    }
  } catch {
    // Ignore memory read failures for activity feed.
  }

  try {
    const runbooks = await loadRunbookOverview(WORKSPACE);
    if (runbooks.capturedAt) {
      items.push({
        timestamp: runbooks.capturedAt,
        type: 'runbook',
        text: `${runbooks.operationalCount} operational runbooks loaded from ${runbooks.source}`
      });
    }
  } catch {
    // Ignore runbook parsing failures for activity feed.
  }

  items.sort((left, right) => {
    const leftTs = new Date(left.timestamp).getTime();
    const rightTs = new Date(right.timestamp).getTime();
    return rightTs - leftTs;
  });

  return items.slice(0, maxItems);
}

async function getDashboardOverview(limit = 10) {
  const [sessions, runbooks, memory, activities, brain] = await Promise.all([
    sessionManager.listDetailed().catch(() => []),
    loadRunbookOverview(WORKSPACE).catch(() => null),
    getMemoryHealthSummary().catch(() => null),
    getRecentActivity(limit).catch(() => []),
    getBrainBlueprint(WORKSPACE).catch(() => null)
  ]);

  const routerStatus = { channels: messageRouter.getStatus() };
  const channels = { ...routerStatus, staffAlerts: staffAlerts.status(), cronJobs: cronScheduler.listJobs() };
  const uptimeSec = process.uptime();
  const model = process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-5-20250929';

  return {
    gateway: {
      name: 'Phoenix Echo Gateway',
      version: '1.0.0',
      uptime: uptimeSec,
      model,
      bind: BIND,
      port: PORT,
      authRequired: true,
      workspace: WORKSPACE
    },
    sessions: {
      total: sessions.length,
      items: sessions.slice(0, 20)
    },
    runbooks: runbooks || {
      source: 'unavailable',
      operationalCount: 0,
      tutorialCount: 0,
      runbooks: []
    },
    memory: memory || {
      memorySize: 0,
      dailyFiles: 0,
      workspaceFiles: 0,
      lastModified: null
    },
    brain: brain || {
      version: 0,
      phases: [],
      sharepoint: {
        rootFolderCount: 0,
        customerTarget: 0,
        activeBuilderCount: 0,
        vendorCount: 0
      },
      teams: {
        channelCount: 0,
        channels: [],
        graphPermissions: []
      },
      onenote: {
        sectionCount: 0,
        sections: [],
        graphPermissions: []
      },
      cosmos: {
        accountName: '',
        databaseName: '',
        containerCount: 0,
        containers: [],
        estimatedMonthlyUsd: ''
      },
      morningReport: {
        runbook: {
          name: '',
          path: '',
          runtime: '',
          version: '',
          schedule: {
            frequency: '',
            localTime: '',
            timezone: ''
          },
          deliveryFunctions: []
        },
        keyQuestions: [],
        dataSources: [],
        sections: [],
        deliveryChannels: [],
        emailRecipients: []
      },
      alignment: {
        analysisDate: null,
        purpose: '',
        keyInsight: '',
        compatibilityPct: 0,
        summary: '',
        functionAppTopology: [],
        architectureDelta: {
          legacy: {
            compute: '',
            scheduleModel: '',
            runtime: '',
            estimatedMonthlyUsd: '',
            coldStartProfile: ''
          },
          revised: {
            compute: '',
            scheduleModel: '',
            runtime: '',
            estimatedMonthlyUsd: '',
            coldStartProfile: ''
          }
        },
        costs: {
          legacy: {
            totalMonthlyUsd: '',
            components: []
          },
          revised: {
            totalMonthlyUsd: '',
            components: []
          }
        },
        preservedCapabilities: [],
        partAlignment: [],
        updateBacklog: {
          high: [],
          medium: [],
          low: []
        },
        scheduleMapping: [],
        scheduleCronMapping: [],
        agentToFunctionApp: [],
        preservedCosmosContainers: [],
        keyVaultSecretMatrix: [],
        goldenRulesMatrix: [],
        preservedContainerCount: 0,
        migrationPhases: []
      },
      orchestrator: {
        layers: {
          input: [],
          routing: [],
          output: []
        },
        agents: [],
        agentCount: 0,
        tools: {
          declaredMcpRegistryTotal: 0,
          declaredToolCapacityByAgent: 0,
          catalogedToolFamilies: {},
          notes: []
        },
        controlRules: [],
        approvalPolicy: {
          defaultWriteApprovalRequired: true,
          exemptTools: []
        },
        failureRule: {
          maxConsecutiveFailures: 3,
          escalationChannel: '',
          escalationType: ''
        },
        automationVariables: [],
        keyVaultSecrets: [],
        morningReportFlow: []
      },
      rootFolders: [],
      activeBuilders: [],
      vendors: [],
      emailRouting: [],
      graphEndpoints: [],
      accessMatrix: [],
      steps: [],
      summary: {
        totalSteps: 0,
        completedSteps: 0,
        inProgressSteps: 0,
        blockedSteps: 0,
        pendingSteps: 0,
        completionPct: 0
      },
      phaseSummary: {}
    },
    channels,
    activity: activities
  };
}

app.get('/api/runbooks', async (req, res) => {
  try {
    const overview = await loadRunbookOverview(WORKSPACE);
    res.json({ ...overview, requestId: req.requestId });
  } catch (error) {
    logger.error('Failed to load runbook overview', { error: error.message });
    res.status(500).json({ error: error.message, requestId: req.requestId });
  }
});

app.get('/api/memory/health', async (req, res) => {
  try {
    const health = await getMemoryHealthSummary();
    res.json({ ...health, requestId: req.requestId });
  } catch (error) {
    logger.error('Failed to load memory health', { error: error.message });
    res.status(500).json({ error: error.message, requestId: req.requestId });
  }
});

app.get('/api/activity/recent', async (req, res) => {
  try {
    const limit = Number(req.query.limit || 10);
    const activities = await getRecentActivity(limit);
    res.json({ activities, requestId: req.requestId });
  } catch (error) {
    logger.error('Failed to load recent activity', { error: error.message });
    res.status(500).json({ error: error.message, requestId: req.requestId });
  }
});

app.get('/api/brain/blueprint', async (req, res) => {
  try {
    const brain = await getBrainBlueprint(WORKSPACE);
    res.json({ ...brain, requestId: req.requestId });
  } catch (error) {
    logger.error('Failed to load brain blueprint', { error: error.message });
    res.status(500).json({ error: error.message, requestId: req.requestId });
  }
});

app.post('/api/brain/checklist', async (req, res) => {
  try {
    const stepId = String(req.body?.stepId || '').trim();
    const status = String(req.body?.status || '').trim();
    const note = typeof req.body?.note === 'string' ? req.body.note : '';
    if (!stepId || !status) {
      return res.status(400).json({
        error: 'stepId and status are required',
        requestId: req.requestId
      });
    }

    const brain = await updateBrainChecklistStep(WORKSPACE, { stepId, status, note });
    res.json({ ...brain, requestId: req.requestId });
  } catch (error) {
    logger.error('Failed to update brain checklist step', { error: error.message });
    res.status(400).json({ error: error.message, requestId: req.requestId });
  }
});

app.get('/api/dashboard/overview', async (req, res) => {
  try {
    const limit = Number(req.query.limit || 12);
    const overview = await getDashboardOverview(limit);
    res.json({ ...overview, requestId: req.requestId });
  } catch (error) {
    logger.error('Failed to load dashboard overview', { error: error.message });
    res.status(500).json({ error: error.message, requestId: req.requestId });
  }
});

// Session list
app.get('/api/sessions', async (req, res) => {
  try {
    const sessions = await sessionManager.listDetailed();
    res.json({ sessions, requestId: req.requestId });
  } catch (error) {
    logEvent('error', 'session_list_error', { requestId: req.requestId, message: error.message });
    res.status(500).json({ error: error.message, requestId: req.requestId });
  }
});

// Get one session history
app.get('/api/sessions/:sessionId', async (req, res) => {
  try {
    const sessionId = normalizeSessionId(req.params.sessionId);
    const messages = await sessionManager.load(sessionId);
    const checkpoint = await sessionManager.loadCheckpoint(sessionId);
    res.json({ sessionId, messages, checkpoint, requestId: req.requestId });
  } catch (error) {
    logEvent('error', 'session_load_error', { requestId: req.requestId, message: error.message });
    res.status(500).json({ error: error.message, requestId: req.requestId });
  }
});

// Create session
app.post('/api/sessions', async (req, res) => {
  try {
    const requested = req.body?.sessionId;
    const generated =
      `session_${new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', '')}`;
    const sessionId = normalizeSessionId(requested || generated);
    const path = sessionManager.getSessionPath(sessionId);
    const existed = existsSync(path);
    if (!existed) {
      await sessionManager.save(sessionId, []);
    }
    await sessionManager.snapshot(sessionId);
    res.status(existed ? 200 : 201).json({ sessionId, existed, requestId: req.requestId });
  } catch (error) {
    logEvent('error', 'session_create_error', { requestId: req.requestId, message: error.message });
    res.status(500).json({ error: error.message, requestId: req.requestId });
  }
});

// Rename session
app.post('/api/sessions/rename', async (req, res) => {
  try {
    const fromSessionId = normalizeSessionId(req.body?.fromSessionId);
    const toSessionId = normalizeSessionId(req.body?.toSessionId);

    if (!fromSessionId || !toSessionId) {
      return res.status(400).json({ error: 'fromSessionId and toSessionId are required', requestId: req.requestId });
    }
    if (fromSessionId === toSessionId) {
      return res.status(400).json({ error: 'Source and target session names are identical', requestId: req.requestId });
    }

    const result = await sessionManager.renameSession(fromSessionId, toSessionId);
    await sessionManager.snapshot(result.toSessionId);
    res.json({ ...result, requestId: req.requestId });
  } catch (error) {
    logEvent('error', 'session_rename_error', { requestId: req.requestId, message: error.message });
    res.status(400).json({ error: error.message, requestId: req.requestId });
  }
});

// Compact session (summarize old messages to reduce context)
app.post('/api/sessions/:sessionId/compact', async (req, res) => {
  try {
    const sessionId = normalizeSessionId(req.params.sessionId);
    const strategy = req.body?.strategy || 'keep-recent';
    const keepCount = Number(req.body?.keepCount) || 50;

    const result = await sessionManager.compact(sessionId, {
      strategy,
      keepCount,
      requestId: req.requestId
    });

    await sessionManager.snapshot(sessionId);
    
    res.json({
      sessionId,
      strategy,
      ...result,
      requestId: req.requestId
    });
  } catch (error) {
    logEvent('error', 'session_compact_error', { 
      requestId: req.requestId, 
      sessionId: req.params.sessionId,
      message: error.message 
    });
    res.status(500).json({ error: error.message, requestId: req.requestId });
  }
});

// REST API for sending messages
app.post('/api/chat', async (req, res) => {
  try {
    const { message, sessionId = 'main' } = req.body || {};
    if (!message || !String(message).trim()) {
      return res.status(400).json({ error: 'Message required', requestId: req.requestId });
    }

    const safeSessionId = normalizeSessionId(sessionId);
    const response = await handleMessage(safeSessionId, String(message), {
      requestId: req.requestId,
      channel: 'http',
      audience: 'operator'
    });
    res.json({ response, sessionId: safeSessionId, requestId: req.requestId });
  } catch (error) {
    logEvent('error', 'chat_error', { requestId: req.requestId, message: error.message });
    res.status(500).json({ error: error.message, requestId: req.requestId });
  }
});

// Last. An error is answered in plain words, without internals.
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error.status >= 400 && error.status < 500 ? error.status : 500;
  logEvent(status === 500 ? 'error' : 'warn', 'request_failed', { requestId: req.requestId, status, message: error.message });
  return res.status(status).json(envelope({ success: false, error: 'The request could not be handled', requestId: req.requestId }));
});

async function sendSessionState(ws, sessionId) {
  const safeSessionId = normalizeSessionId(sessionId);
  const messages = await sessionManager.load(sessionId);
  const checkpoint = await sessionManager.loadCheckpoint(sessionId);
  activeSessionIds.add(safeSessionId);
  ws.send(
    JSON.stringify({
      type: 'session',
      sessionId: safeSessionId,
      messageCount: messages.length,
      checkpoint
    })
  );
}

async function snapshotTrackedSessions() {
  const tracked = Array.from(activeSessionIds);
  const targets = tracked.length > 0 ? tracked : await sessionManager.list();
  await Promise.all(
    targets.map(async (sessionId) => {
      try {
        await sessionManager.snapshot(sessionId);
      } catch (error) {
        logEvent('warn', 'shutdown_snapshot_failed', {
          sessionId,
          message: error.message
        });
      }
    })
  );
  return targets.length;
}

async function closeWebSocketClients(timeoutMs = 3000) {
  const clients = Array.from(wss.clients);
  if (clients.length === 0) {
    return;
  }

  await Promise.race([
    new Promise((resolveClose) => {
      let remaining = clients.length;
      const done = () => {
        remaining -= 1;
        if (remaining <= 0) {
          resolveClose();
        }
      };
      for (const client of clients) {
        try {
          client.once('close', done);
          client.close(1001, 'Server shutting down');
        } catch {
          done();
        }
      }
    }),
    new Promise((resolveClose) => setTimeout(resolveClose, timeoutMs))
  ]);
}

// How long a stop waits for answers under way, and then for the replies that say there is none. Together
// under the 10 seconds many hosts give a program before they kill it.
const STOP_WAIT_MS = 5000;
const STOP_REPLY_MS = 2000;
const giveUp = new Set(); // one for each customer answer under way

/** Let answers under way finish. Then customers get the 911 line instead, and staff the message. */
async function finishAnswers() {
  messageRouter.adapters.get('telegram')?.stopReceiving?.();
  if (await openMessages.idle(STOP_WAIT_MS)) return;
  for (const stop of giveUp) stop(new Error('The bot is stopping'));
  const done = await openMessages.idle(STOP_REPLY_MS);
  logEvent('warn', 'shutdown_answers_cut_short', { allReplied: done });
}

async function gracefulShutdown(signal, cause = null) {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  logEvent('warn', 'shutdown_start', {
    signal,
    reason: cause ? cause.message : null
  });

  const forcedExit = setTimeout(() => {
    logEvent('error', 'shutdown_forced_exit', { signal });
    process.exit(cause ? 1 : 0);
  }, 6000 + STOP_WAIT_MS + STOP_REPLY_MS);
  forcedExit.unref();

  try {
    await finishAnswers();
    logEvent('info', 'shutdown_answers_finished');
  } catch (error) {
    logEvent('error', 'shutdown_answers_failed', { message: error.message });
  }

  try {
    const snapCount = await snapshotTrackedSessions();
    logEvent('info', 'shutdown_snapshots_complete', { count: snapCount });
  } catch (error) {
    logEvent('error', 'shutdown_snapshot_phase_failed', { message: error.message });
  }

  try {
    await closeWebSocketClients();
    logEvent('info', 'shutdown_ws_clients_closed');
  } catch (error) {
    logEvent('error', 'shutdown_ws_close_failed', { message: error.message });
  }

  try {
    await Promise.race([
      new Promise((resolveClose) => server.close(resolveClose)),
      new Promise((resolveClose) => setTimeout(resolveClose, 3000))
    ]);
    logEvent('info', 'shutdown_http_closed');
  } catch (error) {
    logEvent('error', 'shutdown_http_close_failed', { message: error.message });
  }

  // Stop config watcher
  if (configWatcher) {
    configWatcher.stop();
    logEvent('info', 'shutdown_config_watcher_stopped');
  }

  // Shutdown message router and cron scheduler
  try {
    await messageRouter.cleanup();
    logEvent('info', 'shutdown_message_router_stopped');
  } catch (error) {
    logEvent('error', 'shutdown_message_router_failed', { message: error.message });
  }
  try {
    cronScheduler.shutdown();
    logEvent('info', 'shutdown_cron_stopped');
  } catch (error) {
    logEvent('error', 'shutdown_cron_failed', { message: error.message });
  }

  clearTimeout(forcedExit);
  process.exit(cause ? 1 : 0);
}

process.on('uncaughtException', (error) => {
  void gracefulShutdown('uncaughtException', error);
});

process.on('unhandledRejection', (reason) => {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  void gracefulShutdown('unhandledRejection', error);
});

process.on('SIGTERM', () => {
  void gracefulShutdown('SIGTERM');
});

process.on('SIGINT', () => {
  void gracefulShutdown('SIGINT');
});

// WebSocket handler
wss.on('connection', (ws, req) => {
  const socketId = randomUUID();
  const remote = req.socket?.remoteAddress || null;
  // Checked again for every message: a token taken away in the config file closes open sockets too.
  let signedInWith = tokenFromHeaders(req);
  const isSignedIn = () => gatewayGate.accepts(signedInWith);
  noteTokenInAddress(req, { socketId });

  logEvent('info', 'ws_connected', { socketId, remote, authenticated: isSignedIn() });
  // An error on one socket is only that socket's.
  ws.on('error', (error) => logEvent('warn', 'ws_error', { socketId, message: error.message }));
  let sessionId = 'main';
  activeSessionIds.add(sessionId);

  ws.on('message', async (data) => {
    const requestId = randomUUID();
    try {
      let msg = null;
      // What was sent is never repeated, in an answer or in the log.
      try { msg = JSON.parse(data.toString()); } catch { /* answered below */ }

      if (!isSignedIn()) {
        if (msg?.type === 'auth') signedInWith = String(msg.token || '').trim();
        if (isSignedIn()) {
          ws.send(JSON.stringify({ type: 'auth', status: 'ok' }));
          return;
        }
        logEvent('warn', 'ws_auth_reject', { socketId, remote });
        ws.send(JSON.stringify({
          type: 'error',
          message: `Unauthorized: ${msg?.type === 'auth' ? 'invalid gateway token' : 'authentication required'}`
        }));
        ws.close(1008, 'Unauthorized');
        return;
      }
      if (msg?.type === 'auth') return;
      if (!msg || typeof msg !== 'object') {
        ws.send(JSON.stringify({ type: 'error', message: 'Message is not valid JSON' }));
        return;
      }

      if (msg.type === 'session') {
        sessionId = normalizeSessionId(msg.sessionId || 'main');
        activeSessionIds.add(sessionId);
        await sendSessionState(ws, sessionId);
        return;
      }

      if (msg.type === 'new_session') {
        const generated =
          `session_${new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', '')}`;
        sessionId = normalizeSessionId(msg.sessionId || generated);
        activeSessionIds.add(sessionId);
        if (!existsSync(sessionManager.getSessionPath(sessionId))) {
          await sessionManager.save(sessionId, []);
        }
        await sessionManager.snapshot(sessionId);
        await sendSessionState(ws, sessionId);
        return;
      }

      if (msg.type === 'history') {
        const requested = normalizeSessionId(msg.sessionId || sessionId);
        activeSessionIds.add(requested);
        const messages = await sessionManager.load(requested);
        ws.send(
          JSON.stringify({
            type: 'history',
            sessionId: requested,
            messages
          })
        );
        return;
      }

      if (msg.type === 'list_sessions') {
        const sessions = await sessionManager.listDetailed();
        ws.send(JSON.stringify({ type: 'sessions', sessions }));
        return;
      }

      if (msg.type === 'rename_session') {
        const fromSessionId = normalizeSessionId(msg.fromSessionId || sessionId);
        const toSessionId = normalizeSessionId(msg.toSessionId);

        if (!toSessionId) {
          ws.send(JSON.stringify({ type: 'error', message: 'toSessionId is required' }));
          return;
        }
        if (fromSessionId === toSessionId) {
          ws.send(JSON.stringify({ type: 'error', message: 'Source and target session names are identical' }));
          return;
        }

        const result = await sessionManager.renameSession(fromSessionId, toSessionId);
        await sessionManager.snapshot(result.toSessionId);
        activeSessionIds.add(result.toSessionId);
        if (sessionId === result.fromSessionId) {
          sessionId = result.toSessionId;
        }
        await sendSessionState(ws, sessionId);
        const sessions = await sessionManager.listDetailed();
        ws.send(JSON.stringify({ type: 'sessions', sessions, renamed: result }));
        return;
      }

      if (msg.type === 'message') {
        if (!msg.content || !String(msg.content).trim()) {
          ws.send(JSON.stringify({ type: 'error', message: 'Message required' }));
          return;
        }

        ws.send(JSON.stringify({ type: 'typing', status: true }));
        const response = await handleMessage(sessionId, String(msg.content), {
          requestId,
          channel: 'ws',
          audience: 'operator',
          socketId
        });
        ws.send(
          JSON.stringify({
            type: 'response',
            content: response,
            sessionId,
            requestId
          })
        );
      }
    } catch (error) {
      logEvent('error', 'ws_message_error', { socketId, requestId, message: error.message });
      ws.send(JSON.stringify({ type: 'error', message: error.message }));
    } finally {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'typing', status: false }));
      }
    }
  });

  ws.on('close', () => {
    logEvent('info', 'ws_disconnected', { socketId });
  });
});

function buildFriendlyErrorMessage(error) {
  const status = error?.status;
  if (status === 401) {
    return 'Authentication failed. OAuth token is missing/expired. Refresh login and restart Phoenix Echo.';
  }
  if (status === 429) {
    return 'Rate limited by model provider. Retry in a moment.';
  }
  return `Gateway error: ${error.message}`;
}

function isModelContent(content) {
  if (typeof content === 'string') {
    return content.trim().length > 0;
  }
  if (Array.isArray(content)) {
    return content.length > 0;
  }
  return false;
}

function normalizeModelContent(content) {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content;
  }
  return String(content ?? '');
}

/**
 * Handle incoming message - core agent loop
 */
async function handleMessage(sessionId, userMessage, context = {}) {
  if (context.audience === 'operator') return answerMessage(sessionId, userMessage, context);
  // An error, so the channel gives the 911 line and staff get the message.
  if (isShuttingDown) throw new Error('The bot is stopping');
  return new Promise((resolve, reject) => {
    giveUp.add(reject);
    answerMessage(sessionId, userMessage, context).then(resolve, reject).finally(() => giveUp.delete(reject));
  });
}

async function answerMessage(sessionId, userMessage, context) {
  if (isShuttingDown) {
    return 'Gateway is shutting down. Please retry in a moment.';
  }
  const safeSessionId = normalizeSessionId(sessionId);
  activeSessionIds.add(safeSessionId);
  const requestId = context.requestId || randomUUID();
  // Tools are only for someone a caller has checked and called an operator. Nobody said: a customer.
  const isCustomer = context.audience !== 'operator';
  logEvent('info', 'message_received', {
    requestId,
    sessionId: withoutPhone(safeSessionId),
    channel: context.channel || 'unknown',
    preview: isCustomer ? '(customer message)' : userMessage.substring(0, 100)
  });

  // Load prior conversation state and keep conversational turns (including tool turns).
  const prior = await sessionManager.load(safeSessionId);
  // A declined question stays on file but is not sent again: the model would keep declining.
  const declined = new Set(prior.filter((m) => m?.declined).map((m) => m.requestId));
  const history = prior
    .filter((m) => m && !(m.requestId && declined.has(m.requestId)) && (m.role === 'user' || m.role === 'assistant') && isModelContent(m.content))
    .map((m) => ({ role: m.role, content: normalizeModelContent(m.content) }));

  const userEntry = { role: 'user', content: userMessage, ts: new Date().toISOString(), requestId };
  history.push({ role: 'user', content: userMessage });
  await sessionManager.append(safeSessionId, userEntry);

  try {
    // Customers never get the private workspace prompt or tools that act on this host.
    const systemPrompt = isCustomer ? CUSTOMER_PROMPT : await loadSystemPrompt(WORKSPACE);
    const agent = new AgentRunner({
      clientOptions: authConfig.clientOptions,
      systemPrompt,
      forCustomer: isCustomer,
      tools: isCustomer ? [] : tools,
      executeToolCall: isCustomer ? null : executeToolCall,
      model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-5-20250929',
      maxRequestRetries: Number(process.env.PHOENIX_MODEL_RETRIES || 3),
      retryBaseDelayMs: Number(process.env.PHOENIX_MODEL_RETRY_BASE_MS || 500),
      logger: (level, event, meta) => logEvent(level, event, { requestId, sessionId: withoutPhone(safeSessionId), ...meta })
    });

    const result = await agent.run(isCustomer ? recentCustomerHistory(history) : history, { requestId });
    const response = typeof result === 'string' ? result : String(result?.text || '');
    // First, so danger the assistant raised reaches staff even if saving fails below.
    context.onOwnWords?.(result.said ?? response);
    const generatedTurns =
      typeof result === 'object' && Array.isArray(result?.generatedTurns) && result.generatedTurns.length > 0
        ? result.generatedTurns
        : [{ role: 'assistant', content: response }];

    for (const turn of generatedTurns) {
      const role = turn?.role === 'user' ? 'user' : 'assistant';
      const content = normalizeModelContent(turn?.content);
      if (!isModelContent(content)) {
        continue;
      }
      await sessionManager.append(safeSessionId, {
        role,
        content,
        ts: new Date().toISOString(),
        requestId,
        ...(result.stopReason === 'refusal' ? { declined: true } : {})
      });
    }
    await sessionManager.snapshot(safeSessionId);

    logEvent('info', 'message_completed', {
      requestId,
      sessionId: withoutPhone(safeSessionId),
      stopReason: result.stopReason,
      ...result.usage,
      preview: isCustomer ? '(customer reply)' : response.substring(0, 100)
    });
    return response;
  } catch (error) {
    const friendly = buildFriendlyErrorMessage(error);
    if (isCustomer) {
      // The operator wording names internals. Let the channel say it failed.
      logEvent('error', 'message_failed', { requestId, sessionId: withoutPhone(safeSessionId), message: friendly });
      throw new Error('Customer assistant is unavailable', { cause: error });
    }
    const assistantErrorEntry = {
      role: 'assistant',
      content: friendly,
      ts: new Date().toISOString(),
      error: true
    };

    await sessionManager.append(safeSessionId, assistantErrorEntry);
    await sessionManager.snapshot(safeSessionId);
    logEvent('error', 'message_failed', { requestId, sessionId: withoutPhone(safeSessionId), message: friendly });
    return friendly;
  }
}

await lockPrivateFiles({
  workspace: WORKSPACE,
  whatsappDir: config.channels?.whatsapp?.sessionDir,
  logFile: logger.logFile,
  logger
});

// Start server
server.listen(PORT, BIND, async () => {
  const sessions = await sessionManager.list();
  console.log(`
╔═══════════════════════════════════════════════════════════╗
║                   PHOENIX ECHO GATEWAY                    ║
║                        v1.0.0                             ║
╠═══════════════════════════════════════════════════════════╣
║  Status:    ONLINE                                        ║
║  Port:      ${PORT}                                          ║
║  Bind:      ${BIND}                                    ║
║  Workspace: ${WORKSPACE.substring(0, 40)}...
║  Sessions:  ${sessions.length}                                           ║
║  Auth:      ${authConfig.authMode} (${authConfig.authSource.substring(0, 28)}...) ║
║  Staff side: ${gatewayGate.problem() ? 'CLOSED - SET PHOENIX_GATEWAY_TOKEN' : 'open with the token'}
║  Staff alerts: ${staffAlertProblem() ? 'OFF - NO PERSON IS TOLD ABOUT CUSTOMER REQUESTS' : 'on'}
║  Model:     ${process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-5-20250929'}
╠═══════════════════════════════════════════════════════════╣
║  Endpoints:                                               ║
║    HTTP:  http://localhost:${PORT}/api/chat                  ║
║    WS:    ws://localhost:${PORT}/ws                          ║
║    Health: http://localhost:${PORT}/health                   ║
╚═══════════════════════════════════════════════════════════╝
  `);
});

export { app, handleMessage, sessionManager };
