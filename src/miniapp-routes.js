/**
 * Phoenix Echo Gateway - Mini App Routes
 *
 * REST API endpoints for the Telegram Mini App (phoenix-electric-miniapp).
 */

import { createHash } from 'crypto';
import { getDefaultLogger } from './logger.js';
import { envelope } from './contracts/rest-contracts.js';
import { DANGER_WORDS, NOT_ANSWERED, PAST_LIMIT, POSSIBLE_DANGER } from './alert-rules.js';
import { askAssistant } from './customer-answer.js';
import { LIMIT_NOTICE } from './customer-limits.js';
import { DANGER_LINE, dangerLevelOfAll, IF_NOW, SAFETY_FIRST, warningFor } from './emergency.js';
import { DuplicateMismatchError, IntakeLedger } from './intake-ledger.js';
import { completeRequest } from './miniapp-notify.js';
import { OFFICE_PHONE } from './office.js';
import { MAINTENANCE_SERVICE_KEYS, validateMiniAppSubmission, runtimeCoverage, submissionKind } from './miniapp-validate.js';

const logger = getDefaultLogger();

function normalizedType(value) {
  return String(value || '').trim().toLowerCase().replaceAll('-', '_');
}

function generatorCoverage(value) {
  const coverage = runtimeCoverage(value);
  if (!coverage) throw new Error(`Unsupported generator coverage: ${String(value || '(missing)')}`);
  return coverage;
}

// 'soon' is what older copies of the app sent for "This Week".
function runtimeUrgency(value) {
  const urgency = String(value || 'flexible');
  return urgency === 'soon' ? 'this_week' : urgency;
}

// A shared location stands in for the address only when none was typed.
function serviceAddress(data) {
  const typed = String(data?.address || '').trim();
  if (typed) return typed;
  const { lat, lng } = data?.location || {};
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return `GPS ${lat}, ${lng}`;
}

export function normalizeMiniAppSubmission(data) {
  const type = normalizedType(data?.type);
  if (type === 'service_request') {
    return {
      type,
      path: '/v1/intake/service-request',
      body: {
        category: String(data?.category || ''),
        urgency: runtimeUrgency(data?.urgency),
        property_type: String(data?.property_type || data?.property || 'residential'),
        description: String(data?.description || data?.notes || '') || null,
        name: String(data?.name || ''),
        phone: String(data?.phone || ''),
        address: serviceAddress(data)
      }
    };
  }

  if (type === 'generator_lead' || type === 'size' || type === 'sizing') {
    return {
      type,
      path: type === 'generator_lead' ? '/v1/intake/generator-lead' : '/v1/intake/size',
      body: {
        sqft: Number(data?.sqft || 0),
        load_watts: Number(data?.load_watts ?? data?.totalLoadWatts ?? 0),
        coverage: generatorCoverage(data?.coverage),
        name: String(data?.name || ''),
        phone: String(data?.phone || '')
      }
    };
  }

  if (type === 'maintenance_request' || type === 'maintenance_booking' || type === 'maintenance') {
    return {
      type: 'maintenance_request',
      path: '/v1/intake/maintenance',
      body: {
        service_key: String(
          data?.service_key
          || data?.serviceKey
          || MAINTENANCE_SERVICE_KEYS[data?.serviceCode]
          || ''
        ),
        name: String(data?.name || ''),
        phone: String(data?.phone || ''),
        model: String(data?.model || data?.generatorModel || '') || null,
        address: String(data?.address || '') || null
      }
    };
  }

  if (type === 'quote_request') {
    throw new Error('quote_request submissions are not supported by runtime intake');
  }
  throw new Error(`Unsupported Mini App submission type: ${type || '(missing)'}`);
}

export function configuredMiniAppOrigin(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Mini App allowed origin must be an absolute HTTP(S) URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Mini App allowed origin must use HTTP(S)');
  }
  return parsed.origin;
}

function applySubmissionCors(req, res, allowedOrigin) {
  const requestOrigin = String(req.get('Origin') || '').trim();
  if (!requestOrigin) {
    return true;
  }
  const requestHost = String(req.get('Host') || '').trim();
  const sameOrigin = !allowedOrigin && requestHost
    ? configuredMiniAppOrigin(`${req.protocol}://${requestHost}`)
    : '';
  const effectiveOrigin = allowedOrigin || sameOrigin;
  if (!effectiveOrigin || requestOrigin !== effectiveOrigin) {
    res.status(403).json(envelope({
      success: false,
      error: 'Mini App origin is not allowed',
      requestId: req.requestId
    }));
    return false;
  }
  res.setHeader('Access-Control-Allow-Origin', effectiveOrigin);
  res.setHeader('Vary', 'Origin');
  return true;
}

