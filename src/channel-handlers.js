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
function sessionFor(channel, audience, chatId) {
  return audience === 'customer' ? `${channel}-customer-${chatId}` : `${channel}-${chatId}`;
}

/** The Telegram adapter sends whatever this returns, so it must not reply itself. */
export function createTelegramMessageHandler(handleMessage, config = {}) {
  return async (message) => {
    const audience = audienceFor(message.chatId, config.operatorChatIds);
    return handleMessage(sessionFor('telegram', audience, message.chatId), message.text, {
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
      response = await handleMessage(sessionFor('whatsapp', audience, message.chatId), message.body, {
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
