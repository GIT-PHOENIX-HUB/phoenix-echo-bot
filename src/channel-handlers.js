/**
 * Phoenix Echo Gateway - who is on the other end of a public channel
 *
 * Telegram and WhatsApp are open to anyone who finds the number or the bot.
 * A chat is treated as a customer unless its exact chat ID is listed as an
 * operator, because operators get tools that can run commands on the host.
 */

import { looksLikeEmergency, SAFETY_FIRST } from './emergency.js';
import { OFFICE_PHONE } from './office.js';
import { normalizeWhatsAppGroupIds as normalizeIdList } from './channels/whatsapp-policy.js';

export { normalizeIdList };

function audienceFor(chatId, operatorChatIds) {
  return normalizeIdList(operatorChatIds).includes(String(chatId)) ? 'operator' : 'customer';
}

export function isOperatorChat(chatId, operatorChatIds) {
  return audienceFor(chatId, operatorChatIds) === 'operator';
}

/**
 * Danger first: the warning goes out before the assistant is asked anything, so it
 * arrives even when the assistant is slow or down. Staff are alerted alongside.
 */
async function warnIfUrgent(audience, text, reply, alertStaff) {
  if (audience !== 'customer' || !looksLikeEmergency(text)) return false;
  void alertStaff?.();
  await reply?.(SAFETY_FIRST);
  return true;
}

/** The danger warning went out already, so past a limit nothing more needs saying. */
async function customerMayAsk(limits, audience, urgent, message) {
  if (audience !== 'customer' || !limits) return { allow: true };
  return limits.check({ ...message, quiet: urgent });
}

// Customers get their own session name so an operator's earlier notes in the
// same chat can never be replayed to the customer assistant, or the reverse.
// `person` is set for group chats, where each customer keeps a separate conversation.
function sessionFor(channel, audience, chatId, person) {
  if (audience !== 'customer') return `${channel}-${chatId}`;
  return `${channel}-customer-${chatId}${person ? `-${person}` : ''}`;
}

/** The Telegram adapter sends whatever this returns, so it must not reply itself. */
export function createTelegramMessageHandler(handleMessage, config = {}, { passToStaff, limits } = {}) {
  return async (message) => {
    const audience = audienceFor(message.chatId, config.operatorChatIds);
    // In a private chat Telegram uses the same number for the chat and the person.
    const person = message.userId === message.chatId ? '' : message.userId;
    const urgent = await warnIfUrgent(audience, message.text, message.reply, passToStaff && (() => passToStaff({
      channel: 'Telegram', chatId: message.chatId, messageId: message.messageId, what: 'emergency words',
      name: message.fromName, username: message.username, text: message.text
    })));
    const { allow, notice } = await customerMayAsk(limits, audience, urgent, {
      channel: 'telegram', person: message.userId || message.chatId, ids: [message.chatId, message.userId],
      text: message.text, alreadyCounted: message.alreadyCounted
    });
    if (!allow) return notice;
    return handleMessage(sessionFor('telegram', audience, message.chatId, person), message.text, {
      source: 'telegram',
      channel: 'telegram',
      audience,
      from: message.fromName,
      chatId: message.chatId,
      messageType: message.messageType
    });
  };
}

/** The WhatsApp channel ignores the return value, so this one does the reply. */
export function createWhatsAppMessageHandler(handleMessage, config = {}, { passToStaff, mediaHandler, limits } = {}) {
  return async (message) => {
    const audience = audienceFor(message.chatId, config.operatorChatIds);
    const forStaff = {
      channel: 'WhatsApp', chatId: message.chatId, messageId: message.id, what: message.mediaKind || 'emergency words',
      name: message.fromName, phone: message.from, text: message.body, location: message.location
    };
    // An operator's caption still goes to the assistant.
    if (message.mediaKind && !(audience === 'operator' && message.body)) {
      const answer = mediaHandler
        ? await mediaHandler(forStaff)
        : `We could not get your ${message.mediaKind} to our staff. Please call us at ${OFFICE_PHONE}.`;
      if (answer && message.reply) await message.reply(answer);
      return answer;
    }
    const urgent = await warnIfUrgent(audience, message.body, message.reply, passToStaff && (() => passToStaff(forStaff)));
    const { allow, notice } = await customerMayAsk(limits, audience, urgent, {
      channel: 'whatsapp', person: message.from || message.chatId,
      ids: [message.chatId, message.from, `${message.from}@c.us`], text: message.body
    });
    if (!allow) {
      if (notice && message.reply) await message.reply(notice);
      return notice;
    }
    let response;
    try {
      const person = message.isGroup ? message.from : '';
      response = await handleMessage(sessionFor('whatsapp', audience, message.chatId, person), message.body, {
        source: 'whatsapp',
        channel: 'whatsapp',
        audience,
        from: message.fromName,
        chatId: message.chatId,
        isGroup: message.isGroup
      });
    } catch (error) {
      if (message.reply) {
        await message.reply(`Sorry, we could not answer just now. Please call us at ${OFFICE_PHONE}.`);
      }
      throw error;
    }
    if (message.reply) await message.reply(response);
    return response;
  };
}
