/**
 * Phoenix Echo Gateway - the token that opens the staff side
 *
 * Without a good token the staff side stays closed: every staff route, page and the WebSocket.
 * There is no exception for a request that looks local, because a web server in front of the
 * bot makes every request look local.
 */

import { createHash, timingSafeEqual } from 'crypto';

export const MIN_TOKEN_LENGTH = 24;

// What the example files and runbooks show, or a command pasted instead of its result.
const PLACEHOLDER = /[<>]|^env:|\$[({]|openssl rand|PHOENIX_GATEWAY_TOKEN|your[-_ ]|change[-_ ]?me|replace[-_ ]?(me|this|with)|placeholder|example|secret[-_ ]token|token[-_ ]here/i;

/** Why this token cannot be used, in words that are safe to log, or null when it is good. */
export function gatewayTokenProblem(value) {
  const token = String(value ?? '').trim();
  if (!token) return 'is not set';
  if (PLACEHOLDER.test(token) || new Set(token).size < 5) return 'still holds a placeholder, not a real token';
  if (token.length < MIN_TOKEN_LENGTH) return `is shorter than ${MIN_TOKEN_LENGTH} characters`;
  return null;
}

/** Takes the same time whether the first character is wrong or the last, and hides the length too. */
export function sameToken(given, expected) {
  const digest = (value) => createHash('sha256').update(String(value ?? '')).digest();
  return timingSafeEqual(digest(given), digest(expected));
}

/** `getToken` is read each time, so a token changed in the config file counts at once. */
export function createGatewayGate(getToken) {
  const problem = () => gatewayTokenProblem(getToken());
  return {
    problem,
    accepts: (given) => {
      const same = sameToken(String(given ?? '').trim(), String(getToken() ?? '').trim());
      return same && problem() === null;
    }
  };
}

const authorization = (req, scheme) => {
  const [, name, value] = String(req.headers.authorization || '').trim().match(/^(\S+)\s+(.+)$/) || [];
  return name?.toLowerCase() === scheme ? value.trim() : '';
};

export function tokenFromHeaders(req) {
  return String(req.headers['x-phoenix-token'] || '').trim() || authorization(req, 'bearer');
}

/**
 * The token as the password of a browser sign-in box. For staff pages only: a browser sends it
 * again by itself, so it must never be enough to make the bot do something.
 */
export function tokenFromBrowserSignIn(req) {
  const decoded = Buffer.from(authorization(req, 'basic'), 'base64').toString('utf8');
  return decoded.slice(decoded.indexOf(':') + 1);
}

/** A web address ends up in logs and browser history, so a token there is never read, only noticed. */
export function hasTokenInAddress(req) {
  return /[?&]token=/i.test(String(req.originalUrl || req.url || ''));
}
