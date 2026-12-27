/**
 * Phoenix Echo Gateway - an operator's request that a crash or a stop cut short, as the assistant sees it later
 *
 * The request is in the conversation before the assistant is asked, and its answer only at the end. Without a word after it,
 * the assistant would find an open request in front of the next message, and has the tools to do it.
 */

export const CUT_SHORT = 'This was cut short. Parts of it may have been done. Do not do it unless asked again.';

const toolCalls = ({ role, content }) => (role === 'assistant' && Array.isArray(content) ? content.filter((block) => block?.type === 'tool_use') : []);

const isAnswer = (entry) => entry.role === 'assistant' && toolCalls(entry).length === 0;
const isToolResult = ({ content }) => Array.isArray(content) && content.some((block) => block?.type === 'tool_result');

/** The requests without an answer: the number of each and the place of its last entry. `running` has those that are being answered now. */
function openRequests(entries, running) {
  const last = new Map();
  const open = [];
  entries.forEach((entry, at) => {
    if (entry?.cutShort) return;
    if (entry?.requestId) {
      last.set(entry.requestId, at);
      return;
    }
    // Older versions saved no numbers. There a request goes on with what the assistant did for it, up to the next entry of another one.
    if (entry?.role !== 'user' || isToolResult(entry)) return;
    let end = at;
    for (let next = entries[at + 1]; next && !next.requestId && (next.role === 'assistant' || isToolResult(next)); next = entries[end + 1]) end += 1;
    if (!isAnswer(entries[end])) open.push([`older-${entry.ts}`, end]);
  });
  for (const [requestId, at] of last) {
    // Older versions saved an error without the number of its request.
    const next = entries[at + 1];
    if (!isAnswer(entries[at]) && !running.has(requestId) && !(next?.role === 'assistant' && !next.requestId)) open.push([requestId, at]);
  }
  return open;
}

/** The lines that are still to be saved. Each request gets one, however often this is asked. */
export function missingCutShortLines(entries, running, ts = new Date().toISOString()) {
  const saved = new Set(entries.filter((entry) => entry?.cutShort).map(({ requestId }) => requestId));
  return [...new Map(openRequests(entries, running)).keys()].filter((requestId) => !saved.has(requestId))
    .map((requestId) => ({ role: 'assistant', content: CUT_SHORT, ts, requestId, cutShort: true }));
}

/**
 * The conversation with the line right after each request it is about, saved or not. In the file it can stand further down,
 * when two were cut short together. A tool call without its result gets one, because the AI provider refuses it otherwise.
 */
export function withCutShortLines(entries, running) {
  const places = new Set(openRequests(entries, running).map(([, at]) => at));
  return entries.flatMap((entry, at) => {
    if (entry?.cutShort) return [];
    if (!places.has(at)) return [entry];
    const results = toolCalls(entry).map(({ id }) => ({ type: 'tool_result', tool_use_id: id, content: CUT_SHORT, is_error: true }));
    return [entry, ...(results.length > 0 ? [{ role: 'user', content: results }] : []), { role: 'assistant', content: CUT_SHORT }];
  });
}
