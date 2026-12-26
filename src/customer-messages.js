/**
 * Phoenix Echo Gateway - customer messages the assistant cannot read
 *
 * Photos, files, shared contacts and the like are saved, sent to staff, and always
 * answered. Nothing here claims more than what happened.
 */

import { copiesFile, NOT_ANSWERED, PAST_LIMIT, UNFINISHED, UNHEARD } from './alert-rules.js';
import { UNREADABLE } from './channels/whatsapp-policy.js';
import { DANGER_LINE, dangerLevel, dangerLevelOfAll, warningFor } from './emergency.js';
import { DuplicateMismatchError } from './intake-ledger.js';
import { getDefaultLogger } from './logger.js';
import { formatStaffNotes } from './miniapp-notify.js';
import { OFFICE_PHONE } from './office.js';

const logger = getDefaultLogger();
const HOUR_MS = 60 * 60 * 1000;
/** How much of one message staff get, and how much of it is saved with the note. */
export const TEXT_MAX = 2000;
// How many recordings an hour one chat can send staff in full, counted apart from its other notes.
const RECORDINGS_IN_FULL = 10;
// In an outage of the assistant, how many unanswered messages an hour go in full, from everyone together.
const OUTAGE_IN_FULL = 5;
const OUTAGE = 'assistant not answering';
/** What the customer reads for each kind. */
export const customerWord = (what) => (what === UNREADABLE ? 'message' : what);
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
 * `message.uid` is what makes a message the same one, when its number alone does not. See `uidOf` in telegram-adapter.js.
 * `message.person` is the account that wrote it, for turns: see alert-rules.js. `message.unlessNoted`: only when staff have no note of this message yet.
 * Returns `passToStaff(message)`, which resolves { ok, safe, reference }. `safe`: staff have it, or it is saved until they do. One chat can
 * raise `limit` full notes an hour, so a stranger cannot bury real requests. Past that,
 * every message is still saved in full, and staff get one line of it in a note that
 * gathers them. Certain danger always goes in full. Recordings nobody has heard have their
 * own, smaller number, because each takes two Telegram messages.
 * When the assistant is down every chat has unanswered messages, so those also have one
 * small number for everyone together, and do not use up what a single chat may raise. The
 * same number holds for messages cut short when the bot stopped.
 */
export function createStaffDesk({ ledger, staffChatId = () => '', limit = 30, now = Date.now }) {
  const recent = new Map();

  function overLimit(chat, most = limit) {
    const times = (recent.get(chat) || []).filter((at) => now() - at < HOUR_MS);
    const over = times.length >= most;
    if (!over) times.push(now());
    const last = !over && times.length === most;
    recent.delete(chat);
    recent.set(chat, times);
    if (recent.size > 5000) recent.delete(recent.keys().next().value);
    return { over, last };
  }

  return async function passToStaff(message) {
    const { channel, chatId, messageId, uid = messageId } = message;
    if (String(chatId) === staffChatId()) return { ok: false };
    try {
      // The message itself, whatever the note about it is called: see open-messages.js.
      const origin = ledger.key(`message:${channel}:${chatId}`, message.origin ?? uid);
      if (message.unlessNoted && await ledger.hasNoteOf(origin)) return { ok: false, safe: true };
      // Not answered, or cut short by a stop: the same thing to staff, so one copy.
      const outageWhat = message.what === UNFINISHED ? NOT_ANSWERED : message.what;
      const key = ledger.key(`message:${channel}:${chatId}:${outageWhat}`, uid);
      const alwaysInFull = dangerLevelOfAll(message.text) === 'certain';
      let over = false;
      let last = false;
      // The same message brought again is one copy, so it takes no second place.
      if (!alwaysInFull && !ledger.has(key)) {
        const outage = outageWhat === NOT_ANSWERED && overLimit(OUTAGE, OUTAGE_IN_FULL).over;
        if (outage) over = true;
        else if (UNHEARD.has(message.what)) ({ over } = overLimit(`recordings ${channel} ${chatId}`, RECORDINGS_IN_FULL));
        else ({ over, last } = overLimit(`${channel} ${chatId}`));
        if (over) logger.warn('Customer message saved, and only a line of it sent', { channel, why: outage ? OUTAGE : 'too many from one chat' });
      }
      const request = {
        channel, chatId: String(chatId), messageId: String(messageId), what: message.what,
        name: clean(message.name, 100), phone: clean(message.phone, 30), username: clean(message.username, 60),
        text: textForStaff(message.text)
      };
      for (const detail of ['contact', 'location', 'fileId', 'whatsappType', 'media']) if (message[detail]) request[detail] = message[detail];
      // What makes it the same message. How it is sent to staff is not part of that.
      const content = { ...request, what: outageWhat };
      // Say so once, so staff know to look in the chat for the rest.
      if (last && message.what === PAST_LIMIT) request.lastCopied = true;
      if (over) request.summaryOnly = true;
      // The bot stopped before the customer had a reply.
      if (message.interrupted) request.interrupted = true;
      const take = (as) => ledger.take({
        key: as, content, request, source: channel, receivedAt: message.receivedAt, person: message.person, origin
      });
      // One number for two different messages must never cost staff the second one.
      const outcome = await take(key).catch((error) => {
        if (!(error instanceof DuplicateMismatchError)) throw error;
        return take(ledger.key(key, JSON.stringify(content)));
      });
      return { ok: outcome.saved && outcome.alerted, safe: outcome.saved || outcome.alerted, reference: outcome.reference };
    } catch (error) {
      logger.error('Customer message could not be passed to staff', { channel, error: error.message });
      return { ok: false };
    }
  };
}

export function mediaReply({ ok, reference }, { what: kind, text }) {
  const what = customerWord(kind);
  const safety = warningFor(dangerLevelOfAll(text)) || DANGER_LINE;
  const result = ok
    ? `We saved your ${what} and alerted our staff. Reference: ${reference}. I cannot look at it myself, and nothing is booked yet. For a faster answer, call us at ${OFFICE_PHONE}.`
    : `We could not get your ${what} to our staff yet. Please call us at ${OFFICE_PHONE}.`;
  return `${safety}\n\n${result}`;
}

/**
 * One reply per album, not one per picture, unless a later picture fails.
 * `message.onOutcome` hears what passToStaff said, before the reply.
 */
export function createMediaHandler({ passToStaff, isOperator, staffChatId = () => '' }) {
  const albums = new Map();
  return async (message) => {
    if (isOperator(message.chatId)) return `I could not read that ${customerWord(message.what)}. Please type it instead.`;
    if (String(message.chatId) === staffChatId()) return null; // staff talking among themselves
    const outcome = await passToStaff(message);
    message.onOutcome?.(outcome);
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
      const { chatId, messageId, what } = one.record.request;
      if (!copiesFile(one.record.request) || one.fileSent) continue;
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
