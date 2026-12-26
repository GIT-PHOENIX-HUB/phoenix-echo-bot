/**
 * Phoenix Echo Gateway - what to say when an answer ends in any way but a tool call
 *
 * The model can finish normally, decline, or run out of room. Asking again costs money
 * and gives the same result, so each ending gets one honest answer.
 */

import { OFFICE_PHONE } from './office.js';

const CUT_OFF = new Set(['max_tokens', 'model_context_window_exceeded']);
// Telegram takes 4096 characters. This leaves room for the closing line.
const CUSTOMER_ANSWER_MAX = 3500;

const NO_ANSWER = `I'm sorry, I can't help with that one here. Please call us at ${OFFICE_PHONE} and our staff will help you.`;
const UNFINISHED = `I'm sorry, I could not finish that answer. Please call us at ${OFFICE_PHONE} and our staff will help you.`;
const THE_REST = `That is as much as I can fit here. For the rest, please call us at ${OFFICE_PHONE}.`;

/** The part up to the last full sentence. A number before the stop is a list number or a price, not an ending. */
function wholeSentences(text) {
  return text.match(/^[\s\S]*[^\s\d][.!?](?=\s|$)/)?.[0].trim() || '';
}

export function customerFinishText(stopReason, text) {
  if (stopReason === 'refusal' || !text.trim()) return CUT_OFF.has(stopReason) ? UNFINISHED : NO_ANSWER;
  if (!CUT_OFF.has(stopReason) && text.length <= CUSTOMER_ANSWER_MAX) return text;
  const kept = wholeSentences(text.slice(0, CUSTOMER_ANSWER_MAX));
  return kept ? `${kept}\n\n${THE_REST}` : UNFINISHED;
}

export function operatorFinishText(stopReason, text) {
  if (stopReason === 'refusal') return 'The assistant declined to answer that. Please ask it another way.';
  if (CUT_OFF.has(stopReason)) return `${text}\n\n[The answer was cut off because it got too long. Ask for the next part.]`.trim();
  return text.trim() ? text : `The assistant stopped without an answer (${stopReason || 'no reason given'}).`;
}
