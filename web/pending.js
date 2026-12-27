// What is waiting on the operator, and how often the page asks.
//
// Two things can hold a session open: a question and a permission card. Both are
// drawn from state the server owns, and both change while the page is looking — so
// this module is the one place that decides when to ask again, and the signature it
// compares so a poll that changed nothing does not redraw the chat.
//
// Two things come from app.js and are wired at boot: the chime's "is work still
// coming?" answer, and the status chip.
import { state } from './state.js';
import { $ } from './dom.js';
import { api } from './api.js';
import { currentForm } from './run-view.js';
import { renderTranscript } from './transcript.js';
import { renderComposer } from './composer.js';
import { renderAskPanel, refreshAskPanel } from './ask-panel.js';
import { currentRun, permissionsHere, formsHere } from './run-view.js';
import { idleTurnCanSettle } from './turn-live.js';
import { findSession, renderTree } from './projects.js';
import { renderMode } from './mode.js';
import { syncRuns } from './live-runs.js';
import { resumeLiveTurn } from './live-resume.js';
import { projectResourceWait } from './resource-wait.js';
import { syncQuietCompaction } from './compaction-lifecycle.js';

const missing = (name) => () => {
  throw new Error(`pending.js: ${name} was not wired at boot`);
};
const wired = {
  noteWorking: missing('noteWorking'),
  settleEventChip: missing('settleEventChip'),
  holdWait: missing('holdWait'),
  // Drop a live turn's waiting line/pane once the server says this chat is idle. A
  // Stop ends on `execution.interrupted` without a turn-over event; without this the
  // bottom line stayed "Thinking…" for ever while the composer was already idle.
  settleIdleTurn: () => false,
};

/** Hand this module the two things that live in app.js. Called once, at boot. */
export function pendingWiring(fns) {
  Object.assign(wired, fns);
}

// ── things that can block a session ─────────────────────────────
/**
 * Permissions, forms and the engine's own list of running sessions. A blocked
 * session emits nothing at all, so polling this is the only way to notice it —
 * and it is what restores the prompt after a reload.
 */
/**
 * The poll is authoritative, but an ask must not wait eight seconds. A request
 * the gate answers itself is gone by the time this fires, so it never draws a
 * card — that is why the refresh is delayed rather than painting the event
 * straight away.
 */
export let pendingTimer = null;
/** An SSE event just changed server state; any HTTP poll already in flight
 *  carries a snapshot from before it and must not write state when it lands. */
export function invalidatePending() {
  pendingGeneration += 1;
}
export function schedulePendingRefresh() {
  if (pendingTimer) return;
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    refreshPending();
  }, 200);
}

/** A decision changes a chip on a card that is already drawn. Coalesced, because
 *  a busy turn produces one decision per read and write. */
export let permissionRenderTimer = null;
export function schedulePermissionRender() {
  if (permissionRenderTimer) return;
  permissionRenderTimer = setTimeout(() => {
    permissionRenderTimer = null;
    renderTranscript();
  }, 120);
}

/**
 * What the session pane paints from state the pending poll can change.
 *
 * One string, compared before and after the poll, so an unchanged poll costs a
 * comparison and nothing else. The transcript's own guard is not enough: the dock
 * is re-measured before that guard is reached.
 */
