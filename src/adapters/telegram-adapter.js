/**
 * Phoenix Echo Gateway - Telegram Adapter
 *
 * Handles Telegram bot messaging including voice message transcription.
 * Voice messages: detect → fetch file → Whisper transcribe → route as text → respond.
 */

import TelegramBot from 'node-telegram-bot-api';
import { getDefaultLogger } from '../logger.js';
import { DANGER_LINE, SAFETY_FIRST, dangerLevelOfAll, warningFor } from '../emergency.js';
import { OFFICE_PHONE } from '../office.js';
import { cutShortReply } from '../open-messages.js';
import { handleTelegramCommand } from './telegram-commands.js';

const logger = getDefaultLogger();

export function buildTelegramPollingOptions(config = {}) {
  const configuredInterval = Number(config.pollIntervalMs);
  const interval =
    Number.isFinite(configuredInterval) && configuredInterval > 0
      ? Math.max(100, Math.floor(configuredInterval))
      : 300;
  return {
    polling: {
      interval,
      params: { timeout: 30 }
    },
    request: { timeout: 45000 },
    // Only for a self-hosted Bot API server, or a stand-in under test.
    ...(config.apiBaseUrl ? { baseApiUrl: config.apiBaseUrl } : {})
  };
}

const MESSAGE_MAX = 4096;

