/**
 * Phoenix Echo Gateway - Telegram Adapter
 *
 * Handles Telegram bot messaging including voice message transcription.
 * Voice messages: detect → fetch file → Whisper transcribe → route as text → respond.
 */

import { createHash, randomUUID } from 'crypto';
import TelegramBot from 'node-telegram-bot-api';
import { UNSENT } from '../alert-rules.js';
import { tooLongNotice } from '../customer-limits.js';
import { TEXT_MAX } from '../customer-messages.js';
import { getDefaultLogger } from '../logger.js';
import { DANGER_LINE, SAFETY_FIRST, dangerLevelOfAll, warningFor } from '../emergency.js';
import { OFFICE_PHONE } from '../office.js';
import { COULD_NOT_FINISH, cutShortReply, within } from '../open-messages.js';
import { handleTelegramCommand, isMenuCommand, wordsAfterCommand } from './telegram-commands.js';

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
    person: `telegram ${msg.from?.id || msg.chat.id}`,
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

const NAME = /^[a-z]\w{3,31}$/i;
const CHECK_AGAIN_MS = [1000, 2000, 5000, 15_000, 30_000, 60_000];
const REMEMBERED = 20_000;
// How long the next question to Telegram waits for the disk. After that new messages come first, see _askTelegram.
const DISK_WAIT_MS = 1000;
const TELL_AGAIN_MS = 60_000;
// How far the clock of this computer may be off before a message sent now looks like one from before the start.
const CLOCK_OFF_MS = 60_000;
// Two copies on one token. The other one asks again within about half a second after it was cut off.
const LISTEN_FIRST_MS = 1000;
const LISTEN_LONGEST_MS = 4000;
// A copy that stood still this long (a frozen process, a computer that slept) may have been replaced by another one meanwhile.
const BEAT_MS = 500;
const STOOD_STILL_MS = 2000;
const MARK_MS = 60_000;
const NEW_HERE_MS = 30_000;
const CONFLICTS_MAX = 10; // in 10 seconds. A copy that only tries again causes one or two, one that never gives way about 25
const OTHER_COPY_WAIT_MS = [2000, 15_000];
const OTHER_COPY = 'another copy of the bot is running with the same PHOENIX_TELEGRAM_BOT_TOKEN, in another folder or on another computer';

/** Telegram gives messages to one asker at a time. A webhook is a 409 too, and the Telegram library removes that itself. */
const isOtherCopy = (error) => error.response?.statusCode === 409 && !/webhook/i.test(error.message);

/**
 * What makes a Telegram message the same one. Its number is not enough: every bot counts from the
 * start for each person, so with another bot's token on the same folder the numbers come round again.
 */
export function uidOf(msg, botToken) {
  if (!msg.message_id) return randomUUID();
  const words = createHash('sha256').update(JSON.stringify([msg.text, msg.caption, msg.web_app_data?.data])).digest('hex').slice(0, 16);
  return [String(botToken).split(':', 1)[0], msg.message_id, msg.date || 0, words].join(':');
}

