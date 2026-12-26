/**
 * Phoenix Echo Gateway - words that mean someone may be in danger
 *
 * The rules and the 911 wording live in danger-rules.js, which the mini app shares
 * byte for byte. That file is a plain page script, so it is read here by running it.
 */
import './danger-rules.js';

export const { looksLikeEmergency, DANGER_LINE, SAFETY_FIRST } = globalThis.PHOENIX_DANGER;
