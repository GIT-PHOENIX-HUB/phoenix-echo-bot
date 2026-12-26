/**
 * Phoenix Echo Gateway - words that mean someone may be in danger
 *
 * Errs toward showing the warning: an unneeded one costs a moment, a missed one
 * can cost a life. The mini app (app.js) uses the same patterns, and its fit test
 * checks that both give the same answer.
 */
import { OFFICE_PHONE } from './office.js';

const ALARM = /\b(?:smoke|fire|co|carbon monoxide|gas)(?:\s*(?:\/|and|&)\s*(?:smoke|co|carbon monoxide))?\s*(?:detector|alarm|sensor)s?\b/g;
const ALARM_SOUNDING = /going off|goes off|went off|sounding|ringing|beeping|chirping|blaring/;
const HARMLESS = /\bfire\s?(?:place|pit|wood)s?\b|\bfire(?:-|\s)rated\b|\bfires? up\b|\bspark\s?plugs?\b|\bburn(?:ed|t)[\s-]out\b/g;
const DANGER = [
  /\bsmok(?:e|es|ed|ey|y|ing)\b|\bfires?\b|\bflam(?:e|es|ing)\b|\bburn(?:s|ing|ed|t)\b|\bscorch/,
  /\bspark(?:s|ed|y|ing)?\b|\barcing\b|\bmelt(?:s|ed|ing)\b|\bexplo(?:de|ded|ding|sion)/,
  /\bshock(?:s|ed|ing)?\b|\belectrocut|\bzapped\b|\bcarbon monoxide\b|\b911\b/,
  /\b(?:down(?:ed)?|fallen|hanging|live|exposed)\s+(?:power\s?|electric(?:al)?\s)?(?:line|wire|cable)s?\b/,
  /\b(?:line|wire|cable|pole)s?\s+(?:(?:is|are|has|have|just)\s+)*(?:down|fell|fallen|came down)\b/,
  /\bgas\s+(?:smell|leak|odou?r)|\b(?:smell|odou?r)\w*\s+(?:\w+\s+){0,2}(?:gas|propane)\b|\b(?:gas|propane)\b.{0,15}\bleak|\bleak\w*\s+(?:gas|propane)\b/,
  /\b(?:humo|fuego|incendio|chispas?|quemad[oa]|quemando|emergencia)\b|\b(?:olor|huele) a gas\b/
];

export function looksLikeEmergency(value) {
  let text = String(value ?? '').toLowerCase();
  // An alarm that is sounding is a danger by itself. One to buy or fit is not.
  if (text.search(ALARM) !== -1 && ALARM_SOUNDING.test(text)) return true;
  text = text.replace(ALARM, ' ');
  text = text.replace(HARMLESS, ' ');
  return DANGER.some((pattern) => pattern.test(text));
}

export const SAFETY_FIRST = '⚠️ Smoke, fire, sparks, a shock, a downed line or a gas smell? '
  + `Leave the area now and call 911 first. Once you are safe, call us at ${OFFICE_PHONE}.`;
