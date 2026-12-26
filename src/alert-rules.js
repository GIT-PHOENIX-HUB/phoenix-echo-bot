/**
 * Phoenix Echo Gateway - how each staff alert is sent: which go first, which are gathered
 *
 * Worked out from the saved request, so an alert from before a restart is treated the same.
 */
import { isEmergencyRequest } from './miniapp-notify.js';

export const DANGER_WORDS = 'emergency words';
export const PAST_LIMIT = 'message past the limit';

/**
 * - danger: goes ahead of everything else.
 * - cost: how many Telegram messages it takes. A file is copied after its note.
 * - group: alerts with the same group can share one note. `burst` go at once each
 *   minute, then one note per `gap` (a part of a minute) holds what came in between.
 * - person: when a note cannot hold everything, each person gets a place in turn.
 */
export function alertRules(request) {
  const from = `${request?.channel} ${request?.chatId}`;
  const rules = {
    danger: isEmergencyRequest(request),
    cost: request?.fileId && request.channel === 'Telegram' ? 2 : 1,
    person: from,
    size: String(request?.text || '').length + 150
  };
  if (request?.what === DANGER_WORDS) return { ...rules, danger: true, group: `danger ${from}`, burst: 3, gap: 1 / 4 };
  if (request?.what === PAST_LIMIT) return { ...rules, group: rules.danger ? `danger ${from}` : 'past the limit', burst: rules.danger ? 3 : 1, gap: rules.danger ? 1 / 4 : 1 };
  return rules;
}
