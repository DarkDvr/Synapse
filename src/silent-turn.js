// A turn that ended with nothing in it.
//
// The engine closes every turn by appending an `idle` message. The step before it
// usually carries words — an answer, a report, a question — or a tool call that did
// something. Occasionally it carries neither: the model streams its thinking and then
// simply stops. The transcript has nothing to read and nothing to act on, so the post
// ends where it ended, the composer comes back, and the work is not done. The operator
// has to type "continue" to get it moving again.
//
// Measured on 2 Dec 2026, twice in one Skyrim session, both times the same shape:
// `finish: "stop"`, 17.7k and 9.2k characters of reasoning, no text part, no tool
// part, and an `idle` whose outcome was `succeeded`. The engine was right — the model
// did stop — and Synapse was wrong in the only way it could be: it read a stopped
// turn as a finished one.
//
// A model stopping is not something the harness can prevent. What it can do is
// recognise the shape, and this module is that recognition. The watcher
// (src/turn-guard.js) calls it once per turn, and the API asks the same session to
// carry on in the harness's own voice (src/api.js, `carryOnAfterSilence`).
//
// What is *not* a silent stop:
//   - a turn that said any words at all, even "let me look";
//   - a turn that called any tool, even one that failed — it acted;
//   - a turn that was interrupted: the engine records `outcome: "interrupted"`;
//   - a step that finished with `finish: "error"`: the chat already has a card for it,
//     and a rescue would only hide it;
//   - a turn that has not closed yet: no `idle` message, or a step still streaming.

/** The engine's end-of-turn marker, or null when the turn is still open. */
export function turnClosed(messages, since = 0) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) return null;
  const idle = list[list.length - 1];
  if (idle?.type !== 'idle') return null;
  const at = Number(idle.created || 0);
  if (!at || at < Number(since || 0)) return null;
  return idle;
}

/** The last assistant step of the turn, or null when the turn has none. */
function lastStep(messages, since) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.type !== 'assistant') continue;
    const at = Number(m.created || 0);
    if (at && at < Number(since || 0)) return null;
    return m;
  }
  return null;
}

/**
 * Did this turn end without saying anything and without doing anything?
 *
 * @param {object[]} messages  the transcript, oldest first (`engine.getMessages`)
 * @param {{since?: number}} [options]  when the turn started; older messages are ignored
 * @returns {null | {at: number, stepId: string, finish: string|null, reasoningChars: number, work: boolean}}
 *   `work` is whether any earlier step in the same turn did something — a turn that
 *   never got started looks the same from here, and the log is the place to tell them
 *   apart.
 */
export function silentStop(messages, { since = 0 } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const idle = turnClosed(list, since);
  if (!idle) return null;
  const outcome = idle?.raw?.outcome;
  if (outcome && outcome !== 'succeeded') return null;
  const step = lastStep(list, since);
  if (!step) return null;
  // A step that has not finished is still streaming; the turn closed after it, so it
  // is complete in practice. Guard anyway: `completed` is the engine's own answer.
  if (!step.completed) return null;
  const parts = Array.isArray(step.parts) ? step.parts : [];
  if (parts.some((p) => p?.type === 'tool')) return null;
  if (parts.some((p) => p?.type === 'text' && String(p.text || '').trim())) return null;
  const finish = String(step?.raw?.finish || '') || null;
  if (finish === 'error') return null;
  const reasoningChars = parts
    .filter((p) => p?.type === 'reasoning')
    .reduce((n, p) => n + String(p.text || '').length, 0);
  const work = list.some(
    (m) => m?.type === 'assistant' && Number(m.created || 0) >= Number(since || 0) &&
      (m.parts || []).some((p) => p?.type === 'tool'),
  );
  return { at: Number(step.created || 0), stepId: String(step.id || ''), finish, reasoningChars, work };
}

/**
 * What the harness says to a session that stopped without a word.
 *
 * Three things, in the order a model needs them: whose words these are, what happened,
 * and what to do now. It is deliberately short — the turn it interrupts was already
 * long — and it gives the model a way out: if the work really is finished, one sentence
 * to the operator ends it properly, which is all the silent stop should have been.
 */