export class TelegramAdapter {
  constructor(config, messageHandler, options = {}) {
    this.config = config;
    this.messageHandler = messageHandler;
    this.webAppDataHandler = options.webAppDataHandler || null;
    this.mediaHandler = options.mediaHandler || null;
    this.passToStaff = options.passToStaff || null;
    this.claimVoice = options.claimVoice || null;
    this.openMessages = options.openMessages || null;
    this.isStaff = options.isStaff || (() => false);
    this.isOperator = options.isOperator || (() => false);
    this.onReady = options.onReady || (() => {});
    this.onMembership = options.onMembership || (() => {});
    this.wasHereLately = options.wasHereLately || false; // a bot in this folder took messages a moment ago
    this.onListening = options.onListening || (() => {});
    this.mayListen = options.mayListen || Promise.resolve();
    this.look = null; // the question to Telegram as the library sends it, see _listen
    this.listening = false;
    this.waiting = false; // for another copy to stop
    this.listeningSince = Date.now();
    this.wasAlone = false; // looked first, and no other copy was there
    this.conflicts = [];
    this.lastBeat = Date.now();
    this.lastMark = 0;
    this.stoodStill = 0; // how many times
    this.dropQuestion = () => {}; // ends the question to Telegram that is under way
    this.waitedUpTo = -1; // the last update that was waiting when the bot began to listen
    this.fromBefore = new WeakSet(); // those messages
    this.unsafe = new Map(); // update number -> resolves once a crash can no longer lose it
    this.safeOnce = new WeakMap(); // message -> what to call then
    this.handled = new Map(); // message -> whether the person heard something, once that is known
    this.bot = null;
    this.botId = null;
    this.ready = false;
    this.problem = 'Telegram has not started yet';

    if (!config.botToken) {
      this.problem = 'PHOENIX_TELEGRAM_BOT_TOKEN is not set';
      logger.warn('TelegramAdapter: No botToken, adapter will not start');
      return;
    }

    const clientOptions = buildTelegramPollingOptions(config);
    clientOptions.polling.autoStart = false; // see start()
    this.bot = options.bot || new TelegramBot(config.botToken, clientOptions);
    this._setupHandlers();
  }

  /**
   * Send, and begin to take messages, once Telegram says that the token belongs to the bot named in the settings.
   * Resolves after the first try. Later tries go on by themselves until it works or the bot stops.
   */
  async start(attempt = 0) {
    if (!this.bot || this.stopped) return;
    const problem = await this._identityProblem();
    if (this.stopped) return;
    if (problem) {
      if (problem !== this.problem) logger.critical(`TELEGRAM IS OFF: ${problem}. No Telegram message is taken or sent`);
      this.problem = problem;
      if (!NAME.test(this.config.botUsername || '')) return; // needs a new setting and a restart
      setTimeout(() => void this.start(attempt + 1), CHECK_AGAIN_MS[Math.min(attempt, CHECK_AGAIN_MS.length - 1)]).unref();
      return;
    }
    this.problem = null;
    this.ready = true;
    this.onReady();
    this.lookedFirst = this.mayListen.then(() => {
      this.lastBeat = Date.now();
      setInterval(() => this._beat(), BEAT_MS).unref();
      void this._tellUntold();
      return this._listen(!this.wasHereLately);
    });
  }

  /**
   * Begin to take messages, unless another copy of the bot has the same token: then both would answer the same person. To ask
   * cuts the other one off, and when that one asks again this one is cut off. So `carefully` asks for a second and takes nothing.
   * Not after a crash, so that nobody waits for it. While another copy is there this one tries again, in case that one stops.
   */
  async _listen(carefully, attempt = 0) {
    if (this.stopped) return;
    const { stoodStill } = this;
    try {
      this.waitedUpTo = Math.max(this.waitedUpTo, ...await this._lookFirst(carefully));
    } catch (error) {
      if (isOtherCopy(error)) {
        this._waitForOtherCopy(attempt);
        return;
      }
      logger.error('Telegram polling error', { error: error.message });
      // Without the look nobody could tell what is from before the start. A webhook goes away with the first real question.
      if (error.response?.statusCode !== 409) {
        setTimeout(() => void this._listen(carefully, attempt), LISTEN_FIRST_MS).unref();
        return;
      }
    }
    if (this.stopped) return;
    this._beat();
    if (stoodStill !== this.stoodStill) {
      await this._listen(true, attempt); // it may have stood still while it looked
      return;
    }
    this.waiting = false;
    this.wasAlone = carefully;
    this.listening = true;
    this.listeningSince = Date.now();
    void Promise.resolve(this.bot.startPolling()).catch((error) => logger.error('Telegram polling error', { error: error.message }));
    logger.info('TelegramAdapter initialized', { polling: true, bot: this.config.botUsername });
    this._mark();
  }

  _mark() {
    this.lastMark = Date.now();
    this.onListening();
  }

