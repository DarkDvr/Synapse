// The conversation: one message, one tool call, one turn, turned into markup.
//
// Nothing here talks to the server or decides anything — it reads the messages the
// page already has and writes HTML. That is why it is the piece that could leave
// last: a message's parts reach into the run, the plan, the traces, the permission
// cards and the ask panel, and every one of those had to become a module of its own
// first (run-view, traces, chat-notes, chat-scroll).
//
// Five things still come from app.js, and they are the app's own business: the
// chat's height, the role cards' activity, the question post, the permission cards
// and the compact post's metadata. Wired at boot; a missing one throws.
import { state } from './state.js';
import { turnLive } from './turn-live.js';
import { $ } from './dom.js';
import { esc, hhmm, hhmmss, toolTarget, toolFile, toolGeneratedImage, toolNameLabel, fileChip, shortName, reasoningGist, stepBar, withoutShellSetup } from './format.js';
import { downloadDetail, downloadLiveKey, finishedDownloadInfo } from './download-live.js';
import { renderMarkdown } from './md.js';
import { waitPostHtml } from './wait-post.js';
import { projectResourceWait } from './resource-wait.js';
import { modeNoteHtml } from './mode-note.js';
import { waitingText } from './waiting.js';
import { serverNow } from './api.js';
import { permissionNote, permissionChip, toolRefusalText } from './ask-note.js';
import { alarmsHere, renderAlarm, leasesHere, renderLease, chatErrorsHere, renderChatError, leaseClock, leaseFor, callLeaseClock, leaseOfMessages, timerClock } from './chat-notes.js';
import { timerChips, timerFor, timerGone } from './timers-ui.js';
import { isSteerEcho, steerStore } from './steer.js';
import { chatAtBottom, chatFollows, scrollChatToBottom, renderChatNav, captureChatSlack, restoreStreamView } from './chat-scroll.js';
import { currentProject, roleLabel, groupTurns, currentForm } from './run-view.js';
import { renderTrace, tracesFor, traceSig, renderSessionStream, settleTraces } from './traces.js';
import { compactRow, durationText } from './compact-row.js';
import { compactionView, compactionVisible, compactionLifecycleSig, pendingCompactionStandIn } from './compaction-lifecycle.js';
import { renderRemoveChip, removeButtonHtml } from './remove-exchange.js';
import { nodeWindow, moreNodes, loadNodesHtml, settleWindow, LEAVE_HOLD_MS, LEAVE_FADE_MS } from './node-window.js';
import { explainProviderError } from './provider-error.js';
import { isTextAttachment } from './text-preview.js';

/**
 * The model the open chat is running, and the server behind it.
 *
 * The session's own model is the truth while it is open; the config's Architect is
 * the fallback for a chat that has not sent yet. Nothing is guessed from the card:
 * the card is a control, the session is the fact.
 */
function openProvider() {
  const id = state.sessionId;
  let ref = '';
  for (const project of state.projects || []) {
    for (const session of project?.sessions || []) {
      if (session?.id === id && session.model) { ref = session.model; break; }
    }
    if (ref) break;
  }
  if (!ref) ref = String(state.config?.roles?.architect?.ref || '');
  const providerId = String(ref).split('/')[0];
  const provider = (state.config?.engine?.opencode?.providers || [])
    .find((p) => String(p?.id || '') === providerId) || null;
  return { name: provider?.name || provider?.id || '', baseURL: provider?.baseURL || '' };
}

/** The plain sentence under a red error, once per message. */
function errorNote(text, shown) {
  const note = explainProviderError(text, openProvider());
  if (!note || shown.has(note)) return '';
  shown.add(note);
  return `<div class="msg-error-note">${esc(note)}</div>`;
}

const missing = (name) => () => {
  throw new Error(`transcript.js: ${name} was not wired at boot`);
};
const wired = {
  renderRoleActivity: missing('renderRoleActivity'),
  mountAskPost: missing('mountAskPost'),
  renderPermissions: missing('renderPermissions'),
  compactPostOf: missing('compactPostOf'),
};

/** Hand this module the five things that live in app.js. Called once, at boot. */
export function transcriptWiring(fns) {
  Object.assign(wired, fns);
}

/**
 * A step the engine cut: the compaction row's own shell and place, in red.
 *
 * The line was grey text, which read as a note rather than as an ending — and a step
 * ending inside the turn is the same news a compaction carries, so it wears the same
 * row. The name stays "Step interrupted"; what the record actually says goes beside it
 * when it says more (the engine's own reason), with the step's running time after it.
 */
function interruptRow(part, line = '') {
  const label = 'Step interrupted';
  const stated = String(part.detail || part.text || '').trim();
  // "Step interrupted" in the message adds nothing to the name; anything else is the
  // engine's own account of why, and is worth the line.
  const reason = stated && !/^step interrupted$/i.test(stated) ? stated : '';
  const ran = Number(part.ms) ? durationText(part.ms) : '';
  // The clock joins the line the way the compaction's does; with no reason it is the
  // only thing beside the name, so it keeps its own dot rather than running into it.
  const target = reason ? `${reason}${ran ? ` · ${ran}` : ''}` : ran ? `· ${ran}` : '';
  const tip = [reason || label, ran ? `the step ran for ${ran}` : '', part.kind && part.kind !== 'aborted' ? `(${part.kind})` : '']
    .filter(Boolean)
    .join(' · ');
  return `<div class="tool-card is-interrupt-card"${line} title="${esc(tip)}">
    <div class="tool-head">
      <span class="status-dot err" role="img" aria-label="interrupted"></span>
      <span class="tool-name">${esc(label)}</span>
      ${target ? `<span class="tool-target">${esc(target)}</span>` : ''}
    </div>
  </div>`;
}

/** One compaction, in the same tool-shaped row a worker's trace uses. */
function compactionLine(m, line = '') {
  const list = state.messages || [];
  // The size is the compaction's own prompt — what it summarised. The step before it can
  // carry a provider's cumulative cache figure (270K on a 262K window, measured 13 Nov),
  // and a number larger than the window it filled is not a number worth printing.
  const before = [...list]
    .reverse()
    .find((x) => x.type === 'assistant' && x.raw?.tokens && Number(x.created) < Number(m.created));
  const tokens = before?.raw?.tokens || {};
  const summed = (Number(tokens.input) || 0) + (Number(tokens.cache?.read) || 0);
  const limit = wired.architectLimit?.() || 0;
  // Print the size only when it can be true. A prompt larger than the window it filled is
  // a provider's cumulative cache figure, and the compaction's own usage is sometimes the
  // summary request instead of the history (measured 13 Nov: 882 tokens on a full window).
  // No number is better than a wrong one, so the line then says only that it happened.
  const size = summed && (!limit || summed <= limit) ? summed : 0;
  // The summary's own usage is the prompt it summarised, not the new context. The
  // first assistant step after the compaction is the honest "after" figure.
  const later = list.find(
    (x) => x.type === 'assistant' && Number(x.created) > Number(m.created) && x.raw?.tokens,
  );
  const afterTokens = later ? (Number(later.raw.tokens.input) || 0) + (Number(later.raw.tokens.cache?.read) || 0) : 0;
  const after = afterTokens && (!limit || afterTokens <= limit) ? afterTokens : 0;
  const key = `compact:${m.id || 'latest'}`;
  const view = compactionView(m);
  return compactRow({
    id: m.id || '',
    running: view.running,
    size,
    limit,
    after,
    // The clock runs from the first summary delta, not from admission. A row first
    // seen already finished has no duration to claim.
    since: view.running ? view.since : 0,
    durationMs: view.durationMs,
    status: view.status,
    error: view.error,
    open: state.open.has(key),
    line,
  });
}

// ── transcript ──────────────────────────────────────────────────

/**
 * Which post the live pane belongs to: the newest Assistant turn, even when a compaction
 * line or a harness message arrived after it.
 *
 * It used to be "the last message, if it is an assistant", so a compaction line landing
 * while a turn was writing hid the pane for one render and brought it back on the next —
 * the chat moved twice for nothing, at every step (14 Nov).
 */
export function panePostIndex(showable) {
  return (showable || []).reduce((at, m, i) => (m?.type === 'assistant' ? i : at), -1);
}

/**
 * Where a merged Assistant turn must be split so an alarm stays put.
 *
 * The engine sends one message per step and the transcript merges the steps of a turn
 * into one block. An alarm (a PROHIBITED refusal) that arrived between two steps was
 * therefore rendered after the whole turn — and as the turn kept growing, it slid down
 * with it and stayed at the bottom of the chat (15 Nov). The first Assistant message at
 * or after the alarm is the step that follows it; the merge stops there, so the line
 * sits where it happened.
 *
 * **No longer used to cut a turn in two.** A break is drawn as a post boundary, and a
 * boundary is a divider: when the alarm list changed mid-turn the two halves merged again,
 * so the model's words jumped above the divider and then the divider vanished (1 Dec). One
 * turn is one post now, and an alarm is placed *inside* it at the moment it happened (see
 * the notes in `renderMessage`), so it cannot sink and no divider can appear.
 */
export function alarmBreaks(messages, alarmTimes = []) {
  const breaks = new Set();
  for (const at of alarmTimes || []) {
    if (!at) continue;
    const hit = (messages || []).find((m) => m?.type === 'assistant' && (Number(m.created) || 0) >= at);
    if (hit?.id) breaks.add(hit.id);
  }
  return breaks;
}

/**
 * Is the operator holding a selection inside the conversation?
 *
 * A selection is a reader's work in progress, and this renderer replaces the whole
 * conversation: the range dies with the nodes. Live turns rebuild on every reasoning
 * delta, so a selection could not survive a second — the operator could not select a
 * sentence to copy it (18 Nov). While one is held the render waits (state.renderPaused),
 * and app.js catches the chat up when it is released.
 */
export function selectionInChat() {
  const box = $('transcript');
  const sel = window.getSelection?.();
  if (!box || !sel || sel.isCollapsed || !sel.rangeCount) return false;
  const node = sel.getRangeAt(0).commonAncestorContainer;
  const el = node?.nodeType === 1 ? node : node?.parentElement;
  return Boolean(el && box.contains(el));
}

// One render may ignore a held selection. The question panel uses it: a question
// arriving is a stronger event than a selection, and its placement needs the report in
// the DOM before it can be put under it.
let renderOnce = false;

// One catch-up draw after an animation has let go of the markup (see renderTranscript).
let holdCatchUp = 0;

/** Let the next render replace the conversation even if a selection is in it. */
export function forceNextRender() {
  renderOnce = true;
}

// ── a line that arrives ─────────────────────────────────────────
//
// The conversation is rebuilt from one HTML string on every delta, so a new reasoning
// block, a tool card or a whole post is a brand-new element each time: the browser has
// nothing to animate, and the line simply exists between two frames — the "abrupt
// 1-frame update" the operator reported (20 Nov).
//
// The renderer is the one thing that knows which rows are new, because every row that
// can arrive carries its own name (`lineKey`). It hands that one fact to the stylesheet,
// which slides the row into place in 200ms. Nothing here decides what a row looks like.
//
// A row that is rebuilt while it is still sliding must not start again. The negative
// `animation-delay` is how far into its own slide it already is, so the next render —
// a delta, milliseconds later — continues the movement instead of restarting it.

const ARRIVE_MS = 200;

// More than this many new rows in one draw is not one thing happening: it is a chat
// catching up (a replayed turn, a reload that replaced the local echo). Those rows
// appear as they are, without a wave of fading lines.
const ARRIVE_MAX = 8;

/** The rows that can arrive. A row with none of these names is part of another row. */
const ROWS =
  '[data-line], [data-trace], [data-tool-card], [data-wait-post], ' +
  'details.reasoning[data-k], details.chat-post[data-k], details.chat-alarm[data-k]';

/** When each row on screen first arrived, for as long as its slide lasts. */
const arrivedAt = new Map();

/** The chat the conversation on screen belongs to. Opening another is not an arrival. */
let drawnFor = '';

/** The name a row travels under: its post, its part, its trace, its card. */
export function lineKey(node) {
  const data = node?.dataset || {};
  if (data.line) return `line:${data.line}`;
  if (data.trace) return `trace:${data.trace}`;
  if (data.toolCard) return `tool:${data.toolCard}`;
  if (data.waitPost !== undefined) return 'wait-post';
  if (data.k) return `fold:${data.k}`;
  return '';
}

/**
 * Which rows are new in this draw, and how far into their slide they are.
 *
 * `before` is the row names the page had, in document order. A row that arrives inside
 * a new row — a tool card in a brand-new post — is not an arrival of its own: the post's
 * slide carries it, and two slides on one block read as a shake.
 *
 * A new name standing where an old name was, at the same place in the list, is the same
 * row under a new name — the page's own echo replaced by the engine's message, or the
 * post it opened for a turn replaced by the turn itself. It keeps the slide it already
 * had, or none if it was settled: otherwise the operator's own sentence would dip twice.
 *
 * Exported because this is the whole decision; the DOM part only applies its answer.
 */
