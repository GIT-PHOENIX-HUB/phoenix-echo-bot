import { withDangerLine } from '../customer-answer.js';
import { DANGER_LINE } from '../emergency.js';
import { OFFICE_PHONE } from '../office.js';

const COMMANDS = new Set([
  '/start',
  '/service',
  '/generator',
  '/generac',
  '/maintenance',
  '/maint',
  '/help',
  '/support',
  '/terms',
  '/chatid'
]);

function commandName(text) {
  return String(text || '').split(/\s+/, 1)[0].split('@', 1)[0].toLowerCase();
}

export const isMenuCommand = (text) => COMMANDS.has(commandName(text));

/** What a person typed after a command. A single code after /start comes from a link, not from a person. */
export function wordsAfterCommand(text) {
  const words = String(text || '').replace(/^\S+\s*/, '').trim();
  return commandName(text) === '/start' && /^[\w-]{1,64}$/.test(words) ? '' : words;
}

function commandPayload(command, firstName, miniAppUrl, chatId) {
  const name = firstName || 'there';
  // Inline buttons on purpose. An app opened from a reply-keyboard button gets
  // no signed init data, so it could neither submit through the gateway nor chat.
  const buttons = (...choices) => ({
    reply_markup: {
      inline_keyboard: choices.map(([label, startApp]) => {
        const url = new URL(miniAppUrl);
        url.searchParams.set('startapp', startApp);
        return [{ text: label, web_app: { url: url.toString() } }];
      })
    }
  });
  const unavailable = {
    text: `The Phoenix Electric Mini App is temporarily unavailable. Please call us at ${OFFICE_PHONE}.`,
    options: {}
  };

  // For setting up: a person has no other easy way to find the number of the staff chat.
  if (command === '/chatid') {
    return { text: `The number of this chat is ${chatId}`, options: {} };
  }
  if (command === '/terms') {
    return {
      text: `Phoenix Electric estimates are subject to on-site evaluation. For help, call ${OFFICE_PHONE}.`,
      options: {}
    };
  }
  if (command === '/generator' || command === '/generac') {
    if (!miniAppUrl) return unavailable;
    return {
      text: `Hi ${name}. Open the Generac sizing tool below.`,
      options: buttons(['Size My Generator', 'generator'])
    };
  }
  if (command === '/maintenance' || command === '/maint') {
    if (!miniAppUrl) return unavailable;
    return {
      text: `Hi ${name}. Open the generator maintenance request below.`,
      options: buttons(['Book Maintenance', 'maintenance'])
    };
  }
  if (command === '/service') {
    if (!miniAppUrl) return unavailable;
    return {
      text: `Hi ${name}. Open a Phoenix Electric service request below.`,
      options: buttons(['Request Service', 'service'])
    };
  }
  if (command === '/help' || command === '/support') {
    return {
      text: `Commands: /service, /generator, /maintenance, /terms. For urgent help call ${OFFICE_PHONE}.\n\n${DANGER_LINE}`,
      options: {}
    };
  }
  if (!miniAppUrl) return unavailable;
  return {
    text: `Welcome to Phoenix Electric, ${name}. Choose a service below.`,
    options: buttons(
      ['Request Service', 'service'],
      ['Size My Generator', 'generator'],
      ['Generator Maintenance', 'maintenance'],
      ['Ask a Question', 'question']
    )
  };
}

export async function handleTelegramCommand(bot, message, miniAppUrl, forCustomer = true) {
  const command = commandName(message?.text);
  if (!COMMANDS.has(command)) {
    return false;
  }

  const chatId = message?.chat?.id;
  if (!chatId) {
    return false;
  }

  const payload = commandPayload(command, message?.from?.first_name, miniAppUrl, chatId);
  // Words after a command go to staff and never to the assistant, so the 911 line is on the menu itself.
  await bot.sendMessage(chatId, forCustomer ? withDangerLine(payload.text) : payload.text, payload.options);
  return true;
}
