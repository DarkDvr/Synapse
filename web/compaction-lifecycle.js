// One compaction lifecycle for the open chat.
//
// The engine announces a compaction when it admits the work, then waits for the
// provider — a local model may spend minutes loading its weights first. Automatic
// compactions stay out of the chat until the engine starts returning the summary
// (the first delta). A manual Compact is different: the operator just asked for it,
// so its row is drawn from the click and handed over to the engine's own message
// when that lands.
//
// The engine already persists "completed" and "failed" on the compaction message.
// This module remembers terminal events by message id so a transcript poll that was
// already in flight — or a stale read that still says "running" — cannot resurrect a
// card that has already ended. Durations are measured from the first delta, never
// from the admission timestamp, so waiting for a load is not charged as compacting.
import { state } from './state.js';
import { EV } from './events.js';

export const emptyCompaction = () => ({ startedId: '', activeSince: new Map(), terminal: new Map(), pending: null });

/** Start a new chat (or reconnect): no old compaction may paint into it. */
export function resetCompactions({ keepPending = false } = {}) {
  const pending = keepPending ? state.compaction?.pending : null;
  state.compaction = emptyCompaction();
  if (pending?.sessionId && pending.sessionId === state.sessionId) state.compaction.pending = pending;
}

/**
 * Show a compaction before its engine message can be drawn: either a manual
 * Compact from the click, or the harness's own compaction while the answer is read.
 * `at` is the moment the row's clock starts.
 */
export function beginCompactionStandIn(sessionId, at = Date.now(), kind = 'manual') {
  const id = String(sessionId || '');
  if (!id) return null;
  const view = state.compaction || (state.compaction = emptyCompaction());
  const from = kind === 'quiet' ? 'quiet' : 'manual';
  const since = Number(at);
  const previous = view.pending;
  if (previous?.sessionId === id && previous.kind === from) {
    // A poll can discover the compaction before its event lands. Keep the clock
    // that started first, so neither refreshes nor a reload reset it.
    if (Number.isFinite(since) && (!previous.since || since < previous.since)) previous.since = since;
    return previous;
  }
  const known = new Set(
    (state.messages || [])
      .filter((m) => m?.type === 'compaction' && m.id)
      .map((m) => String(m.id)),
  );
  view.pending = {
    sessionId: id,
    since: Number.isFinite(since) ? since : Date.now(),
    kind: from,
    jobId: '',
    known,
  };
  return view.pending;
}

/** The operator started a manual compact from this page. */
export function beginManualCompaction(sessionId, at = Date.now()) {
  return beginCompactionStandIn(sessionId, at, 'manual');
}

/** A request ended without a handover (or its card is already loaded). */
export function endCompactionStandIn(sessionId = '', kind = '') {
  const view = state.compaction;
  if (!view?.pending) return false;
  if (sessionId && view.pending.sessionId !== String(sessionId)) return false;
  if (kind && view.pending.kind !== kind) return false;
  view.pending = null;
  return true;
}

/** The manual request ended without a handover (or its card is already loaded). */
export function endManualCompaction(sessionId = '') {
  return endCompactionStandIn(sessionId, 'manual');
}

/**
 * The running row shown until the engine's own message arrives. A compaction
 * message already present before the request is old history, not this job.
 */
export function pendingCompactionStandIn() {
  const view = state.compaction || {};
  const pending = view.pending;
  if (!pending?.sessionId || pending.sessionId !== state.sessionId) return null;
  const known = pending.known || new Set();
  for (const m of state.messages || []) {
    if (m?.type !== 'compaction' || !m.id) continue;
    if (known.has(String(m.id))) continue;
    if (compactionVisible(m)) return null;
  }
  return { since: Number(pending.since) || 0, kind: pending.kind || 'manual' };
}

/** The running row a manual compact shows until the engine's own message arrives. */
export function pendingManualCompaction() {
  const pending = pendingCompactionStandIn();
  return pending?.kind === 'manual' ? pending : null;
}

/**
 * Keep the quiet compaction's stand-in in step with the server's busy answer.
 * This covers a page opened mid-compaction (it missed the start event) and a
 * compaction that failed without a `project.compacted` event. A manual Compact
 * owns its own row and is never touched by the poll.
 */
export function syncQuietCompaction(sessionId, active, at = Date.now()) {
  const id = String(sessionId || '');
  const view = state.compaction || (state.compaction = emptyCompaction());
  const pending = view.pending?.sessionId === id ? view.pending : null;
  if (active === true) {
    if (pending) return false;
    beginCompactionStandIn(id, at, 'quiet');
    return true;
  }
  if (pending?.kind !== 'quiet') return false;
  view.pending = null;
  return true;
}

/** The engine's own sentence for a failed compaction, wherever its event carries it. */
function eventError(ev) {
  const data = ev?.raw?.data || ev?.raw || {};
  return String(data.error?.message || data.message || ev?.error || '').trim();
}

function knownId(ev) {
  const data = ev?.raw?.data || ev?.raw || {};
  return String(ev?.compactionId || data.inputID || '').trim();
}

/** A server from before `compactionId` existed: fall back to the newest live row. */
function newestRunningMessage() {
  const list = state.messages || [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.type === 'compaction' && String(list[i].raw?.status || '') === 'running' && list[i].id) {
      return String(list[i].id);
    }
  }
  return '';
}

/**
 * Apply one compaction event to the open chat's lifecycle.
 * Returns what happened so app.js can decide whether a redraw/reload is needed.
 */