/** Telegram refuses a longer message outright. Split at a line or a space where there is one. */
export function splitForTelegram(text) {
  const parts = [];
  let rest = String(text);
  while (rest.length > MESSAGE_MAX) {
    const room = rest.slice(0, MESSAGE_MAX);
    let end = Math.max(room.lastIndexOf('\n'), room.lastIndexOf(' '));
    if (end < MESSAGE_MAX / 2) end = MESSAGE_MAX;
    // Never cut the 911 line in two.
    const line = rest.indexOf(DANGER_LINE);
    if (line > 0 && line < end && end < line + DANGER_LINE.length) end = line;
    // Never cut an emoji in half.
    if (/[\uD800-\uDBFF]/.test(rest[end - 1])) end -= 1;
    parts.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  return [...parts, rest].filter((part) => part.trim());
}

const MEDIA_KINDS = {
  photo: 'photo', video: 'video', video_note: 'video', animation: 'video', document: 'file', sticker: 'sticker',
  contact: 'contact', location: 'location', venue: 'location', voice: 'voice message', audio: 'audio file'
};
// Things Telegram reports about a chat, which no person sent as a message.
const NOTICES = [
  'new_chat_members', 'left_chat_member', 'new_chat_title', 'new_chat_photo', 'delete_chat_photo',
  'group_chat_created', 'supergroup_chat_created', 'channel_chat_created', 'migrate_to_chat_id',
  'migrate_from_chat_id', 'pinned_message', 'message_auto_delete_timer_changed', 'write_access_allowed',
  'connected_website', 'successful_payment', 'boost_added', 'chat_background_set', 'forum_topic_created',
  'forum_topic_edited', 'forum_topic_closed', 'forum_topic_reopened', 'video_chat_scheduled',
  'video_chat_started', 'video_chat_ended', 'video_chat_participants_invited'
];

/** Describe a message the assistant cannot read, or null for a chat notice. */
export function describeTelegramMedia(msg) {
  if (NOTICES.some((key) => msg[key] !== undefined)) return null;
  const type = Object.keys(MEDIA_KINDS).find((key) => msg[key]);
  const content = msg[type];
  const file = Array.isArray(content) ? content.at(-1) : content;
  const place = msg.location || msg.venue?.location;
  return {
    channel: 'Telegram',
    chatId: String(msg.chat.id),
    messageId: String(msg.message_id || `${msg.date || Date.now()}`),
    albumId: msg.media_group_id || null,
    what: MEDIA_KINDS[type] || 'message',
    name: [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' '),
    username: msg.from?.username || '',
    phone: msg.contact?.phone_number || '',
    text: [msg.caption, msg.venue?.title, msg.venue?.address].filter(Boolean).join('\n'),
    contact: msg.contact
      ? {
          name: [msg.contact.first_name, msg.contact.last_name].filter(Boolean).join(' ').slice(0, 100),
          phone: String(msg.contact.phone_number || '').slice(0, 30)
        }
      : null,
    location: place ? { lat: place.latitude, lng: place.longitude } : null,
    fileId: file?.file_id || null
  };
}

export class TelegramAdapter {
  constructor(config, messageHandler, options = {}) {
    this.config = config;
    this.messageHandler = messageHandler;
    this.webAppDataHandler = options.webAppDataHandler || null;
    this.mediaHandler = options.mediaHandler || null;
    this.claimVoice = options.claimVoice || null;
    this.openMessages = options.openMessages || null;
    this.isStaff = options.isStaff || (() => false);
    this.bot = null;
    this.ready = false;

    if (!config.botToken) {
      logger.warn('TelegramAdapter: No botToken, adapter will not start');
      return;
    }

    const clientOptions = buildTelegramPollingOptions(config);
    this.bot = options.bot || new TelegramBot(config.botToken, clientOptions);
    this._setupHandlers();
    this.ready = true;
    logger.info('TelegramAdapter initialized', {
      polling: true,
      pollIntervalMs: clientOptions.polling.interval
    });
  }

  _setupHandlers() {
    this.bot.on('message', async (msg) => {
      let track = null;
      try {
        if (msg.web_app_data) {
          await this._handleWebAppData(msg);
          return;
        }
        // '/service my panel is on fire' needs the warning, not a menu.
        // A plain '/help' is the menu.
        if (msg.text?.startsWith('/') && dangerLevelOfAll(msg.text.replace(/^\/\S+/, '')) === 'none') {
          const handled = await handleTelegramCommand(
            this.bot,
            msg,
            String(this.config.miniAppUrl || '').trim(),
            !this.isStaff(msg.chat.id) && !this.isStaff(msg.from?.id)
          );
          if (handled) {
            return;
          }
        }
        if (msg.text || msg.voice || msg.audio) {
          track = this._writeDown(msg);
          if (await this._cameBefore(msg, track)) return;
          if (msg.text) await this._handleTextMessage(msg, track);
          else await this._handleVoiceMessage(msg, msg.audio ? 'audio' : 'voice', track);
          await track?.finish();
          return;
        }
        await this._handleMedia(msg);
      } catch (error) {
        logger.error('Telegram message error', { chatId: msg.chat.id, error: error.message });
        try {
          const warning = warningFor(dangerLevelOfAll([msg.text, msg.caption, msg.web_app_data?.data].join('\n')));
          await this.bot.sendMessage(msg.chat.id, `${warning || DANGER_LINE}\n\nSorry, that did not work. Please try again, or call us at ${OFFICE_PHONE}.`);
          await track?.failed(error);
        } catch (e) { /* best effort */ }
      } finally {
        track?.close();
      }
    });

    // A message changed into one about danger is treated as a new message: the person gets the
    // 911 message and staff are alerted. Any other edit was answered already and is left alone.
    this.bot.on('edited_message', async (msg) => {
      let track = null;
      try {
        const text = msg.text || msg.caption || '';
        if (dangerLevelOfAll(text) === 'none') return;
        // Its own ID, so the staff note is not taken for a repeat of the first one.
        const edited = { ...msg, message_id: `${msg.message_id}-edit-${msg.edit_date || 0}` };
        if (!msg.text) {
          await this._handleMedia(edited);
          return;
        }
        track = this._writeDown(edited);
        if (await this._cameBefore(edited, track)) return;
        await this._handleTextMessage(edited, track);
        await track?.finish();
      } catch (error) {
        logger.error('Telegram edited message error', { chatId: msg.chat?.id, error: error.message });
        try {
          await this.bot.sendMessage(msg.chat.id, `${SAFETY_FIRST}\n\nSorry, that did not work. Please call us at ${OFFICE_PHONE}.`);
        } catch (e) { /* best effort */ }
      } finally {
        track?.close();
      }
    });

    this.bot.on('polling_error', (error) => {
      logger.error('Telegram polling error', { error: error.message });
    });
  }

  /** Put a customer's message on the disk until it is answered, see open-messages.js. */
  _writeDown(msg) {
    if (!this.openMessages || this.isStaff(msg.chat.id) || this.isStaff(msg.from?.id)) return null;
    const recording = msg.voice || msg.audio;
    const { chatId, messageId, name, username, text, fileId, what } = describeTelegramMedia(msg);
    return this.openMessages.begin({
      channel: 'Telegram', chatId, messageId, name, username, text: msg.text || text, fileId, media: recording ? what : undefined
    });
  }

  /**
   * After a restart Telegram can bring a message again. Answered then: nothing more to say.
   * Cut short then: staff have it, so the person gets the office number and no late answer.
   */
  async _cameBefore(msg, track) {
    const earlier = await track?.earlier;
    if (!earlier) return false;
    logger.info('Telegram brought a message from before the restart again', { chatId: msg.chat.id, earlier });
    if (earlier === 'open') {
      await this.bot.sendMessage(msg.chat.id, cutShortReply(msg.text || msg.caption));
      await track.finish();
    }
    return true;
  }

  /** Photos, files, contacts and anything else without text. Never left unanswered. */
  async _handleMedia(msg) {
    const media = describeTelegramMedia(msg);
    if (!media) return;
    logger.info('Telegram message without text received', { chatId: msg.chat.id, what: media.what });
    const reply = this.mediaHandler
      ? await this.mediaHandler(media)
      : `${SAFETY_FIRST}\n\nWe could not get your ${media.what} to our staff. Please call us at ${OFFICE_PHONE}.`;
    if (reply) await this.bot.sendMessage(msg.chat.id, reply);
  }

  async _handleWebAppData(msg) {
    if (!this.webAppDataHandler) {
      throw new Error('Telegram Mini App fallback handler is unavailable');
    }

    const result = await this.webAppDataHandler({
      data: msg.web_app_data.data,
      chatId: String(msg.chat.id),
      userId: String(msg.from?.id || ''),
      messageId: String(msg.message_id || ''),
      fromName: msg.from?.first_name || 'Unknown'
    });
    const warning = warningFor(result?.danger) || (result?.emergency ? SAFETY_FIRST : '');
    const safety = warning ? `${warning}\n\n` : '';
    if (result?.fields) {
      await this.bot.sendMessage(msg.chat.id, safety + [
        'Your request was not sent. Please open the app again and fix this:',
        ...Object.values(result.fields).map((problem) => `• ${problem}`),
        `Or call us at ${OFFICE_PHONE}.`
      ].join('\n'));
      return;
    }
    logger.info('Telegram Mini App request handled', {
      chatId: msg.chat.id,
      type: result?.type || 'unknown',
      reference: result?.reference || null,
      saved: result?.saved === true,
      alerted: result?.alerted === true
    });
    if (result?.saved && result.alerted) {
      await this.bot.sendMessage(msg.chat.id, `${safety}We saved your request and alerted our staff. `
        + `Reference: ${result.reference}. It is not booked until we confirm with you. `
        + `If it is urgent, call ${OFFICE_PHONE}.`);
      return;
    }
    await this.bot.sendMessage(msg.chat.id, safety + (result?.saved
      ? `We saved your request (reference ${result.reference}) but could not alert our staff yet. Please call us at ${OFFICE_PHONE} so we know about it.`
      : `We could not save your request. Please call us at ${OFFICE_PHONE}.`));
  }

  async _answer(chatId, response) {
    if (!response) return;
    for (const part of splitForTelegram(response)) await this.bot.sendMessage(chatId, part);
  }

  async _handleTextMessage(msg, track = null) {
    const chatId = msg.chat.id;
    const fromName = msg.from?.first_name || 'Unknown';

    const response = await this.messageHandler({
      text: msg.text,
      chatId: String(chatId),
      userId: String(msg.from?.id || ''),
      messageId: String(msg.message_id || ''),
      username: msg.from?.username || '',
      fromName,
      source: 'telegram',
      messageType: 'text',
      saved: track?.saved,
      reply: async (text) => { await this.bot.sendMessage(chatId, text); }
    });

    await this._answer(chatId, response);
  }

  async _handleVoiceMessage(msg, type = 'voice', track = null) {
    const chatId = msg.chat.id;
    const fromName = msg.from?.first_name || 'Unknown';
    const fileId = type === 'audio' ? msg.audio.file_id : msg.voice.file_id;
    const duration = type === 'audio' ? msg.audio.duration : msg.voice.duration;

    logger.info('Voice message received', { chatId, type, duration });
    // Only for show. Not waited for: refused or stuck, it must never cost us the message.
    void Promise.resolve().then(() => this.bot.sendChatAction(chatId, 'typing')).catch(() => {});

    await track?.saved;
    try {
      // 1. Get file path from Telegram
      const file = await this.bot.getFile(fileId);

      // 1a. File size guard — reject files over 5MB to prevent memory exhaustion
      const maxFileSize = this.config.maxVoiceFileSize || 5 * 1024 * 1024;
      if (file.file_size && file.file_size > maxFileSize) {
        logger.warn('Voice file too large', { chatId, fileSize: file.file_size, maxFileSize });
        await this._handleMedia(msg);
        return;
      }

      // 1b. Turning speech into text costs money. Past the limit a person listens instead.
      if (this.claimVoice && !await this.claimVoice({ chatId: String(chatId), userId: String(msg.from?.id || '') })) {
        await this._handleMedia(msg);
        return;
      }

      const fileUrl = `https://api.telegram.org/file/bot${this.config.botToken}/${file.file_path}`;

      // 2. Download audio
      const audioResponse = await fetch(fileUrl);
      if (!audioResponse.ok) throw new Error(`Download failed: ${audioResponse.status}`);
      const audioBuffer = await audioResponse.arrayBuffer();

      // 3. Transcribe via Whisper
      const transcript = await this._transcribeAudio(Buffer.from(audioBuffer), file.file_path);

      if (!transcript || !transcript.trim()) {
        await this._handleMedia(msg);
        return;
      }

      logger.info('Voice transcribed', { chatId, length: transcript.length });

      // 4. Route through same pipeline as typed text
      const response = await this.messageHandler({
        text: [msg.caption, transcript].filter(Boolean).join('\n'),
        chatId: String(chatId),
        userId: String(msg.from?.id || ''),
        messageId: String(msg.message_id || ''),
        username: msg.from?.username || '',
        fromName,
        source: 'telegram',
        messageType: 'voice',
        voiceDuration: duration,
        alreadyCounted: Boolean(this.claimVoice),
        fileId,
        reply: async (text) => { await this.bot.sendMessage(chatId, text); }
      });

      // 5. Respond to same chat
      await this._answer(chatId, response);
    } catch (error) {
      // Staff have the words and the recording already, so this only needs the failure answer.
      if (error.passedOn) throw error;
      // A person can listen to what the bot could not.
      logger.error('Voice transcription failed', { chatId, error: error.message });
      await this._handleMedia(msg);
    }
  }

  async _transcribeAudio(audioBuffer, filePath) {
    const whisperEndpoint = this.config.whisperEndpoint || 'https://api.openai.com/v1/audio/transcriptions';
    const whisperApiKey = this.config.whisperApiKey || process.env.OPENAI_API_KEY;
    const whisperModel = this.config.whisperModel || 'whisper-1';

    if (!whisperApiKey) throw new Error('Whisper API key not configured (set OPENAI_API_KEY)');

    const ext = filePath.split('.').pop() || 'ogg';
    const mimeTypes = { ogg: 'audio/ogg', oga: 'audio/ogg', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', webm: 'audio/webm' };
    const mimeType = mimeTypes[ext] || 'audio/ogg';

    const boundary = '----PhoenixEchoBoundary' + Date.now();
    const header = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="voice.${ext}"\r\nContent-Type: ${mimeType}\r\n\r\n`);
    const footer = Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n${whisperModel}\r\n--${boundary}--\r\n`);
    const body = Buffer.concat([header, audioBuffer, footer]);

    // Timeout guard — abort Whisper call after 45 seconds to prevent indefinite hangs
    const whisperTimeout = this.config.whisperTimeout || 45000;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), whisperTimeout);

    try {
      const response = await fetch(whisperEndpoint, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${whisperApiKey}`, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body,
        signal: controller.signal
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Whisper API error (${response.status}): ${errorText}`);
      }
      return (await response.json()).text || '';
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async sendMessage(chatId, message) {
    if (!this.bot) throw new Error('Telegram bot not initialized');
    await this.bot.sendMessage(chatId, message);
  }

  /** Copy a customer's own message, picture included, into another chat. */
  async forwardMessage(toChatId, fromChatId, messageId) {
    if (!this.bot) throw new Error('Telegram bot not initialized');
    await this.bot.forwardMessage(toChatId, fromChatId, messageId);
  }

  /** Throws when the bot cannot see that chat. Sends nothing. */
  async checkChat(chatId) {
    await this.bot.getChat(chatId);
  }

  isReady() { return this.ready; }

  /** Take no new messages. Replies and staff notes still go out. What comes now is brought again after the restart. */
  stopReceiving() {
    void Promise.resolve(this.bot?.stopPolling()).catch(() => {});
  }

  async cleanup() {
    if (this.bot) {
      await this.bot.stopPolling();
      this.ready = false;
      logger.info('TelegramAdapter stopped');
    }
  }
}