export function planArrivals(rows, before, now) {
  const seen = new Set(before);
  const current = new Set(rows.map((row) => row.key));
  const fresh = [];
  rows.forEach((row, i) => {
    if (seen.has(row.key) || arrivedAt.has(row.key)) return;
    if (row.holder && !seen.has(row.holder)) return;
    const was = before[i];
    if (was && !current.has(was)) {
      const at = arrivedAt.get(was);
      // The row that was here is gone and this one took its place: it is that row
      // continuing. If it had finished its slide, it does not start another.
      if (at !== undefined) arrivedAt.set(row.key, at);
      return;
    }
    fresh.push(row.key);
  });
  if (fresh.length <= ARRIVE_MAX) {
    for (const key of fresh) arrivedAt.set(key, now);
  }
  const plan = new Map();
  for (const row of rows) {
    const at = arrivedAt.get(row.key);
    if (at === undefined) continue;
    const age = now - at;
    if (age >= ARRIVE_MS) {
      arrivedAt.delete(row.key);
      continue;
    }
    plan.set(row.key, age);
  }
  // A row that left the screen mid-slide is not coming back.
  for (const [key, at] of arrivedAt) if (now - at >= ARRIVE_MS) arrivedAt.delete(key);
  return plan;
}

/** Hand the new rows to the stylesheet, with their slide's head start. */
function arrive(el, before, firstDraw) {
  // Opening a chat is the conversation, not one line arriving in it.
  if (firstDraw) return;
  const rows = [];
  for (const node of el.querySelectorAll(ROWS)) {
    const key = lineKey(node);
    if (!key) continue;
    const holder = node.parentElement?.closest(ROWS);
    rows.push({ node, key, holder: holder ? lineKey(holder) : '' });
  }
  const now = Date.now();
  const plan = planArrivals(rows, before, now);
  for (const row of rows) {
    const age = plan.get(row.key);
    if (age === undefined) continue;
    row.node.style.animationDelay = `-${Math.round(age)}ms`;
    row.node.classList.add('is-arriving');
  }
}

