import { createHmac, timingSafeEqual } from 'crypto';
import { envelope } from './contracts/rest-contracts.js';
import { hasTokenInAddress, tokenFromBrowserSignIn, tokenFromHeaders } from './gateway-token.js';

// The same words whether the token is wrong or none was ever set: only the log says which.
const NOT_SIGNED_IN = 'Unauthorized: invalid gateway token';
const TOKEN_IN_ADDRESS = '. A token in the web address is not read. Send it in the X-Phoenix-Token header';

// The only Mini App routes a customer can reach with a Telegram signature.
const CUSTOMER_ROUTES = new Set(['/miniapp/submit', '/miniapp/chat']);

// Express matches routes without caring about case or a trailing slash, so the
// sign-in rule has to read paths the same way.
function routeKey(path) {
  return String(path || '').toLowerCase().replace(/(.)\/+$/, '$1');
}

export function isCustomerRoute(path) {
  return CUSTOMER_ROUTES.has(routeKey(path));
}

export function hasIndependentAuthentication(
  method,
  path,
  {
    teamsRouteEnabled = false,
    miniAppEnabled = false,
    miniAppAuthenticated = false
  } = {}
) {
  const normalizedMethod = String(method || '').toUpperCase();
  const normalizedPath = routeKey(path);

  if (teamsRouteEnabled && normalizedMethod === 'POST' && normalizedPath === '/messages') {
    return true;
  }

  if (
    miniAppEnabled
    && CUSTOMER_ROUTES.has(normalizedPath)
  ) {
    if (normalizedMethod === 'OPTIONS') {
      return true;
    }
    if (normalizedMethod === 'POST' && miniAppAuthenticated) {
      return true;
    }
  }

  return false;
}

export function enabledMiniAppLaunchUrl(enabled, value) {
  return enabled ? String(value || '').trim() : '';
}

export function validateTelegramInitData(
  initData,
  botToken,
  { nowMs = Date.now(), maxAgeSeconds = 3600 } = {}
) {
  const raw = String(initData || '').trim();
  const token = String(botToken || '').trim();
  if (!raw || !token) return false;

  const params = new URLSearchParams(raw);
  const hash = String(params.get('hash') || '').toLowerCase();
  const authDate = Number(params.get('auth_date'));
  if (!/^[0-9a-f]{64}$/.test(hash) || !Number.isFinite(authDate)) {
    return false;
  }

  const nowSeconds = Math.floor(Number(nowMs) / 1000);
  const ageSeconds = nowSeconds - authDate;
  if (
    !Number.isFinite(nowSeconds)
    || ageSeconds < -30
    || ageSeconds > maxAgeSeconds
  ) {
    return false;
  }

  params.delete('hash');
  const dataCheckString = [...params.entries()]
    .sort(([left], [right]) => (
      left < right ? -1 : left > right ? 1 : 0
    ))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  const calculated = createHmac('sha256', secret).update(dataCheckString).digest();
  const provided = Buffer.from(hash, 'hex');
  return provided.length === calculated.length && timingSafeEqual(provided, calculated);
}

/** The signed-in Telegram user, or null. Call only on data that passed validation. */
export function telegramUserFrom(initData) {
  try {
    const user = JSON.parse(new URLSearchParams(initData).get('user') || '');
    if (!user?.id) return null;
    const word = (value) => (typeof value === 'string' ? value : '');
    return {
      id: String(user.id),
      name: [word(user.first_name), word(user.last_name)].filter(Boolean).join(' '),
      username: word(user.username)
    };
  } catch {
    return null;
  }
}

/**
 * Sign-in for every /api route: Teams signs its own webhook, customer routes need
 * a signed Telegram user and nothing else will do, the rest need the gateway token.
 * With no good token set, `hasValidGatewayToken` is never true and the rest stay closed.
 */
export function createApiAuthMiddleware({
  teamsRouteEnabled,
  miniAppEnabled,
  botToken,
  hasValidGatewayToken,
  onReject = () => {}
}) {
  return (req, res, next) => {
    const customerRoute = miniAppEnabled && isCustomerRoute(req.path);
    const initData = req.get('X-Telegram-Init-Data') || '';
    if (customerRoute && req.method === 'POST' && validateTelegramInitData(initData, botToken)) {
      req.telegramUser = telegramUserFrom(initData);
    }
    const miniAppAuthenticated = Boolean(req.telegramUser);

    if (hasIndependentAuthentication(req.method, req.path, {
      teamsRouteEnabled,
      miniAppEnabled,
      miniAppAuthenticated
    })) {
      req.accessChecked = true;
      return next();
    }
    if (!customerRoute && hasValidGatewayToken(req)) {
      req.accessChecked = true;
      return next();
    }

    onReject(req, customerRoute ? 'miniapp_init_data_reject' : 'gateway_auth_reject');
    return res.status(401).json(envelope({
      success: false,
      error: customerRoute
        ? 'Valid Telegram init data is required'
        : NOT_SIGNED_IN + (hasTokenInAddress(req) ? TOKEN_IN_ADDRESS : ''),
      requestId: req.requestId
    }));
  };
}

/**
 * Sign-in for everything outside /api, so the staff pages. A new page is closed until someone
 * decides otherwise. A browser cannot send our header when it opens a page, so it asks for the
 * token as a password, with any name.
 */
export function createStaffPageMiddleware({ accepts, onReject = () => {} }) {
  return (req, res, next) => {
    if (req.accessChecked || accepts(tokenFromHeaders(req)) || accepts(tokenFromBrowserSignIn(req))) return next();
    onReject(req, 'staff_page_reject');
    res.setHeader('WWW-Authenticate', 'Basic realm="Phoenix Electric staff", charset="UTF-8"');
    return res.status(401).type('text').send(NOT_SIGNED_IN);
  };
}
