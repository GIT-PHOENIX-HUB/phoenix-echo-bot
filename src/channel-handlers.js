/**
 * Phoenix Echo Gateway - who is on the other end of a public channel
 *
 * Telegram and WhatsApp are open to anyone who finds the number or the bot.
 * A chat is treated as a customer unless its exact chat ID is listed as an
 * operator, because operators get tools that can run commands on the host.
 */

import { DANGER_WORDS, NOT_ANSWERED, PAST_LIMIT, POSSIBLE_DANGER, UNSENT } from './alert-rules.js';
import { DANGER_LINE, dangerLevelOfAll, warningFor } from './emergency.js';
import { askAssistant } from './customer-answer.js';
import { customerWord } from './customer-messages.js';
import { OFFICE_PHONE } from './office.js';
import { cutShortReply } from './open-messages.js';
import { normalizeWhatsAppGroupIds as normalizeIdList } from './channels/whatsapp-policy.js';

export { normalizeIdList };

// The list is read for every message, so taking someone off it works at once.
const operatorsIn = (config) => (typeof config === 'function' ? config() : config)?.operatorChatIds;

function audienceFor(chatId, operatorChatIds) {
  return normalizeIdList(operatorChatIds).includes(String(chatId)) ? 'operator' : 'customer';
}

export function isOperatorChat(chatId, operatorChatIds) {
  return audienceFor(chatId, operatorChatIds) === 'operator';
}

/** An operator is one in any chat, a group too. Their answers never get the added 911 line. */
const isOperatorPerson = (ids, config) => ids.some((id) => isOperatorChat(id, operatorsIn(config)));

const STAFF_NOTE = { certain: DANGER_WORDS, possible: POSSIBLE_DANGER };

/**
 * Danger first: the warning goes out before the assistant is asked anything, so it
 * arrives even when the assistant is slow or down. Staff are alerted alongside: at once
 * for certain danger, and with a note marked "please look" for possible danger.
 * Resolves 'certain', 'possible' or 'none'.
 */
async function warnOfDanger(audience, text, reply, alertStaff) {
  if (audience !== 'customer') return 'none';
  const level = dangerLevelOfAll(text);
  if (level === 'none') return level;
  void alertStaff?.(STAFF_NOTE[level]);
  await reply?.(warningFor(level));
  return level;
}

/**
 * Past a limit the AI is not asked, so a person has to see the message instead: words
 * no list knows may still be about danger. After a danger warning staff have it already.
 */
async function customerMayAsk(limits, audience, danger, message, alertStaff) {
  if (audience !== 'customer' || !limits) return { allow: true };
  // After the full 911 message nothing more is said. After the short line the notice still gives the office number.
  const answer = await limits.check({ ...message, quiet: danger === 'certain' });
  if (!answer.allow && danger === 'none') void alertStaff?.();
  return answer;
}

// Customers get their own session name so an operator's earlier notes in the
// same chat can never be replayed to the customer assistant, or the reverse.
// `person` is set for group chats, where each customer keeps a separate conversation.
function sessionFor(channel, audience, chatId, person) {
  if (audience !== 'customer') return `${channel}-${chatId}`;
  return `${channel}-customer-${chatId}${person ? `-${person}` : ''}`;
}

/**
 * `config` is the channel's settings, or a function that gives the current ones.
 * The Telegram adapter sends whatever this returns, so this must not reply itself.
 * `message.saved` resolves once the message is on the disk. The assistant is asked after that.
 */
export function createTelegramMessageHandler(handleMessage, config = {}, { passToStaff, limits, staffChatId = () => '' } = {}) {
  return async (message) => {
    const audience = audienceFor(message.chatId, operatorsIn(config));
    // In a private chat Telegram uses the same number for the chat and the person.
    const person = message.userId === message.chatId ? '' : message.userId;
    const alertStaff = (what) => passToStaff?.({
      channel: 'Telegram', chatId: message.chatId, person: `telegram ${message.userId || message.chatId}`, messageId: message.messageId, uid: message.uid, what,
      name: message.fromName, username: message.username, text: message.text, fileId: what === NOT_ANSWERED ? message.fileId : null
    });
    const danger = await warnOfDanger(audience, message.text, message.reply, alertStaff);
    const ids = [message.chatId, message.userId];
    const { allow, notice } = await customerMayAsk(limits, audience, danger, {
      channel: 'telegram', person: message.userId || message.chatId, ids,
      text: message.text, alreadyCounted: message.alreadyCounted
    }, () => alertStaff(PAST_LIMIT));
    if (!allow) return notice;
    await message.saved;
    return askAssistant(handleMessage, {
      session: sessionFor('telegram', audience, message.chatId, person),
      text: message.text,
      context: {
        source: 'telegram',
        channel: 'telegram',
        audience,
        from: message.fromName,
        chatId: message.chatId,
        messageType: message.messageType
      },
      danger,
      alertStaff,
      isStaff: String(message.chatId) === staffChatId() || isOperatorPerson(ids, config)
    });
  };
}

