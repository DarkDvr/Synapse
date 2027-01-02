// Compacting while the operator reads the answer.
//
// The engine compacts by itself when a prompt crosses its own ceiling, and that
// compaction always lands at the worst moment: the start of the operator's next
// turn, where it is a 30-120 second wait on a chat that has just been asked a
// question. The turn's end is the moment to pay for it instead — the answer is on
// screen, the chat is idle, and nobody is waiting on the model.
//
// "The next turn will most likely cause a compaction" is measurable, and needs no
// guess about the model: this conversation's own turns added N tokens each, and M
// tokens are left before the engine's trigger. When one turn's growth — plus half
// again, because the next turn is never smaller than the last — no longer fits in
// the room that is left, the next turn is going to cross it. Nothing here is a
// percentage of a window or a number copied from a model: the growth is read from
// the transcript's own token counts, and the trigger is the engine's own rule
// (`engineCompactAt`, src/runs.js).
//
// What this module does NOT decide: whether it is a good moment *now*. That is a
// question about the whole harness — a live run, Keep Building, another chat
// holding the local server — so the caller answers it (`blocked`). There is no
// schedule and no retry: the caller asks once, at a moment it can name (a turn
// ended and nothing was delegated), and a no is simply a no.
import { promptParts, engineCompactAt } from './runs.js';

/** How many of the newest turns are looked at for the growth figure. */
export const GROWTH_TURNS = 3;

/**
 * How much bigger than the last turn the next one is assumed to be.
 *
 * Half again. The estimate is the only guess in the rule, so it leans towards
 * compacting: a summary written a turn early costs one summary, and a turn that
 * crosses the ceiling costs the operator a minute of waiting at the keyboard.
 */
export const GROWTH_HEADROOM = 1.5;

/**
 * How much each finished turn added to the prompt, oldest first.
 *
 * A turn is the stretch between two of the engine's `idle` markers. Its growth is
 * the newest prompt inside it minus the prompt it started from — the previous
 * turn's own last step. A first turn has nothing to compare with and is not
 * counted; a turn the engine compacted inside is skipped, because its prompts
 * belong to two different contexts and their difference means nothing.
 */
export function turnGrowths(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const out = [];
  // The prompt size the current turn started from, and the newest one seen in it.
  let before = 0;
  let last = 0;
  let compacted = false;
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    if (m.type === 'compaction') {
      // A cancelled compaction changed nothing, so it is not a boundary.
      if (String(m.raw?.status || '') === 'failed') continue;
      // A compaction starts a new context. Growth from the turns before it
      // describes a conversation that no longer exists; keeping it would make
      // the fresh context a candidate for another compaction straight away.
      out.length = 0;
      before = 0;
      last = 0;
      compacted = true;
      continue;
    }
    if (m.type === 'assistant' && m.raw?.tokens) {
      const t = m.raw.tokens;
      const used = (Number(t.input) || 0) + (Number(t.cache?.read) || 0);
      if (used > 0) last = used;
      continue;
    }
    if (m.type !== 'idle') continue;
    if (!compacted && last > 0 && before > 0) out.push({ before, after: last, growth: Math.max(0, last - before) });
    // The next turn starts where this one ended, whether it was measured or not.
    if (last > 0) before = last;
    last = 0;
    compacted = false;
  }
  return out;
}

/**
 * Should this chat compact now, while its answer is being read?
 *
 * Returns the numbers the decision used, so the log line and a test can both say
 * why. `due` is false for every shape of "we cannot see it": no finished turn, no
 * prompt size (a compaction newer than the last step reports none), no window.
 *
 * @returns {{due: boolean, reason: string, used: number, room: number, left: number,
 *   growth: number, need: number}}
 */
