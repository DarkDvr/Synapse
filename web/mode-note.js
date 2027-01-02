// The yellow note a Single-mode persona leaves in the chat when its mode changes.
//
// It is not a model message and it is not sent to the engine: the next brief
// carries the mode, and this only tells the operator what happened to the name.
// The recommendation is only about a persona with real instructions: a name
// alone changes no behaviour, so it is not worth a warning. It is never a
// blocker, and it goes away on the next send, the next chat, a switch back to
// Single, or as soon as a compaction starts. A recommendation to compact a
// conversation that has just been compacted would be noise as well.
import { state } from './state.js';
import { esc } from './format.js';

/** A persona is a voice only when it has instructions; a name alone changes nothing. */
export function personaHasInstructions(persona) {
  return Boolean(String(persona?.instructions || '').trim());
}

// One slot, not a list: a second switch rewrites the note already at the end of
// the chat, so clicking Single/Multi repeatedly cannot stack notices.
export function setModeNote(persona = '') {
  state.modeNote = {
    at: Date.now(),
    persona: String(persona || '').trim(),
  };
}

export function clearModeNote() {
  state.modeNote = null;
}

/** Is a compaction already admitted or running for the open chat? */
export function compactionInFlight() {
  if (state.compacting || state.busyInfo?.compacting === true) return true;
  const view = state.compaction;
  const pending = view?.pending;
  if (pending?.sessionId && pending.sessionId === state.sessionId) return true;
  if (view?.startedId) return true;
  return Boolean(view?.activeSince instanceof Map && view.activeSince.size > 0);
}

/**
 * Would compacting the open conversation help? There must be a conversation,
 * nothing compacting already, and at least one message newer than the last
 * completed compaction. The times come from the transcript itself so a reload
 * cannot make an old compaction look fresh.
 */
export function compactionWouldHelp() {
  if (compactionInFlight()) return false;
  let talkAt = 0;
  let compactedAt = 0;
  for (const m of state.messages || []) {
    if (!m) continue;
    if (m.type === 'user' || m.type === 'assistant') {
      talkAt = Math.max(talkAt, Number(m.completed) || Number(m.created) || 0);
    } else if (m.type === 'compaction' && String(m.raw?.status || '') === 'completed') {
      compactedAt = Math.max(
        compactedAt,
        Number(m.raw?.time?.completed) || Number(m.completed) || Number(m.created) || 0,
      );
    }
  }
  // A terminal event can arrive before the finished compaction message does.
  // Keep the recommendation away in that gap too.
  if (state.compaction?.terminal instanceof Map) {
    for (const t of state.compaction.terminal.values()) {
      if (t?.status === 'completed') compactedAt = Math.max(compactedAt, Number(t.at) || 0);
    }
  }
  return talkAt > 0 && talkAt > compactedAt;
}

export function modeNoteHtml() {
  const note = state.modeNote;
  if (!note || !compactionWouldHelp()) return '';
  const name = note.persona;
  const text = `${name ? `${name} was the Single-mode persona.` : 'The Single-mode persona was on.'} Compaction is recommended before continuing in Multi.`;
  // An empty chat has no conversation to hand to the engine: keep the sentence,
  // but do not offer a button that would fail.
  const canCompact = (state.messages || []).some(
    (m) => m?.type === 'user' || m?.type === 'assistant' || m?.type === 'synthetic' || m?.error,
  );
  return `<div class="msg harness msg-mode-note" data-mode-note="1"><div class="msg-body">
        <span class="msg-role">Synapse · persona off</span>
        <div class="msg-mode-text">${esc(text)}</div>
        ${canCompact ? '<button class="btn mode-note-compact" type="button" data-mode-compact="1">Compact</button>' : ''}
      </div></div>`;
}