  /** Called often. When it was not called for a while, the bot stood still, and it looks first, as at a start. */
  _beat() {
    const now = Date.now();
    const still = now - this.lastBeat;
    this.lastBeat = now;
    if (still >= STOOD_STILL_MS) {
      this.stoodStill += 1;
      if (this.listening && !this.stopped) void this._lookAgain(still);
    } else if (this.listening && now - this.lastMark >= MARK_MS) {
      this._mark();
    }
  }

  async _lookAgain(still) {
    this.listening = false;
    logger.warn('The bot stood still for a while. It looks whether another copy took over before it takes messages', { ms: still });
    const over = Promise.resolve(this.bot.stopPolling()).catch(() => {});
    this.dropQuestion(new Error('The bot stood still'));
    await over;
    await this._listen(true);
  }

  /** The numbers of the updates that wait at Telegram. They stay there. */
  async _lookFirst(carefully) {
    if (!this.look) return [];
    const numbers = async (timeout) => (await this.look({ timeout })).map(({ update_id: id }) => id);
    const waiting = await numbers(0);
    if (!carefully) return waiting;
    const start = Date.now();
    let until = start + LISTEN_FIRST_MS;
    for (let seen = waiting; Date.now() < until && !this.stopped;) {
      const now = await numbers(1);
      // Only another copy can have taken one away.
      if (seen.some((id) => !now.includes(id))) throw Object.assign(new Error(OTHER_COPY), { response: { statusCode: 409 } });
      // With a new one the other copy may be busy, and not ask again yet.
      if (now.length > seen.length) until = Math.min(Date.now() + LISTEN_FIRST_MS, start + LISTEN_LONGEST_MS);
      seen = now;
      await new Promise((done) => { setTimeout(done, 100); });
    }
    return waiting;
  }

  _waitForOtherCopy(attempt = 0) {
    this.listening = false;
    this.waiting = true;
    if (attempt === 0) logger.critical(`TELEGRAM MESSAGES ARE NOT TAKEN HERE: ${OTHER_COPY}. That one answers. Stop one of the two. This one tries again until it is alone`);
    const wait = OTHER_COPY_WAIT_MS[Math.min(attempt, OTHER_COPY_WAIT_MS.length - 1)];
    // Never quite the same, so that two copies that both gave way do not cut each other off for ever.
    setTimeout(() => void this._listen(true, attempt + 1), wait * (0.7 + 0.6 * Math.random())).unref();
  }

  /** The other copy cut this one off. The one that was here first goes on, unless it keeps happening: then the other one does not give way. */
  _cutOff() {
    const now = Date.now();
    this.conflicts = [...this.conflicts.filter((at) => now - at < 10_000), now];
    if (!this.listening || this.stopped) return;
    if ((this.wasAlone || now - this.listeningSince > NEW_HERE_MS) && this.conflicts.length < CONFLICTS_MAX) {
      logger.warn(`Telegram: ${OTHER_COPY}. This one goes on. Stop the other one`);
      return;
    }
    void Promise.resolve(this.bot.stopPolling()).catch(() => {});
    this._waitForOtherCopy();
  }

  /** Operators whose request ended without a word, by a crash or because Telegram could not be reached, hear so once. */
  async _tellUntold() {
    if (this.stopped || !this.openMessages?.tellUntold) return;
    if (!await this.openMessages.tellUntold((...what) => this._sayAbout(...what))) this._tellLater();
  }

  _tellLater() {
    clearTimeout(this.tellTimer);
    this.tellTimer = setTimeout(() => void this._tellUntold(), TELL_AGAIN_MS);
    this.tellTimer.unref();
  }

  /** As a reply to the message it is about, because the words are not kept. */
  async _sayAbout({ chatId, messageId }, words) {
    await this.bot.sendMessage(chatId, words, { reply_parameters: { message_id: Number(messageId), allow_sending_without_reply: true } });
  }

