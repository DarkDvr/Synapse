// What a chat should show when it is opened while its turn is already running.
//
// The engine's delta stream is not replayed on a project switch. Its transcript
// does carry the unfinished assistant message, including the reasoning written so
// far, so the page rebuilds the live pane from that record and continues appending
// the next deltas. Before the engine has created any assistant message, the page
// opens its own Architect post with a Working… line instead of leaving the
// operator's last message as the end of the conversation.
import { state } from './state.js';
import { newStream } from './stream-view.js';
import { paneTrim } from './thinking-pane.js';
import { waitWorking } from './waiting.js';
import { ownTurnLive } from './turn-live.js';
import { currentRun } from './run-view.js';

function currentTurnTail(messages = []) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.type === 'user') return null;
    if (m.type === 'assistant') return m;
  }
  return null;
}

/** The unfinished Architect message for the newest operator prompt, if any. */
export function unfinishedAssistant(messages = []) {
  const tail = currentTurnTail(messages);
  return tail && !tail.completed && !tail.error && !tail.live ? tail : null;
}

/** The newest assistant record after the operator's latest prompt, complete or not. */
export function turnAssistant(messages = []) {
  return currentTurnTail(messages);
}

/**
 * Reasoning already on the engine record for this unfinished turn, in the same
 * paragraph-separated shape the live pane builds. A later tool or text part means
 * the thought itself ended, though the pane still stays for the rest of the turn.
 */
export function recoveredReasoning(assistant) {
  const parts = Array.isArray(assistant?.parts) ? assistant.parts : [];
  const blocks = [];
  let last = -1;
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i]?.type !== 'reasoning') continue;
    const text = String(parts[i].text || '');
    if (!text.trim()) continue;
    blocks.push(text);
    last = i;
  }
  if (!blocks.length) return { text: '', ended: false };
  const laterWork = parts.slice(last + 1).some((p) => p?.type === 'tool' || p?.type === 'text' || p?.type === 'error');
  return { text: blocks.join('\n\n'), ended: laterWork };
}

function thinkStream(text, ended) {
  const stream = newStream('think');
  stream.text = paneTrim(text);
  stream.block = paneTrim(text);
  stream.ended = Boolean(ended);
  return stream;
}

/**
 * Join a transcript snapshot with tokens that may already have arrived on the
 * live stream. Both are prefixes of the same thought, except that the pane may
 * have trimmed its oldest lines. Return the longest non-duplicated log we know.
 */
export function mergeReasoning(current, persisted) {
  const cur = String(current || '');
  const snap = String(persisted || '');
  if (!cur) return snap;
  if (!snap || cur.startsWith(snap)) return cur;
  if (snap.startsWith(cur)) return snap;
  if (snap.endsWith(cur)) return snap;
  // The pane may be a trimmed suffix while the snapshot is the full text.
  if (cur.endsWith(snap)) return cur;
  const max = Math.min(cur.length, snap.length);
  for (let n = max; n >= 8; n -= 1) {
    if (cur.endsWith(snap.slice(0, n))) return cur + snap.slice(n);
    if (snap.endsWith(cur.slice(0, n))) return snap + cur.slice(n);
  }
  // No common words: prefer the newer live tokens rather than doubling the log.
  return cur;
}

/**
 * Restore the live architecture for the open session, using only state and the
 * last transcript load. Returns true when something visible changed.
 */
export function resumeLiveTurn() {
  const id = state.sessionId;
  if (!id) return false;
  // Recover only this chat's own turn. A worker run makes the project busy but is
  // a different role with its own trace; rebuilding the finished Architect
  // reasoning from the transcript would put a second thinking pane above it.
  const active = ownTurnLive({ sessionId: id }) || (Boolean(state.busy) && !currentRun());
  if (!active) return false;
  const msgs = state.messages || (state.messages = []);
  let changed = false;
  const assistant = turnAssistant(msgs);

  if (assistant && !assistant.live) {
    const recovered = recoveredReasoning(assistant);
    if (recovered.text.trim()) {
      const key = `sess:${id}`;
      let trace = state.sessionTrace && typeof state.sessionTrace === 'object'
        ? state.sessionTrace
        : { key: '', stream: null };
      state.sessionTrace = trace;
      const same = trace.key === key && trace.stream?.kind === 'think';
      const current = same ? String(trace.stream.text || '') : '';
      const merged = mergeReasoning(current, recovered.text);
      const ended = Boolean(recovered.ended || assistant.completed || (same && trace.stream.ended && merged === current));
      if (!same || merged !== current || Boolean(trace.stream.ended) !== ended) {
        const stream = thinkStream(merged, ended);
        if (same && trace.stream.scrolled) {
          // A pending poll runs this reconciliation every eight seconds. If the
          // operator has taken the pane, keep both the reading flag and their place
          // in it; the rebuilt pane restores scrollTop from `offset`.
          stream.scrolled = true;
          stream.offset = Math.max(0, Number(trace.stream.offset) || 0);
        }
        trace.key = key;
        trace.stream = stream;
        trace.thinkCollapsed = trace.thinkCollapsed === true;
        trace.reserved = trace.reserved === true;
        changed = true;
      }
    }
  } else if (!assistant) {
    // No assistant post exists after the latest operator prompt. Open one now,
    // even when the model has not emitted its first token or engine message yet.
    const last = msgs[msgs.length - 1];
    if (!last || !String(last.id || '').startsWith('local-live-')) {
      msgs.push({
        id: `local-live-${id}-${Date.now()}`,
        type: 'assistant',
        created: Date.now(),
        completed: false,
        live: true,
        parts: [],
      });
      changed = true;
    }
    if (!state.wait || state.wait.phase === 'idle') {
      state.wait = waitWorking({ sessionId: id, at: Date.now() });
      changed = true;
    }
  }
  return changed;
}