export function silentNudge() {
  return (
    '[harness] You ended that turn without a word: no message for the operator, and no tool call.\n' +
    'Synapse is asking you to carry on, from exactly where you were — the files and the ' +
    'transcript still hold the work you had done. Say what you are doing as you do it.\n' +
    'If the work is finished, or you need something from the operator, say that in one ' +
    'sentence instead of stopping silently.'
  );
}

/**
 * Did this turn stop right after a refusal the harness made itself?
 *
 * The engine ends the model's step when a call is refused ("Step interrupted"), and a
 * model that reads that as a wall simply stops talking — the run is over, with the work
 * half done, and the operator was never asked for the one step it could not take (5 Dec: a
 * `Stop-Process` refused by the kill guard, mid-plan). The refusal note explains the rule,
 * but nothing told the model that it could carry on, or that the operator was sitting right
 * there and could do that one step by hand.
 *
 * The shape: the turn closed, its last step called a tool that failed, the harness's own
 * refusal note follows that step, and no step came after the note.
 */
export function refusedStop(messages, { since = 0, requireNote = true } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const idle = turnClosed(list, since);
  if (!idle) return null;
  const outcome = idle?.raw?.outcome;
  if (outcome && outcome !== 'succeeded' && outcome !== 'interrupted') return null;
  const step = lastStep(list, since);
  if (!step) return null;
  const parts = Array.isArray(step.parts) ? step.parts : [];
  const failed = parts.some((p) => p?.type === 'tool' && /error|fail/i.test(String(p?.status || '')));
  if (!failed) return null;
  // The note the harness wrote about it, after the step and before the end of the turn.
  const at = list.indexOf(step);
  const after = at >= 0 ? list.slice(at + 1) : [];
  const note = after.find(
    (m) =>
      m?.type === 'synthetic' &&
      /^(PROHIBITED|permission refused)$/i.test(String(m?.description || '').trim()),
  );
  if (!note && requireNote) return null;
  if (!note) {
    // The gate knows a refusal just happened, so the note is not needed to believe it —
    // and the note is exactly the thing that may never have arrived (5 Dec).
    const later = after.filter((m) => m?.type === 'assistant');
    if (later.length) return null;
    return { at: Number(step.created || 0), stepId: String(step.id || ''), note: '', words: 0 };
  }
  // A step after the note means the model heard it and carried on: nothing to rescue.
  const later = after.slice(after.indexOf(note) + 1);
  if (later.some((m) => m?.type === 'assistant')) return null;
  return {
    at: Number(step.created || 0),
    stepId: String(step.id || ''),
    note: String(note?.description || ''),
    words: String(note?.text || '').length,
  };
}

/**
 * What the harness says to a session that stopped on a refusal.
 *
 * Whose decision it was, what still stands, and the two ways on: work another way, or ask
 * the person who is there to do that one step by hand. It is a message to the model, not a
 * card — an unattended run asks, keeps working, and finishes what it can.
 */
export function refusedNudge() {
  return (
    "[harness] That call was refused by Synapse's own policy, not by the operator. The refusal note above " +
    'says which rule and why; it is not a judgement of the work.\n' +
    'Find a better way — the files and the transcript still hold what you had done. Do not retry the refused ' +
    'call.\n' +
    'If you are stuck, ask the operator for help — if he is at the keyboard, he will help. Keep working on the ' +
    'rest meanwhile, and do not end the turn waiting.'
  );
}

/** The most turns in a row Synapse will rescue before it asks the operator instead. */
export const SILENT_RESCUES_MAX = 2;

/**
 * What Synapse does about it: ask the same session to carry on.
 *
 * Kept here rather than in `src/api.js` so the decision is testable without a server,
 * and so there is one place that knows how many times a chat may be rescued. The API
 * supplies the engine, the local-model lease and the way to watch the next turn.
 *
 * It asks in the harness's own voice (`synthetic`): the words are Synapse's, they are
 * in the transcript as Synapse, and they start a turn the way a timer's wake does.
 * Twice at most, consecutively — a model that stops silently three times is not going
 * to be talked round by a fourth, and then the operator is told instead. A turn that
 * ends with words resets the count, because that turn was a turn.
 */