export function noteCompactionLifecycle(ev, at = Date.now()) {
  const view = state.compaction || (state.compaction = emptyCompaction());
  const type = ev?.type || '';
  if (!type) return { changed: false };
  if (ev.sessionId && state.sessionId && ev.sessionId !== state.sessionId) return { changed: false };
  let id = knownId(ev);

  if (type === EV.compactionStarted) {
    if (id) {
      view.startedId = id;
      if (view.pending?.sessionId === ev.sessionId) {
        view.pending.jobId = id;
        if (!view.activeSince.has(id)) view.activeSince.set(id, view.pending.since);
      }
    }
    return { admitted: true, id, changed: false };
  }

  if (type === EV.compactionDelta) {
    id = id || view.startedId || newestRunningMessage();
    if (!id || view.terminal.has(id)) return { changed: false };
    const newlyActive = !view.activeSince.has(id);
    if (newlyActive) {
      const pending = view.pending;
      const manual = pending?.sessionId === ev.sessionId && (!pending.jobId || pending.jobId === id);
      if (manual && !pending.jobId) pending.jobId = id;
      view.activeSince.set(id, manual ? pending.since : at);
    }
    return { active: true, newlyActive, id, changed: newlyActive };
  }

  if (type !== EV.compactionEnded && type !== EV.compactionFailed) return { changed: false };
  id = id || view.startedId || newestRunningMessage();
  if (!id) return { changed: false };
  const failed = type === EV.compactionFailed;
  const status = failed ? 'failed' : 'completed';
  const previous = view.activeSince.get(id) || 0;
  const durationMs = previous ? Math.max(0, at - previous) : 0;
  const error = failed ? eventError(ev) || 'The compaction did not finish.' : '';
  const old = view.terminal.get(id);
  view.terminal.set(id, {
    status,
    error,
    durationMs: old && old.status === status ? old.durationMs : durationMs,
    at: old?.at || at,
  });
  view.activeSince.delete(id);
  if (view.startedId === id) view.startedId = '';
  return { terminal: status, id, error, durationMs: view.terminal.get(id).durationMs, changed: true };
}

/**
 * Fold a freshly loaded transcript into the lifecycle. A terminal message records
 * the end of work the page may have watched; a running one changes nothing by itself.
 */
export function reconcileCompactionMessages(messages, at = Date.now()) {
  const view = state.compaction || (state.compaction = emptyCompaction());
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || m.type !== 'compaction') continue;
    const id = String(m.id || '');
    if (!id) continue;
    const raw = String(m.raw?.status || '');
    if (raw !== 'completed' && raw !== 'failed') continue;
    const error = String(m.error || m.raw?.error?.message || '').trim();
    const existing = view.terminal.get(id);
    if (!existing || existing.status !== raw) {
      const since = view.activeSince.get(id) || 0;
      view.terminal.set(id, {
        status: raw,
        error: raw === 'failed' ? error : '',
        durationMs: existing?.durationMs || (since ? Math.max(0, at - since) : 0),
        at: existing?.at || at,
      });
    } else if (raw === 'failed' && !existing.error && error) {
      existing.error = error;
    }
    view.activeSince.delete(id);
    // The finished engine row has arrived: its terminal message replaces the
    // manual click's stand-in. A terminal event alone keeps the stand-in until
    // this transcript read lands, so the row does not vanish between the two.
    if (
      view.pending &&
      (view.pending.jobId === id ||
        (!view.pending.jobId && !(view.pending.known?.has?.(id))))
    ) {
      view.pending = null;
    }
  }
}

/**
 * What the card should say for a compaction message. Terminal events win over a
 * stale message status; an admitted-but-not-active running row is still "running"
 * for the component, while `compactionVisible` keeps it out of the transcript.
 */
export function compactionView(m) {
  const view = state.compaction || {};
  const id = String(m?.id || '');
  const raw = String(m?.raw?.status || '');
  const messageError = String(m?.error || m?.raw?.error?.message || '').trim();
  const terminal = id ? view.terminal?.get(id) : null;
  if (terminal) {
    return {
      visible: true,
      running: false,
      status: terminal.status,
      error: terminal.status === 'failed' ? terminal.error || messageError || 'The compaction did not finish.' : '',
      durationMs: Number(terminal.durationMs) || 0,
      since: 0,
    };
  }
  if (raw === 'running') {
    const since = id ? Number(view.activeSince?.get(id)) || 0 : 0;
    return {
      visible: Boolean(since),
      running: true,
      status: 'running',
      error: '',
      durationMs: 0,
      since,
    };
  }
  if (raw === 'completed' || raw === 'failed') {
    return {
      visible: true,
      running: false,
      status: raw,
      error: raw === 'failed' ? messageError || 'The compaction did not finish.' : '',
      durationMs: 0,
      since: 0,
    };
  }
  return { visible: false, running: false, status: raw, error: messageError, durationMs: 0, since: 0 };
}

/** Should this message occupy a row in the chat right now? */
export function compactionVisible(m) {
  if (!m || m.type !== 'compaction' || !m.raw?.status) return false;
  const view = compactionView(m);
  // A cancelled compaction is not a failure to read; hide it even when the stale
  // message has not caught up yet.
  if (view.status === 'failed' && /cancell?ed/i.test(view.error || '')) return false;
  if (String(m.raw.status) === 'running') return view.visible;
  return true;
}

/** Part of the transcript's render signature: a lifecycle-only change still redraws. */
export function compactionLifecycleSig() {
  const view = state.compaction || {};
  const active = [...(view.activeSince || new Map())].map(([id, at]) => `${id}:${at}`).join(',');
  const terminal = [...(view.terminal || new Map())]
    .map(([id, t]) => `${id}:${t.status}:${t.error || ''}:${t.durationMs || 0}`)
    .join(',');
  const pending = view.pending ? `${view.pending.sessionId}:${view.pending.since}` : '';
  return `${pending}|${active || ''}|${terminal || ''}`;
}
