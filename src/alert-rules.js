/**
 * Phoenix Echo Gateway - how each staff alert is sent: which go first, which are gathered
 *
 * Worked out from the saved request, so an alert from before a restart is treated the same.
 */
import { NOT_ANSWERED, UNFINISHED, UNHEARD } from './emergency.js';
import { noteDanger, summaryLine } from './miniapp-notify.js';

export { NOT_ANSWERED, POSSIBLE_DANGER, UNFINISHED, UNHEARD } from './emergency.js';

export const DANGER_WORDS = 'emergency words';
export const PAST_LIMIT = 'message past the limit';
// On a staff copy: neither the answer nor a "Sorry" could be sent, so the person heard nothing.
export const UNSENT = 'message we could not send an answer to';

/**
 * Is the customer's own message copied after the note? Not the recordings gathered with
 * others: a copy of each would flood staff. They are saved, and the note says so.
 */
export const copiesFile = (request) => Boolean(request?.fileId) && request.channel === 'Telegram'
  && !(request.summaryOnly && (request.what === NOT_ANSWERED || request.what === UNFINISHED || UNHEARD.has(request.what)));

const LINE_GROUPS = { [NOT_ANSWERED]: 'not answered, a line each', [UNFINISHED]: 'unfinished, a line each' };

/**
 * - danger: goes ahead of everything else.
 * - look: possible danger, marked "please look". Goes ahead of every ordinary one.
 * - cost: how many Telegram messages it takes. A file is copied after its note.
 * - group: alerts with the same group can share one note. `burst` go at once each
 *   minute, then one note per `gap` (a part of a minute) holds what came in between.
 * - person: people take turns. This is the account someone is signed in with or writes from, for every way they
 *   can reach us together, and never something they typed.
 * - turn: danger takes turns too. `burst` go at once for each person, then one per `gap`, each in its own note.
 *   Only the words of one person's danger messages are gathered, as before. Nothing is dropped.
 * What is marked "please look" is never in one group with what is not, so it waits for no one else's note.
 *
 * @param {object} request what was saved
 * @param {string} [account] whose it is, saved beside it. Without it a chat counts as one person.
 */
export function alertRules(request, account) {
  const person = account || (request?.chatId ? `${request.channel} ${request.chatId}` : undefined);
  const level = noteDanger(request);
  const rules = {
    danger: level === 'certain',
    look: level === 'possible',
    cost: copiesFile(request) ? 2 : 1,
    person,
    size: String(request?.text || '').length + 150
  };
  // Past the hourly number of notes for one chat, or in an outage of the assistant: saved in full, and only a line of it is sent.
  if (request?.summaryOnly) {
    const look = level !== 'none';
    const group = `${LINE_GROUPS[request.what] || 'saved, a line each'}${look ? ', please look' : ''}`;
    return { ...rules, danger: false, look, group, burst: 1, gap: 1, size: summaryLine(request, 'PE-00000000').length + 1 };
  }
  if (rules.danger || request?.what === DANGER_WORDS) {
    const turn = person && `danger ${person}`;
    const words = request.what === DANGER_WORDS || request.what === PAST_LIMIT;
    return { ...rules, danger: true, look: false, turn, group: words ? turn : undefined, burst: 3, gap: 1 / 4 };
  }
  if (request?.what === PAST_LIMIT) return { ...rules, group: `past the limit${rules.look ? ', please look' : ''}`, burst: 1, gap: 1 };
  return rules;
}
