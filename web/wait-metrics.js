// One local server's live counter, polled only while a turn is waiting.
//
// This is a capability probe as much as a data feed: a server without `/metrics`
// answers 404 once, the poll stops, and the waiting line keeps the engine's own
// generic state. Nothing here is allowed to turn a failed probe into a claim
// about the model.
//
// A *slow* probe is not the same as a route that is not there. A server loading a
// large model can miss a one-second deadline and still be working, so only a
// definitive answer ends the feed; a timeout is retried, backing off so a wedged
// server is not hammered.
import { api } from './api.js';

let timer = 0;
let run = 0;

/** Stop the current feed. A late answer is ignored by the run counter. */
export function stopWaitMetrics() {
  run += 1;
  if (timer) clearTimeout(timer);
  timer = 0;
}

/**
 * Start a feed for `providerId`.
 *
 * `onUpdate` is called with the normalised shape from `src/provider-live.js`.
 * The first call happens immediately, so a server that is already prefilling
 * shows its count without waiting a whole second.
 */
export function startWaitMetrics(providerId, onUpdate) {
  stopWaitMetrics();
  const id = String(providerId || '').trim();
  if (!id || typeof onUpdate !== 'function') return;
  const mine = run;
  let delay = 1000;
  let inFlight = false;

  const schedule = () => {
    if (mine !== run) return;
    timer = setTimeout(poll, delay);
  };

  const poll = async () => {
    if (mine !== run || inFlight) return;
    inFlight = true;
    let out;
    try {
      out = await api('GET', `/api/providers/live?id=${encodeURIComponent(id)}`);
    } catch (err) {
      out = { ok: false, reachable: false, retry: true, reason: String(err?.message || err) };
    } finally {
      inFlight = false;
    }
    if (mine !== run) return;
    onUpdate(out);
    // The route itself is missing (an older server), the provider is not one of
    // ours, or the server answered "I do not speak this" — there is nothing to
    // poll for. The engine's line is the fallback.
    if (out && out.permanent) {
      stopWaitMetrics();
      return;
    }
    delay = out && out.ok ? 1000 : Math.min(5000, delay + 1000);
    schedule();
  };

  poll();
}