export function paneSig() {
  // Only this chat's cards and questions: another project's ask must not repaint this
  // transcript (or re-measure the dock) — the rail marks that project instead (20 Nov).
  const perms = permissionsHere().map((p) => `${p.requestId}:${p.scope}`).join(',');
  const forms = formsHere().map((f) => `${f.id}:${f.sessionId}`).join(',');
  // The waiting post appears and disappears with this chat's place in the server's
  // queue; its start time makes a new wait a new signature.
  const lease = state.lease?.waiting
    ? `lease:${state.lease.waiting.since}:${state.lease.waiting.holder || ''}:${state.lease.queued ? `${state.lease.queued.at || ''}:${String(state.lease.queued.text || '').length}:${(state.lease.queued.files || []).length}` : ''}`
    : '';
  const queuedSend = state.queuedSend?.sessionId === state.sessionId
    ? `queued-send:${state.queuedSend.at}:${String(state.queuedSend.text || '').length}:${(state.queuedSend.files || []).length}:${state.queuedSend.confirmed ? 1 : 0}`
    : '';
  const resources = state.resourceWait?.waiting
    ? `resource:${state.resourceWait.waiting.id || ''}:${state.resourceWait.waiting.since}:${state.resourceWait.waiting.holder || ''}:${state.resourceWait.aheadCount || 0}:${state.resourceWait.tasksAhead === null ? 'unknown' : state.resourceWait.tasksAhead ?? 'legacy'}`
    : '';
  const info = state.busyInfo || {};
  return [
    perms,
    forms,
    lease,
    queuedSend,
    resources,
    state.busy ? 1 : 0,
    state.canStop ? 1 : 0,
    info.busy ? 1 : 0,
    info.state || '',
    info.project || '',
    info.driver?.name || '',
    info.compacting ? `compacting:${Number(info.compactingAt) || 0}` : '',
  ].join('|');
}

let pendingGeneration = 0;

/**
 * The card as the page keeps it. Start with every field the server sent:
 * `screenAsk` places a screen request in the open chat, and `imagegenAsk` /
 * `imagegenLaunch` label an image card. A field-by-field copy never carried
 * those flags, so the screen card was never drawn and every ask expired (27 Dec).
 */
export function permissionFromPending(x) {
  return {
    ...x,
    sessionId: x.sessionId,
    requestId: x.requestId,
    action: x.action,
    resources: x.resources,
    resolved: x.resolved || [],
    reason: x.reason || '',
    scope: x.scope || '',
    // When Auto-Permissions will allow this card (epoch ms), or null when the
    // switch is off for the asking project. The card counts down to it.
    autoPermissionsAt: x.autoPermissionsAt || null,
    role: x.role || null,
    task: x.task || null,
    title: x.title || null,
    directory: x.directory || null,
    files: x.files || [],
    // A sign-in ask is the harness's own card; these two fields let it say which site.
    browserHost: x.browserHost || '',
    browserUrl: x.browserUrl || '',
  };
}