export function renderTranscript(force = false) {
  // A chat switch paints once, on purpose, under its curtain. Everything else is a
  // poll from the old or half-loaded target and must not touch the DOM mid-fade.
  const forced = force === true;
  if (state.switching && !forced) return;
  const settleArrivals = forced;
  resetToolSlots();
  // A trace whose run is off the board is over, whatever its last event said. Closing it
  // here is what stops a finished worker's pane from sitting on screen saying "Thinking…"
  // about a turn that ended minutes ago (4 Dec).
  settleTraces();
  const el = $('transcript');
  if (!el) return;
  // A fold or the thinking pane is opening or closing, and the animation owns the markup for
  // a quarter of a second. Drawing now would replace the element mid-move — which is what
  // made a fold impossible to close while the pane was being written to: every delta drew
  // the fold back to its old state. The pane's own words do not need a redraw (its own frame
  // loop writes them), so nothing stalls while this waits.
  const holdUntil = Number(state.renderHoldUntil) || 0;
  if (holdUntil > Date.now()) {
    if (!holdCatchUp) {
      holdCatchUp = setTimeout(() => {
        holdCatchUp = 0;
        renderTranscript();
      }, holdUntil - Date.now() + 16);
    }
    return;
  }
  if (!renderOnce && selectionInChat()) {
    state.renderPaused = true;
    state.heldDraws = (Number(state.heldDraws) || 0) + 1;
    wired.onPause?.();
    return;
  }
  renderOnce = false;
  state.renderPaused = false;
  state.heldDraws = 0;
  toolSeq = 0;
  // Read the reader's intent BEFORE anything below can move the box. A dock that
  // shrinks makes the transcript look "scrolled up" even though nobody moved —
  // which is why new reasoning and tool lines once arrived without the chat
  // following them.
  //
  // And then follow only if the reader was already at the end. This used to stick
  // unconditionally while a turn was running, which meant a report arriving under
  // a worker's trace dragged the page down while the operator was reading an old
  // message. Being pulled away from what you are reading is worse than missing
  // the end of a long turn: the scroll button and the rail already say something
  // arrived.
  //
  // And a render obeys the same hand-off as the frame loop: `chatAtBottom()` alone is
  // geometry, and geometry is exactly what the pin keeps true. While the thinking pane
  // grows, a render that re-pinned on it put the box back at the end a moment after
  // the reader had scrolled away — one wheel notch lost the fight and only spamming
  // the wheel got out (10 Nov, third report). `chatFollows()` is the reader's answer.
  const stick = chatAtBottom() && chatFollows();
  // The Architect's card shows what its own turn is doing, read from this same
  // transcript, so it is refreshed wherever the transcript is.
  wired.renderRoleActivity();
  // The delete chip is about this transcript's last exchange, and its availability
  // arrives with the messages. It is hidden while anything is live.
  renderRemoveChip();
  // Only the conversation itself is shown: user turns, assistant turns, and the
  // harness speaking (a worker's report being handed back). Anything else the
  // engine reports (system prompts, scaffolding, context dumps) is not chat and
  // once leaked into the transcript above the user's own message. Errors still
  // show, whatever type carries them.
  //
  // Every part carries a stable key (its message id + index) so an expanded
  // Reasoning block or tool card can be restored after a rebuild — a poll
  // landing mid-read used to snap them shut.
  // A prohibited refusal is one entry, and the alarm is it: the alarm carries the
  // tool and the target and folds open for the rest. The harness message that
  // follows said the same thing in a paragraph, so it is dropped when an alarm
  // covers it — within a few seconds of it (12 Nov).
  const refusals = alarmsHere()
    .filter((a) => a.prohibited)
    .map((a) => Number(a.at) || 0);
  // The note the harness posts after a refusal is the same news, and it is in the
  // transcript even when the page missed the alarm (a reload, another tab). Both are
  // "a refusal happened at this moment", so a step it cut is explained by either.
  const refusedAt = [
    ...refusals,
    ...state.messages
      .filter((m) => m.type === 'synthetic' && /refus|prohibited/i.test(String(m.description || '')))
      .map((m) => Number(m.created) || 0),
  ];
  const tagged = state.messages
    .filter((m) => {
      // A compaction the operator stopped is not a failure to read: the engine's
      // own message would otherwise appear as a red "COMPACTION" block in the chat.
      if (m.type === 'compaction' && /cancell?ed/i.test(String(m.error || ''))) return false;
      // A compaction is part of the conversation's history, not scaffolding: the
      // operator asked why the context dropped and the chat said nothing (12 Nov).
      // A cancelled one is the exception.
      if (m.type === 'compaction') return compactionVisible(m);
      if (String(m.description || '').trim().toUpperCase() === 'PROHIBITED') {
        const at = Number(m.created) || 0;
        if (refusals.some((covered) => Math.abs(covered - at) <= 15000)) return false;
      }
      // The engine closes every turn with an `idle` marker, and it can carry the
      // turn's error as well as the step that failed. `idle` is a boundary, not a
      // speaker: the interface has You, Architect and Synapse, so an "IDLE" row was
      // the same failure said twice under the Architect's own (6 Dec). Never drawn
      // — unless the error exists nowhere else, and then the harness says it.
      if (m.type === 'idle') {
        const at = Number(m.created) || 0;
        const already = state.messages.some(
          (other) =>
            other?.type === 'assistant' &&
            other.error &&
            String(other.error) === String(m.error) &&
            Math.abs((Number(other.created) || 0) - at) <= 5000,
        );
        return Boolean(m.error) && !already;
      }
      return m.error || m.type === 'user' || m.type === 'assistant' || m.type === 'synthetic';
    })
    .map((m) => {
      const parts = m.parts ? m.parts.map((p, i) => ({ ...p, _k: `${m.id}:${i}`, _at: Number(m.created) || 0 })) : m.parts;
      // A step the policy cut is already explained: the refusal row names the call and
      // says why, so "Step interrupted" beside it reads as a second fault for one call
      // (7 Dec). A step cut by a Stop, or one that failed on its own, keeps its row.
      if (m.type === 'assistant' && m.error && refusedAt.some((at) => Math.abs(at - (Number(m.created) || 0)) <= 15000)) {
        return { ...m, parts, refusalExplained: true };
      }
      // A step the engine cut ends its message with an error, and one turn is one post:
      // carried on the message, it was a red "Step interrupted" under the *whole* turn,
      // long after the step it happened in, reading as a verdict on work it never saw
      // (4 Dec). It becomes a part of its own step, so it is drawn where it happened —
      // quiet when the engine says the step was aborted, red when it really failed.
      if (m.type === 'assistant' && m.error) {
        const kind = String(m.raw?.error?.type || m.errorKind || '').toLowerCase();
        const quiet = kind === 'aborted' || /step interrupted/i.test(String(m.error));
        const list = Array.isArray(parts) ? parts : [];
        // Everything the record holds about why: the engine's own type and message, and
        // how long the step had been running before it was cut. An abort often carries
        // nothing more than "aborted"; when it does, the row says it (6 Dec).
        const info = m.raw?.error && typeof m.raw.error === 'object' ? m.raw.error : {};
        const statedAt = Number(m.raw?.time?.created) || Number(m.created) || 0;
        const cutAt = Number(m.raw?.time?.completed) || Number(m.completed) || 0;
        list.push({
          type: 'error',
          text: String(m.error),
          detail: String(info.message || ''),
          kind: String(info.type || kind || ''),
          ms: statedAt && cutAt ? Math.max(0, cutAt - statedAt) : 0,
          quiet,
          _k: `${m.id}:error`,
          _at: Number(m.created) || 0,
        });
        return { ...m, parts: list };
      }
      return { ...m, parts };
    });
  // One turn is one post. The steps of a turn merge, and nothing cuts them in two: a
  // divider is a boundary the operator reads as "this is a different thing", and a turn
  // is not (1 Dec). What the old split was for — an alarm that happened between two steps
  // staying where it happened — is now done inside the post, by time (see `notes`).
  //
  // The engine's own notes about the work — "Shell finished", "Background task" — are the
  // same news: a message of their own would end the post and open another one mid-turn,
  // which is exactly what the operator saw as a vertical line break inside one job. A note
  // is *interior* when the nearest message before it and the nearest after it are both
  // assistant steps: then it interrupted a turn, and it is drawn as a row inside that post.
  // A note after a turn ended has nothing to interrupt, so it keeps the small post it was.
  const isTurnNote = (m) =>
    (m.type === 'synthetic' && Boolean(shellNoteOf(m))) || (m.type === 'user' && Boolean(backgroundNoteOf(m)));
  // Will this draw have a thinking pane at the bottom of it? The pane is `traced` from the
  // session's own stream, belongs only to this chat, and only to a live turn — the same
  // three rules `renderSessionStream` applies, asked early so a trailing note can be placed
  // inside the pane's post instead of under it.
  const paneWillLive = () => {
    const t = state.sessionTrace;
    const text = String(t?.stream?.text || '');
    if (!t?.key || !text.trim()) return false;
    if (String(t.key).startsWith('sess:') && t.key !== `sess:${state.sessionId}`) return false;
    return turnLive();
  };

  const interior = new Set();
  for (let i = 0; i < tagged.length; i += 1) {
    if (!isTurnNote(tagged[i])) continue;
    let before = null;
    for (let j = i - 1; j >= 0 && !before; j -= 1) if (!isTurnNote(tagged[j])) before = tagged[j];
    let after = null;
    for (let j = i + 1; j < tagged.length && !after; j += 1) if (!isTurnNote(tagged[j])) after = tagged[j];
    if (before?.type === 'assistant' && after?.type === 'assistant') interior.add(tagged[i]);
  }
  // A note that is the last thing in the chat has no assistant step after it, so the rule
  // above leaves it a small post of its own — and that post is drawn *after* the pane's,
  // which puts it under the thinking pane while the turn is still running. Nothing is
  // drawn under the pane: while one is live, a trailing note joins the pane's post, above
  // it (4 Dec). A note that arrives after the turn ended keeps its own small post, because
  // there is no pane then.
  if (paneWillLive()) {
    let lastStep = null;
    for (let i = tagged.length - 1; i >= 0 && !lastStep; i -= 1) if (!isTurnNote(tagged[i])) lastStep = tagged[i];
    if (lastStep?.type === 'assistant') {
      for (let i = tagged.length - 1; i >= 0 && isTurnNote(tagged[i]); i -= 1) interior.add(tagged[i]);
    }
  }
  const turnNotes = tagged.filter((m) => interior.has(m));
  // Engine echoes stay in the timeline. The renderer lifts any steer that still trails
  // the last assistant step above the live pane; a later step puts it back in history.
  const showable = groupTurns(tagged.filter((m) => !interior.has(m)));
  // The posts the delete chip would take: the last operator prompt and every post
  // after it. The server names the boundary, so the page never guesses which user
  // message is the last exchange.
  const removeFrom = state.removeInfo?.available
    ? showable.reduce((at, m, i) => (m.type === 'user' && m.id === state.removeInfo.messageID ? i : at), -1)
    : -1;
  // Only permissions stay in the transcript: a form is answered in the panel
  // over the chat, and a card here would both duplicate it and change the
  // transcript's height the moment it appeared.
  const pending = wired.renderPermissions();
  // A turn queued for a busy local server is a post of its own, drawn from the
  // server's queue so it survives a switch and a reload (20 Nov).
  // Queue position is read from the live public snapshot at paint time. The
  // waiting post therefore cannot outlive its request or carry an old position.
  const resourceWait = state.resourceSnapshot
    ? projectResourceWait(state.resourceSnapshot, {
        sessionId: state.sessionId,
        dir: String(currentProject()?.directory || ''),
      })
    : state.resourceWait;
  // The server carries a queued message with its queue place. Until that next
  // poll, the just-sent local copy keeps the words on screen; once confirmed,
  // the server's copy and the queue itself decide when it leaves (becomes the
  // engine's real user message).
  const localQueued = state.queuedSend?.sessionId === state.sessionId
    && (state.lease?.waiting || (!state.queuedSend.confirmed && Date.now() - Number(state.queuedSend.at || 0) <= 5000))
    ? state.queuedSend
    : null;
  const queued = state.lease?.queued || localQueued;
  const waitPost = waitPostHtml(state.lease, resourceWait, queued);
  // A mode switch with a persona leaves one harness note at the end of the chat;
  // it is not a message and it is not sent to the model.
  const modeNote = modeNoteHtml();
  // The post a legacy replacement compact left: the only thing that new chat
  // started with. Modern compacts keep their transcript and add a card instead;
  // this path remains so older chats still show their start post.
  const compactPost = wired.compactPostOf();
  const postHtml = compactPost ? compactPostHtml(compactPost) : '';
  // A manual Compact has a row from the click, and a harness compaction while the
  // answer is read has one from its start event: before the engine has admitted or
  // written anything. It sits at the end and gives way when the engine's own
  // compaction message is in the transcript.
  const pendingCompact = pendingCompactionStandIn();
  // A question needs room even when the conversation is empty: the panel is the
  // dock's own child and takes its height from the dock, so a freshly opened
  // session (a strip of composer) would show a 64px form with its buttons
  // hanging outside it. A form is something to read, so the dock opens for it.
  const hasHistory =
    showable.length > 0 || Boolean(postHtml) || Boolean(modeNote) || Boolean(pending) || Boolean(waitPost) || Boolean(pendingCompact) || Boolean(currentForm()) || alarmsHere().length > 0 || chatErrorsHere().length > 0;
  // The dock is a bare composer while empty and fills the stage once there is
  // anything to show; the CSS keys off this class, so set it on every render.
  $('chatDock')?.classList.toggle('has-history', hasHistory);
  // An empty dock sits at the bottom of the page, a full one starts under the
  // cards — so the room left for it has to be re-measured on every change.

  // Nothing in the conversation changed since the last render: leave the DOM —
  // and whatever the operator has open — exactly as it is.
  //
  // A part *count* is not the same as "nothing changed". The Architect's report is
  // text inside a part that already exists, so a message that grew kept the same
  // signature and was never redrawn: on 18 Nov a question panel opened over a chat
  // whose report had not been fetched yet, the report arrived a moment later, and it
  // stayed invisible until something else moved. Only a live message is measured —
  // a finished one's text cannot change, and the length is what the check is for.
  const messageSig = (m) => {
    const live = m.type === 'assistant' && !m.completed;
    const status = m.type === 'compaction' ? `:${String(m.raw?.status || '')}` : '';
    return (m.parts || [])
      .map((p) => `${p.type}${live && p.type === 'text' ? `:${String(p.text || '').length}` : ''}${p.status ? `.${p.status}` : ''}`)
      .join(',') + status;
  };
  // The timers are part of what the chat draws: the chips on a call and the word on a
  // card whose timer is gone. Without them in the signature, cancelling a timer changed
  // nothing else in the transcript, so the redraw was skipped and the chips stayed
  // (reported 29 Nov — "UI still shows it running").
  const timerSig =
    (state.timers || []).map((t) => `${t.callId}:${t.due}:${t.note ? 1 : 0}`).join(',') +
    '|' +
    (state.timerRecent || []).map((r) => `${r.callId}:${r.state}`).join(',');
  // The shutdown node is drawn from page state too. Its deadline is in the signature and
  // its remaining seconds are not: the ticker moves the number, so twenty ticks do not
  // rebuild the transcript twenty times.
  const powerSig = state.shutdownNode ? `${state.shutdownNode.at}:${state.shutdownNode.automated ? 1 : 0}` : '';
  // The notes absorbed into a post are no longer part of the message list, so their own
  // signature has to be in the draw's: a "Shell finished" that arrived would otherwise
  // change nothing the signature knows about.
  const turnSig = turnNotes.map((m) => `${m.id}:${Number(m.created) || 0}`).join(',');
  // A chat error is stored in localStorage, not in the messages: without its own
  // signature, dismissing one re-rendered the same transcript and left the card up.
  const errorSig = chatErrorsHere().map((e) => Number(e.at) || 0).join(',');
  // The one deletion is drawn from the server's verdict, so the verdict is part of what
  // the draw depends on: a chat whose answer turned "removable" with no other change
  // kept its old transcript, and the button never appeared (suspected 4 Dec).
  const removeSig = state.removeInfo?.available
    ? `1:${state.removeInfo.messageID || ''}:${state.removeInfo.notes || 0}`
    : '0';
  const localSteers = steerStore(state.sessionId).pending;
  const sig = hasHistory
    ? `${showable.map((m) => `${m.id}:${m.completed || 0}:${messageSig(m)}`).join(',')}|${pending.length}|${(Array.isArray(localSteers) ? localSteers : []).map((m) => m.id || '').join(',')}|${modeNote ? state.modeNote?.at || 1 : 0}|${waitPost ? `1:${queued?.at || 0}:${String(queued?.text || '').length}:${(queued?.files || []).length}` : 0}|${state.streaming}|${traceSig()}|${alarmsHere().length}|${errorSig}|${state.decisionSeq}|${state.comfyProgress ? `${state.comfyProgress.step}/${state.comfyProgress.steps}` : ''}|${state.comfyPhase || ''}|${downloadLiveKey(state.downloadLive)}|${
        compactPost ? `${compactPost.at}:${compactPost.summary.length}` : ''
      }|${state.earlierCursor ? 1 : 0}|${timerSig}|${powerSig}|${turnSig}|${removeSig}|${compactionLifecycleSig()}`
    : '';
  if (sig && sig === state.renderSig) {
    renderChatNav();
    return;
  }
  state.renderSig = sig;

  if (!hasHistory) {
    // nothing to show: collapse the transcript entirely, so the dock is just
    // the composer and the empty space above it belongs to the cards/napkin
    el.innerHTML = '';
    el.classList.add('is-empty');
    // The next thing drawn in this chat is a beginning, not an arrival.
    drawnFor = '';
    renderChatNav();
    return;
  }
  el.classList.remove('is-empty');
  // The conversation, with each worker's trace where it happened: a run that
  // started at 19:45 belongs above the report that arrives at 19:54, not under
  // it. A *live* trace is the exception: it is the newest thing happening, and
  // the operator watching the end of the chat must see it there. It used to stay
  // at its start, so a deferral or an acknowledgement that arrived mid-run pushed
  // the live thinking up to third-from-last. When it reports, it settles back to
  // its start.
  //
  // An alarm or a chat error is a row, not a post: it is placed *inside* the turn it
  // happened in, at the step it happened at (`notesOf`), and only one that belongs to no
  // turn — a worker's, from before this chat — is merged with the timeline by time.
  const notesOf = [
    ...alarmsHere().map((a) => ({ at: Number(a.at) || 0, html: renderAlarm(a), placed: false })),
    ...chatErrorsHere().map((e) => ({ at: Number(e.at) || 0, html: renderChatError(e), placed: false })),
  ].sort((x, y) => x.at - y.at);
  // The engine's notes about the work, as rows: one per run of them, the same shape they
  // had as posts. `post` is the standalone version, used only if a note lands before any
  // turn — a row with nowhere to live must not disappear.
  const turnRows = [];
  for (let i = 0; i < turnNotes.length; i += 1) {
    const first = turnNotes[i];
    const finished = Boolean(shellNoteOf(first));
    const kind = finished ? 'finished' : 'started';
    let j = i + 1;
    while (j < turnNotes.length && Boolean(shellNoteOf(turnNotes[j])) === finished) j += 1;
    const members = turnNotes.slice(i, j);
    const runs = members.length > 1 ? { members } : null;
    const line = ` data-line="msg:${esc(first.id)}"`;
    const row = (bare) =>
      finished
        ? shellNoteHtml(first, shellNoteOf(first), runs, line, '', '', '', bare)
        : backgroundNoteHtml(first, backgroundNoteOf(first), runs, line, '', '', '', bare);
    turnRows.push({ at: Number(first.created) || 0, html: row(true), post: row(false), placed: false });
    i = j - 1;
  }
  const items = [
    ...tracesFor(currentProject()?.directory).map((t) => ({
      at: t.finishedAt ? Number(t.startedAt) || 0 : Number.MAX_SAFE_INTEGER,
      html: renderTrace(t),
    })),
    ...notesOf,
  ].sort((x, y) => x.at - y.at);
  let html = postHtml;
  let next = 0;
  // The live step belongs to the newest assistant message, inside its own green
  // rule — not to the transcript after it (2 Nov: the operator saw a second grey
  // block with its own head and gap, reading as somebody else's post).
  //
  // "Newest assistant" is not "the last message": a compaction line or a harness
  // message can arrive while a turn is still writing, and the pane used to drop out
  // for that render and come back on the next one — one of the two jumps the operator
  // watched at every step (14 Nov).
  const liveTail = renderSessionStream();
  const paneAt = panePostIndex(showable);
  // A steer is never below the thinking pane. The page paints its own pending copy
  // immediately above the pane; an engine echo that still trails the last assistant
  // step belongs there too, until a step follows it and makes it ordinary history.
  // Both go before the pane tail, not into it, so the live post keeps its waiting line
  // during prefill instead of letting a steer replace it (16 Dec).
  const paintedSteers = (Array.isArray(localSteers) ? localSteers : [])
    .map((m) => renderMessage({ ...m, pending: true }))
    .join('');
  const trailingSteers = new Set();
  if (paneAt >= 0 && turnLive()) {
    for (let i = paneAt + 1; i < showable.length; i += 1) {
      if (isSteerEcho(showable[i])) trailingSteers.add(showable[i]);
    }
  }
  const beforePane =
    [...trailingSteers].map((m) => renderMessage(m)).join('') + paintedSteers;
  // A compaction message arrives while the pane is still open, and it is created
  // after the assistant step it belongs to — so drawing it in message order put it
  // *under* the thinking pane until the next step pushed it up. It belongs above the
  // pane. Move the compaction messages that immediately follow the pane's post into
  // that post's tail, before the pane; they keep that place when the turn ends, so
  // the line does not jump down when the pane goes away.
  const movedCompactions = new Set();
  // The shutdown countdown is the newest thing in the conversation, and the one rule the
  // chat does not break is that nothing is drawn under the thinking pane: it goes into the
  // pane's post, above the pane, or at the end when no pane is open (1 Dec).
  const powerRow = powerNodeHtml();
  let paneTail = powerRow + liveTail;
  if (paneAt >= 0) {
    const lines = [];
    for (let j = paneAt + 1; j < showable.length; j += 1) {
      const next = showable[j];
      if (next?.type !== 'compaction') break;
      movedCompactions.add(next);
      lines.push(compactionLine(next, next.id ? ` data-line="msg:${esc(next.id)}"` : ''));
    }
    if (lines.length) paneTail = lines.join('') + powerRow + liveTail;
  }
  // A download is not a card of its own: the tool call that started it stays open until
  // the file is saved, so the call *is* the progress. It used to be a second row under
  // that call, saying where the bytes were going, and then a third state for one file.
  //
  // Background jobs arrive in ones and fives: a model that starts five commands in a
  // step used to put five notes of the same sentence in the chat, and five finish
  // reports after them (30 Nov). A run of the same note is one row that says how many,
  // and the fold holds the rest — the row is the note, the pile is not the news.
  const noteKind = (m) => (shellNoteOf(m) ? 'finished' : backgroundNoteOf(m) ? 'started' : '');
  const runs = new Map();
  const merged = new Set();
  for (let i = 0; i < showable.length; i += 1) {
    const kind = noteKind(showable[i]);
    if (!kind) continue;
    let j = i + 1;
    while (j < showable.length && noteKind(showable[j]) === kind) j += 1;
    if (j - i > 1) {
      runs.set(showable[i], { members: showable.slice(i, j) });
      for (let k = i + 1; k < j; k += 1) merged.add(showable[k]);
    }
    i = j - 1;
  }
  for (let i = 0; i < showable.length; i += 1) {
    const m = showable[i];
    if (merged.has(m)) continue;
    const at = Number(m.created) || 0;
    while (next < items.length && at && items[next].at < at) {
      const item = items[next++];
      if (!item.placed) html += item.html;
    }
    // The rows that happened during this turn go inside it, in order. A row that
    // belongs to another chat or to a worker's run stays in the timeline.
    const until = Number(showable[i + 1]?.created) || Number.MAX_SAFE_INTEGER;
    const here = m.type === 'assistant'
      ? [...notesOf, ...turnRows].filter((n) => !n.placed && n.at >= at && n.at < until)
      : [];
    for (const n of here) n.placed = true;
    if (!movedCompactions.has(m) && !trailingSteers.has(m)) {
      // The pane's post carries the pane tail, and every steer still awaiting or just
      // read goes immediately BEFORE that tail: above the thinking pane, never under it.
      // Keeping the steer out of `tail` means a live post with a steer still shows its
      // waiting line ("Reading the prompt...") during prefill.
      const tailHere = i === paneAt ? paneTail : '';
      const steerHere = i === paneAt ? beforePane : '';
      html += renderMessage(m, tailHere, removeFrom >= 0 && i >= removeFrom, runs.get(m) || null, here, steerHere);
    }
  }
  while (next < items.length) {
    const item = items[next++];
    if (!item.placed) html += item.html;
  }
  // A note that landed before any turn has nowhere to be a row, so it is drawn as the
  // small post it used to be rather than dropped.
  for (const row of turnRows) if (!row.placed) html += row.post;
  // No assistant post yet: the steer still belongs at the end, above the pane that is
  // about to open.
  if (paneAt === -1 && paintedSteers) html += paintedSteers;
  if (liveTail && paneAt === -1) html += liveTail;
  // A lease that belongs to a run still on this page is drawn in that run's trace, beside its
  // thinking; the line is for a lease whose run has folded or is not here at all (21 Nov).
  const liveRuns = new Set(
    tracesFor(currentProject()?.directory)
      .filter((t) => !t.finishedAt)
      .map((t) => String(t.task || '')),
  );
  html += leasesHere()
    .filter((lease) => !liveRuns.has(String(lease.task || '')))
    .map(renderLease)
    .join('');
  // An armed wake is the one thing the conversation can lose sight of: its call may be
  // on an earlier page ("Load Earlier"), in a chat that was replaced, or behind any
  // future cut. The timer is still owed, so its row is drawn where the chat ends — the
  // countdown, the model's comment, the operator's note and both chips — rather than
  // leaving a wake nobody can see or cancel (30 Nov).
  html += orphanTimerHtml();
  // The shutdown countdown is drawn with the pane (see paneTail) or, with no pane open,
  // here at the end. Never after the pane: nothing spawns under it, ever.
  if (paneAt < 0) html += powerRow;
  if (pendingCompact) {
    html += compactRow({
      id: 'pending',
      running: true,
      limit: wired.architectLimit?.() || 0,
      since: pendingCompact.since,
      status: 'running',
    });
  }
  // The engine gives the newest page and an opaque cursor for the page before it.
  // The button is part of the conversation, at its top, only when there is more.
  const earlier = hasHistory && state.earlierCursor
    ? '<div class="load-earlier"><button type="button" class="load-earlier-btn" data-load-earlier>Load Earlier</button></div>'
    : '';
  // What is on screen now, read before the draw replaces it: a row whose name is not
  // in here is a row that just arrived ("a line that arrives", above).
  const seenRows = [];
  for (const node of el.querySelectorAll(ROWS)) {
    const key = lineKey(node);
    if (key) seenRows.push(key);
  }
  const chat = String(currentProject()?.directory || '');
  const firstDraw = chat !== drawnFor;
  drawnFor = chat;
  el.innerHTML = earlier + html + modeNote + waitPost + pending;
  // The curtain is the only motion of a switch; a second settle-in on top made the
  // reveal feel busy and restarted the old chat's arrival clock.
  arrive(el, seenRows, firstDraw && !settleArrivals);
  // The live panel's slide is a transform on a node this rebuild just replaced, so
  // the offset has to be put back or the text snaps to its first line.
  restoreStreamView();
  // The question is the conversation's last post, not an overlay over it.
  wired.mountAskPost();
  if (stick) scrollChatToBottom();
  // New lines change the distance to the end, not the place the reader is reading:
  // measure again now that they are laid out, so a box that changes size later
  // holds these words still rather than the old ones.
  captureChatSlack();
  renderChatNav();
}

