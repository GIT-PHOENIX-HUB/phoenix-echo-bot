/**
 * Phoenix Echo Gateway - words that mean someone may be in danger
 *
 * The rules and the 911 wording live in danger-rules.js, which the mini app shares
 * byte for byte. That file is a plain page script, so it is read here by running it.
 *
 * Two levels. `certain`: the full 911 message and an urgent staff alert. `possible`: the
 * 911 line first and a normal staff copy marked "please look".
 */
import './danger-rules.js';

export const { dangerLevel, looksLikeEmergency, mayBeDanger, DANGER_LINE, SAFETY_FIRST, IF_NOW } = globalThis.PHOENIX_DANGER;

// The rules read the start and the end of a text. A long one is read in parts here, and
// only for someone who has signed in or is known to a channel: reading is the slow part.
const PART = 5000;
const MOST_PARTS = 14; // more than WhatsApp's longest message

/** The highest level found anywhere in a long message. */
export function dangerLevelOfAll(value) {
  const text = String(value ?? '');
  let level = dangerLevel(text);
  for (let part = 1; level !== 'certain' && part < MOST_PARTS && part * PART < text.length; part += 1) {
    // Parts overlap, so a sentence cut by one is whole in the next.
    const found = dangerLevel(text.slice(part * PART - 500, (part + 1) * PART));
    if (found !== 'none') level = found;
  }
  return level;
}

/** The first part of a text with danger words in it, about `size` long: a sentence where there is one. Empty when none is found. */
export function dangerPart(value, size = 200) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  const found = (part) => dangerLevel(part) !== 'none';
  const sentence = text.split(/(?<=[.!?]) /).find((part) => part.length <= size && found(part));
  if (sentence) return sentence;
  for (let start = 0; start < text.length; start += size / 2) {
    // From a whole word to a whole word: half a word can read like another one.
    const from = start === 0 ? 0 : text.indexOf(' ', start) + 1;
    if (start > 0 && from === 0) break;
    const cut = text.slice(from, from + size);
    const part = from + size < text.length && cut.includes(' ') ? cut.slice(0, cut.lastIndexOf(' ')) : cut;
    if (found(part)) return part;
  }
  return '';
}

// On a staff copy: the word rules, or the assistant, saw something that may be danger.
export const POSSIBLE_DANGER = 'possible danger, please look';

// On a staff copy: the assistant was down, too slow or gave nothing, so nobody has answered this.
export const NOT_ANSWERED = 'message the assistant did not answer';

// A recording nobody has listened to yet, so it might be about danger.
export const UNHEARD = new Set(['voice message', 'audio file']);

// On a staff copy: the bot stopped or crashed before this was finished.
export const UNFINISHED = 'message cut short when the bot stopped';

/** What goes in front of an answer: the full message, the short line, or nothing. */
export const warningFor = (level) => ({ certain: SAFETY_FIRST, possible: IF_NOW })[level] || '';
