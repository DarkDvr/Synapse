// Enforce what the timer tool promises: the model stops after its receipt.
//
// OpenCode asks the model again after every tool result. A timer is a request to
// end the turn, but the tool itself only returns a receipt, so a model that reads
// it as a sleep keeps calling tools — and more timers — inside the same turn. The
// first call then wakes nobody until the turn finally ends.
//
// After a successful timer call, the next model request for that session receives
// no tools. The model can still answer in words, and the turn ends so the harness
// can arm the newest call. The suppression is consumed by that one request: the
// wake starts a new turn with every tool available again.
export const PLUGIN_ID = 'synapse.timer-stop';

/** The engine namespaces an MCP tool, so `synapse-timer_timer` ends in `_timer`. */
const TIMER_TOOL = /(^|[_:])timer$/i;

/**
 * The per-session guard, separated from the engine plugin wrapper so it can be
 * tested without booting an engine.
 */
export function createTimerStopGuard() {
  // Sessions whose timer tool just succeeded and whose next model request must
  // be their last step of this turn.
  const waiting = new Set();

  /** Record a successful timer call. Other tools and failed calls change nothing. */
  function after(event) {
    if (event?.status !== 'completed') return false;
    if (!TIMER_TOOL.test(String(event?.tool || ''))) return false;
    const sessionID = String(event?.sessionID || '');
    if (!sessionID) return false;
    waiting.add(sessionID);
    return true;
  }

  /** Remove every tool from exactly the next request of a waiting session. */
  function context(event) {
    const sessionID = String(event?.sessionID || '');
    if (!sessionID || !waiting.has(sessionID)) return false;
    waiting.delete(sessionID);
    const tools = event?.tools;
    if (!tools || typeof tools !== 'object') return false;
    for (const name of Object.keys(tools)) delete tools[name];
    return true;
  }

  /** Forget a session (tests and a disposed engine location). */
  function clear(sessionID = '') {
    if (sessionID) waiting.delete(String(sessionID));
    else waiting.clear();
  }

  return { after, context, clear, waiting: () => [...waiting] };
}

/** OpenCode V2 local plugin. It needs no package import: a plain definition loads. */
export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const guard = createTimerStopGuard();
    await ctx.tool.hook('execute.after', (event) => guard.after(event));
    try {
      await ctx.session.hook('context', (event) => guard.context(event));
    } catch {
      // An older engine without the model-request hook still has the clearer tool
      // description and receipt; the enforcement is simply unavailable there.
    }
  },
};