export class MiniAppForwardError extends Error {
  /** `refused` is true only when the runtime certainly does not have the request. */
  constructor(message, status = 502, code = 'UPSTREAM_FAILURE', refused = false) {
    super(message);
    this.status = status;
    this.code = code;
    this.refused = refused;
  }
}

const RECEIPT_IDS = ['receipt_id', 'request_id', 'id', 'approval_id'];
const ACCEPTED_STATUSES = new Set([
  'accepted', 'received', 'queued', 'created', 'stored', 'pending', 'pending_approval', 'ok'
]);

/** True for the runtime's placeholder, sample and partial answers. */
export function isPlaceholder(result) {
  const readiness = result?._readiness;
  return Boolean(result?._scaffold || result?._mock || result?._gaps)
    || (readiness !== undefined && readiness !== 'live');
}

/**
 * True only when the runtime really took the request: a live answer, no word of
 * failure, and a receipt someone can look up. Anything else is treated as not taken.
 */
export function isLiveAcceptance(result) {
  if (!result || typeof result !== 'object' || isPlaceholder(result)) return false;
  if (result.error || result.success === false || result.ok === false) return false;
  const receipt = publicRuntimeReceipt(result);
  if (receipt.status !== undefined && !ACCEPTED_STATUSES.has(String(receipt.status).toLowerCase())) return false;
  return RECEIPT_IDS.some((key) => String(receipt[key] ?? '').trim() && typeof receipt[key] !== 'boolean');
}

const NEVER_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);
// 408 and 409 can follow a request the runtime did take.
const isRefusal = (status) => status >= 400 && status < 500 && status !== 408 && status !== 409;

export function publicRuntimeReceipt(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return {};

  const receipt = {};
  const allowedFields = ['id', 'request_id', 'receipt_id', 'approval_id', 'status'];
  const sources = [result, result.receipt];
  for (const source of sources) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
    for (const key of allowedFields) {
      const value = source[key];
      if (
        receipt[key] === undefined
        && (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
      ) {
        receipt[key] = value;
      }
    }
  }
  return receipt;
}

