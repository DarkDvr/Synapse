// How long a turn may produce nothing at all before Synapse says so and stops.
//
// Two numbers, because the two kinds of provider fail differently:
//
//   * a local model is loading its weights. Six minutes, because a big model on a
//     busy machine is slow to load and this window is also the one that ends the
//     turn: three minutes fired on models that were still coming up (14 Dec).
//   * a cloud provider is a queue of someone else's servers. Ten minutes of
//     silence is normal at peak time, and the engine's own retries are activity
//     even when the transcript shows nothing. The caller measures this window
//     from the last engine event, not from the send.
//
// The words are plain on purpose: the note the operator reads says what happened
// and what it means, and never names a provider or an app.
export const LOCAL_LOAD_MS = 360_000;
export const CLOUD_SILENCE_MS = 600_000;

/** The window for a model: local loading time, or cloud patience. */
export function noResponseMs({ local = false } = {}) {
  return local ? LOCAL_LOAD_MS : CLOUD_SILENCE_MS;
}
