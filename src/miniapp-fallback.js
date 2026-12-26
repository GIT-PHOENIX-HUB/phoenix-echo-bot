import { completeRequest, requestDanger } from './miniapp-notify.js';
import { normalizeMiniAppSubmission } from './miniapp-routes.js';
import { submissionKind, validateMiniAppSubmission } from './miniapp-validate.js';

/**
 * Take a request that arrived as a Telegram message, from an app opened by a
 * keyboard button. Such an app has no signed data, which runtime intake requires,
 * so this one is saved and sent to staff only.
 *
 * `message.interrupted`: the bot stopped before the customer had a reply. Staff are told so.
 * Returns { fields } when the details need fixing, and nothing is saved.
 */
export async function takeTelegramMiniAppFallback(ledger, message) {
  let raw;
  try {
    raw = JSON.parse(String(message?.data || ''));
  } catch {
    throw new Error('Mini App fallback data is not valid JSON');
  }

  const chatId = String(message?.chatId || '').trim();
  if (!chatId) {
    throw new Error('Mini App fallback is missing its Telegram chat ID');
  }

  // 'certain', 'possible' or 'none'. The customer gets the 911 message for either of the first two.
  const danger = requestDanger(raw);
  const emergency = danger === 'certain';
  const fields = submissionKind(raw) ? validateMiniAppSubmission(raw) : {};
  if (Object.keys(fields).length > 0) return { fields, type: raw.type, emergency, danger };
  const normalized = normalizeMiniAppSubmission(raw);

  const customerId = String(message?.userId || chatId);
  // Telegram can deliver one message twice, so its ID stands in when the app sent none.
  const submissionId = String(raw.submissionId || `telegram-${message?.uid || message?.messageId || Date.now()}`);
  const request = completeRequest(raw);
  const outcome = await ledger.take({
    // Its own name: "passed to staff" must never pass for "accepted by the runtime".
    key: ledger.key(`keyboard:${customerId}`, submissionId),
    content: [normalized, request],
    request: message.interrupted ? { ...request, interrupted: true } : request,
    source: `telegram keyboard, chat ${chatId}`,
    person: `telegram ${customerId}`,
    receivedAt: message.receivedAt,
    origin: ledger.key(`message:Telegram:${chatId}`, message?.uid || submissionId)
  });
  return { ...outcome, type: normalized.type, emergency, danger };
}
