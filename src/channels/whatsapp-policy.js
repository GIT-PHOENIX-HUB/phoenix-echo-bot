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

  const text = String(message?.body || '').trim();
  const mediaKind = MEDIA_KINDS[message?.type] || (message?.hasMedia ? 'file' : '');
  if (mediaKind) return { accepted: true, text, mediaKind };
  if (!text) {
    return { accepted: false, reason: 'unsupported_or_empty_content' };
  }

  return { accepted: true, text };
}
