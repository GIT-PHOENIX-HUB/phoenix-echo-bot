/** What staff read for a message of a kind the bot does not know. */
export const UNREADABLE = 'something that could not be read';

export function normalizeWhatsAppGroupIds(value) {
  const values = Array.isArray(value) ? value : String(value || '').split(',');
  return [...new Set(values.map((entry) => String(entry).trim()).filter(Boolean))];
}

// How each kind of message is described to staff and to the sender.
const MEDIA_KINDS = {
  image: 'photo',
  video: 'video',
  ptt: 'voice message',
  audio: 'voice message',
  document: 'file',
  sticker: 'sticker',
  vcard: 'contact',
  multi_vcard: 'contact',
  location: 'location'
};

/**
 * What WhatsApp reports that no person sent us to read. Everything not on this list is
 * answered, so a kind WhatsApp adds later is never dropped in silence. Receipts ("read"),
 * poll votes and most joins come as other events, which the channel does not listen to.
 */
const NOT_A_MESSAGE = new Map(Object.entries({
  // Someone tapped an emoji, a poll answer, "pin" or "keep" on a message that is already there.
  reaction: 'reaction', reaction_enc: 'reaction', poll_update: 'reaction', pinned_message: 'reaction', keep_in_chat: 'reaction',
  // The sender took it back, so there is nothing left to read. The rest is the app talking to itself.
  revoked: 'deleted_by_sender', protocol: 'app_notice', debug: 'app_notice',
  // Joins, leaves, a new group name or picture, "messages are encrypted", "this number changed".
  gp2: 'chat_notice', group_notification: 'chat_notice', notification: 'chat_notice', notification_template: 'chat_notice',
  broadcast_notification: 'chat_notice', newsletter_notification: 'chat_notice', e2e_notification: 'chat_notice',
  // Not decrypted yet. It arrives again with its real kind once it is.
  ciphertext: 'not_decrypted_yet',
  // The frame around several pictures. Each picture arrives by itself and is answered.
  album: 'pictures_follow'
}));
// Posts to many people, and WhatsApp's own notices. No one there is waiting for an answer.
const NOT_A_PERSON = /@(?:broadcast|newsletter)$|^0@c\.us$/;

export function evaluateWhatsAppInbound(message, allowedGroupIds = []) {
  const chatId = String(message?.chatId || '').trim();
  if (message?.isStatus === true || chatId === 'status@broadcast') {
    return { accepted: false, reason: 'status_update' };
  }
  const isGroup = message?.isGroup === true;
  const allowedGroups = new Set(normalizeWhatsAppGroupIds(allowedGroupIds));

  if (isGroup && !allowedGroups.has(chatId)) {
    return { accepted: false, reason: 'group_not_allowed' };
  }

  const notMessage = NOT_A_MESSAGE.get(message?.type);
  if (notMessage) return { accepted: false, reason: notMessage };

  const text = String(message?.body || '').trim();
  const mediaKind = MEDIA_KINDS[message?.type] || (message?.hasMedia ? 'file' : '');
  if (mediaKind) return { accepted: true, text, mediaKind };
  if (!text) {
    if (NOT_A_PERSON.test(chatId)) return { accepted: false, reason: 'not_from_a_person' };
    return { accepted: true, text, mediaKind: UNREADABLE, unknownType: String(message?.type || 'no kind given') };
  }

  return { accepted: true, text };
}
