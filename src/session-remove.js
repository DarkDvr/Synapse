// The one message deletion Synapse offers: remove the operator's last prompt and
// everything the engine wrote after it.
//
// The engine has no "delete this message" route. It has a revert boundary: stage a
// message id, then commit, and every message at or after that id is deleted. A
// boundary in the middle would take every later message with it, so the UI's only
// safe unit is the suffix that starts at the last operator prompt.
//
// This helper is deliberately pure: the server and its tests both call it with the
// transcript the engine returned. It decides what a "last exchange" is, not whether
// the session is idle — that is the API's job before it stages anything.

const HARNESS = /^\s*\[harness\]/i;
const STEER_OR_HARNESS = /^\s*\[(?:steer|harness)\]/i;

/** Is this the harness speaking through a user-role message?
 *
 *  The background-shell mirror is written as a user message — the engine has no
 *  synthetic role for a mid-turn note — so `[harness] …` is the harness, not the
 *  operator, and it must not be read as a steer inside the turn. */
export function harnessNote(message) {
  return message?.type === 'user' && HARNESS.test(String(message.text || ''));
}

/** A user message the operator typed, not a steer or a harness note. */
function operatorPrompt(message) {
  return (
    message?.type === 'user' &&
    Boolean(message.id) &&
    !STEER_OR_HARNESS.test(String(message.text || '')) &&
    !String(message.id).startsWith('local-')
  );
}

/**
 * The suffix that "remove last exchange" would delete, or why it cannot.
 *
 * Returns `{ ok: true, messageID, count, notes }`, or `{ ok: false, reason }`.
 * `count` is every engine message at/after the boundary, including idle markers:
 * that is what the engine's commit removes. `notes` is how many harness notes
 * (`synthetic`, or a `[harness]` user message) are inside it — they go with the turn,
 * so the confirmation says so rather than the button pretending they are not there.
 */
export function lastExchange(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let at = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (operatorPrompt(list[i])) {
      at = i;
      break;
    }
  }
  if (at < 0) return { ok: false, reason: 'there is no exchange to remove' };

  const prompt = list[at];
  const after = list.slice(at + 1);
  // A steer is the operator's own words inside the same turn. Removing from the
  // original prompt would take them too, so the prompt is not the whole exchange.
  // A `[harness]` note is *not* the operator's: the background-shell mirror writes
  // one on every turn that starts a background command, and counting it as a steer
  // took the button away for those turns entirely (reported 29 Nov).
  if (after.some((m) => m?.type === 'user' && !harnessNote(m))) {
    return { ok: false, reason: 'the last turn has a steer after its prompt' };
  }
  // A compaction is the conversation's own structure: the turn's removal would take
  // the record of the summary with it and leave the transcript claiming a context
  // that no longer exists.
  if (after.some((m) => m?.type === 'compaction')) {
    return { ok: false, reason: 'the last turn contains a compaction' };
  }
  // A refusal from the protected list is the one harness line that must survive an
  // undo: it is the record that something protected was tried.
  if (
    after.some(
      (m) => m?.type === 'synthetic' && String(m?.description || '').trim().toUpperCase() === 'PROHIBITED',
    )
  ) {
    return { ok: false, reason: 'the last turn contains a refusal from the protected list' };
  }
  if (after.some((m) => m?.type === 'assistant' && (m.completed === false || m.completed == null))) {
    return { ok: false, reason: 'the last turn is still being written' };
  }
  if (after.some((m) => String(m?.id || '').startsWith('local-'))) {
    return { ok: false, reason: 'the last turn has a message that has not reached the engine' };
  }

  return {
    ok: true,
    messageID: String(prompt.id),
    count: list.length - at,
    notes: after.filter((m) => m?.type === 'synthetic' || harnessNote(m)).length,
  };
}
