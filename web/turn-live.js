// Is the open session's own turn still running?
//
// Two answers exist and both are needed. `state.busy` is the page's event flag: up on
// `execution.started`, down when the turn ends. The newest message is the engine's own
// record: an assistant message without `completed` is one it will still add to. A page
// opened mid-turn has the message before it has the event, and a turn that ended while
// another chat was on screen never reached the flag at all — which is how a one-line
// thinking pane came to sit under a finished Architect post (13 Nov).
import { state } from './state.js';
import { currentRun } from './run-view.js';

/**
 * Is the open session's own turn active, according to the authoritative signals?
 *
 * The project's busy answer is not enough: while a worker runs it says the project
 * is busy with `kind: 'run'`, and that run belongs to the worker's own trace, not
 * the Architect's pane. Only this session in the engine's active list, or a
 * `turn`-kind busy answer naming this session, counts.
 */
export function ownTurnLive({
  sessionId = state.sessionId,
  active = state.busySessions,
  busyInfo = state.busyInfo,
} = {}) {
  if (!sessionId) return false;
  if (busyNow(sessionId, active)) return true;
  return Boolean(
    busyInfo?.busy &&
      busyInfo.kind === 'turn' &&
      String(busyInfo.sessionId || '') === String(sessionId),
  );
}

export function turnLive() {
  // A worker run has the floor. Even if the page's event flag or an old assistant
  // snapshot still looks unfinished, the Architect handed off and its pane must
  // close before the worker's pane opens. If the engine also reports this session
  // active (not the normal hand-off), keep the pane: the model is still thinking.
  if (currentRun()) return ownTurnLive();
  if (state.busy) return true;
  const msgs = state.messages || [];
  const last = msgs[msgs.length - 1];
  return Boolean(last && last.type === 'assistant' && !last.completed && !last.error);
}

/**
 * The composer's answer: is this turn working?
 *
 * The engine's own list of active sessions decides — `state.busySessions`, refreshed by the
 * poll and by the status events. The transcript cannot: between two steps of one turn its
 * last message is *complete* (that is the step which issued the tool call), so a transcript
 * rule cleared `busy` right after every tool call. The Stop button went away, and the
 * thinking pane — which belongs to a live turn — was dropped and rebuilt by the next
 * render, which is the jump the operator reported (21 Nov).
 *
 * The list is also what stops a restarted app breathing for ever: after a restart it is
 * empty, and an assistant message the old run left incomplete means nothing.
 */
export function busyNow(sessionId, active = state.busySessions) {
  return Boolean(sessionId) && Boolean(active && typeof active.has === 'function' && active.has(sessionId));
}

/**
 * May the open chat's live leftovers be cleared because the server says it is idle?
 *
 * `execution.interrupted` is not an end: a refused permission is followed by the next
 * execution of the same turn, and clearing between those two events made the pane
 * flicker. But a hard Stop or a guard interrupt can end the turn with only that event.
 * The polled busy answer and the runner are the authority for which one happened.
 */
export function idleTurnCanSettle({ busyInfo = null, run = null, streaming = false, compacting = false, lease = null, resourceWait = null } = {}) {
  return Boolean(
    busyInfo &&
      busyInfo.busy === false &&
      !run &&
      !streaming &&
      !compacting &&
      !(lease && lease.waiting) &&
      !(resourceWait && resourceWait.waiting),
  );
}

/**
 * Drop what the page was showing for a live turn after the server says it is over.
 * The waiting line, its placeholder Architect post and the streaming pane all belong
 * to that turn and none may outlive it — no matter which event (or no event) ended it.
 */
export function settleIdleView({
  state: page = state,
  endWait = () => {},
  dropLivePost = () => false,
  renderTranscript = () => {},
} = {}) {
  let changed = false;
  if (page.wait) {
    endWait();
    changed = true;
  }
  if (dropLivePost()) changed = true;
  if (page.sessionTrace?.stream || page.sessionTrace?.key) {
    page.sessionTrace = { key: '', stream: null };
    changed = true;
  }
  if (changed) renderTranscript();
  return changed;
}

/**
 * Did this turn end on something the policy cut?
 *
 * A refused call ends the turn with "Step interrupted" on its last message, and the
 * harness then says why in a note of its own. Neither is work finishing, and the chime
 * means the Architect is done — a turn that was refused is not. It played over exactly
 * that kind of end (7 Dec), so the turn's last word decides it.
 *
 * A step that failed for another reason counts too: the chime already stays quiet for
 * `execution.failed`, and this catches the end that arrives as a plain `idle`.
 */
export function endedOnCut(messages = []) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m) continue;
    if (m.type === 'assistant') return Boolean(m.error);
    if (m.type === 'user') {
      // The harness speaks as the user too — a background note, a steer it made. A note
      // is not a verdict, so the scan keeps going past it; the operator's own words stop it.
      if (String(m.text || '').startsWith('[harness]')) continue;
      return false;
    }
    if (m.type === 'synthetic') {
      if (/refus/i.test(String(m.description || '')) || /^PROHIBITED:/.test(String(m.text || ''))) return true;
      continue;
    }
    // `idle`, a compaction, a note: they carry no verdict either way.
  }
  return false;
}
