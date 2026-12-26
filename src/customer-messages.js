/**
 * Phoenix Echo Gateway - customer messages the assistant cannot read
 *
 * Photos, files, shared contacts and the like are saved, sent to staff, and always
 * answered. Nothing here claims more than what happened.
 */

import { PAST_LIMIT } from './alert-rules.js';
import { DANGER_LINE, dangerLevel, dangerLevelOfAll, warningFor } from './emergency.js';
import { getDefaultLogger } from './logger.js';
import { formatStaffNotes } from './miniapp-notify.js';
import { OFFICE_PHONE } from './office.js';

const logger = getDefaultLogger();
const HOUR_MS = 60 * 60 * 1000;
const TEXT_MAX = 2000;
// Nobody has listened to these yet, so they might be about danger.
const UNHEARD = new Set(['voice message', 'audio file']);
const clean = (value, max) => String(value ?? '').trim().slice(0, max);

/** What staff read. In a very long message, the part with the danger words. */
function textForStaff(value) {
  const text = String(value ?? '').trim();
  const level = text.length > TEXT_MAX ? dangerLevelOfAll(text) : 'none';
  if (level !== 'none') {
    for (let start = 0; start < text.length && start < 70_000; start += TEXT_MAX / 2) {
      const part = text.slice(start, start + TEXT_MAX);
      if (dangerLevel(part) === level) return part;
    }
  }
  return text.slice(0, TEXT_MAX);
}

/**
 * Returns `passToStaff(message)`, which resolves { ok, reference }. One chat can
 * raise `limit` full notes an hour, so a stranger cannot bury real requests. Past that,
 * every message is still saved in full, and staff get one line of it in a note that
 * gathers them. Certain danger and voice messages nobody has heard always go in full.
 */
export function createStaffDesk({ ledger, staffChatId = () => '', limit = 30, now = Date.now }) {
  const recent = new Map();

  function overLimit(chat) {
    const times = (recent.get(chat) || []).filter((at) => now() - at < HOUR_MS);
    const over = times.length >= limit;
    if (!over) times.push(now());
    const last = !over && times.length === limit;
    recent.delete(chat);
    recent.set(chat, times);
    if (recent.size > 5000) recent.delete(recent.keys().next().value);
    return { over, last };
  }

  return async function passToStaff(message) {
    const { channel, chatId, messageId } = message;
    if (String(chatId) === staffChatId()) return { ok: false };
    try {
      const alwaysInFull = dangerLevelOfAll(message.text) === 'certain' || UNHEARD.has(message.what);
      const { over, last } = alwaysInFull ? {} : overLimit(`${channel} ${chatId}`);
      if (over) logger.warn('Customer message saved, and only a line of it sent: too many from one chat', { channel });
      const request = {
        channel, chatId: String(chatId), messageId: String(messageId), what: message.what,
        name: clean(message.name, 100), phone: clean(message.phone, 30), username: clean(message.username, 60),
        text: textForStaff(message.text)
      };
      // Say so once, so staff know to look in the chat for the rest.
      if (last && message.what === PAST_LIMIT) request.lastCopied = true;
      if (over) request.summaryOnly = true;
      for (const key of ['contact', 'location', 'fileId']) if (message[key]) request[key] = message[key];
      const outcome = await ledger.take({
        key: ledger.key(`message:${channel}:${chatId}:${message.what}`, messageId), request, source: channel
      });
      return { ok: outcome.saved && outcome.alerted, reference: outcome.reference };
    } catch (error) {
      logger.error('Customer message could not be passed to staff', { channel, error: error.message });
      return { ok: false };
    }
  };
}

export function mediaReply({ ok, reference }, { what, text }) {
  const safety = warningFor(dangerLevelOfAll(text)) || DANGER_LINE;
  const result = ok
    ? `We saved your ${what} and alerted our staff. Reference: ${reference}. I cannot look at it myself, and nothing is booked yet. For a faster answer, call us at ${OFFICE_PHONE}.`
    : `We could not get your ${what} to our staff yet. Please call us at ${OFFICE_PHONE}.`;
  return `${safety}\n\n${result}`;
}

/**
 * One reply per album, not one per picture, unless a later picture fails.
 */
export function createMediaHandler({ passToStaff, isOperator, staffChatId = () => '' }) {
  const albums = new Map();
  return async (message) => {
    if (isOperator(message.chatId)) return `I could not read that ${message.what}. Please type it instead.`;
    if (String(message.chatId) === staffChatId()) return null; // staff talking among themselves
    const outcome = await passToStaff(message);
    if (message.albumId) {
      const album = `${message.chatId} ${message.albumId}`;
      const already = albums.get(album);
      albums.set(album, outcome.ok);
      if (albums.size > 500) albums.delete(albums.keys().next().value);
      if (already === outcome.ok && dangerLevelOfAll(message.text) === 'none') return null;
    }
    return mediaReply(outcome, message);
  };
}

/**
 * Sends one staff note for an alert and the others gathered with it, then copies every
 * Telegram file among them. Throws when something should be tried again; what already
 * went is remembered on each alert, so a retry repeats neither the note nor a copied file.
 */
export function createStaffSender({ staffChatId, sendMessage, forwardMessage }) {
  return async (alert, others = []) => {
    const batch = [alert, ...others];
    if (!alert.noteSent) await sendMessage(staffChatId(), formatStaffNotes(batch.map((one) => one.record)));
    for (const one of batch) one.noteSent = true;
    for (const one of batch) {
      const { channel, chatId, messageId, fileId, what } = one.record.request;
      if (channel !== 'Telegram' || !fileId || one.fileSent) continue;
      try {
        await forwardMessage(staffChatId(), chatId, messageId);
      } catch (error) {
        logger.error('Customer file could not be copied to the staff chat', { reference: one.record.reference, error: error.message });
        const status = error.response?.statusCode;
        // Telegram refuses some copies for good, such as a message the customer deleted. Anything else is tried again.
        if (status !== 400 && status !== 403) throw error;
        await sendMessage(staffChatId(), `Reference: ${one.record.reference}\nThe customer's ${what} could not be copied here. Please ask them for it.`);
      }
      one.fileSent = true;
    }
  };
}