export function createSilentRescue({
  engine,
  log = console,
  notify = null,
  // The local model server a model ref belongs to, or null for a cloud model
  // (`localServer` in src/local-lease.js). A rescue takes its turn like anyone else.
  localServerFor = () => null,
  lease = null,
  // Start watching the turn this rescue begins: (sessionId, dir, since) => void.
  watch = () => {},
  max = SILENT_RESCUES_MAX,
} = {}) {
  const rescued = new Map(); // sessionId -> rescues in a row
  // One rescue per refused step, whichever road reported it: the gate and the turn guard can
  // both see the same refusal, and two nudges into one chat read as a fault of their own.
  const rescuedSteps = new Set();

  const reset = (sessionId) => rescued.delete(sessionId);

  const countOf = (sessionId) => rescued.get(sessionId) || 0;

  async function carryOn({ sessionId, dir = '', silent = null, refused = null }) {
    if (refused?.stepId) {
      const key = `${sessionId}:${refused.stepId}`;
      if (rescuedSteps.has(key)) return { rescued: false, reason: 'already answered' };
      rescuedSteps.add(key);
    }
    // Which of the two rescues this is: a turn that said nothing, or a turn that stopped
    // on a refusal. The second gets the note that names the policy, the way on and the
    // operator if there is one.
    const text = refused ? refusedNudge() : silentNudge();
    const name = String(dir || '').split(/[\\/]/).filter(Boolean).pop() || sessionId;
    const done = countOf(sessionId);
    if (done >= max) {
      reset(sessionId);
      log?.warn?.(`${name}: the model stopped ${done + 1} turns in a row without a word; leaving it to the operator`);
      notify?.({
        kind: 'note',
        title: 'The Model Stopped Without A Word',
        body:
          `${name}: it has now ended ${done + 1} turns in a row with nothing said and nothing done. ` +
          `Synapse has asked it to carry on ${max === 1 ? 'once' : 'twice'}; it needs an instruction from you.`,
        ts: Date.now(),
      });
      return { rescued: false, reason: 'too many in a row', turns: done + 1 };
    }
    rescued.set(sessionId, done + 1);
    // The number is worth keeping: a long thinking block with no words after it is the
    // shape of this fault, and it is the first thing to look for in the log.
    log?.info?.(
      `${name}: the model ended its turn with nothing said and nothing done ` +
        `(${silent?.reasoningChars || 0} characters of thinking, finish=${silent?.finish || 'none'}) ` +
        `— asking it to carry on (${done + 1}/${max})`,
    );
    const start = () => {
      const startedAt = Date.now();
      engine
        .synthetic(sessionId, text, { description: refused ? 'carrying on after a refusal' : 'carrying on' })
        .then(() => {
          // The model may be local or in the cloud: its own window applies to the
          // turn this rescue starts.
          watch(sessionId, dir, startedAt, Boolean(server));
        })
        .catch((err) => {
          lease?.releaseSession?.(sessionId);
          log?.warn?.(`${name}: could not ask the model to carry on: ${err.message}`);
          notify?.({
            kind: 'note',
            title: 'The Model Stopped Without A Word',
            body: `${name}: it ended a turn with nothing said, and asking it to carry on failed — ${err.message}`,
            ts: Date.now(),
          });
        });
    };
    // It does not wait long for the server: a rescue queued behind an hour of another
    // project's work is not a rescue, and the chat already shows that the turn ended.
    const session = await engine.getSession(sessionId).catch(() => null);
    const server = localServerFor(session?.model || '');
    if (!server || !lease) {
      start();
      return { rescued: true, turns: done + 1 };
    }
    const held = await lease.acquire({
      serverKey: server.key,
      label: server.label,
      sessionId,
      holder: `${name} - carrying on`,
      dir,
      kind: 'send',
      waitMs: 1,
    });
    if (!held) {
      log?.info?.(`${name}: ${server.label} is busy with another turn, so the model was not asked to carry on`);
      return { rescued: false, reason: 'the local server is busy', turns: done + 1 };
    }
    start();
    return { rescued: true, turns: done + 1 };
  }

  return { carryOn, reset, countOf };
}
