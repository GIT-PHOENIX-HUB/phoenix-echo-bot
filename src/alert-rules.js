/**
 * Phoenix Echo Gateway - how each staff alert is sent: which go first, which are gathered
 *
 * Worked out from the saved request, so an alert from before a restart is treated the same.
 */
import { NOT_ANSWERED } from './emergency.js';
import { isEmergencyRequest, noteDanger } from './miniapp-notify.js';

export { NOT_ANSWERED, POSSIBLE_DANGER } from './emergency.js';

export const DANGER_WORDS = 'emergency words';
export const PAST_LIMIT = 'message past the limit';

/**
 * Is the customer's own message copied after the note? Not the recordings gathered in an
 * outage: staff have the words of those, and a copy of each would flood them.
 */
export const copiesFile = (request) => Boolean(request?.fileId) && request.channel === 'Telegram'
  && !(request.summaryOnly && request.what === NOT_ANSWERED);

/**
 * - danger: goes ahead of everything else.
 * - cost: how many Telegram messages it takes. A file is copied after its note.
 * - group: alerts with the same group can share one note. `burst` go at once each
 *   minute, then one note per `gap` (a part of a minute) holds what came in between.
 * - person: when a note cannot hold everything, each person gets a place in turn.
 * - first: goes in the group's next note, in front of the others in it.
 * Possible danger is an ordinary alert: staff see it marked "please look", in its turn.
 */
export function alertRules(request) {
  const from = `${request?.channel} ${request?.chatId}`;
  const rules = {
    danger: isEmergencyRequest(request),
    cost: copiesFile(request) ? 2 : 1,
    person: from,
    size: String(request?.text || '').length + 150
  };
  // Past the hourly number of notes for one chat, or in an outage of the assistant: saved in full, and only a line of it is sent.
  if (request?.summaryOnly) {
    const group = request.what === NOT_ANSWERED ? 'not answered, a line each' : 'saved, a line each';
    return { ...rules, danger: false, first: noteDanger(request) !== 'none', group, burst: 1, gap: 1, size: 260 };
  }
  if (request?.what === DANGER_WORDS) return { ...rules, danger: true, group: `danger ${from}`, burst: 3, gap: 1 / 4 };
  if (request?.what === PAST_LIMIT) return { ...rules, group: rules.danger ? `danger ${from}` : 'past the limit', burst: rules.danger ? 3 : 1, gap: rules.danger ? 1 / 4 : 1 };
  return rules;
}