export async function refreshPending() {
  // Resource and engine events ask for this poll from several places, and an
  // earlier request can land after a newer one. Only the newest request may
  // write state: an old queue snapshot used to put the previous "tasks ahead"
  // number back on screen until the next poll several seconds later.
  const generation = ++pendingGeneration;
  let p;
  try {
    p = await api('GET', `/api/pending${state.sessionId ? `?session=${encodeURIComponent(state.sessionId)}` : ''}`);
  } catch {
    return;
  }
  if (generation !== pendingGeneration) return;
  // What the session pane looks like before this poll's answers land. Compared at
  // the end: the poll runs every eight seconds whether or not anything happened.
  const before = paneSig();

  // The engine is the authority on what is running; SSE keeps us snappy
  // between polls and this corrects any drift.
  // `starting` are locally granted turns still handing over memory/model before
  // the engine lists them active. They are working for every visual purpose.
  const active = new Set([...(p.active || []), ...(p.starting || [])]);
  // The project lock. The server decides; this is the face of it: Send and the
  // mode switch both read it, and both stay open for the cards and Stop.
  //
  // The answer belongs to the chat that asked. A poll that was in flight when the
  // operator opened another project must not label the new one busy, and the previous
  // chat's answer must not either: the working predicate read it as this chat's work and
  // the finished-work chime played for a project finished hours earlier (14 Nov).
  const asked = state.sessionId || null;
  const info = asked
    ? await api('GET', `/api/busy?session=${encodeURIComponent(asked)}`).catch(() => null)
    : null;
  if (generation !== pendingGeneration) return;
  for (const id of active) if (!state.busySince.has(id)) state.busySince.set(id, Date.now());
  for (const id of [...state.busySince.keys()]) if (!active.has(id)) state.busySince.delete(id);
  state.busySessions = active;
  if (asked && asked === state.sessionId) {
    state.busyInfo = info;
    state.busyInfoSession = asked;
    // The chip and the chat row are two faces of the same fact. A page that opened
    // while the harness was already compacting missed the start event, and a
    // compaction that failed sends no completed event; the authoritative poll fills
    // both gaps. A manual Compact owns its own stand-in and is left alone here.
    syncQuietCompaction(asked, info?.compacting === true, Number(info?.compactingAt) || Date.now());
    // A message that left before the page knew the chat was being compacted: the
    // line appears with this poll rather than after the summary. `compacting` is
    // the server's answer, so it cannot be stale in the direction that matters —
    // it is only ever true while a compaction really is in flight.
    if (info?.compacting === true && state.streaming && !state.wait) {
      wired.holdWait(asked);
    }
  } else if (!asked && !state.sessionId) {
    state.busyInfo = null;
    state.busyInfoSession = null;
  }
  renderMode();
  renderComposer();
  state.canStop = Boolean(p.canStop);
  state.activeHere = Number(p.activeHere) || 0;
  // A stop outlives a reload: the server keeps the intent, so the notice and the
  // red button come back with the page instead of vanishing on refresh while the
  // engine is still retrying.
  state.stopping = Boolean(p.stopping);
  state.stoppingPhase = p.stopping?.phase || null;
  state.stoppingReason = p.stopping?.reason || null;
  // A page opened, or reloaded, in the middle of a turn never saw the
  // `session.execution.started` that began it — so the composer showed no Stop and
  // the card looked idle while the engine was working. The engine's own list of
  // active sessions is the authority, and it is already in hand here. It only ever
  // turns this *on*: clearing it is the transcript's job (`updateBusyFromMessages`)
  // and the turn's own end event, so a poll that races the engine cannot take the
  // Stop button away from a session that is working.
  if (state.sessionId && active.has(state.sessionId) && !state.busy) {
    state.busy = true;
    renderComposer();
  }
  // Settle a stale open-turn flag before recovering a pane. If the server says this
  // session is not active and its lock is not held, a completed transcript must not
  // be mistaken for a live turn — it would rebuild old reasoning into a pane under
  // a finished post. An active session, or a delegating run, keeps its flag.
  if (
    state.sessionId &&
    state.busy &&
    state.busyInfo &&
    !state.busyInfo.busy &&
    !active.has(state.sessionId) &&
    !currentRun()
  ) {
    state.busy = false;
    renderComposer();
  }
  // An active chat opened with no engine events yet has no pane. The transcript
  // poll can arrive before the poll that names this session active, so retry the
  // recovery here as soon as that authority lands.
  const resumed = resumeLiveTurn();
  // The project lock is part of "is this chat working?", and a poll is the only
  // thing that sees it let go. The evaluation runs after the cards and questions
  // below have been read in, because "needs you" is one of its two events and a
  // stale list would miss the moment the operator is needed (20 Nov).

  const previousPermissions = new Set((state.permissions || []).map((p) => p.requestId));
  state.permissions = (p.permissions || []).map(permissionFromPending);
  state.forms = p.forms || [];
  state.lease = p.lease || null;
  // The optimistic queued echo lasts only until the server's own answer confirms
  // it. Once confirmed, the queue leaving /api/pending means this message has
  // started (or was stopped): take the echo down. An unconfirmed one is kept for
  // a few seconds so a poll that was already in flight at Send cannot blink it out.
  const localQueued = state.queuedSend;
  if (localQueued && asked && asked === state.sessionId && localQueued.sessionId === asked) {
    if (state.lease?.waiting?.kind === 'send') localQueued.confirmed = true;
    else if (localQueued.confirmed || Date.now() - Number(localQueued.at || 0) > 5000) state.queuedSend = null;
  }
  // The live arbiter snapshot is the sole queue authority. Pending's copy is
  // only a bootstrap fallback before the first snapshot has arrived.
  state.resourceWait = state.resourceSnapshot
    ? projectResourceWait(state.resourceSnapshot, {
        sessionId: state.sessionId,
        dir: findSession(state.sessionId)?.directory || '',
      })
    : (p.resourceWait || null);
  // Now that every chat's work and every waiting card are in hand, the watcher can
  // say what changed anywhere — a chat that finished, or one that needs the operator.
  wired.noteWorking();

  // A card in a chat nobody has open is news: the run blocks until it is answered, and
  // the only other evidence is a log line. A card in the open chat is not announced —
  // it is on screen, at the end of the chat, under the post it is about.
  for (const perm of state.permissions) {
    if (previousPermissions.has(perm.requestId) || state.announcedPermissions.has(perm.requestId)) continue;
    state.announcedPermissions.add(perm.requestId);
    // A card that waits for a person is news in the taskbar too — but only when the
    // thing waiting has no automatic answer and only when the window is not in
    // front (the shell decides that part). A browser sign-in never answers itself,
    // and neither does a screen lease; a permission card does only when
    // Auto-Permissions is on for its project, which is what autoPermissionsAt says
    // (12 Nov).
    const wantsPerson = perm.scope === 'browser' || perm.scope === 'desk' || !perm.autoPermissionsAt;
    // A sign-in card is the one that asks to open a window. Its knock comes from the
    // attention watcher, with every other blocked chat (one sound, one meaning); the
    // exception is an ask the server could not place in a project, which no chat can
    // claim and the watcher therefore cannot see.
    if (perm.scope === 'browser') {
      if (wantsPerson) wired.blinkTaskbar?.('a sign-in is waiting');
      if (!perm.directory) wired.playSound?.('hollow');
    } else if (wantsPerson) {
      wired.blinkTaskbar?.(perm.scope === 'desk' ? 'the screen is asked for' : 'a permission is waiting');
    }
  }

  // A question must not be able to hide. It is answered in its own chat, at the end
  // under the post it is about; the rail marks the project and this says so once.
  for (const form of state.forms) {
    if (state.announcedForms.has(form.id)) continue;
    state.announcedForms.add(form.id);
    // A question with no automatic answer waits for a person: the same blink.
    if (!form.autoAnswerAt) wired.blinkTaskbar?.('a question is waiting');
  }

  // The same poll is the only place that knows, for certain, that nothing is
  // running anywhere — so it is where the sidebar clock is allowed to stop.
  wired.settleEventChip(state.busySessions);

  renderTree();
  // What the server says is running, not only what the stream said. A missed
  // `run.finished` used to leave a run on screen for ever — Stop live over an
  // Architect that had already said it was waiting (see syncRuns).
  await syncRuns();
  if (
    state.sessionId &&
    idleTurnCanSettle({
      busyInfo: state.busyInfo,
      run: currentRun(),
      streaming: state.streaming,
      compacting: state.compacting,
      lease: state.lease,
      resourceWait: state.resourceWait,
    })
  ) {
    wired.settleIdleTurn();
  }
  if (state.view === 'session') {
    // Only what this poll can actually have changed is repainted. The transcript
    // used to be rebuilt every eight seconds whatever had happened, and the
    // operator watched the chat move up and down by about a line on a laptop while
    // typing: a rebuild re-measures the dock and settles the scroll offset even
    // when not one message changed. Its own signature guard did not help, because
    // `fitChatHeight` runs before it.
    if (paneSig() !== before || resumed) {
      renderAskPanel();
      renderComposer();
      renderTranscript();
    }
  }
}