  async _identityProblem() {
    const name = String(this.config.botUsername || '');
    if (!name) return 'PHOENIX_TELEGRAM_BOT_USERNAME is not set';
    if (!NAME.test(name)) return 'PHOENIX_TELEGRAM_BOT_USERNAME is not a Telegram name';
    try {
      const me = await this.bot.getMe();
      this.botId = me.id;
      return String(me.username).toLowerCase() === name.toLowerCase()
        ? null
        : 'PHOENIX_TELEGRAM_BOT_TOKEN belongs to another bot than PHOENIX_TELEGRAM_BOT_USERNAME says';
    } catch (error) {
      const status = error.response?.statusCode;
      if (status === 401 || status === 404) return 'Telegram does not accept PHOENIX_TELEGRAM_BOT_TOKEN';
      return `Telegram could not be reached (${status || error.code || error.name})`;
    }
  }

  _setupHandlers() {
    const ask = this.bot.getUpdates?.bind(this.bot);
    this.look = ask;
    if (ask) this.bot.getUpdates = (params) => this._askTelegram(ask, params);
    this.bot.on('message', (msg) => this._once(msg, (one) => this._takeMessage(one), this.safeOnce.get(msg)));
    this.bot.on('edited_message', (msg) => this._once(
      // Its own ID, so the staff note is not taken for a repeat of the first one.
      msg && { ...msg, message_id: `${msg.message_id}-edit-${msg.edit_date || 0}` },
      (one) => this._takeEdit(one),
      this.safeOnce.get(msg)
    ));
    this.bot.on('my_chat_member', (update) => {
      if (update?.chat?.id !== undefined) this.onMembership(String(update.chat.id));
    });
    this.bot.on('polling_error', (error) => {
      logger.error('Telegram polling error', { error: error.message });
    });
  }

  /**
   * To ask for the messages after number 5 is to say "I have 1 to 5", and then Telegram never brings those again.
   * So the question waits until each is on the disk, whatever its kind, or was dealt with. When that takes long (a disk that
   * hangs, a slow answer to one that is not written down) it goes on listening, but asks from the first of those on.
   */
  async _askTelegram(ask, params = {}) {
    const { stoodStill } = this;
    const dropped = new Promise((resolve, reject) => { this.dropQuestion = reject; });
    dropped.catch(() => {});
    if (this.unsafe.size > 0) await Promise.race([within(DISK_WAIT_MS, Promise.all(this.unsafe.values())), dropped]);
    const next = Number(params.offset) || 0;
    const kept = [...this.unsafe.keys()];
    const from = Math.min(next, ...kept);
    // What comes again from there on is here already.
    const answer = await Promise.race([ask({ ...params, offset: from }), dropped]).finally(() => this._beat()).catch((error) => {
      if (!isOtherCopy(error)) throw error;
      if (stoodStill === this.stoodStill) this._cutOff();
      throw new Error(OTHER_COPY); // not the 409 itself: the library would ask again at once
    });
    // From before it stood still. Another copy may have these. Telegram still keeps them.
    if (stoodStill !== this.stoodStill) throw new Error('The bot stood still');
    const updates = answer.filter(({ update_id: id }) => id < from || id >= next);
    for (const { update_id: id, message, edited_message: edited } of updates) {
      const msg = message || edited;
      if (typeof msg !== 'object' || !msg) continue;
      if (id <= this.waitedUpTo) this.fromBefore.add(msg);
      this.unsafe.set(id, new Promise((safe) => { this.safeOnce.set(msg, safe); }).then(() => { this.unsafe.delete(id); }));
    }
    return updates;
  }

  /**
   * Handle each message one time, however often Telegram brings it. One that ended without a word to
   * the person is handled again when it comes again. Never throws: that would stop the whole bot.
   * `handle` resolves true when the person heard something, or when there was nothing to say.
   * `safe` is called once a crash can no longer lose the message: see _askTelegram.
   */
  async _once(received, handle, safe = () => {}) {
    try {
      const from = received?.from?.id;
      const chat = received?.chat?.id !== undefined ? received.chat : from !== undefined && { id: from, type: 'private' };
      if (!chat) {
        await this._withoutChat(received);
        return;
      }
      const msg = { ...received, chat, uid: uidOf(received, this.config.botToken), safe, fromBefore: this.fromBefore.has(received), stoodStill: this.stoodStill };
      const key = `${chat.id} ${msg.uid}`;
      while (this.handled.has(key)) if (await this.handled.get(key)) return;
      const run = handle(msg);
      this.handled.set(key, run);
      if (this.handled.size > REMEMBERED) this.handled.delete(this.handled.keys().next().value);
      if (!await run) this.handled.delete(key);
    } catch (error) {
      logger.error('Telegram update could not be handled', { error: error.message });
    } finally {
      safe();
    }
  }

