// The operator's side of a timer: the glyph on the project, and the two chips on the
// call that set it.
//
// The transcript's clock (chat-notes.js) says how long is left; this says what can be
// done about it. Both read the server's list rather than the transcript, because the
// call alone cannot answer "is this still going to happen" — a cancelled timer leaves
// its call behind for as long as the conversation lasts.
//
// Nothing here is a message: cancelling and noting change the armed set, and the
// server sends the new list back on the stream.
import { state } from './state.js';
import { api } from './api.js';
import { esc, hhmm } from './format.js';
import { canReach } from './link-guard.js';

const wired = {
  toast: () => {},
  openDialog: () => Promise.resolve(null),
  renderTree: () => {},
  renderTranscript: () => {},
};

/** Hand this module the two things that live in app.js. Called once, at boot. */
export function timersWiring(fns) {
  Object.assign(wired, fns);
}

const key = (dir) => String(dir || '').replace(/[\\/]+$/, '').toLowerCase();

/** Ask the server what is armed. The SSE event is the fast path; this is the truth. */
export async function loadTimers() {
  try {
    const out = await api('GET', '/api/timers');
    state.timers = Array.isArray(out?.timers) ? out.timers : [];
    state.timerRecent = Array.isArray(out?.recent) ? out.recent : [];
  } catch {
    // A page that cannot ask draws no glyph rather than a glyph from memory.
    state.timers = [];
    state.timerRecent = [];
  }
  return state.timers;
}

/** The armed timers in one project, soonest first. */
export function timersIn(dir) {
  const want = key(dir);
  if (!want) return [];
  return state.timers
    .filter((t) => key(t.dir) === want)
    .sort((a, b) => (a.due || 0) - (b.due || 0));
}

/** The armed timer a tool part set, if it is still going to fire. */
export function timerFor(part) {
  const id = String(part?.id || '');
  if (!id || !Array.isArray(state.timers)) return null;
  const sessionId = String(state.sessionId || '');
  return (
    state.timers.find(
      (t) => String(t.callId || '') === id && (!t.sessionId || !sessionId || t.sessionId === sessionId),
    ) || null
  );
}

/**
 * What became of a call's timer that is no longer armed: `woke`, `cancelled`, or null
 * when the call has not been armed yet (the turn it was set in is still running).
 *
 * This is the difference the operator could not see: a cancelled timer kept its
 * countdown, because a card that is not in the armed list looked exactly like one whose
 * turn had not ended yet (29 Nov).
 */
export function timerGone(part) {
  const id = String(part?.id || '');
  if (!id || !Array.isArray(state.timerRecent)) return null;
  return state.timerRecent.find((r) => String(r?.callId || '') === id) || null;
}

/**
 * The two chips on the call: Cancel, and Add Note.
 *
 * Drawn only while the timer is armed — a spent or cancelled one leaves the call and
 * its countdown alone, because there is nothing left to do about it. The record of
 * what became of it wins over the armed list: a page that has been told the timer was
 * cancelled must not offer to cancel it again (30 Nov — a cancelled card still had
 * both chips, because the server had armed the same call once more).
 */
export function timerChips(part) {
  const timer = timerFor(part);
  if (!timer || timerGone(part)) return '';
  const sessionId = String(timer.sessionId || state.sessionId || '');
  const callId = String(timer.callId || part?.id || '');
  const noted = String(timer.note || '').trim();
  const noteTitle = noted
    ? `The operator's note is sent with the wake: “${noted}”`
    : 'Add a note to this wake — it is sent to the model when the timer fires';
  // The note chip carries a dot once there is a note, so the operator can see their
  // words are still there without opening it.
  return `<span class="timer-chips">
    <button type="button" class="timer-chip is-cancel" data-timer-cancel="${esc(sessionId)}" data-timer-call="${esc(callId)}"
      title="Cancel this timer — nothing will fire">Cancel</button>
    <button type="button" class="timer-chip${noted ? ' is-noted' : ''}" data-timer-note="${esc(sessionId)}" data-timer-call="${esc(callId)}"
      title="${esc(noteTitle)}">${noted ? 'Note •' : 'Add Note'}</button>
  </span>`;
}

/** Cancel, then let the server's answer say what happened. */
export async function cancelTimer(sessionId, callId) {
  if (!canReach('Cancelling the timer')) return;
  let out = null;
  try {
    out = await api('POST', '/api/timers/cancel', { sessionId, callId });
  } catch (err) {
    wired.toast('Could Not Cancel The Timer', err.message);
    return;
  }
  if (out?.ok) {
    wired.toast('Timer Cancelled', 'Nothing will fire for that call.');
    await loadTimers();
    wired.renderTree();
    wired.renderTranscript();
    return;
  }
  // The chip was drawn from a list that has moved on — say so, and redraw from the
  // truth rather than leaving a chip that does nothing.
  wired.toast('That Timer Is Gone', out?.reason || 'It already fired or was replaced.');
  await loadTimers();
  wired.renderTree();
  wired.renderTranscript();
}

/** The note popup: one textbox, OK and Cancel. */
export async function noteTimer(sessionId, callId) {
  // Asked before the dialog opens: a note typed into a form that cannot be saved is
  // a sentence the operator wrote for nothing.
  if (!canReach('Adding a note to the timer')) return;
  const timer = state.timers.find((t) => String(t.sessionId || '') === String(sessionId) && String(t.callId || '') === String(callId));
  const answer = await wired.openDialog({
    title: 'Add A Note To The Wake',
    message:
      'This is sent to the AI when the timer fires, in the same message, in your words. It is not a ' +
      'message to the running turn.',
    fields: [
      {
        name: 'note',
        label: 'Note',
        type: 'textarea',
        rows: 3,
        value: timer?.note || '',
        placeholder: 'e.g. if the download is still under 50%, stop it and say so',
      },
    ],
    confirmLabel: 'OK',
  });
  if (!answer) return;
  try {
    const out = await api('POST', '/api/timers/note', { sessionId, callId, note: answer.note || '' });
    if (out?.ok) {
      wired.toast(
        out.note ? 'Note Added To The Wake' : 'Note Cleared',
        out.note ? `It will be sent at ${hhmm(timer?.due)} with the wake.` : 'The wake will go without a note.',
      );
    } else {
      wired.toast('That Timer Is Gone', out?.reason || 'It already fired or was replaced.');
    }
  } catch (err) {
    wired.toast('Could Not Add The Note', err.message);
  }
  await loadTimers();
  wired.renderTree();
  wired.renderTranscript();
}

/** The stream's answer: the armed set changed. */
export function applyTimerEvent(ev) {
  if (Array.isArray(ev?.timers)) state.timers = ev.timers;
  if (Array.isArray(ev?.recent)) state.timerRecent = ev.recent;
  wired.renderTree();
  wired.renderTranscript();
}