export async function forwardMiniAppSubmission(data, context = {}) {
  const {
    runtime,
    initData = '',
    requestId = '',
    idempotencyKey = '',
    signal,
    fetchImpl = fetch
  } = context;

  let normalized;
  try {
    normalized = normalizeMiniAppSubmission(data);
  } catch (error) {
    throw new MiniAppForwardError(error.message, 400, 'INVALID_SUBMISSION');
  }

  const baseUrl = String(runtime?.baseUrl || '').trim().replace(/\/+$/, '');
  if (!baseUrl) {
    throw new MiniAppForwardError('Backend not configured', 503, 'MISCONFIGURED', true);
  }

  const timeoutMs = Math.floor(Number(runtime?.timeoutMs ?? 10000));
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120000) {
    throw new MiniAppForwardError('Backend timeout is misconfigured', 503, 'MISCONFIGURED', true);
  }

  const controller = new AbortController();
  let abortSource = '';
  const abortFromCaller = () => {
    if (controller.signal.aborted) return;
    abortSource = 'caller';
    controller.abort();
  };
  if (signal?.aborted) {
    abortFromCaller();
  } else {
    signal?.addEventListener('abort', abortFromCaller, { once: true });
  }
  const timeoutId = setTimeout(() => {
    if (controller.signal.aborted) return;
    abortSource = 'timeout';
    controller.abort();
  }, timeoutMs);

  const headers = { 'Content-Type': 'application/json' };
  const normalizedInitData = String(initData || '').trim();
  const token = String(runtime?.token || '').trim();
  if (normalizedInitData) headers['X-Telegram-Init-Data'] = normalizedInitData;
  if (requestId) headers['X-Request-Id'] = String(requestId);
  if (token) headers['X-Phoenix-Token'] = token;
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

  try {
    const upstream = await fetchImpl(`${baseUrl}${normalized.path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(normalized.body),
      signal: controller.signal,
      redirect: 'manual'
    });
    if (!upstream.ok) {
      try {
        await upstream.body?.cancel();
      } catch (cancelError) {
        logger.warn('MiniApp submit: failed to cancel rejected runtime body', {
          error: cancelError.message,
          requestId
        });
      }
      logger.error('MiniApp submit: runtime rejected', {
        status: upstream.status,
        requestId
      });
      if (upstream.status === 401 || upstream.status === 403) {
        // The bot has already checked the customer's sign-in, so this is a setup fault.
        logger.error('MiniApp submit: the runtime refused the sign-in the bot accepted. '
          + 'Set the same PHOENIX_TELEGRAM_BOT_TOKEN on the runtime', { requestId });
        throw new MiniAppForwardError('Backend refused the gateway', 502, 'RUNTIME_SIGN_IN', true);
      }
      const status = upstream.status >= 400 && upstream.status < 500
        ? upstream.status
        : 502;
      throw new MiniAppForwardError(
        status === 502 ? 'Backend rejected submission' : 'Submission rejected',
        status,
        'UPSTREAM_FAILURE',
        isRefusal(upstream.status)
      );
    }

    let result;
    try {
      result = await upstream.json();
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      throw new MiniAppForwardError('Backend returned an invalid response');
    }
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new MiniAppForwardError('Backend returned an invalid response');
    }
    return { normalized, result };
  } catch (error) {
    if (error?.name === 'AbortError') {
      if (abortSource === 'caller') {
        throw new MiniAppForwardError('Client disconnected', 499, 'CLIENT_ABORTED');
      }
      throw new MiniAppForwardError('Backend timeout', 502, 'UPSTREAM_TIMEOUT');
    }
    if (error instanceof MiniAppForwardError) throw error;
    logger.error('MiniApp submit: runtime unreachable', {
      error: error?.message || String(error),
      name: error?.name || 'Error',
      requestId
    });
    throw new MiniAppForwardError(
      'Backend unreachable', 502, 'UPSTREAM_FAILURE', NEVER_CONNECTED.has(error?.cause?.code)
    );
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener('abort', abortFromCaller);
  }
}

/** Apply the one-allowed-origin rule and answer preflights. */
export function createMiniAppCors(currentMiniApp) {
  return (req, res, next) => {
    let allowed;
    try {
      allowed = applySubmissionCors(req, res, configuredMiniAppOrigin(currentMiniApp()?.allowedOrigin));
    } catch (error) {
      logger.error('MiniApp CORS configuration invalid', {
        error: error.message,
        requestId: req.requestId
      });
      return res.status(503).json(envelope({
        success: false,
        error: 'Mini App origin configuration is invalid',
        requestId: req.requestId
      }));
    }
    if (!allowed) return undefined;
    if (req.method !== 'OPTIONS') return next();
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, X-Telegram-Init-Data, X-Request-Id'
    );
    return res.status(204).end();
  };
}

const SUBMISSION_ID = /^[\w-]{8,64}$/;
const MAX_QUESTION_LENGTH = 1000;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const CHAT_DOWN = `Chat is unavailable right now. Please call us at ${OFFICE_PHONE}.\n\n${DANGER_LINE}`;
export const TOO_FAST_NOTICE = `That was a lot of questions at once. Please wait a minute, or call us at ${OFFICE_PHONE}.\n\n${DANGER_LINE}`;

/**
 * How many questions one signed-in person may send in a minute. Counted for each person, not
 * each internet address, so people behind one address do not block each other.
 */
function createMinuteLimit(most, now = Date.now) {
  const recent = new Map();
  return (person) => {
    const times = (recent.get(person) || []).filter((at) => now() - at < MINUTE_MS);
    const over = times.length >= most();
    if (!over) times.push(now());
    recent.delete(person);
    recent.set(person, times);
    if (recent.size > 5000) recent.delete(recent.keys().next().value);
    return over;
  };
}

export function registerMiniAppRoutes(app, deps = {}) {
  const {
    handleMessage,
    pluginManager,
    persistence,
    runtime,
    miniApp = {},
    passToStaff = null,
    limits = null,
    openMessages = null,
    isStaff = () => false,
    fetchImpl = fetch
  } = deps;
  const ledger = deps.ledger || new IntakeLedger();
  const refuse = (req, res, status, error, data = null) => res.status(status).json(envelope({
    success: false,
    data,
    error,
    requestId: req.requestId
  }));
  const currentRuntime = () => (typeof runtime === 'function' ? runtime() : runtime);
  const tooFast = createMinuteLimit(() => (typeof deps.chatPerMinute === 'function' ? deps.chatPerMinute() : deps.chatPerMinute) || 30, deps.now);

  const cors = createMiniAppCors(typeof miniApp === 'function' ? miniApp : () => miniApp);
  app.options('/api/miniapp/submit', cors);
  app.options('/api/miniapp/chat', cors);

  app.post('/api/miniapp/submit', cors, async (req, res) => {
    const data = req.body;
    const { requestId } = req;
    logger.info('MiniApp submission received', { type: data?.type, requestId });

    // Fields first, so every problem is named at once. An unknown type has no fields to name.
    const fields = submissionKind(data) ? validateMiniAppSubmission(data) : {};
    if (Object.keys(fields).length > 0) {
      return refuse(req, res, 400, 'Some details need fixing', { fields });
    }
    let normalized;
    try {
      normalized = normalizeMiniAppSubmission(data);
    } catch (error) {
      return refuse(req, res, 400, error.message);
    }
    const submissionId = data.submissionId;
    if (submissionId !== undefined && !SUBMISSION_ID.test(String(submissionId))) {
      return refuse(req, res, 400, 'Request ID is not valid');
    }

    if (req.aborted || res.destroyed) return undefined;

    // From here the request is finished even if the customer leaves: it is saved and
    // staff are told, and a retry with the same ID gets the answer.
    // Without an ID, the same person sending the same details again within a day is a retry.
    const request = completeRequest(data);
    const key = ledger.key(req.telegramUser?.id || 'gateway', submissionId || `same details ${JSON.stringify([normalized, request])}`);
    // The signed-in account. A caller with the staff token sends for many people, so each of those counts for itself.
    const person = req.telegramUser?.id ? `telegram ${req.telegramUser.id}` : `gateway ${key}`;
    const initData = req.get('X-Telegram-Init-Data') || '';
    const offer = async () => {
      try {
        const { result } = await forwardMiniAppSubmission(data, {
          runtime: currentRuntime(), initData, requestId, idempotencyKey: key, fetchImpl
        });
        if (isLiveAcceptance(result)) return { runtime: 'accepted', receipt: publicRuntimeReceipt(result) };
        const placeholder = isPlaceholder(result);
        logger.warn('MiniApp submit: the runtime answered but did not take the request', { placeholder, requestId });
        return { runtime: placeholder ? 'refused' : 'uncertain' };
      } catch (error) {
        logger.error('MiniApp submit: not taken by the runtime', { error: error.message, requestId });
        return { runtime: error.refused ? 'refused' : 'uncertain' };
      }
    };

    let outcome;
    try {
      outcome = await ledger.take({ key, content: [normalized, request], request, source: 'mini app', person }, offer);
    } catch (error) {
      if (req.aborted || res.destroyed) return undefined;
      if (error instanceof DuplicateMismatchError) return refuse(req, res, 409, error.message);
      logger.error('MiniApp submit failed', { error: error.message, requestId });
      return refuse(req, res, 500, `Please call us at ${OFFICE_PHONE}`, { received: false, saved: false, alerted: false });
    }
    if (req.aborted || res.destroyed) return undefined;

    const { accepted, saved, alerted, reference, receipt, duplicate } = outcome;
    const repeat = duplicate ? { duplicate: true } : {};
    if (accepted) {
      return res.json(envelope({ data: { received: true, type: normalized.type, receipt, ...repeat }, requestId }));
    }
    const answer = { received: false, saved, alerted, type: normalized.type, reference, ...repeat };
    if (saved && alerted) return res.json(envelope({ data: answer, requestId }));
    return refuse(req, res, 503, `Please call us at ${OFFICE_PHONE}`, answer);
  });

  app.post('/api/miniapp/chat', cors, async (req, res) => {
    const { requestId } = req;
    if (!handleMessage) return refuse(req, res, 503, CHAT_DOWN);
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!message) return refuse(req, res, 400, 'Message required');
    // After sign-in, so a long message is read in full: danger may be anywhere in it.
    const danger = dangerLevelOfAll(message);
    const tooLong = message.length > MAX_QUESTION_LENGTH;
    if (tooLong && danger === 'none') {
      return refuse(req, res, 400, `Message is too long (${MAX_QUESTION_LENGTH} characters at most)\n\n${DANGER_LINE}`);
    }
    // The Telegram user is part of the name, so guessing a session ID never
    // opens someone else's conversation.
    const conversation = String(req.body.sessionId || 'default').slice(0, 64);
    const person = String(req.telegramUser?.id || 'gateway');
    const session = `miniapp-${person}-${conversation}`;
    // Every tap on Try Again is a new request. The same words from one person within the hour are one message.
    const sameWords = () => createHash('sha256').update(`${Math.floor((deps.now || Date.now)() / HOUR_MS)}\n${message}`).digest('hex').slice(0, 32);
    const forStaff = {
      channel: 'Mini app chat', chatId: person, person: `telegram ${person}`, origin: requestId, text: message,
      name: req.telegramUser?.name, username: req.telegramUser?.username
    };
    const alertStaff = (what) => passToStaff?.({ ...forStaff, messageId: what === NOT_ANSWERED ? sameWords() : requestId, what });
    if (danger === 'certain') alertStaff(DANGER_WORDS);
    if (danger === 'possible') alertStaff(POSSIBLE_DANGER);
    const warning = warningFor(danger);
    const answer = (response) => res.json(envelope({ data: { response, danger }, requestId }));
    if (tooLong) return answer(`${warning}\n\nThat message was too long for me to answer. Please call us at ${OFFICE_PHONE}.`);
    // Too many in one minute, from this person. Never silence:
    // the 911 line, and staff get what was turned away.
    if (req.tooManyRequests || tooFast(person)) {
      if (danger !== 'none') return answer(danger === 'certain' ? SAFETY_FIRST : `${IF_NOW}\n\n${TOO_FAST_NOTICE}`);
      alertStaff(PAST_LIMIT);
      res.setHeader('Retry-After', '60');
      return refuse(req, res, 429, TOO_FAST_NOTICE);
    }
    if (limits) {
      // The same person as in Telegram, so the two share one limit.
      const { allow } = await limits.check({ channel: 'telegram', person, text: message, quiet: true });
      if (!allow && danger === 'none') alertStaff(PAST_LIMIT);
      if (!allow) return answer(danger === 'certain' ? SAFETY_FIRST : `${warning ? `${warning}\n\n` : ''}${LIMIT_NOTICE}`);
    }
    // On the disk until it is answered, so a stop or a crash does not lose it.
    const track = isStaff(person) ? null : openMessages?.begin({ ...forStaff, messageId: sameWords() });
    try {
      await track?.saved;
      const response = await askAssistant(handleMessage, {
        session,
        text: message,
        context: { requestId, channel: 'miniapp', audience: 'customer' },
        danger,
        alertStaff,
        isStaff: isStaff(person)
      });
      if (!response) throw new Error('Assistant returned no answer');
      answer(warning ? `${warning}\n\n${response}` : response);
      await track?.finish();
      return undefined;
    } catch (error) {
      logger.error('MiniApp chat error', { error: error.message, requestId });
      if (danger === 'certain') answer(SAFETY_FIRST);
      else if (danger === 'possible') answer(`${IF_NOW}\n\nSorry, we could not answer just now. Please call us at ${OFFICE_PHONE}.`);
      else refuse(req, res, 502, CHAT_DOWN);
      await track?.failed(error);
      return undefined;
    } finally {
      track?.close();
    }
  });

  app.get('/api/miniapp/products', (req, res) => {
    res.json({ success: true, data: { products: [] }, requestId: req.requestId, timestamp: new Date().toISOString() });
  });

  app.get('/api/miniapp/nec', (req, res) => {
    res.json({ success: true, data: { codes: [] }, requestId: req.requestId, timestamp: new Date().toISOString() });
  });

  app.post('/api/miniapp/quotes', async (req, res) => {
    res.json({ success: true, data: { quoteId: null }, requestId: req.requestId, timestamp: new Date().toISOString() });
  });

  app.get('/api/miniapp/job-status', (req, res) => {
    const jobId = req.query.jobId;
    res.json({ success: true, data: { jobId, status: null }, requestId: req.requestId, timestamp: new Date().toISOString() });
  });

  app.get('/api/miniapp/health', (req, res) => {
    res.json({
      success: true,
      data: { status: 'ok', handleMessage: !!handleMessage, pluginManager: !!pluginManager, persistence: !!persistence },
      requestId: req.requestId, timestamp: new Date().toISOString()
    });
  });

  logger.info('MiniApp routes registered (7 endpoints)');
}