  /** Nobody to answer. Staff still get the words. */
  async _withoutChat(received) {
    logger.warn('Telegram update without a chat');
    const text = [received?.text, received?.caption].filter((part) => typeof part === 'string').join('\n');
    if (!text.trim()) return;
    const uid = uidOf(received, this.config.botToken);
    await this.passToStaff?.({
      channel: 'Telegram', chatId: 'not given', person: `unknown ${uid}`, messageId: String(received.message_id || ''), uid,
      what: 'message without a chat, so the bot could not answer it', text
    });
  }

  async _takeMessage(msg) {
    let track = null;
    try {
      if (msg.web_app_data) {
        track = this._writeDown(msg);
        if (await this._cameBefore(msg, track)) return true;
        if (await this._handleWebAppData(msg)) await track?.finish();
        return true;
      }
      // '/service my panel is on fire' needs the warning, not a menu.
      // A plain '/help' is the menu.
      if (msg.text?.startsWith('/') && isMenuCommand(msg.text) && dangerLevelOfAll(msg.text.replace(/^\/\S+/, '')) === 'none') {
        const words = wordsAfterCommand(msg.text);
        if (words) {
          track = this._writeDown(msg);
          if (await this._cameBefore(msg, track)) return true;
        }
        await this._handleCommand(msg, words, track);
        return true;
      }
      if (msg.text || msg.voice || msg.audio) {
        track = this._isStaffMessage(msg) ? await this._takeRequest(msg) : this._writeDown(msg);
        if (track === false) return true;
        if (await this._cameBefore(msg, track)) return true;
        if (msg.text) await this._handleTextMessage(msg, track);
        else await this._handleVoiceMessage(msg, msg.audio ? 'audio' : 'voice', track);
        await track?.finish();
        return true;
      }
      track = this._writeDown(msg);
      if (await this._cameBefore(msg, track)) return true;
      if (await this._handleMedia(msg)) await track?.finish();
      return true;
    } catch (error) {
      logger.error('Telegram message error', { chatId: msg.chat.id, error: error.message });
      try {
        const warning = warningFor(dangerLevelOfAll([msg.text, msg.caption, msg.web_app_data?.data].join('\n')));
        // "Try again" would be wrong for an operator: the commands may have run.
        await this.bot.sendMessage(msg.chat.id, track?.replying && this.isOperator(msg.chat.id)
          ? COULD_NOT_FINISH
          : `${warning || DANGER_LINE}\n\nSorry, that did not work. Please try again, or call us at ${OFFICE_PHONE}.`);
        await track?.failed(error);
        return true;
      } catch (e) {
        await this._heardNothing(msg);
        if (track?.replying) this._tellLater();
        return false;
      }
    } finally {
      track?.close?.();
    }
  }

  /**
   * A message changed into one about danger is treated as a new message: the person gets the
   * 911 message and staff are alerted. Any other edit was answered already and is left alone.
   * An operator's edit never runs anything: the assistant did what the first text said.
   */
  async _takeEdit(edited) {
    let track = null;
    try {
      const warning = warningFor(dangerLevelOfAll(edited.text || edited.caption || ''));
      if (!warning) return true;
      if (this.isOperator(edited.chat.id)) {
        await this.bot.sendMessage(edited.chat.id, `${warning}\n\nYour edited message was not run again. To run it, send it as a new message.`);
        return true;
      }
      track = this._writeDown(edited);
      if (await this._cameBefore(edited, track)) return true;
      if (!edited.text) {
        if (await this._handleMedia(edited)) await track?.finish();
        return true;
      }
      await this._handleTextMessage(edited, track);
      await track?.finish();
      return true;
    } catch (error) {
      logger.error('Telegram edited message error', { chatId: edited.chat.id, error: error.message });
      try {
        await this.bot.sendMessage(edited.chat.id, `${SAFETY_FIRST}\n\nSorry, that did not work. Please call us at ${OFFICE_PHONE}.`);
        return true;
      } catch (e) {
        await this._heardNothing(edited);
        return false;
      }
    } finally {
      track?.close();
    }
  }

