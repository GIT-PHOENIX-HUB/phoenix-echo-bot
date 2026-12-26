import { IntakeLedger } from './intake-ledger.js';
import { detailsNotInRuntime } from './miniapp-notify.js';
import { normalizeMiniAppSubmission } from './miniapp-routes.js';
import { validateMiniAppSubmission } from './miniapp-validate.js';

/**
 * Save a request that arrived as a Telegram message, from an app opened by a
 * keyboard button. Such an app has no signed data, which runtime intake requires,
 * so this is saved for staff to follow up and never claimed to be more.
 *
 * Returns { fields } when the details need fixing, and nothing is saved.
 */
export async function persistTelegramMiniAppFallback(
  persistence,
  message,
  ledger = new IntakeLedger()
) {
  if (!persistence || typeof persistence.append !== 'function') {
    throw new Error('Mini App fallback persistence is unavailable');
  }

  let raw;
  try {
    raw = JSON.parse(String(message?.data || ''));
  } catch {
    throw new Error('Mini App fallback data is not valid JSON');
  }

  const normalized = normalizeMiniAppSubmission(raw);
  const chatId = String(message?.chatId || '').trim();
  if (!chatId) {
    throw new Error('Mini App fallback is missing its Telegram chat ID');
  }

  const fields = validateMiniAppSubmission(raw);
  if (Object.keys(fields).length > 0) return { fields, type: normalized.type };

  const customerId = String(message?.userId || chatId);
  // Telegram can deliver one message twice, so its ID stands in when the app sent none.
  const submissionId = String(raw.submissionId || `telegram-${message?.messageId || Date.now()}`);
  const details = detailsNotInRuntime(raw);
  const { result, duplicate } = await ledger.once({
    // Its own name: "saved here" must never pass for "accepted by the runtime".
    key: ledger.key(`keyboard:${customerId}`, submissionId),
    content: [normalized, details],
    details
  }, () => save(persistence, { normalized, chatId, message }));
  return { ...result, duplicate };
}

async function save(persistence, { normalized, chatId, message }) {
  const receivedAt = new Date().toISOString();
  const sessionId = `miniapp-fallback-${chatId}`;
  await persistence.append(sessionId, {
    role: 'user',
    type: 'miniapp_fallback',
    content: JSON.stringify({
      submissionType: normalized.type,
      intakePath: normalized.path,
      body: normalized.body,
      telegramUserId: String(message?.userId || '') || null
    }),
    ts: receivedAt
  });

  return {
    sessionId,
    type: normalized.type,
    receivedAt
  };
}