/**
 * How many nodes a post shows before the rest go behind its "Load Earlier" chip, and how
 * many each press of that chip adds. The rule lives in web/node-window.js, because a
 * worker's trace uses the same one.
 */
export { NODE_PAGE } from './node-window.js';

/**
 * A node is one thing that happened in the post, in the order it happened: a reasoning
 * block, a tool call — or the model speaking to the operator. Speech is a node too, which
 * is what keeps the words where they were said: outside the count they piled up at the top
 * of a long post, all the narration of the turn stacked above the work (2 Dec).
 */
const nodePart = (part) =>
  part?.type === 'text' ||
  (part?.type === 'reasoning' && String(part.text || '').trim()) ||
  part?.type === 'tool';

/** The tool's own status says it is still running: a download in progress, a shell that has not returned. */
const stillRunning = (part) => /run|stream|pend|progress/i.test(String(part?.status || ''));

/**
 * Is this node still happening? Those are the three the window never hides: a timer that
 * will wake the chat, a lease on the operator's screen, and a download with bytes arriving.
 * Everything else — a cancelled timer, an ended lease, a finished download — is history and
 * takes its turn behind the chip.
 */
function liveNode(part, leaseLive) {
  if (part?.type !== 'tool') return false;
  const name = String(part.name || '');
  if (/(^|[_:])timer$/i.test(name)) return Boolean(timerFor(part)) && !timerGone(part);
  if (/(^|[_:])lease$/i.test(name)) return Boolean(leaseLive?.(part));
  if (/(^|[_:])download$/i.test(name)) return stillRunning(part);
  return false;
}

/** Put the fade class on the node's own first tag, whatever shape it is. */
const withLeaving = (html, leaving) =>
  leaving ? String(html).replace(/^(\s*<[a-z]+[^>]*?) class="/, '$1 class="is-leaving ') : html;

// A fade has a moment in it the next draw must catch; a quiet chat may poll a minute later.
let leavingTimer = 0;
function scheduleLeavingDraw(times) {
  const soonest = Math.min(...times.map((at) => at + LEAVE_HOLD_MS + LEAVE_FADE_MS));
  const wait = Math.max(16, soonest - Date.now() + 16);
  clearTimeout(leavingTimer);
  leavingTimer = setTimeout(() => {
    leavingTimer = 0;
    state.renderSig = '';
    renderTranscript();
  }, wait);
  // A fade must not keep the process alive on its own.
  leavingTimer.unref?.();
}

/**
 * Show NODE_PAGE more nodes in one post or trace. The next draw is the same conversation
 * with a bigger window: the newly revealed nodes land under the chip, in the order they
 * were done, and the chip keeps naming exactly what is still hidden.
 */
export function showMoreNodes(key) {
  const k = String(key || '');
  if (!k) return;
  moreNodes(k);
  // The budget is page state, not message state: nothing in the conversation changed,
  // so the draw has to be asked for rather than waited for.
  state.renderSig = '';
  renderTranscript();
}

/**
 * The engine's note that a backgrounded command finished.
 *
 * The engine posts it as a synthetic message whose text is its own wire format —
 * `<shell id="sh_…" state="completed" command="…">output</shell>` — because that is
 * what a model reads. Drawn as a harness post it became a shouty header made of the
 * whole command and a wall of unwrapped output inside the engine's markup (30 Nov).
 * The fields are on the message's own metadata, so the page reads them and leaves
 * the wire format to the model.
 */
export function shellNoteOf(m) {
  const text = String(m?.text || '');
  const meta = m?.raw?.metadata && typeof m.raw.metadata === 'object' ? m.raw.metadata : {};
  // The engine says this message is a shell's result on its metadata; the wire text is a
  // second opinion. A background command's output arrives *after* the turn it belongs to,
  // so the message can be the only one of its kind — it must be read whatever the text
  // looks like (2 Dec).
  if (!/^<shell\b/.test(text) && String(meta.source || '') !== 'shell') return null;
  const rawCommand = String(m?.description || '').trim();
  const command = withoutShellSetup(rawCommand);
  // The tag can span lines: the command inside it contains the operator's newlines
  // (`… | Out-Null\n& "…\BSArch64.exe" unpack …`). Anchoring on the command itself is the
  // only reliable end — its first `">` may be inside the command, and its first line may
  // not hold the `">` at all. That multi-line shape used to fail the match and fall back
  // to the raw wire format, header and all (2 Dec).
  let start = -1;
  if (rawCommand) {
    const at = text.indexOf(`command="${rawCommand}"`);
    if (at >= 0) start = text.indexOf('">', at + 9 + rawCommand.length) + 2;
  }
  if (start < 2) {
    const close = text.indexOf('">');
    if (close < 0) return null;
    start = close + 2;
  }
  const tag = text.slice(0, start);
  const inner = text.slice(start).replace(/<\/(?:shell|background-result)>\s*$/, '');
  // The engine writes "Exited with code N" into the body as well; the pill carries it.
  const body = inner
    .replace(/\s*Exited with code \d+\s*$/i, '')
    .replace(/^\s*\n/, '')
    .replace(/\s+$/, '');
  const tagState = /(?:^|\s)state="([^"]*)"/.exec(tag)?.[1] || '';
  const exit = typeof meta.exit === 'number' ? meta.exit : null;
  return {
    id: String(meta.shellID || '').trim(),
    command,
    state: String(meta.state || tagState || '').trim(),
    exit,
    truncated: Boolean(meta.truncated),
    body,
  };
}

