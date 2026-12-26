/**
 * Phoenix Echo Gateway - Telegram Adapter
 *
 * Handles Telegram bot messaging including voice message transcription.
 * Voice messages: detect → fetch file → Whisper transcribe → route as text → respond.
 */

import TelegramBot from 'node-telegram-bot-api';
import { getDefaultLogger } from '../logger.js';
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

export class TelegramAdapter {
  constructor(config, messageHandler, options = {}) {
    this.config = config;
    this.messageHandler = messageHandler;
    this.webAppDataHandler = options.webAppDataHandler || null;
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
      try {
        if (msg.web_app_data) {
          await this._handleWebAppData(msg);
          return;
        }
        if (msg.text?.startsWith('/')) {
          const handled = await handleTelegramCommand(
            this.bot,
            msg,
            String(this.config.miniAppUrl || '').trim()
          );
          if (handled) {
            return;
          }
        }
        if (msg.voice || msg.audio) {
          await this._handleVoiceMessage(msg, msg.audio ? 'audio' : 'voice');
          return;
        }
        if (msg.text) {
          await this._handleTextMessage(msg);
        }
      } catch (error) {
        logger.error('Telegram message error', { chatId: msg.chat.id, error: error.message });
        try {
          await this.bot.sendMessage(msg.chat.id, 'Sorry, an error occurred. Please try again.');
        } catch (e) { /* best effort */ }
      }
    });

    this.bot.on('polling_error', (error) => {
      logger.error('Telegram polling error', { error: error.message });
    });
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
    if (result?.fields) {
      await this.bot.sendMessage(msg.chat.id, [
        'Your request was not sent. Please open the app again and fix this:',
        ...Object.values(result.fields).map((problem) => `• ${problem}`)
      ].join('\n'));
      return;
    }
    logger.info('Telegram Mini App fallback persisted', {
      chatId: msg.chat.id,
      type: result?.type || 'unknown',
      sessionId: result?.sessionId || null
    });
    await this.bot.sendMessage(
      msg.chat.id,
      'We received your request and saved it for our office to follow up. It is not booked until we confirm with you. If it is urgent, call (720) 955-0284.'
    );
  }

  async _handleTextMessage(msg) {
    const chatId = msg.chat.id;
    const fromName = msg.from?.first_name || 'Unknown';

    const response = await this.messageHandler({
      text: msg.text,
      chatId: String(chatId),
      userId: String(msg.from?.id || ''),
      fromName,
      source: 'telegram',
      messageType: 'text',
      reply: async (text) => { await this.bot.sendMessage(chatId, text); }
    });

    if (response) await this.bot.sendMessage(chatId, response);
  }

  async _handleVoiceMessage(msg, type = 'voice') {
    const chatId = msg.chat.id;
    const fromName = msg.from?.first_name || 'Unknown';
    const fileId = type === 'audio' ? msg.audio.file_id : msg.voice.file_id;
    const duration = type === 'audio' ? msg.audio.duration : msg.voice.duration;

    logger.info('Voice message received', { chatId, fromName, type, duration });
    await this.bot.sendChatAction(chatId, 'typing');

    try {
      // 1. Get file path from Telegram
      const file = await this.bot.getFile(fileId);

      // 1a. File size guard — reject files over 5MB to prevent memory exhaustion
      const maxFileSize = this.config.maxVoiceFileSize || 5 * 1024 * 1024;
      if (file.file_size && file.file_size > maxFileSize) {
        logger.warn('Voice file too large', { chatId, fileSize: file.file_size, maxFileSize });
        await this.bot.sendMessage(chatId, 'That voice message is too large to process. Please send a shorter message (under 1 minute).');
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
        await this.bot.sendMessage(chatId, 'I received your voice message but couldn\'t transcribe any speech. Please try again or type your message.');
        return;
      }

      logger.info('Voice transcribed', { chatId, preview: transcript.substring(0, 80) });

      // 4. Route through same pipeline as typed text
      const response = await this.messageHandler({
        text: transcript,
        chatId: String(chatId),
        userId: String(msg.from?.id || ''),
        fromName,
        source: 'telegram',
        messageType: 'voice',
        voiceDuration: duration,
        reply: async (text) => { await this.bot.sendMessage(chatId, text); }
      });

      // 5. Respond to same chat
      if (response) await this.bot.sendMessage(chatId, response);
    } catch (error) {
      // 6. Never silently drop — send explicit error (but don't leak internals to user)
      logger.error('Voice transcription failed', { chatId, error: error.message });
      const userMessage = error.name === 'AbortError'
        ? 'Voice processing timed out. Please try a shorter message or type your request.'
        : 'I received your voice message but couldn\'t process it right now. Please try again or type your message.';
      await this.bot.sendMessage(chatId, userMessage);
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

  isReady() { return this.ready; }

  async cleanup() {
    if (this.bot) {
      await this.bot.stopPolling();
      this.ready = false;
      logger.info('TelegramAdapter stopped');
    }
  }
}