  /**
   * Nothing could be sent to this person, not even the "Sorry". Staff get the message now, unless they have it already.
   * It stays open on the disk: when Telegram brings it again, the person still gets an answer.
   */
  async _heardNothing(msg) {
    if (this.isStaff(msg.chat.id) || this.isStaff(msg.from?.id)) return;
    const media = describeTelegramMedia(msg);
    if (!media) return;
    const { what, ...message } = media;
    await this.passToStaff?.({
      ...message, uid: msg.uid, what: UNSENT, unlessNoted: true,
      media: msg.text || msg.web_app_data ? undefined : what,
      text: msg.text || msg.web_app_data?.data || message.text
    });
  }

  /** The menu, and what was typed after the command goes to staff. */
  async _handleCommand(msg, words, track) {
    const isStaff = this.isStaff(msg.chat.id) || this.isStaff(msg.from?.id);
    // Staff cannot get all of it, so the person is asked to send it again, as for any message that is too long.
    const tooLong = msg.text.trim().length > TEXT_MAX;
    // Not waited for: the menu comes at once, and staff get the words even when the menu cannot be sent.
    const passed = words && !isStaff
      ? Promise.resolve(this.passToStaff?.({
          channel: 'Telegram', chatId: String(msg.chat.id), person: `telegram ${msg.from?.id || msg.chat.id}`, messageId: String(msg.message_id || ''), uid: msg.uid,
          what: tooLong ? 'start of a long message typed after a menu command' : 'message typed after a menu command', name: msg.from?.first_name || '', username: msg.from?.username || '', text: msg.text
        }))
      : null;
    try {
      await handleTelegramCommand(this.bot, msg, String(this.config.miniAppUrl || '').trim(), !isStaff);
    } catch (error) {
      error.noted = passed;
      throw error;
    }
    if (!words) return;
    if (isStaff) {
      await this.bot.sendMessage(msg.chat.id, 'The words after the command were not read. Send them without the command.');
      return;
    }
    const { ok = false, safe = false, reference } = await passed || {};
    // 100 fewer than fit, so there is room for the command.
    if (tooLong) await this.bot.sendMessage(msg.chat.id, tooLongNotice(TEXT_MAX - 100));
    else await this.bot.sendMessage(msg.chat.id, `${DANGER_LINE}\n\n${ok
      ? `We saved your message and passed it to our staff. Reference: ${reference}. Nothing is booked yet. For a faster answer, call us at ${OFFICE_PHONE}.`
      : `We could not get your message to our staff yet. Please call us at ${OFFICE_PHONE}.`}`);
    // Neither saved nor delivered: it stays open, and staff get it at the next start.
    if (ok || safe) await track?.finish();
  }

  _isStaffMessage(msg) {
    return this.isStaff(msg.chat.id) || this.isStaff(msg.from?.id);
  }

  /** Clocks differ, so what counts first is whether it was waiting at Telegram. A message without a date is a new one. */
  _isFromBefore(msg) {
    return msg.fromBefore || Boolean(msg.date && msg.date * 1000 < this.listeningSince - CLOCK_OFF_MS);
  }

