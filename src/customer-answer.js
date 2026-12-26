/**
 * Phoenix Echo Gateway - the 911 line on every answer a customer gets
 *
 * The one place all three channels (Telegram, WhatsApp, the app chat) ask the assistant.
 * The word rules miss some danger, and the assistant is told to start its answer with
 * DANGER_LINE when anyone may be in danger. So its answer is a second check: when it
 * raises danger the rules did not see, staff get the ordinary "please look" copy. When it
 * gives no answer there is no second check, so staff get the message itself.
 *
 * The line is added after the conversation is saved, so the assistant never reads it back.
 */
import { POSSIBLE_DANGER } from './alert-rules.js';
import { DANGER_LINE, NOT_ANSWERED } from './emergency.js';

/** Lower case, no accents, no markdown, one way of writing 911. Sentence marks stay. */
function plain(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f\u00ad\u200b-\u200d\ufeff]/g, '')
    .toLowerCase()
    .replace(/<[^<>]{1,20}>|\]\([^()]*\)/g, ' ')
    .replace(/[*_`~#>[\]]/g, ' ')
    .replace(/[“”«»]/g, '"')
    .replace(/’/g, "'")
    .replace(/\b9[\s.\u2010-\u2015-]?1[\s.\u2010-\u2015-]?1\b|\bnine[\s-]one[\s-]one\b|\bnueve[\s-](?:once|uno[\s-]uno)\b/g, '911')
    .replace(/\s+/g, ' ');
}
const words = (value) => plain(value).replace(/[^a-z0-9]+/g, ' ').trim();

// The line in English and the same line in Spanish. An answer may have only one of them.
const HALVES = DANGER_LINE.split(' / ');

/** The answer with the whole 911 line in it, once: what is missing goes at the end. */
export function withDangerLine(answer) {
  const said = words(answer);
  const missing = HALVES.filter((half) => !said.includes(words(half)));
  return missing.length > 0 ? `${answer}\n\n${missing.join(' / ')}` : answer;
}

const VERB = '(?:call|dial|phone|ring|contact|text|llam(?:e|en|a|ar)(?:le|les)?|marqu(?:e|en)|marca|marcar|comuniquese|hable|hablen)';
// The line itself, however it was reworded: "In danger? Get out and dial 911".
const LINE = /(?<!\bnot )\bin danger\b.{0,60}\b911\b|(?<!\bno esta )\ben peligro\b.{0,60}\b911\b/;
// To call for help, or to get out.
const INSTRUCTIONS = [
  new RegExp(`\\b${VERB}\\b[^.!?]{0,30}\\b911\\b`),
  /\b911 (?:first|now|right away|immediately|primero|ahora)\b/,
  /\b911: ?call\b/,
  /\b(?:evacuate|get (?:everyone|everybody|your family) (?:out|outside))\b/,
  /\b(?:leave|get out of) the (?:house|home|building|area) (?:now|immediately|right (?:now|away))\b/,
  /\b(?:evacuen?|salgan?) de (?:la casa|ahi|el edificio|inmediato)\b/,
  new RegExp(`\\b${VERB} (?:(?:the|your|an|a|al|local|los|las|una) ){0,3}(?:fire (?:department|dept)|emergency services|ambulance|bomberos|ambulancia|emergencias|servicios de emergencia)\\b`)
];
// 911 mentioned without telling anyone to call. Kept narrow on purpose: a copy too many costs a look, a missed one may cost a life.
const ONLY_MENTIONED = [
  // "You wrote 'call 911' in your note"
  /\byou(?:r [a-z]+)? (?:just )?(?:wrote|said|says|asked|typed|mentioned)[^.!?"]{0,20}"[^"]{0,200}"/g,
  // "You asked whether you should call 911", and never past a comma or a "so": that may be the answer.
  /\byou (?:asked|were asking|wanted to know|wondered) (?:if|whether|when|about)\b(?:(?!\b(?:so|please|now)\b)[^.!?:;,]){0,80}\b911\b/g,
  // "You do not need to call 911", but not "... unless you see smoke"
  /(?:\bno need|(?:\bnot|n't) (?:need|have|necessary|required))(?: for you)? to (?:call|dial) 911\b(?! unless)/g,
  /\b(?:do not|don't) (?:call|dial) 911\b(?! unless)/g,
  /\bno (?:es necesario|hace falta|necesita|tiene que|hay que) (?:llamar|marcar) al 911\b(?! a menos)/g
];

/** Did the assistant itself say that someone may be in danger? When it cannot be told, yes. */
export function raisesDanger(answer) {
  const said = plain(answer);
  if (LINE.test(said)) return true;
  const told = ONLY_MENTIONED.reduce((text, pattern) => text.replace(pattern, ' '), said);
  return INSTRUCTIONS.some((pattern) => pattern.test(told));
}

// A little under the 45 seconds the app chat waits, so nobody gives up before staff hear of it.
const ANSWER_WAIT_MS = 40_000;

/** What `work` resolves to, or a failure once `waitMs` has passed. */
async function inTime(work, waitMs) {
  let timer;
  const tooLong = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Assistant took too long')), waitMs);
  });
  try {
    return await Promise.race([work, tooLong]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ask the assistant, and give back what the person is to read.
 * @param {Function} handleMessage (session, text, context). It passes the assistant's own words to
 *   `context.onOwnWords`, because a cut-off or declined answer is replaced before it is returned.
 * @param {object} message
 * @param {'certain'|'possible'|'none'} message.danger what the word rules said, and the person was already warned of
 * @param {(what: string) => void} [message.alertStaff]
 * @param {boolean} [message.isStaff] operators and the staff chat get the answer untouched
 * Throws when there is no answer. `error.passedOn` is set when that made a staff copy of the message,
 * and `error.noted` is what became of the copy.
 */
export async function askAssistant(handleMessage, { session, text, context, danger = 'none', alertStaff, isStaff = false, waitMs = ANSWER_WAIT_MS }) {
  if (context.audience !== 'customer' || isStaff) return handleMessage(session, text, context);
  let ownWords;
  let answer;
  let failure;
  // After a danger warning staff have the message already.
  let noted;
  const tellStaff = (what) => { if (danger === 'none') noted = alertStaff?.(what); };
  const onOwnWords = (said) => {
    ownWords = said;
    // Too late for the customer, but not for staff.
    if (failure && raisesDanger(said)) tellStaff(POSSIBLE_DANGER);
  };
  const isBlank = (value) => !String(value ?? '').trim();
  try {
    answer = await inTime(handleMessage(session, text, { ...context, onOwnWords }), waitMs);
    if (isBlank(answer)) throw new Error('Assistant returned no answer');
  } catch (error) {
    failure = error;
  }
  // On the assistant's own words, so also when the answer was lost on the way, and before the line below is added.
  if (raisesDanger(ownWords ?? answer)) {
    tellStaff(POSSIBLE_DANGER);
  } else if (failure || isBlank(ownWords ?? answer)) {
    tellStaff(NOT_ANSWERED);
    if (failure && danger === 'none') failure.passedOn = true;
  }
  if (failure) {
    failure.noted = noted;
    throw failure;
  }
  // Someone just warned about this same message is not told twice.
  return danger === 'none' ? withDangerLine(answer) : answer;
}
