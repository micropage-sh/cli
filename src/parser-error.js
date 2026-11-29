'use strict';

/**
 * Turn a failed /parse or /check response into one line for the user. The
 * build compiler answers errors as JSON `{ error: "<sentence>" }`; nginx or a
 * deploy in progress can answer with an HTML page instead, which is never
 * worth printing.
 */

function serverMessage(text) {
  try {
    const data = JSON.parse(text);
    if (data && typeof data.error === 'string' && data.error.trim()) return data.error.trim();
  } catch {
    // not JSON
  }
  return '';
}

function retryAfterSeconds(value) {
  const s = String(value ?? '').trim();
  if (!/^\d+$/.test(s)) return null;
  return Number(s);
}

function withRetryAfter(message, status, retryAfter) {
  if (status !== 429) return message;
  const seconds = retryAfterSeconds(retryAfter);
  if (seconds === null || /\b(try again|retry) in\b/i.test(message)) return message;
  const sep = /[.!?]$/.test(message) ? ' ' : '. ';
  return `${message}${sep}Try again in ${seconds} second${seconds === 1 ? '' : 's'}.`;
}

/**
 * The server's own sentence (plus the Retry-After wait on a 429), or '' when
 * the body carries no JSON error, so callers can pick their own fallback.
 */
function parserErrorDetail(status, text, retryAfter) {
  const msg = serverMessage(text);
  return msg ? withRetryAfter(msg, status, retryAfter) : '';
}

function parserErrorMessage(status, text, retryAfter) {
  return parserErrorDetail(status, text, retryAfter) || withRetryAfter(`Parser error (HTTP ${status})`, status, retryAfter);
}

/** Read a failed fetch Response and build an Error carrying `status`. */
async function parserError(res) {
  const text = await res.text().catch(() => '');
  const err = new Error(parserErrorMessage(res.status, text, res.headers?.get?.('retry-after')));
  err.status = res.status;
  return err;
}

module.exports = { parserError, parserErrorMessage, parserErrorDetail };
