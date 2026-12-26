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
 * - person: when a note cannot hold everything, each person gets a place in turn.
 * What is marked "please look" is never in one group with what is not, so it waits for no one else's note.
 */
export function alertRules(request) {
  const from = `${request?.channel} ${request?.chatId}`;
  const level = noteDanger(request);
  const rules = {
    danger: level === 'certain',
    look: level === 'possible',
    cost: copiesFile(request) ? 2 : 1,
    // A form from the app has no chat, so its phone number tells people apart.
    person: request?.chatId ? from : `form ${request?.phone}`,
    size: String(request?.text || '').length + 150
  };
  // Past the hourly number of notes for one chat, or in an outage of the assistant: saved in full, and only a line of it is sent.
  if (request?.summaryOnly) {
    const look = level !== 'none';
    const group = `${LINE_GROUPS[request.what] || 'saved, a line each'}${look ? ', please look' : ''}`;
    return { ...rules, danger: false, look, group, burst: 1, gap: 1, size: summaryLine(request, 'PE-00000000').length + 1 };
  }
  if (request?.what === DANGER_WORDS) return { ...rules, danger: true, look: false, group: `danger ${from}`, burst: 3, gap: 1 / 4 };
  if (request?.what === PAST_LIMIT) return { ...rules, group: rules.danger ? `danger ${from}` : `past the limit${rules.look ? ', please look' : ''}`, burst: rules.danger ? 3 : 1, gap: rules.danger ? 1 / 4 : 1 };
  return rules;
}
