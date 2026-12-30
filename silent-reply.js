// silent-reply: honor the OpenClaw NO_REPLY control token in announce lanes.
//
// OpenClaw treats a final reply that is only the token NO_REPLY as authored
// silence: the gateway's `isSilentReplyText` (src/auto-reply/tokens.ts) trims
// the text, upper-cases it, and compares it to the token, and a run that ends
// that way delivers nothing. The scheduler dispatches runs through the
// gateway's chat-completions lane, which resolves the run's reply text
// verbatim — the classification is not part of that contract — so without this
// module a job that ends with NO_REPLY posts the literal token to its channel.
//
// This module mirrors the gateway's classification exactly, at the single
// point where the scheduler assembles an announce delivery: a delivered body
// that is only the token (any case, surrounding whitespace ignored) means the
// run chose silence, and the announce is skipped like any other skipDelivery.
// Everything else — prose with a stray token, a report that merely mentions
// NO_REPLY, empty replies and the gateway's empty-reply filler — is delivered
// exactly as before. Silence requires success: a failed or errored run is
// never silenced, so a broken job stays visible.

export const SILENT_REPLY_TOKEN = 'NO_REPLY';

/**
 * Mirror of the gateway's silent-reply classification.
 *
 * @param {string|null|undefined} text - A candidate delivered body.
 * @returns {boolean} true when the text is only the NO_REPLY control token.
 */
export function isSilentReplyText(text) {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  return trimmed.length === SILENT_REPLY_TOKEN.length
    && trimmed.toUpperCase() === SILENT_REPLY_TOKEN;
}