  /**
   * What an operator asks for can run commands on the host, so it never runs twice. Telegram can bring any message again after
   * a crash, also one that was answered long ago, while it still keeps an earlier message of someone else. So its number is
   * on the disk before it runs. The words are not kept. For the same reason one from before the start does not run at all:
   * the operator may have been told that it was not run, or have sent it again.
   * Resolves false when it does not run, or what crosses it off, see OpenMessages.request.
   */
  async _takeRequest(msg) {
    if (!this.openMessages?.request) return null;
    const isOperator = this.isOperator(msg.chat.id); // only an operator's chat can run anything
    let skipped = isOperator && this._isFromBefore(msg);
    const request = await this.openMessages.request(
      { channel: 'Telegram', chatId: String(msg.chat.id), messageId: String(msg.message_id || ''), uid: msg.uid }, skipped ? 'skipped' : 'asked'
    );
    const { state } = request;
    this._beat();
    // It stood still with this message in hand. Another copy may have had it, or the operator sent it again.
    if (isOperator && msg.stoodStill !== this.stoodStill) skipped = true;
    if (state !== 'unsaved') msg.safe?.();
    if (state === 'new' && !skipped) return request;
    if (state === 'unsaved' && !isOperator) return null;
    logger.warn('A staff message was not run', { chatId: msg.chat.id, state: skipped && state === 'new' ? 'from before the start' : state });
    const words = String(msg.text || msg.caption || 'a recording').slice(0, 200);
    if (state === 'unsaved') {
      await this.bot.sendMessage(msg.chat.id, 'Your message was not run, because the bot could not write down that it has it. Please send it again. If this keeps coming, look at the disk of the bot.');
    } else if (state === 'new') {
      // Only right after the last run in this folder is it certain that no other copy had it.
      const mayHaveRun = this.wasAlone || msg.stoodStill !== this.stoodStill;
      const told = await request.tell((about, text) => this._sayAbout(about, text), `This message of yours is from before I started${mayHaveRun ? '' : ', so I did not run it'}: "${words}". ${mayHaveRun ? 'I may not have run it. Check first. ' : ''}If you still want it, send it again.`);
      request.close();
      if (!told) this._tellLater();
    }
    // 'before': it was answered, or _tellUntold says what became of it.
    return false;
  }

  /** Put a customer's message on the disk until it is answered, see open-messages.js. */
  _writeDown(msg) {
    const recording = msg.voice || msg.audio;
    if (this._isStaffMessage(msg)) return null; // see _takeRequest
    const media = this.openMessages && describeTelegramMedia(msg);
    if (!media) return null;
    const { chatId, person, messageId, name, username, phone, text, fileId, what, contact, location } = media;
    let kind = { what, phone, contact, location }; // a photo, a contact: staff get the same note as without a crash
    if (msg.web_app_data) kind = { form: { data: msg.web_app_data.data, userId: String(msg.from?.id || '') } };
    else if (msg.text || recording) kind = { media: recording ? what : undefined };
    const track = this.openMessages.begin({
      channel: 'Telegram', chatId, person, messageId, uid: msg.uid, name, username, text: msg.text || text, fileId, ...kind
    });
    void track.written?.then((written) => { if (written) msg.safe?.(); });
    return track;
  }

  /**
   * After a restart Telegram can bring a message again. Answered then: nothing more to say.
   * Cut short then: staff have it, so the person gets the office number and no late answer.
   * A photo, a contact or a form is taken now instead: staff get it once however often it comes, and the reply says what became of it.
   */
  async _cameBefore(msg, track) {
    const earlier = await track?.earlier;
    if (!earlier) return false;
    logger.info('Telegram brought a message from before the restart again', { chatId: msg.chat.id, earlier });
    if (earlier === 'open') {
      if (!msg.text && !msg.voice && !msg.audio) return false;
      await this.bot.sendMessage(msg.chat.id, cutShortReply(msg.text || msg.caption));
      await track.finish();
    }
    return true;
  }

  /** The reply about something that went to staff. When it cannot be sent, the error says whether staff have it. */
  async _replyAbout(msg, reply, passed) {
    try {
      await this.bot.sendMessage(msg.chat.id, reply);
    } catch (error) {
      error.noted = { safe: passed };
      throw error;
    }
  }

