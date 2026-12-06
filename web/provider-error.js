// What a provider failure means, in the operator's words.
//
// The engine's sentences are written for a log — "OpenAI Chat stream ended without
// finish_reason", "ECONNREFUSED: Unable to connect. Is the computer able to access
// the url?" — and neither says which server, whether it restarted, or what to do
// next. This module turns the shapes measured so far into one plain sentence under
// the red block. The original stays above it: it is the evidence.
//
// Pure on purpose: no DOM, no state, no provider names. The caller passes what it
// knows about the model's own server, and a shape nobody has seen yet returns null
// so the chat says nothing rather than guessing.

const clean = (text) => String(text || '').replace(/\s+/g, ' ').trim();

/**
 * @param {string} text  the engine's error sentence
 * @param {{name?: string, baseURL?: string}} [server]  the model's provider
 * @returns {string|null} one sentence, or null when the error already speaks for itself
 */
export function explainProviderError(text, { name = '', baseURL = '' } = {}) {
  const said = clean(text);
  if (!said) return null;

  const who = clean(name) || 'The model server';
  const where = clean(baseURL)
    .replace(/^https?:\/\//i, '')
    .replace(/\/v1\/?$/i, '')
    .replace(/\/+$/, '');
  const at = where ? ` at ${where}` : '';

  if (/econnrefused|unable to connect|connection refused|connect(?:ion)? failed/i.test(said)) {
    return `${who}${at} is not answering. Start it, then send the message again.`;
  }
  if (/stream ended without finish_reason|without finish_reason/i.test(said)) {
    return `${who} closed the connection before the answer finished. It may have restarted - send the message again.`;
  }
  if (/econnreset|socket hang up|broken pipe|connection reset/i.test(said)) {
    return `The connection to ${who}${at} dropped mid-answer. Send the message again.`;
  }
  if (/etimedout|timed out|timeout/i.test(said)) {
    return `${who}${at} did not answer in time. It may be loading a model, or overloaded.`;
  }
  if (/fetch failed|network|enotfound|eai_again/i.test(said)) {
    return `${who}${at} could not be reached. Check that it is running, and that its address is right.`;
  }
  if (/not available in your country/i.test(said)) {
    return 'The provider refuses this model from this country. Pick a different model for the Architect.';
  }
  if (/no such model|model not found|unknown model|does not exist/i.test(said)) {
    return `${who} does not offer that model any more. Pick another model in the card.`;
  }
  if (/unauthori[sz]ed|invalid api key|authentication failed|forbidden/i.test(said)) {
    return `${who} refused the key. Check it in Settings > Providers.`;
  }
  return null;
}
