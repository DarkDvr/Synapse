// How fast a model was writing, measured from the stream it actually sent.
//
// The engine's per-turn timestamps cannot answer this. `time.created` is stamped
// before the engine assembles the request, so the window between it and the last
// streamed piece carries the prompt: on 27 Oct a turn the model server clocked at
// 72.8 tok/s read 28 once the transcript was 97k tokens, and the error grew as the
// run did. What is left, once both ends are pieces the model itself sent, is the
// writing.
//
// One step is a noisy sample (a small tool-call step is mostly overhead), so the
// card shows the run's average: every measured step's written tokens over the sum
// of those steps' streaming windows. Kept here rather than inline so the rule is
// testable without a browser.

/** Add one step to a run's tally. A step with no window, or that wrote nothing,
 *  is not a sample — it must not drag the average down with a fixed cost. */
export function addSample(tally, { written, ms }) {
  if (!Number.isFinite(written) || written <= 0) return tally;
  if (!Number.isFinite(ms) || ms < 400) return tally;
  const base = tally || { tokens: 0, ms: 0 };
  return { tokens: base.tokens + written, ms: base.ms + ms };
}

/** Tokens per second for a tally, or 0 while it is too small to mean anything. */
export function rateOf(tally, { minMs = 1000, minTokens = 40 } = {}) {
  if (!tally || tally.ms < minMs || tally.tokens < minTokens) return 0;
  return Math.round((tally.tokens / tally.ms) * 1000);
}

/** How many finished steps the card's recent average is taken over. */
export const RECENT_STEPS = 10;

/**
 * Add one finished step to a recent window, skipping what is not a sample.
 *
 * A step under a second or under the tally's token floor is mostly overhead, not a
 * rate: it would read as 400 tok/s beside a 166 tok/s chat. A repeated step id (a
 * transcript re-read after a page reload, or a replayed run event) is not added
 * twice. The window keeps the newest steps, weighted by their own tokens over time.
 */
export function addRecentStep(samples, step, { limit = RECENT_STEPS, minMs = 1000, minTokens = 40 } = {}) {
  const list = Array.isArray(samples) ? samples : [];
  if (!step || typeof step !== 'object') return list;
  const written = Number(step.written);
  const ms = Number(step.ms);
  if (!Number.isFinite(written) || written < minTokens) return list;
  if (!Number.isFinite(ms) || ms < minMs) return list;
  const id = String(step.id || '');
  if (id && list.some((s) => String(s?.id || '') === id)) return list;
  return [
    ...list,
    { id, written, ms, at: Number(step.at) || 0 },
  ].slice(-Math.max(1, limit));
}

/** Weighted tokens per second over a recent window of finished steps. */
export function recentRateOf(samples, opts) {
  const list = Array.isArray(samples) ? samples : [];
  let tokens = 0;
  let ms = 0;
  for (const s of list) {
    tokens += Number(s?.written) || 0;
    ms += Number(s?.ms) || 0;
  }
  return rateOf({ tokens, ms }, opts);
}

/**
 * One completed step's speed, from the engine's own record.
 *
 * The engine stamps the assistant step with the tokens it wrote and two moments:
 * `firstToken` and `streamed`. That pair is the model's writing time without the
 * request assembly `time.created` carries, and the token counts are **this step's**
 * (measured 6 Dec: 861, then 328, then 270 across three steps), not a session total.
 * A cloud turn has no provider endpoint to ask, so this is the one honest source.
 */
export function stepRateOf(tokens, time) {
  if (!tokens || typeof tokens !== 'object') return null;
  const written = (Number(tokens.output) || 0) + (Number(tokens.reasoning) || 0);
  const first = Number(time?.firstToken) || 0;
  const streamed = Number(time?.streamed) || 0;
  if (!written || !first || !streamed || streamed <= first) return null;
  const ms = streamed - first;
  if (ms < 400) return null;
  return { written, ms, tps: Math.round((written / ms) * 1000) };
}
