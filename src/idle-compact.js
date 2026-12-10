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
// tokens are left before the engine's trigger. When one turn's growth no longer
// fits in the room that is left, the next turn is going to cross it. Nothing here
// is a percentage of a window or a number copied from a model: the growth is read
// from the transcript's own token counts, and the trigger is the engine's own
// rule (`engineCompactAt`, src/runs.js).
//
// What this module does NOT decide: whether it is a good moment *now*. That is a
// question about the whole harness — a live run, Keep Building, another chat
// holding the local server — so the caller answers it (`blocked`) and this module
// only retries for a while and then leaves it alone.
import { promptParts, engineCompactAt } from './runs.js';

/** How many of the newest turns are looked at for the growth figure. */
export const GROWTH_TURNS = 3;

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
 * @returns {{due: boolean, reason: string, used: number, room: number, left: number, growth: number}}
 */
export function idleCompactPlan({ messages, context } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const nothing = (reason) => ({ due: false, reason, used: 0, room: 0, left: 0, growth: 0 });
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
  if (!growth) return nothing('no finished turn to measure');

  const left = room - used;
  return { due: left <= growth, reason: left <= growth ? 'the next turn would cross it' : 'there is room', used, room, left, growth };
}

/**
 * The scheduler: when to try, and what has to be true for the compaction to run.
 *
 * `delays` are the moments a check happens after a turn ends. The first is short —
 * the common case is a chat that is already idle — and the later ones give a
 * workflow time to start its next task or to wind down (Multi: a run that is
 * starting must not be compacted around, and one that is finishing must not be
 * mistaken for it).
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
  delays = [4_000, 15_000, 40_000],
  timers = { setTimeout, clearTimeout },
} = {}) {
  const scheduled = new Map(); // sessionId -> timer
  const running = new Map(); // sessionId -> promise

  /** The compaction in flight for this chat, or a promise that is already done. */
  const settled = (sessionId) => running.get(String(sessionId || '')) || Promise.resolve();

  const quietlyCompacting = (sessionId) => running.has(String(sessionId || ''));

  const planFor = async (sessionId, messages) => {
    const session = await readSession(sessionId).catch(() => null);
    if (!session) return { session: null, plan: idleCompactPlan({ messages, context: 0 }) };
    const context = Number(contextFor(session)) || 0;
    return { session, plan: idleCompactPlan({ messages, context }) };
  };

  const run = async (sessionId, dir, attempt, plan) => {
    log.info?.(
      `compacting ${sessionId} while the answer is read: ${plan.used} of ${plan.room} tokens used, ` +
        `the last turns added up to ${plan.growth}`,
    );
    try {
      const ok = await compact(sessionId);
      if (ok === false) log.warn?.(`the idle compaction of ${sessionId} did not finish; nothing was written`);
      return ok;
    } catch (err) {
      // A compaction that could not run is not the chat's problem: the engine still
      // has its own trigger, and the next turn will compact where it always did.
      log.warn?.(`the idle compaction of ${sessionId} failed: ${err.message}`);
      return false;
    }
  };

  const attemptNow = async (sessionId, dir, attempt) => {
    if (running.has(sessionId)) return;
    const messages = await readMessages(sessionId).catch(() => null);
    if (!Array.isArray(messages)) return;
    const { session, plan } = await planFor(sessionId, messages);
    if (!session) return;
    // Re-decided here, not remembered: the operator may have sent a message, or the
    // engine may have compacted on its own, since the turn ended.
    if (!plan.due) return;
    const why = await Promise.resolve(blocked(sessionId, dir, session)).catch(
      (err) => `it could not be checked (${err.message})`,
    );
    if (why) {
      if (attempt + 1 < delays.length) {
        schedule(sessionId, dir, attempt + 1);
      } else {
        log.info?.(`idle compaction left alone for ${sessionId}: ${why}`);
      }
      return;
    }
    const promise = Promise.resolve()
      .then(() => run(sessionId, dir, attempt, plan))
      .then(
        (value) => {
          running.delete(sessionId);
          return value;
        },
        (err) => {
          running.delete(sessionId);
          throw err;
        },
      );
    // Registered before anything can await it, so a send that arrives in the same
    // tick waits for the compaction rather than racing it.
    running.set(sessionId, promise);
    return promise;
  };

  function schedule(sessionId, dir, attempt) {
    const wait = Number(delays[attempt]) || 0;
    const timer = timers.setTimeout(() => {
      scheduled.delete(sessionId);
      attemptNow(sessionId, dir, attempt).catch((err) => log.warn?.(`idle compaction check failed: ${err.message}`));
    }, wait);
    timer?.unref?.();
    scheduled.set(sessionId, timer);
  }

  return {
    /**
     * A turn just ended normally. Answers whether a check was scheduled; the
     * caller does not wait for the compaction itself, which happens a moment later
     * and reports through `log`.
     */
    async consider(sessionId, dir, messages) {
      if (!sessionId || !enabled()) return false;
      if (scheduled.has(sessionId) || running.has(sessionId)) return false;
      const { session, plan } = await planFor(sessionId, messages);
      if (!session || !plan.due) return false;
      if (scheduled.has(sessionId) || running.has(sessionId)) return false;
      log.info?.(
        `${sessionId}: the next turn would cross the compaction point ` +
          `(${plan.used} used, ${plan.left} left, a turn adds ${plan.growth})`,
      );
      schedule(sessionId, dir, 0);
      return true;
    },
    settled,
    quietlyCompacting,
    /** For a test: run one check now, at a named attempt. */
    check: (sessionId, dir = '', attempt = 0) => attemptNow(sessionId, dir, attempt),
    state: () => ({ scheduled: [...scheduled.keys()], running: [...running.keys()] }),
  };
}