/**
 * Teams is for our own staff. `message.staffProblem` is null for a member of our tenant, and otherwise
 * says why not (see teams-adapter.js). Anyone else never reaches the assistant.
 */
export function createTeamsMessageHandler(handleMessage, { passToStaff } = {}) {
  return async (message) => {
    let answer;
    if (message.staffProblem === null) {
      answer = await handleMessage(`teams-${message.conversationId}`, message.text, {
        source: 'teams',
        audience: 'operator',
        from: message.fromName,
        conversationId: message.conversationId
      });
    } else {
      const level = dangerLevelOfAll(message.text);
      if (level !== 'none') {
        void passToStaff?.({
          channel: 'Teams', chatId: message.conversationId, person: message.fromId && `teams ${message.fromId}`, messageId: message.messageId, what: STAFF_NOTE[level],
          name: message.fromName, text: message.text
        });
      }
      answer = `${warningFor(level) || DANGER_LINE}\n\nThis assistant is for Phoenix Electric staff. Please call us at ${OFFICE_PHONE}.`;
    }
    await message.reply?.(answer);
    return answer;
  };
}

const whatsAppPerson = (message) => `whatsapp ${message.from || message.chatId}`;

/** The WhatsApp channel ignores the return value, so this one does the reply. */
export function createWhatsAppMessageHandler(handleMessage, config = {}, { passToStaff, mediaHandler, limits, openMessages } = {}) {
  const handle = async (message, track) => {
    const audience = audienceFor(message.chatId, operatorsIn(config));
    const forStaff = {
      channel: 'WhatsApp', chatId: message.chatId, person: whatsAppPerson(message), messageId: message.id, what: message.mediaKind || PAST_LIMIT,
      name: message.fromName, phone: message.from, text: message.body, location: message.location, whatsappType: message.unknownType
    };
    // An operator's caption still goes to the assistant.
    if (message.mediaKind && !(audience === 'operator' && message.body)) {
      const answer = mediaHandler
        ? await mediaHandler({ ...forStaff, onOutcome: ({ ok, safe }) => { if (track) track.passed = Boolean(ok || safe); } })
        : `${DANGER_LINE}\n\nWe could not get your ${customerWord(message.mediaKind)} to our staff. Please call us at ${OFFICE_PHONE}.`;
      if (answer && message.reply) await message.reply(answer);
      return answer;
    }
    const alertStaff = (what) => passToStaff?.({ ...forStaff, what });
    const danger = await warnOfDanger(audience, message.body, message.reply, alertStaff);
    const ids = [message.chatId, message.from, `${message.from}@c.us`];
    const { allow, notice } = await customerMayAsk(limits, audience, danger, {
      channel: 'whatsapp', person: message.from || message.chatId,
      ids, text: message.body
    }, () => alertStaff(PAST_LIMIT));
    if (!allow) {
      if (notice && message.reply) await message.reply(notice);
      return notice;
    }
    let response;
    await track?.saved;
    try {
      const person = message.isGroup ? message.from : '';
      response = await askAssistant(handleMessage, {
        session: sessionFor('whatsapp', audience, message.chatId, person),
        text: message.body,
        context: {
          source: 'whatsapp',
          channel: 'whatsapp',
          audience,
          from: message.fromName,
          chatId: message.chatId,
          isGroup: message.isGroup
        },
        danger,
        alertStaff,
        isStaff: isOperatorPerson(ids, config)
      });
    } catch (error) {
      if (message.reply) {
        await message.reply(`Sorry, we could not answer just now. Please call us at ${OFFICE_PHONE}.\n\n${DANGER_LINE}`);
        error.answered = true;
      }
      throw error;
    }
    if (message.reply) await message.reply(response);
    return response;
  };

  return async (message) => {
    const isStaff = isOperatorPerson([message.chatId, message.from, `${message.from}@c.us`], config);
    if (!openMessages || isStaff) return handle(message, null);
    const written = {
      channel: 'WhatsApp', chatId: message.chatId, person: whatsAppPerson(message), messageId: message.id, name: message.fromName, phone: message.from, text: message.body,
      // Photos and the like go to staff at once and never to the assistant. After a crash they go as what they are.
      ...(message.mediaKind && { what: message.mediaKind, location: message.location, whatsappType: message.unknownType })
    };
    const track = openMessages.begin(written);
    try {
      const earlier = await track.earlier;
      if (earlier === 'finished') return null;
      let answer;
      // Not for a photo: staff get it once however often it comes, so it can be answered now.
      if (earlier && !message.mediaKind) {
        answer = cutShortReply(message.body);
        await message.reply?.(answer);
      } else {
        answer = await handle(message, track);
      }
      // A photo that is neither saved nor delivered stays open, and staff get it at the next start.
      if (!message.mediaKind || track.passed) await track.finish();
      return answer;
    } catch (error) {
      if (error.answered) await track.failed(error);
      // The person heard nothing. It stays open, so they still do if it comes again after a restart.
      else await passToStaff?.({ ...written, what: UNSENT, unlessNoted: true });
      throw error;
    } finally {
      track.close();
    }
  };
}