  /** Photos, files, contacts and anything else without text. Never left unanswered. Resolves true when staff have it, or it is saved until they do. */
  async _handleMedia(msg) {
    const media = describeTelegramMedia(msg);
    if (!media) return true;
    let passed = false;
    logger.info('Telegram message without text received', { chatId: msg.chat.id, what: media.what });
    const reply = this.mediaHandler
      ? await this.mediaHandler({ ...media, uid: msg.uid, onOutcome: ({ ok, safe }) => { passed = Boolean(ok || safe); } })
      : `${SAFETY_FIRST}\n\nWe could not get your ${media.what} to our staff. Please call us at ${OFFICE_PHONE}.`;
    if (reply) await this._replyAbout(msg, reply, passed);
    return passed;
  }

  /** Resolves true when staff have the form, or it is saved until they do, or the person was told what to put right. */
  async _handleWebAppData(msg) {
    if (!this.webAppDataHandler) {
      throw new Error('Telegram Mini App fallback handler is unavailable');
    }

    const result = await this.webAppDataHandler({
      data: msg.web_app_data.data,
      chatId: String(msg.chat.id),
      userId: String(msg.from?.id || ''),
      messageId: String(msg.message_id || ''),
      uid: msg.uid,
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
      return true;
    }
    logger.info('Telegram Mini App request handled', {
      chatId: msg.chat.id,
      type: result?.type || 'unknown',
      reference: result?.reference || null,
      saved: result?.saved === true,
      alerted: result?.alerted === true
    });
    const passed = Boolean(result?.saved || result?.alerted);
    if (result?.saved && result.alerted) {
      await this._replyAbout(msg, `${safety}We saved your request and alerted our staff. `
        + `Reference: ${result.reference}. It is not booked until we confirm with you. `
        + `If it is urgent, call ${OFFICE_PHONE}.`, passed);
      return passed;
    }
    await this._replyAbout(msg, safety + (result?.saved
      ? `We saved your request (reference ${result.reference}) but could not alert our staff yet. Please call us at ${OFFICE_PHONE} so we know about it.`
      : `We could not save your request. Please call us at ${OFFICE_PHONE}.`), passed);
    return passed;
  }

  async _answer(chatId, response, track) {
    if (!response) return;
    await track?.replying?.();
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
      uid: msg.uid,
      username: msg.from?.username || '',
      fromName,
      source: 'telegram',
      messageType: 'text',
      saved: track?.saved,
      reply: async (text) => { await this.bot.sendMessage(chatId, text); }
    });

    await this._answer(chatId, response, track);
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
        uid: msg.uid,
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
      await this._answer(chatId, response, track);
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
    if (!this.ready) throw new Error(this.problem);
    await this.bot.sendMessage(chatId, message);
  }

  /** Copy a customer's own message, picture included, into another chat. */
  async forwardMessage(toChatId, fromChatId, messageId) {
    if (!this.ready) throw new Error(this.problem);
    await this.bot.forwardMessage(toChatId, fromChatId, messageId);
  }

  /** Why the bot cannot write in that chat, or null. Sends nothing. */
  async chatProblem(chatId) {
    try {
      const chat = await this.bot.getChat(chatId);
      if (chat?.type === 'private') return null;
      // Being able to see a chat is not being in it.
      const member = await this.bot.getChatMember(chatId, this.botId);
      if (['left', 'kicked'].includes(member.status)) return 'the bot is not a member of the staff chat';
      const mayWrite = member.status === 'administrator'
        ? chat.type !== 'channel' || member.can_post_messages === true
        : member.can_send_messages !== false && !(member.status === 'member' && chat.permissions?.can_send_messages === false);
      return mayWrite ? null : 'the bot is not allowed to write in the staff chat';
    } catch (error) {
      return `the bot cannot open the staff chat (${error.message})`;
    }
  }

  isReady() { return this.ready; }

  /** Take no new messages. Replies and staff notes still go out. What comes now is brought again after the restart. */
  stopReceiving() {
    this.stopped = true;
    void Promise.resolve(this.bot?.stopPolling()).catch(() => {});
  }

  async cleanup() {
    this.stopped = true;
    if (this.bot) {
      await this.bot.stopPolling();
      this.ready = false;
      logger.info('TelegramAdapter stopped');
    }
  }
}
