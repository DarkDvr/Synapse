/**
 * The gate tells somebody when the policy refuses a call.
 *
 * A refusal ends the model's step, and the engine often ends the *turn* with it — so the
 * one thing that would let the chat carry on is a watcher that knows a refusal just
 * happened. The gate is built in `src/index.js` and the rescue lives in `src/api.js`, which
 * is built later; this is the smallest thing that connects them without either importing
 * the other.
 *
 * Not the refusal note: that goes to the model, is one `synthetic` away from being lost, and
 * on 4–5 Dec it was lost twice without a word in the log. This is the harness's own record.
 */
let handler = null;

/** Who to tell. One handler, set once at boot; a second call replaces it. */
export function setRefusalHandler(fn) {
  handler = typeof fn === 'function' ? fn : null;
}

/** A refusal just happened: `{sessionId, dir, scope, reason, at}`. Never throws. */
export function reportRefusal(info) {
  if (!handler) return false;
  try {
    handler(info || {});
    return true;
  } catch {
    // A watcher that fails must not fail the refusal it was told about.
    return false;
  }
}