/** The short name of a command: the script it runs, or the program it starts. */
export function commandName(command) {
  const c = String(command || '').trim();
  if (!c) return 'background command';
  // A script is the informative part of "powershell -NoProfile -File "C:\…\x.ps1"" — the
  // flags are the same on every line and the path is a rail of folders.
  const script = /-[Ff]ile\s+"?([^"\s]+)"?/.exec(c)?.[1] || /-[Cc]ommand\s+"([^"]+\.ps1)"/.exec(c)?.[1] || '';
  if (script) return script.split(/[\\/]/).pop();
  const first = c.split(/\s+/)[0];
  return first.length > 44 ? `${first.slice(0, 43)}…` : first;
}

/** The mirrored output a background steer names: `.project/logs/shell-<id>.out`. */
const MIRRORED = /(\.project[\\/]logs[\\/](shell-[\w-]+\.out))/i;

/**
 * The harness's note that a command went to the background.
 *
 * It is a `[harness]` steer — three lines telling the model where the output is being
 * copied and not to end its turn waiting. For the operator that was a paragraph per
 * command, and a model that starts five commands in one step filled the chat with five
 * of them (30 Nov). The path in the sentence is the whole fact, so it becomes a row.
 */
export function backgroundNoteOf(m) {
  if (m?.type !== 'user') return null;
  const text = String(m?.text || '');
  if (!/^\s*\[harness\]/i.test(text)) return null;
  if (!/moved that command to the background/i.test(text)) return null;
  const hit = MIRRORED.exec(text);
  if (!hit) return null;
  return { file: hit[1].replace(/\\/g, '/'), name: hit[2] };
}

/** The head of a note row: dot, name, count, target, then the pill and the time on the right. */
const noteHead = ({ cls, label, name, count = 0, target = '', pill = '', pillCls = '', stamp = '', id, open, title = '' }) => `
      <div class="tool-head" role="button" tabindex="0" data-tool-toggle="${esc(id)}" aria-expanded="${open}" aria-controls="${esc(id)}-detail"${title ? ` title="${esc(title)}"` : ''}>
        <span class="status-dot ${cls}" role="img" aria-label="${esc(label)}"></span>
        <span class="tool-name">${esc(name)}</span>
        ${count > 1 ? `<span class="tool-count" title="${count} of them, one row">×${count}</span>` : ''}
        ${target ? `<span class="tool-target">${esc(target)}</span>` : '<span class="tool-target"></span>'}
        <span class="tool-head-end">${pill ? `<span class="tool-state state-pill ${pillCls}">${esc(pill)}</span>` : ''}${stamp}</span>
        <span class="tool-chev" aria-hidden="true">›</span>
      </div>`;

/** A command sent to the background, and the copy of its output the model was pointed at. */
function backgroundNoteHtml(m, note, runs, line, taken, takenAttr, stamp, bare = false) {
  const id = `background:${m.id || note.name}`;
  const open = state.open.has(id);
  const count = runs ? runs.members.length : 1;
  const files = (runs ? runs.members : [m]).map((x) => backgroundNoteOf(x)?.file).filter(Boolean);
  // One row per command until there are several: then the row is the group, and the
  // paths are one click away — the same "n calls" shape the browser group uses.
  const target = count > 1 ? '' : note.file;
  const label = count > 1 ? `${count} background tasks` : 'background task';
  const card = `<div class="tool-card${open ? ' open' : ''}" data-tool-card="${esc(id)}"${bare ? line : ''}>${noteHead({
    cls: 'ok',
    label,
    name: 'Background task',
    count,
    target,
    stamp,
    id,
    open,
  })}
      <div class="tool-detail" id="${esc(id)}-detail"${open ? '' : ' hidden'}>
        <div class="tool-body"><pre>${esc(files.join('\n'))}</pre></div>
      </div>
    </div>`;
  if (bare) return card;
  return `<div class="msg harness is-note${taken}"${line}${takenAttr} data-msg="synapse"><div class="msg-body">${card}</div></div>`;
}

/** A finished background command: one line, the state beside it, and the output folded. */
function shellNoteHtml(m, note, runs, line, taken, takenAttr, stamp, bare = false) {
  const id = `shell:${m.id || note.id || 'job'}`;
  const open = state.open.has(id);
  const members = runs ? runs.members.map((x) => shellNoteOf(x)).filter(Boolean) : [note];
  const count = members.length;
  const failed = members.filter((n) => n.exit !== null && n.exit !== 0);
  const stopped = !failed.length && members.some((n) => /interrupt|cancel|fail|error/i.test(n.state));
  const cls = failed.length ? 'err' : stopped ? 'warn' : 'ok';
  const pill = failed.length
    ? (count > 1 ? `${failed.length} failed` : `Exit ${failed[0].exit}`)
    : stopped
      ? 'Stopped'
      : 'Finished';
  // One command gets its own output; several get one honest line each, because a
  // folded pile of five outputs is the spam this row replaced.
  const blocks = count > 1
    ? members.map((n) => `${commandName(n.command)} — ${n.exit !== null && n.exit !== 0 ? `Exit ${n.exit}` : stopped ? 'Stopped' : 'Finished'}`)
    : [note.command, `${note.body || '(no output)'}${note.truncated ? '\n(output truncated by the engine)' : ''}`];
  const card = `<div class="tool-card${open ? ' open' : ''}" data-tool-card="${esc(id)}"${bare ? line : ''}>${noteHead({
    cls,
    label: pill,
    name: 'Shell finished',
    count,
    target: count > 1 ? '' : commandName(note.command),
    pill,
    pillCls: cls,
    stamp,
    id,
    open,
    title: count > 1 ? members.map((n) => commandName(n.command)).join(', ') : note.command,
  })}
      <div class="tool-detail" id="${esc(id)}-detail"${open ? '' : ' hidden'}>
        ${blocks.map((text, i) => `<div class="tool-body"><pre${count === 1 && failed.length && i === blocks.length - 1 ? ' class="is-error"' : ''}>${esc(text)}</pre></div>`).join('')}
      </div>
    </div>`;
  if (bare) return card;
  return `<div class="msg harness is-note${taken}"${line}${takenAttr} data-msg="synapse"><div class="msg-body">${card}</div></div>`;
}

/**
 * A timer in this chat whose call is not among the messages on screen.
 *
 * `observe` in src/timers.js reads the call out of the transcript, but the wake does not
 * need the card: it is a message into the session, and the session is fine. The card is
 * what the operator cancels from, so a call that is not drawn — an older page, a replaced
 * chat, a transcript the engine trimmed — left an armed timer with no way to reach it but
 * the rail's glyph. This draws it again from the timer itself: the same comment, the same
 * due time, and the note the operator wrote (the chips read it from the same record), so
 * nothing about the wait changes and it cannot be lost again.
 */
export function orphanTimerHtml() {
  const session = String(state.sessionId || '');
  if (!session) return '';
  const armed = (state.timers || []).filter((t) => String(t.sessionId || '') === session);
  if (!armed.length) return '';
  const drawn = new Set();
  for (const m of state.messages || []) {
    for (const p of Array.isArray(m?.parts) ? m.parts : []) {
      if (p?.type === 'tool' && p.id) drawn.add(String(p.id));
    }
  }
  const timer = armed.find((t) => t.callId && !drawn.has(String(t.callId)));
  if (!timer) return '';
  const at = Number(timer.askedAt) || Number(timer.at) || Number(timer.due) || 0;
  const due = Number(timer.due) || 0;
  const minutes = at && due > at ? Math.max(1, Math.round((due - at) / 60_000)) : 1;
  // The comment is the card's one-line target, so it comes first: a tool card names its
  // call by its first argument, and `10` says nothing about the wait.
  const part = {
    id: String(timer.callId),
    type: 'tool',
    name: 'synapse-timer_timer',
    status: 'completed',
    input: { comment: String(timer.comment || 'a wake the model asked for'), minutes },
    _at: at || Date.now(),
    _k: `timer-row:${timer.callId}`,
  };
  return `<div class="msg harness is-note" data-line="msg:timer:${esc(part.id)}" data-msg="synapse"><div class="msg-body">${renderTool(part)}</div></div>`;
}

/**
 * The harness's shutdown countdown, as a node in the chat.
 *
 * It is the timer's card with one difference: there is nothing to add to it. A wake can
 * carry a sentence from the operator; a machine turning itself off has no message, so the
 * only thing to do about it is Cancel (1 Dec). It is not a message: the server owns the
 * clock, tells the page on every tick, and the page draws what it is told.
 */
export function showPowerNode(seconds, automated = false) {
  const left = Math.max(0, Number(seconds) || 0);
  // A tick only moves the number, and the ticker does that without a redraw: a whole
  // transcript rebuilt every second for twenty seconds is the one thing not to do.
  const had = Boolean(state.shutdownNode);
  state.shutdownNode = { at: Date.now() + left * 1000, automated: Boolean(automated) };
  if (had) return;
  state.renderSig = '';
  renderTranscript();
}

/** The countdown ended — cancelled, refused or done. The node goes with it. */
export function hidePowerNode() {
  if (!state.shutdownNode) return;
  state.shutdownNode = null;
  state.renderSig = '';
  renderTranscript();
}

/** The node itself: dot, name, the countdown, Cancel, and what it will do. */
export function powerNodeHtml() {
  const power = state.shutdownNode;
  if (!power) return '';
  // A countdown whose deadline is long past has ended, whatever the stream said: a row
  // left saying 00:00:00 is the page claiming the machine is about to go when it is not.
  if (power.at && Date.now() - power.at > 2000) {
    state.shutdownNode = null;
    return '';
  }
  const name = power.automated ? 'Auto-Shutdown' : 'Shutdown';
  const lead = power.automated
    ? 'the harness is idle and Auto-Shutdown is on — Cancel keeps the PC on'
    : 'the timer you set has run out — Cancel keeps the PC on';
  return `<div class="msg harness is-note power-node" data-line="msg:power" data-msg="synapse"><div class="msg-body">
    <div class="tool-card" data-tool-card="power">
      <div class="tool-head" title="${esc(lead)}">
        <span class="status-dot warn" role="img" aria-label="shutting down"></span>
        <span class="tool-name">${esc(name)}</span>
        <span class="tool-lease-clock" data-power-at="${power.at}">${esc(hhmmss(Math.max(0, power.at - Date.now())))}</span>
        <button type="button" class="timer-chip is-cancel" data-power-cancel title="Keep the PC on">Cancel</button>
        <span class="tool-target">${esc(lead)}</span>
      </div>
    </div>
  </div></div>`;
}

// The role label shares the first line with the text; the time rides the right.
export function renderMessage(m, tail = '', remove = false, runs = null, notes = [], beforeTail = '') {
  const t = hhmm(m.created);
  const stamp = t ? `<span class="msg-time">${t}</span>` : '';
  // The name this post travels under while it slides in. Every message the page draws
  // has an id — the engine's, or the `local-` one an echo carries until the reload.
  const line = m.id ? ` data-line="msg:${esc(m.id)}"` : '';
  // The delete chip highlights the posts it would remove; this is the only hook the
  // hover and confirmation need.
  const taken = remove ? ' is-remove-target' : '';
  const takenAttr = remove ? ' data-remove-target="1"' : '';

  // A harness steer is a real user-role turn — the engine has no synthetic role for a
  // mid-turn prompt — but it is Synapse speaking, not the operator. Draw it with the
  // standard harness post, never as "You" (22 Nov).
  if (m.type === 'user' && /^\s*\[harness\]/i.test(String(m.text || ''))) {
    // The one harness steer that repeats — one per backgrounded command — is a fact
    // about a job, not a paragraph to read: it gets the tool row.
    const background = backgroundNoteOf(m);
    if (background) return backgroundNoteHtml(m, background, runs, line, taken, takenAttr, stamp);
    const body = String(m.text || '').replace(/^\s*\[harness\]\s*/i, '');
    return `<div class="msg harness${taken}"${line}${takenAttr} data-msg="synapse"><div class="msg-body">
      ${stamp}<span class="msg-role">Synapse · harness</span>
      <div class="msg-answer">${renderMarkdown(body)}</div>
    </div></div>`;
  }
  if (m.type === 'user') {
    // What was attached is part of the message, not a footnote to it: the operator
    // asked about a file, and a transcript that shows the sentence and hides the
    // file cannot be read later.
    const files = Array.isArray(m.files) ? m.files : [];
    // One chip, drawn by the one function that draws chips (web/format.js), so a
    // message, a model's answer and a steer cannot drift apart. A previewable chip
    // is drawn only when the bytes are still on the message: `attachmentImage` or
    // `attachmentText` is the test. A saved text file in a trace uses `src` instead.
    const chips = files.length
      ? `<span class="msg-files">${files
          .map((f, index) =>
            fileChip(f, {
              msgId: attachmentImage(m, index) || attachmentText(m, index) ? m.id : '',
              index,
            }),
          )
          .join('')}</span>`
      : '';
    // A sent message can become a new one: this puts its words and attachments
    // back in the composer, where it can be edited before it is sent again. The
    // bytes are on the raw message the engine kept; a local echo carries them on
    // `_files` until the reload replaces it.
    const reuse = m.id
      ? `<button type="button" class="msg-reuse" data-reuse-msg="${esc(m.id)}"
           title="Copy this message and its attachments into the composer"
           aria-label="Copy this message into the composer">
           <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor"
                stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
             <path d="M3 5.4A5.2 5.2 0 1 1 3 10.6"/><path d="M3 2.6v3.2h3.2"/>
           </svg><span>Reuse</span></button>`
      : '';
    const removeButton = removeButtonHtml(m, remove);
    // A steer is the operator speaking while the turn runs. The engine keeps the
    // marker so the model knows what it is; the operator sees the same purple
    // "You" with a yellow STEER: prefix, so the difference is visible at a glance.
    // The marker carries the time the operator sent it: `[steer 13:02:11]`. It is the
    // model's clue that an instruction may be older than the turn it lands in, and the
    // operator's on hover. The sentence is everything after the bracket, so both forms
    // (with and without a stamp, from before this change) render the same.
    const steer = String(m.text || '').match(/^\[steer(?:\s+(\d{2}:\d{2}:\d{2}))?\]\s*([\s\S]*)$/);
    const said = steer ? steer[2] : m.text;
    const sentAt = steer ? steer[1] || '' : '';
    // The tag lives at the start of the sentence, not in the header: it belongs to
    // the words. A purple dot breathes beside it while the steer has not been read —
    // the same "something is happening" mark a compaction gets, in the operator's
    // own colour (26 Nov).
    const pending = m.pending ? ' is-pending' : '';
    const dot = steer && m.pending ? '<span class="steer-dot" aria-hidden="true"></span>' : '';
    // A waiting steer can be taken back: the engine holds it in an inbox until the model
    // reaches its next step, and the inbox entry can be deleted. The button only exists
    // while it is waiting, and only once the server has told us the id (12 Dec).
    const cancel =
      steer && m.pending && m.inboxID
        ? `<button type="button" class="steer-cancel" data-steer-cancel="${esc(m.inboxID)}" title="Withdraw this steer — the model has not read it yet">✕</button>`
        : '';
    const lead = steer
      ? `${dot}<span class="msg-steer"${sentAt ? ` title="Sent at ${sentAt}"` : ''}>STEER:</span> `
      : '';
    // The speaker is its own line, the way Architect and Synapse are. The old row
    // put "You" and the sentence on one baseline, which was a vertical-alignment
    // problem with no right answer at every chat size (26 Nov).
    return `<div class="msg user${steer ? ' is-steer' : ''}${pending}${taken}"${line}${takenAttr} data-msg="user"><div class="msg-body">
      <div class="msg-head"><span class="msg-role">You</span><span class="msg-head-right">${cancel}${removeButton}${reuse}${stamp}</span></div>
      <div class="msg-text">${lead}${esc(said)}</div>${chips}
    </div></div>`;
  }
  if (m.type === 'synthetic') {
    // Synapse speaking: a worker's report, or something the harness needs the
    // Architect to know. Identical block to the Architect's and the operator's —
    // same header, same rule down the left — in Synapse's own colour.
    //
    // The leading "[harness]" is stripped because the header already names the
    // speaker. Reports written before that was true are still in the transcript,
    // so this is done here rather than only at the source.
    // The engine's report that a backgrounded command finished is its own shape: the
    // wire format is the model's, and the operator gets the card that line deserves.
    const shell = shellNoteOf(m);
    if (shell) return shellNoteHtml(m, shell, runs, line, taken, takenAttr, stamp);
    const label = m.description ? esc(m.description) : 'report';
    const body = String(m.text || '').replace(/^\s*\[harness\]\s*/i, '');
    // A PROHIBITED refusal is the one harness line in red: the operator's protected
    // list said no to a change, which is an alarm, not a report (4 Nov).
    const prohibited = String(m.description || '').trim().toUpperCase() === 'PROHIBITED';
    const cls = `msg harness${prohibited ? ' is-prohibited' : ''}`;
    // The engine announces every file it loads as an instruction and posts the whole
    // text with it — `android\AGENTS.md` ran to a hundred lines and buried the new
    // chat the moment it was compacted. The content is in the model's context either
    // way, so the chat keeps one line and the text behind it (1 Nov).
    if (/^loaded\s/i.test(String(m.description || '')) && /^instructions from:/i.test(body)) {
      const nl = body.indexOf('\n');
      const head = nl === -1 ? body : body.slice(0, nl);
      const rest = nl === -1 ? '' : body.slice(nl + 1).replace(/^\s+/, '');
      // "Instructions from: F:\dev\...\android\AGENTS.md" is a path, and a path at the
      // head of a line pushes the chevron off the edge. The file's last two parts name
      // it, and the full path is one hover away.
      const full = String(/^instructions from:\s*(.*)$/i.exec(head)?.[1] || '').trim();
      const short = full.split(/[\\/]/).filter(Boolean).slice(-2).join('\\') || full;
      const key = `loaded:${m.id}`;
      return `<div class="msg harness${taken}"${line}${takenAttr} data-msg="synapse"><div class="msg-body">
        ${stamp}<span class="msg-role">Synapse · ${label}</span>
        <details class="chat-post" data-k="${esc(key)}"${state.open.has(key) ? ' open' : ''}>
          <summary><span class="chat-post-note" title="${esc(full)}">Instructions from ${esc(short)}</span></summary>
          <div class="chat-post-body" data-fold-body>${renderMarkdown(rest)}</div>
        </details>
      </div></div>`;
    }
    // A refusal is one line, not a paragraph. The rule behind it ("do not try another
    // tool …") is the model's instruction; the operator needs the fact, and the
    // sentence is one click away. Measured 12 Nov: a refused command filled three
    // lines of the chat before this.
    if (prohibited) {
      const key = `refused:${m.id}`;
      const sentence = String(body || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
      return `<div class="${cls}${taken}"${line}${takenAttr} data-msg="synapse"><div class="msg-body">
        ${stamp}<span class="msg-role">Synapse</span>
        <details class="chat-post is-refusal" data-k="${esc(key)}"${state.open.has(key) ? ' open' : ''}>
          <summary title="${esc(sentence)}"><span class="chat-post-note">⛔ PROHIBITED · the protected list refused this change</span></summary>
          <div class="chat-post-body" data-fold-body>${esc(String(body || ''))}</div>
        </details>
      </div></div>`;
    }
    return `<div class="${cls}${taken}"${line}${takenAttr} data-msg="synapse"><div class="msg-body">
      ${stamp}<span class="msg-role">Synapse · ${label}</span>
      <div class="msg-answer">${renderMarkdown(body)}</div>
    </div></div>`;
  }
  if (m.type === 'compaction') {
    // A compaction is just another tool call in the conversation. Its own row owns
    // the line marker; there is no extra trace wrapper or vertical interruption.
    return compactionLine(m, `${line}${takenAttr}`);
  }
  if (m.type === 'assistant') {
    const body = [`${stamp}<span class="msg-role">Architect</span>`];
    const parts = m.parts || [];
    // One plain sentence per distinct failure in this post: the engine can repeat
    // the same error at every step it retried, and a caption under each copy would
    // be the same advice three times.
    const shownHints = new Set();
    // The page's own live post is not the only empty post a turn can have: the
    // engine creates its assistant message before it has any parts, and a poll
    // can replace the page's post with it. An unfinished empty message is the
    // same moment, so it wears the same waiting line instead of a bare ellipsis.
    const waitingHere = m.live || ((m.completed === false || (m.completed == null && state.busy)) && !tail);
    // The last text of a message that has no tool calls is the answer: it gets
    // the green rule down its left, so prose is one glance away from the
    // reasoning and tool cards above it. Narration in a step that also calls a
    // tool stays plain — that is work, not the answer.
    const lastText = parts.map((p, i) => (p.type === 'text' ? i : -1)).filter((i) => i >= 0).pop();
    // A turn is grouped into one message, so "was there work?" is a question
    // about the parts before the last text, not about a separate message. Text
    // followed by a tool is narration; text after the work is the answer.
    const workBefore =
      lastText !== undefined &&
      parts.slice(0, lastText).some((p) => p.type === 'reasoning' || p.type === 'tool');
    const toolAfter = lastText !== undefined && parts.slice(lastText + 1).some((p) => p.type === 'tool');
    // A post is a run of nodes: a reasoning block and a tool call are both something the
    // model *did*, and they arrive in the order it did them. The page keeps the newest
    // NODE_PAGE of them and puts the rest behind one chip at the top of the post; each
    // press of the chip adds another NODE_PAGE to what that post shows (1 Dec). The
    // operator reads as far back as they want, and nothing is thrown away: the chat is
    // rebuilt from the same parts every poll. A post still being written obeys the same
    // rule — the oldest node drops as the newest arrives, open or closed.
    const nodeKey = `nodes:${m.id || 'live'}`;
    const { budget } = nodeWindow(nodeKey, 0);
    const nodeAt = parts.map((p, i) => (nodePart(p) ? i : -1)).filter((i) => i >= 0);
    // Which of them are still happening: a timer that will wake the chat, a lease on the
    // operator's screen, a download with bytes still arriving (1 Dec).
    const lease = sessionLease();
    const leaseLive = (part) =>
      Boolean(lease && Number(lease.until) > Date.now() && String(part.id || '') === newestLeaseCallId());
    const pinned = new Set();
    for (const i of nodeAt) if (liveNode(parts[i], leaseLive)) pinned.add(parts[i]._k);
    const settle = settleWindow({
      keys: nodeAt.map((i) => parts[i]._k),
      budget,
      pinned,
      leaving: state.nodeLeaving?.get(nodeKey) || new Map(),
      pinnedBefore: state.nodePinned?.get(nodeKey) || new Set(),
      now: Date.now(),
    });
    state.nodeLeaving.set(nodeKey, settle.leaving);
    state.nodePinned.set(nodeKey, pinned);
    // A fade has a moment in it the next draw has to catch: the redraw is asked for, not
    // waited for, because a poll may be a minute away in a quiet chat.
    if (settle.leaving.size) scheduleLeavingDraw([...settle.leaving.values()]);
    const hiddenAt = new Set(nodeAt.filter((i) => !settle.visible.has(parts[i]._k)));
    body.push(loadNodesHtml(nodeKey, hiddenAt.size));
    // A text after the header is its own post and needs the time it was written. The
    // first thing directly under the role already has the header's timestamp beside it.
    let seenPostContent = hiddenAt.size > 0;
    // A PROHIBITED refusal or a chat error that happened during this turn is a row in it,
    // at the step it happened at — not a post boundary and not something that sinks to the
    // bottom of the turn as the turn grows (1 Dec).
    const pendingNotes = [...(notes || [])].sort((a, b) => a.at - b.at);
    const flushNotes = (until) => {
      while (pendingNotes.length && pendingNotes[0].at <= until) {
        body.push(pendingNotes.shift().html);
        seenPostContent = true;
      }
    };
    // Which browser calls start a group, over the whole post: a hidden prefix must not
    // leave the visible half of a group drawing itself as its own first call.
    const browserStart = new Set();
    parts.forEach((p, i) => {
      if (p?.type !== 'tool' || !isBrowserTool(p)) return;
      const before = parts[i - 1];
      if (!(before?.type === 'tool' && isBrowserTool(before))) browserStart.add(i);
    });
    for (const [i, part] of parts.entries()) {
      if (hiddenAt.has(i)) continue;
      flushNotes(Number(part._at) || 0);
      // A node whose reason for staying has just gone: it fades rather than vanishing, so
      // the operator sees the pill say "cancelled" instead of a row blinking out.
      const fade = settle.leaving.has(part._k) && Date.now() - settle.leaving.get(part._k) >= LEAVE_HOLD_MS;
      const leaving = fade ? ' is-leaving' : '';
      // The model's actual answer goes in its own panel, rendered as markdown,
      // so it is visually separate from reasoning and tool noise. The separator
      // only exists when there was work in this turn to separate it from.
      if (part.type === 'text') {
        const answer = i === lastText && workBefore && !toolAfter ? ' is-answer' : '';
        // The last words of a *finished* turn break the post's rule (5 Dec). Everything
        // above is the work; this is the statement the model stopped on, and the operator
        // asked for the one break in the green line to sit exactly there — a signal that
        // the turn is over, not a divider inside the work.
        const closing = Boolean(answer) && Boolean(m.completed) && !m.live;
        if (closing && body.length) {
          body.splice(0, body.length, `<div class="msg-work">${body.join('')}</div>`);
        }
        const name = part._k ? ` data-line="part:${esc(part._k)}"` : '';
        const at = Number(part._at) || Number(m.created) || 0;
        const ownTime =
          seenPostContent && at
            ? `<span class="msg-answer-time">${esc(hhmm(at))}</span>`
            : '';
        const own = ownTime ? ' has-time' : '';
        body.push(
          `<div class="msg-answer${answer}${closing ? ' is-closing' : ''}${own}${leaving}"${name}>` +
            `${ownTime}${renderMarkdown(part.text)}</div>`,
        );
        seenPostContent = true;
      }
      else if (part.type === 'reasoning') {
        // Every visible reasoning block is its own fold: the chip above decides how
        // many of them there are, so there is no second, older fold to explain.
        if (!String(part.text || '').trim()) continue;
        body.push(
          `<details class="reasoning${leaving}" data-k="${esc(part._k)}" data-line="part:${esc(part._k)}"${state.open.has(part._k) ? ' open' : ''}>` +
            `<summary>${esc(reasoningGist(part.text))}</summary>` +
            `<div class="fold-wrap" data-fold-body><pre>${esc(part.text)}</pre></div></details>`,
        );
        seenPostContent = true;
      }
      else if (part.type === 'tool') {
        if (isBrowserTool(part)) {
          // A run of browser calls is one intention; the first one draws the group.
          if (!browserStart.has(i)) continue;
          const group = [];
          for (let j = i; j < parts.length && parts[j].type === 'tool' && isBrowserTool(parts[j]); j += 1) group.push(parts[j]);
          body.push(withLeaving(group.length > 1 ? renderBrowserGroup(group, group[0]._k) : renderTool(part), leaving));
        } else body.push(withLeaving(renderTool(part), leaving));
        seenPostContent = true;
      }
      // The step's own error, at the step: the compaction row in red for one the engine
      // aborted (a Stop, a refused call), and the red block only for a step that failed.
      else if (part.type === 'error') {
        const name = part._k ? ` data-line="part:${esc(part._k)}"` : '';
        if (part.quiet) {
          body.push(interruptRow(part, name));
        } else {
          body.push(`<div class="msg-error"${name}>${esc(part.text || 'The step failed')}</div>`);
          const note = errorNote(part.text || '', shownHints);
          if (note) body.push(note);
        }
        seenPostContent = true;
      }
    }
    // A row that arrived after the last step of the turn belongs at the end of it.
    flushNotes(Number.MAX_SAFE_INTEGER);
    // A post the page opened on the turn's first token has no parts yet; its
    // thinking is the live tail underneath, so the placeholder ellipsis would sit
    // above the words it is waiting for (10 Nov). A post opened at the *start* of the
    // turn has neither a tail nor parts for a few seconds while the model reads its
    // prompt: an empty green-headed box read as "nothing is happening", so it says
    // what it is doing (11 Nov).
    // A tool that is running says what it is doing, above whatever text came before it:
    // a page load can take twenty seconds and emits nothing while it does, and the
    // operator could not tell "wait" from "dead" (11 Nov). It is shown even when the
    // model already said something this turn — which is the usual shape of a tool call.
    if (m.live && state.liveTool) {
      body.push(`<div class="trace-line is-waiting">${esc(state.liveTool)}</div>`);
    } else if (parts.length === 0 && !m.error && !(m.live && tail)) {
      body.push(
        waitingHere
          ? `<div class="trace-line is-waiting" data-wait>${esc(waitingText(state.wait, serverNow()) || 'Thinking…')}</div>`
          : '<span class="msg-text">…</span>',
      );
    }
    // The error is already a part of its own step (see `tagged`): drawing it again here
    // would put a second copy at the end of the turn, under everything the turn did
    // after it. Only a message whose parts never reached this loop keeps it here — and
    // not one a refusal already explains (7 Dec).
    if (m.error && !m.refusalExplained && !parts.some((p) => p?.type === 'error')) {
      body.push(`<div class="msg-error">${esc(m.error)}</div>`);
      const note = errorNote(m.error, shownHints);
      if (note) body.push(note);
    }
    return `<div class="msg assistant${taken}"${line}${takenAttr} data-msg="assistant"><div class="msg-body">${body.join('')}${beforeTail}${tail}</div></div>`;
  }
  const shownHints = new Set();
  const body = m.error
    ? `<div class="msg-error">${esc(m.error)}</div>${errorNote(m.error, shownHints)}`
    : `<span class="msg-text">${esc(m.text)}</span>`;
  // An engine type with nothing of its own is the harness speaking, not a fourth
  // speaker: there is no "idle" or "system" role in this chat.
  return `<div class="msg${taken}"${line}${takenAttr}><div class="msg-body">${stamp}<span class="msg-role">Synapse</span>${body}</div></div>`;
}

let toolSeq = 0;

// The MCP tools arrive named `synapse-browser_open`, which is a machine's word for it.
// The card says what the model is doing instead, so a reader does not have to translate.
const BROWSER_VERBS = {
  open: 'SynaBrowse · Open',
  read: 'SynaBrowse · Read',
  click: 'SynaBrowse · Click',
  type: 'SynaBrowse · Type',
  press: 'SynaBrowse · Key',
  wait: 'SynaBrowse · Wait',
  scroll: 'SynaBrowse · Scroll',
  screenshot: 'SynaBrowse · Screenshot',
  watch: 'SynaBrowse · Watch',
  tabs: 'SynaBrowse · Tabs',
  handoff: 'SynaBrowse · Handoff',
  download: 'SynaBrowse · Download',
  close: 'SynaBrowse · Close',
};

/**
 * Did the turn end with a tool call written into the answer instead of made?
 *
 * The engine sees no tool part, so nothing ran and the turn is over. This is the page's
 * copy of the rule in src/model-slips.js — it only *tells* the operator; no message is
 * sent, because a message after a turn is exactly what must never happen on its own.
 */
export function endsInProseToolCall(messages) {
  const last = (messages || [])[(messages || []).length - 1];
  if (!last || last.type !== 'assistant') return false;
  const parts = last.parts || [];
  if (parts.some((p) => p?.type === 'tool')) return false;
  const texts = parts.filter((p) => p?.type === 'text').map((p) => String(p.text || '').trim()).filter(Boolean);
  const tail = texts[texts.length - 1] || '';
  if (!/<tool_call>/i.test(tail) || !/<\/tool_call>\s*$/i.test(tail)) return false;
  const block = tail.slice(tail.toLowerCase().lastIndexOf('<tool_call>'));
  return /function\s*=|name\s*=|<parameter/i.test(block);
}

/** Is this part one of SynaBrowse's tools? */
export function isBrowserTool(part) {
  return /^synapse-browser[._]/i.test(String(part?.name || ''));
}

/**
 * Consecutive browser calls, folded into one card.
 *
 * A sign-in is open → read → handoff → read: four full cards for one intention, which the
 * operator met as "4 chat entries and I didn't even log in yet" (11 Nov). One card that
 * says how many, with the calls inside it, keeps the turn readable — and a single call
 * still renders as itself.
 */
export function renderBrowserGroup(items, key = '') {
  const id = `browser-group-${toolSeq++}`;
  const open = state.open.has(id);
  // The group's own name for the slide is its first call's, not the drawn id: the id
  // is a counter that starts again at every render, the part's is the call (20 Nov).
  const line = key ? ` data-line="part:${esc(key)}"` : '';
  const failed = items.filter((p) => Boolean(p.failed) || /error|fail/.test(String(p.status || '')));
  const running = items.some((p) => /run|stream|pend|progress/.test(String(p.status || '')));
  const cls = running ? 'warn' : failed.length ? 'err' : 'ok';
  const label = running ? 'working' : failed.length ? `${failed.length} failed` : `${items.length} calls`;
  const rows = items.map((part) => {
    const state = /error|fail/.test(String(part.status || '')) ? 'err' : 'ok';
    const target = toolTarget(part);
    const stop = downloadStopChip(part);
    return `<div class="tool-group-row${stop ? ' has-stop' : ''}"><span class="status-dot ${state}" role="img" aria-label="${esc(state)}"></span>` +
      `<span class="tool-group-name">${esc(toolLabel(part))}</span>${stop}` +
      `<span class="tool-group-target" title="${esc(target)}">${esc(target || '—')}</span></div>`;
  }).join('');
  return `<div class="tool-card tool-group${open ? ' open' : ''}"${line} data-tool-card="${esc(id)}">
    <div class="tool-head" role="button" tabindex="0" data-tool-toggle="${esc(id)}" aria-expanded="${open}" aria-controls="${esc(id)}-detail">
      <span class="status-dot ${cls}" role="img" aria-label="${esc(label)}"></span>
      <span class="tool-name">SynaBrowse</span>
      <span class="tool-target">${items.length} call${items.length === 1 ? '' : 's'}</span>
      <span class="tool-state state-pill ${cls}">${esc(label)}</span>
      <span class="tool-chev" aria-hidden="true">›</span>
    </div>
    <div class="tool-detail" id="${esc(id)}-detail"${open ? '' : ' hidden'}>${rows}</div>
  </div>`;
}

/** A tool's name as the operator reads it. */
export function toolLabel(part) {
  const name = String(part?.name || 'tool');
  const browser = /^synapse-browser[._]([a-z]+)$/i.exec(name);
  if (browser) return BROWSER_VERBS[browser[1].toLowerCase()] || 'SynaBrowse';
  // The screen tools are the second family with a name of their own: "synapse-screen_capture_window"
  // is a wire name, and the card is a line the operator reads (30 Nov).
  const screen = /^synapse-screen[._]([a-z_]+)$/i.exec(name);
  if (screen) {
    const verb = screen[1].toLowerCase();
    if (verb === 'windows') return 'Screen · Windows';
    if (verb === 'capture_window') return 'Screen · Capture';
    return 'Screen';
  }
  return toolNameLabel(name);
}

/** The live line while a browser tool runs: "SynaBrowse · Opening www.example.test…". */
export function browserLine(input) {
  const i = input && typeof input === 'object' ? input : {};
  const host = (url) => {
    try { return new URL(String(url)).host.replace(/^www\./, ''); } catch { return ''; }
  };
  // A handoff carries its URL too, but the news is that it is waiting for the operator.
  if (i.what) return 'SynaBrowse is asking you to sign in…';
  if (i.timeoutMs !== undefined) return 'SynaBrowse is downloading a file…';
  if (i.url) return `SynaBrowse is opening ${host(i.url) || 'a page'}…`;
  if (i.text && (i.selector === undefined)) return `SynaBrowse is clicking “${String(i.text).slice(0, 40)}”…`;
  if (i.selector) return `SynaBrowse is clicking ${String(i.selector).slice(0, 40)}…`;
  if (i.links !== undefined || i.maxChars !== undefined) return 'SynaBrowse is reading the page…';
  if (i.full !== undefined) return 'SynaBrowse is taking a picture…';
  if (i.ms !== undefined) return 'SynaBrowse is watching the page…';
  if (i.host) return 'SynaBrowse is waiting for you…';
  return '';
}

/** A `question` tool call is answered in the panel above the composer, so its
 *  card is the record rather than the interface: it says what was asked, and the
 *  raw payload is one click away like any other tool. */
export function questionSummary(part) {
  const questions = Array.isArray(part?.input?.questions) ? part.input.questions : [];
  if (!questions.length) return 'you were asked something';
  const first = questions[0] || {};
  const head = String(first.header || first.question || '').replace(/\s+/g, ' ').trim();
  if (!head) return 'you were asked something';
  const more = questions.length > 1 ? ` (+${questions.length - 1} more)` : '';
  return `${head.length > 88 ? `${head.slice(0, 87)}…` : head}${more}`;
}

// The open chat's own lease. A chat turn is not a run, so the server never sends a note
// for it; the call in the conversation is the record, and this reads it once per draw
// rather than scanning every part of every card.
let leaseCache = { sig: '', lease: null };
function sessionLease() {
  const messages = state.messages || [];
  const sig = `${messages.length}:${Number(messages[messages.length - 1]?.created) || 0}`;
  if (leaseCache.sig !== sig) {
    leaseCache = { sig, lease: leaseOfMessages(messages) };
  }
  return leaseCache.lease;
}

// Which call is the lease *right now*: the newest one. A second call extends the first, so
// the older call's card is history even while the lease is live.
let leaseCallCache = { sig: '', id: '' };
function newestLeaseCallId() {
  const messages = state.messages || [];
  const sig = `${messages.length}:${Number(messages[messages.length - 1]?.created) || 0}`;
  if (leaseCallCache.sig === sig) return leaseCallCache.id;
  let id = '';
  let at = -1;
  for (const m of messages) {
    for (const p of Array.isArray(m?.parts) ? m.parts : []) {
      if (p?.type !== 'tool' || !/(^|[_:])lease$/i.test(String(p.name || ''))) continue;
      const when = Number(p._at) || Number(m.created) || 0;
      if (when >= at) {
        at = when;
        id = String(p.id || '');
      }
    }
  }
  leaseCallCache = { sig, id };
  return id;
}

// One list of running imagegen calls per draw: the renderer runs one at a time, so the
// first is the one it is drawing and the rest are waiting (10 Dec).
let imagegenSlot = 0;

/** Start a draw: the counter is per pass, not per page. */
export function resetToolSlots() {
  imagegenSlot = 0;
}
/** A ten-cell bar, the way a terminal draws one: "#" filled, "-" to come.
 *  It lives in format.js because the trace draws the same bar, and a trace that
 *  imported the transcript would be a cycle (11 Dec). */
export { stepBar } from './format.js';

/**
 * The red Stop chip on a running download.
 *
 * Only the running call shows it, and only while the chat is busy: a stale
 * streaming call from a cut turn is history, not something to stop. It sits in the
 * card's head, just before the link it stops, so the click handler in app.js runs
 * before the fold toggle and the keydown guard keeps Enter on it from folding the card.
 */
export function downloadStopChip(part) {
  const status = String(part?.status || 'unknown').toLowerCase();
  const running = /run|stream|pend|progress/.test(status);
  const failed = Boolean(part?.failed) || /error|fail/.test(status);
  const downloading = /(^|[_:])download$/i.test(String(part?.name || ''));
  if (!downloading || !running || failed || (running && !state.busy)) return '';
  const sessionId = String(state.sessionId || '');
  const callId = String(part?.id || '');
  const downloadId = String(state.downloadLive?.id || '');
  return `<button type="button" class="tool-stop" data-download-stop="${esc(sessionId)}" data-download-call="${esc(callId)}" data-download-id="${esc(downloadId)}" title="Stop this download and tell the model why">Stop</button>`;
}

// A tool call is one line until you ask for the detail - you rarely need the
// full payload, and a busy turn produces dozens of them.
/**
 * The harness note that followed a refused tool call, for a transcript loaded
 * after the memory-only permission decisions were lost (a server restart).
 */
function refusalNoteAfter(part) {
  const at = Number(part?.endedAt) || Number(part?.startedAt) || 0;
  if (!at || !Array.isArray(state.messages)) return '';
  let best = '';
  let bestGap = Infinity;
  for (const m of state.messages) {
    if (m?.type !== 'synthetic') continue;
    if (!/^(permission refused|prohibited)$/i.test(String(m.description || '').trim())) continue;
    const gap = Math.abs((Number(m.created) || 0) - at);
    if (!Number.isFinite(gap) || gap > 5000) continue;
    if (gap < bestGap) {
      best = String(m.text || '');
      bestGap = gap;
    }
  }
  return best;
}

export function renderTool(part) {  const status = String(part.status || 'unknown').toLowerCase();
  // A refused edit based on a stale copy is a warning, not a failed tool: the
  // server's normalized part carries `warning`; the prefix keeps an older server's
  // transcript recognisable too. It must not pick up any error/red treatment below.
  const warning = Boolean(part.warning) || /^Edit refused:/.test(String(part.error || '').trim());
  const failed = !warning && (Boolean(part.failed) || /error|fail/.test(status));
  const running = /run|stream|pend|progress/.test(status);
  // The engine leaves a part as `streaming` when the turn is cut (a Stop, an app
  // restart, a dead session); nothing will ever finish it. Once the chat is no
  // longer busy that part is history, not live, so the card says Stopped instead
  // of a streaming dot that never ends (22 Nov).
  const stale = running && !state.busy;
  const cls = stale ? '' : running || warning ? 'warn' : failed ? 'err' : 'ok';
  const downloading = /(^|[_:])download$/i.test(String(part.name || ''));
  const finishedDownload =
    downloading && !running && !failed && !warning && /complet|ok|success/i.test(status)
      ? finishedDownloadInfo(part.output)
      : null;

  // A stable key so an open card survives a re-render; toolSeq is only the
  // fallback for a part with no message identity.
  const id = part._k || `tool-${toolSeq++}`;
  const open = state.open.has(id);
  const target =
    String(part.name) === 'question'
      ? questionSummary(part)
      : finishedDownload?.name || toolTarget(part);
  // The file this call names, if it names one: the card's right-click menu opens
  // it, or reveals it in Explorer. A path in the input is the only thing trusted
  // here; the one-line target may be a command or a pattern. An imagegen call names
  // the picture it saved in its reply, and wears a green Open chip in the head.
  const made = toolGeneratedImage(part);
  const file = toolFile(part) || made;
  const input = part.input !== null && part.input !== undefined ? JSON.stringify(part.input, null, 1) : '';
  const output = part.output !== null && part.output !== undefined
    ? (typeof part.output === 'string' ? part.output : JSON.stringify(part.output, null, 1))
    : '';
  const hasExit = typeof part.exitCode === 'number';
  // One status label, not two. The Error button that used to sit here said the
  // same thing as this pill, and the detail is one click away in the card body.
  //
  // A browser download is its own call and it waits for the file, so the call is the
  // progress: "Downloading" while it is open, "Downloaded" when the bytes landed. It
  // used to borrow the generic "completed", with a second card under it carrying a bar
  // and a percentage for the same file (30 Nov).
  const downloadLabel = running ? 'Downloading' : /complet|ok|success/i.test(status) ? 'Done' : '';
  // Both image tools draw in ComfyUI — the creation tool and the edit — and the renderer's
  // own socket reports the sampler's step. The card says it while the call is open, the way
  // a download says "Downloading"; with no step yet it says "Drawing" rather than a number
  // nobody measured (9 Dec). The name alone decides it: `imagegen`, or `imagegen_create` /
  // `imagegen_edit` as the tools are called now (11 Dec).
  const drawingCall = /(^|[_:])imagegen(_(create|edit))?$/i.test(String(part.name || ''));
  const drawing = drawingCall && running ? state.comfyProgress : null;
  // The bar's own number, and the word in front of it. A step or a byte count is the only
  // thing that earns a bar; with none, the row says the state it does know.
  // One yellow element, and every state lives in it: a word, plus a bar when there is a
  // number behind it. No second pill, no extra label.
  let live = null;
  if (downloading && running) {
    const record = state.downloadLive || null;
    const received = Number(record?.received);
    const total = Number(record?.total);
    const bytes = Number.isFinite(received) && Number.isFinite(total) && total > 0
      ? Math.max(0, Math.min(1, received / total))
      : null;
    // The browser's own four states for a download: starting, inProgress, saving, done.
    const word = /saving/i.test(String(record?.state || ''))
      ? 'Saving'
      : /starting/i.test(String(record?.state || ''))
        ? 'Starting'
        : 'Downloading';
    // The bar is only the shape; the row also says the sizes, percentage and speed it has.
    live = { word, ratio: bytes, detail: downloadDetail(record) };
  } else if (finishedDownload) {
    // A finished download keeps its numbers in the same state slot as a running one,
    // after the bold call name: "(25.1MB, 11s)". The green Done chip sits on the right.
    live = { word: 'Downloaded', ratio: null, detail: finishedDownload.detail };
  } else if (drawingCall && running) {
    // A model often sends several renders at once; the renderer runs one. The first card
    // takes the renderer's number, and every card behind it says Queued — sharing one bar
    // across two calls was a lie the operator caught (10 Dec).
    const slot = imagegenSlot;
    imagegenSlot += 1;
    if (slot > 0) {
      live = { word: 'Queued', ratio: null };
    } else {
    // The renderer's own facts: not answering yet, work queued behind another render,
    // drawing with the sampler's step, or drawing something a step count cannot see
    // (loading weights, decoding).
    const phase = String(state.comfyPhase || '');
    const steps = drawing && Number(drawing.steps) > 0 ? drawing.step / drawing.steps : null;
    // The cleanup pass reports its own percentage, and it is not a scale: the word says what
    // the work is (10 Dec).
    const cleaning = String(drawing?.kind || '') === 'cleanup';
    const word = phase === 'starting'
      ? 'Starting'
      : phase === 'queued'
        ? 'Queued'
        : cleaning && steps !== null
          ? 'Cleanup'
          : steps !== null
            ? 'Generating'
            : phase === 'generating'
              ? 'Rendering'
              : 'Drawing';
    live = { word, ratio: steps };
    }
  }
  // The word sits between the name and the target, the way the operator reads a call:
  // what it is doing, then what it is doing it to. One element, one colour, whatever the
  // state: Starting, Queued, Rendering, Generating with a bar, Saving, Downloading.
  const liveTitle = live
    ? live.ratio !== null
      ? `${live.word} ${Math.round(live.ratio * 100)}%${live.detail ? ` · ${live.detail}` : ''}`
      : live.detail
        ? `${live.word} · ${live.detail}`
        : ''
    : '';
  const liveText = live
    ? [finishedDownload ? '' : esc(live.word), live.ratio !== null ? esc(stepBar(live.ratio)) : '', live.detail ? esc(live.detail) : '']
        .filter(Boolean)
        .join(' ')
    : '';
  const liveHtml = (running || finishedDownload) && !failed && live
    ? `<span class="tool-live${finishedDownload ? ' download-summary' : ''}" data-live="${downloading ? 'download' : drawingCall && live.word !== 'Queued' ? 'imagegen' : ''}"${liveTitle ? ` title="${esc(liveTitle)}"` : ''}>${liveText}</span>`
    : '';
  // How long the render took, from end to end (the cleanup pass included): the tool's own
  // sentence carries it, and a finished card says it in one yellow word at the end of the
  // row (10 Dec).
  const took = (() => {
    if (running || finishedDownload || !(drawingCall || downloading)) return 0;
    const said = String(output || '');
    // A render says "Rendered in 77.6s", an edit "Edited in 194.2s", a download
    // "Downloaded f.zip (2 MB) to x in 4.2s".
    const match = /(?:Rendered|Edited|Downloaded)\b[\s\S]*?\bin ([\d.]+)s/i.exec(said);
    const seconds = match ? Math.round(Number(match[1])) : 0;
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  })();
  const tookHtml = took ? `<span class="tool-took" title="the whole render, cleanup included">(${took} sec)</span>` : '';
  // A running call carries its word (and a render its time) in the yellow slot, so the pill
  // would say the same thing twice; a finished call wears the ordinary green chip, like
  // every other call (10 Dec).
  const quietPill = Boolean(liveHtml) && !finishedDownload;
  const decision = part.id ? state.permissionDecisions?.get(part.id) : null;
  // The engine says "The user declined this tool call" for every rejected
  // permission, including Synapse's own refusals. The decision names who refused
  // and why; the card shows that instead of the engine's generic sentence. An
  // ordinary tool error is unchanged, and a decision no longer in the log leaves
  // the engine's line alone (28 Dec).
  const declined = /^The user declined this tool call\.?$/i.test(String(part.error || '').trim());
  const fallbackNote = declined && !decision ? refusalNoteAfter(part) : '';
  const shownError = toolRefusalText(part.error, decision, fallbackNote);
  // A denied permission is a refusal, not a tool that broke. The state pill says so
  // while the unchanged word "Failed" stays for the tool's own errors.
  const refusedByPermission = failed && shownError !== String(part.error || '');
  const label = stale
    ? 'Stopped'
    : warning
      ? 'Edit refused'
      : failed
        ? (refusedByPermission ? 'Refused' : hasExit ? `Exit ${part.exitCode}` : 'Failed')
        : downloading && downloadLabel
          ? downloadLabel
          : drawingCall && running
            ? 'Drawing'
            : status;
  const detail = shownError || output || '(no output)';

  // A chip only when the call reached outside the project: green when the policy
  // allowed it without asking, amber when the operator had to, red when it was
  // refused. A write inside the workspace has nothing to report. The chip itself is
  // one component (`permissionChip`), so a worker's trace wears the same one.
  const permChip = decision?.outside ? permissionChip(decision) : '';
  const openChip = made
    ? `<button type="button" class="tool-open state-pill ok" data-open-file="${esc(made)}" title="Open the generated picture: ${esc(made)}">open</button>`
    : '';
  const getChip = made
    ? `<button type="button" class="tool-get state-pill ok" data-get-file="${esc(made)}" title="Download the generated picture to this computer: ${esc(made)}">get</button>`
    : '';
  const stopChip = downloadStopChip(part);
  // A failed call put its reason in the collapsed detail, so a card said "Failed" and
  // nothing else. The pill carries the first line on hover — the tool's own words, not a
  // summary (30 Nov).
  const failNote = failed
    ? String(shownError || output || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || ''
    : '';
  const warningNote = warning
    ? String(shownError || output || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || ''
    : '';

  return `<div class="tool-card${open ? ' open' : ''}${warning ? ' is-warning' : ''}" data-tool-card="${esc(id)}"${file ? ` data-file="${esc(file)}"` : ''}>
    <div class="tool-head" role="button" tabindex="0" data-tool-toggle="${esc(id)}" aria-expanded="${open}" aria-controls="${esc(id)}-detail">
      <span class="status-dot ${cls}" role="img" aria-label="${esc(label)}"></span>
      <span class="tool-name">${esc(toolLabel(part))}</span>
      ${callLeaseClock(part, leaseFor({ dir: currentProject()?.directory }) || sessionLease())}
      ${timerClock(part, timerFor(part), timerGone(part))}
      ${timerChips(part)}
      ${liveHtml}${tookHtml}
      ${stopChip}${openChip}${getChip}<span class="tool-target" title="${esc(target)}">${esc(target)}</span>
      ${permChip}
      ${quietPill ? '' : `<span class="tool-state state-pill ${cls}${finishedDownload ? ' tool-download-done' : ''}"${warningNote || failNote ? ` title="${esc((warningNote || failNote).slice(0, 240))}"` : ''}>${esc(label)}</span>`}
      <span class="tool-chev" aria-hidden="true">›</span>
    </div>
    <div class="tool-detail" id="${esc(id)}-detail"${open ? '' : ' hidden'}>
      ${input ? `<div class="tool-body"><pre>${esc(input)}</pre></div>` : ''}
      ${output ? `<div class="tool-body"><pre${failed ? ' class="is-error"' : ''}>${esc(output)}</pre></div>` : ''}
      ${part.error ? `<div class="tool-body"><pre class="${warning ? 'is-warning' : 'is-error'}">${esc(shownError)}</pre></div>` : ''}
    </div>
  </div>`;
}

export function toggleTool(id) {
  const card = document.querySelector(`[data-tool-card="${CSS.escape(id)}"]`);
  if (!card) return;
  const head = card.querySelector('.tool-head');
  const detail = card.querySelector('.tool-detail');
  const open = detail.hidden;
  detail.hidden = !open;
  card.classList.toggle('open', open);
  head.setAttribute('aria-expanded', String(open));
  if (open) state.open.add(id); else state.open.delete(id);
}

export function compactPostHtml(post) {
  const when = post.at
    ? new Date(post.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    : '';
  const open = state.open.has('compact-post') ? ' open' : '';
  const count = post.messages ? `${post.messages} messages — ` : '';
  return `<details class="chat-post"${open}><summary><span class="chat-post-mark">Compacted ${esc(
    when,
  )}</span><span class="chat-post-note">${esc(count)}the handover is in the project document</span></summary>` +
    `<div class="chat-post-body" data-fold-body>${renderMarkdown(post.summary)}</div></details>`;
}

/** The tag a chip carries: the file's extension, not a generic word. PNG says
 *  more than IMG about what the operator is about to open. */
/**
 * The bytes of one attached picture, when the message still carries them.
 *
 * The engine keeps them on the raw message (`raw.files[].data`, or a `data:` URI)
 * and a message echoed before the reload keeps them on `_files`. Nothing is
 * copied into the DOM until the operator hovers.
 */
function attachmentRecord(message, index) {
  const files = Array.isArray(message?.raw?.files)
    ? message.raw.files
    : Array.isArray(message?._files)
      ? message._files
      : [];
  const file = files[index];
  if (!file) return null;
  let data = String(file.data || '');
  let mime = String(file.mime || '');
  if (!data && typeof file.uri === 'string' && file.uri.startsWith('data:')) {
    const comma = file.uri.indexOf(',');
    if (comma >= 0) {
      mime = file.uri.slice(5, comma).split(';')[0] || mime;
      data = file.uri.slice(comma + 1);
    }
  }
  // A stored attachment can lose its mime on the way through the engine; the
  // name still says what it is.
  if (!mime) {
    const ext = String(file.name || '').toLowerCase().split('.').pop();
    mime =
      {
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        webp: 'image/webp',
        gif: 'image/gif',
        txt: 'text/plain',
      }[ext] || '';
  }
  return { name: String(file.name || ''), mime, data };
}

export function attachmentImage(message, index) {
  const file = attachmentRecord(message, index);
  if (!file) return null;
  const { mime, data } = file;
  if (!data || !/^image\//i.test(mime)) return null;
  return { mime, data };
}

/**
 * The bytes of a pasted text attachment still carried by the message.
 *
 * Shaped like `attachmentImage` so the hover code can make the same data URL or
 * base64 decode. The text is only decoded when a chip is actually hovered.
 */
export function attachmentText(message, index) {
  const file = attachmentRecord(message, index);
  if (!file || !file.data || !isTextAttachment(file)) return null;
  return { name: file.name, mime: file.mime || 'text/plain', data: file.data };
}
