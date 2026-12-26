/**
 * Phoenix Echo Gateway - who is on the other end of a public channel
 *
 * Telegram and WhatsApp are open to anyone who finds the number or the bot.
 * A chat is treated as a customer unless its exact chat ID is listed as an
 * operator, because operators get tools that can run commands on the host.
 */

import { normalizeWhatsAppGroupIds as normalizeIdList } from './channels/whatsapp-policy.js';

export { normalizeIdList };

function audienceFor(chatId, operatorChatIds) {
  return normalizeIdList(operatorChatIds).includes(String(chatId)) ? 'operator' : 'customer';
}

// Customers get their own session name so an operator's earlier notes in the
// same chat can never be replayed to the customer assistant, or the reverse.
// `person` is set for group chats, where each customer keeps a separate conversation.
function sessionFor(channel, audience, chatId, person) {
  if (audience !== 'customer') return `${channel}-${chatId}`;
  return `${channel}-customer-${chatId}${person ? `-${person}` : ''}`;
}

/** The Telegram adapter sends whatever this returns, so it must not reply itself. */
export function createTelegramMessageHandler(handleMessage, config = {}) {
  return async (message) => {
    const audience = audienceFor(message.chatId, config.operatorChatIds);
    // In a private chat Telegram uses the same number for the chat and the person.
    const person = message.userId === message.chatId ? '' : message.userId;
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
export function createWhatsAppMessageHandler(handleMessage, config = {}) {
  return async (message) => {
    const audience = audienceFor(message.chatId, config.operatorChatIds);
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
        await message.reply('Sorry, we could not answer just now. Please call us at (720) 955-0284.');
      }
      throw error;
    }
    if (message.reply) await message.reply(response);
    return response;
  };
}