export function idleCompactPlan({ messages, context } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const nothing = (reason) => ({ due: false, reason, used: 0, room: 0, left: 0, growth: 0, need: 0 });
  if (!list.length) return nothing('no transcript');
  // The turn has to be over. A live one is the operator's, and its own end will
  // ask again.
  if (list[list.length - 1]?.type !== 'idle') return nothing('the turn is still open');

  const parts = promptParts(list);
  const used = Number(parts.used) || 0;
  if (!used) return nothing(parts.pending ? `the context is ${parts.pending}` : 'no prompt size yet');

  const room = engineCompactAt({ context });
  if (!room) return nothing('no window for this model');

  const growths = turnGrowths(list).slice(-GROWTH_TURNS);
  const growth = growths.reduce((max, g) => Math.max(max, g.growth), 0);
  const left = room - used;
  // A context already past the engine's own trigger — which happens when the
  // engine keeps more tokens than the window can spare, so the compaction it just
  // wrote is bigger than its own ceiling — is a turn that will compact whatever
  // the last one grew by. No estimate needed, and no growth to measure.
  if (left <= 0) {
    return { due: true, reason: 'the context is already past the compaction point', used, room, left, growth, need: 0 };
  }
  if (!growth) return nothing('no finished turn to measure');

  // The next turn is assumed to be half again as big as the last one; the rule is
  // that even that does not fit.
  const need = Math.round(growth * GROWTH_HEADROOM);
  const due = left <= need;
  return {
    due,
    reason: due ? 'the next turn would cross it' : 'there is room',
    used,
    room,
    left,
    growth,
    need,
  };
}

/**
 * The moment to ask, and what has to be true for the compaction to run.
 *
 * One question, asked once: `consider`. It is called when a turn has ended and the
 * harness can see that nothing was delegated — the operator's own condition
 * ("the Architect has posted its report and stopped") rather than a timer. A no is
 * final for that moment; the next turn end asks again.
 */
export function createIdleCompactor({
  compact = async () => false,
  readMessages = async () => [],
  readSession = async () => null,
  contextFor = () => 0,
  // The harness-wide answer to "may it run now": a sentence when it may not.
  blocked = async () => null,
  enabled = () => true,
  log = console,
} = {}) {
  const running = new Map(); // sessionId -> promise
  // When the compaction began, for a page that opens while it is already running.
  // The chip and the row then show the real age instead of restarting the clock.
  const since = new Map();

  /** The compaction in flight for this chat, or a promise that is already done. */
  const settled = (sessionId) => running.get(String(sessionId || '')) || Promise.resolve();

  const quietlyCompacting = (sessionId) => running.has(String(sessionId || ''));
  const quietlyCompactingSince = (sessionId) => Number(since.get(String(sessionId || '')) || 0);

  const attempt = async (sessionId) => {
    if (!sessionId || !enabled() || running.has(sessionId)) return false;
    const messages = await readMessages(sessionId).catch(() => null);
    if (!Array.isArray(messages)) return false;
    const session = await readSession(sessionId).catch(() => null);
    if (!session) return false;
    const plan = idleCompactPlan({ messages, context: Number(contextFor(session)) || 0 });
    if (!plan.due) return false;
    const why = await Promise.resolve(blocked(sessionId, session)).catch(
      (err) => `it could not be checked (${err.message})`,
    );
    if (why) {
      log.info?.(`idle compaction not now for ${sessionId}: ${why}`);
      return false;
    }
    log.info?.(
      `compacting ${sessionId} while the answer is read: ${plan.used} of ${plan.room} tokens used, ` +
        `the last turns added up to ${plan.growth} and the next needs about ${plan.need}`,
    );
    const sinceAt = Date.now();
    const promise = Promise.resolve()
      .then(async () => {
        try {
          const ok = await compact(sessionId);
          if (ok === false) log.warn?.(`the idle compaction of ${sessionId} did not finish; nothing was written`);
          return ok;
        } catch (err) {
          // A compaction that could not run is not the chat's problem: the engine
          // still has its own trigger, and the next turn will compact where it
          // always did.
          log.warn?.(`the idle compaction of ${sessionId} failed: ${err.message}`);
          return false;
        }
      })
      .then(
        (value) => {
          running.delete(sessionId);
          since.delete(sessionId);
          return value;
        },
        (err) => {
          running.delete(sessionId);
          since.delete(sessionId);
          throw err;
        },
      );
    // Registered before anything can await it, so a send that arrives in the same
    // tick waits for the compaction rather than racing it.
    running.set(sessionId, promise);
    since.set(sessionId, sinceAt);
    return promise;
  };

  return {
    /**
     * A turn ended and nothing was delegated: ask, now. Answers whether a
     * compaction was started, not whether one was needed.
     *
     * The transcript is read here rather than taken from the caller: the operator
     * may have sent a message between the turn's end and this call, and a `user`
     * message at the tail is the one thing that makes the answer "no".
     */
    consider: (sessionId) => attempt(sessionId).then((done) => done !== false),
    settled,
    quietlyCompacting,
    quietlyCompactingSince,
    /** For a test: run one attempt now. */
    check: (sessionId) => attempt(sessionId),
    state: () => ({ running: [...running.keys()] }),
  };
}
