// The trace: what a worker is doing while it does it, and the one line it folds to
// when the step is over.
//
// A worker's session is its own, so its turns never reach the transcript — the
// operator watched a nine-minute design run with nothing on screen and then one
// report. A trace is the page's own record of that run: the newest tool call, the
// newest sentence, the leases, the compactions and the loops, drawn light grey while
// it is live and folded to a summary afterwards. It is also what makes a worker's
// reasoning stream into the chat at all.
//
// One thing comes from app.js: a redraw of the transcript, because a trace that ends
// has to be re-rendered where it stands. Wired at boot.
import { state } from './state.js';
import { EV } from './events.js';
import { permissionChip } from './ask-note.js';
import { esc, shortSpan, fileChip, reasoningGist, toolNameLabel, toolTarget, toolGeneratedImage, stepBar } from './format.js';

import { renderMarkdown } from './md.js';
import { paneMarkup } from './thinking-pane.js';
import { leaseClock, leaseFor, leaseCard, leaseChip } from './chat-notes.js';
import { turnLive } from './turn-live.js';
import { dirKey, roleLabel } from './run-view.js';
import { compactRow } from './compact-row.js';
import { nodeWindow, loadNodesHtml } from './node-window.js';

const missing = (name) => () => {
  throw new Error(`traces.js: ${name} was not wired at boot`);
};
const wired = {
  renderTranscript: missing('renderTranscript'),
};

/** Hand this module the one thing that lives in app.js. Called once, at boot. */
export function tracesWiring(fns) {
  Object.assign(wired, fns);
  // The fold itself is chat-scroll's: it knows how a stream becomes one reasoning line, and
  // importing it here would be a cycle.
  if (fns?.foldStream) wiredFold = fns.foldStream;
}

/**
 * Legacy cleanup for a compact that replaced the conversation.
 *
 * Modern compacts happen in place and keep their folds and alarms. The old
 * replacement path still calls this: the fold lines (one per finished run) and the
 * amber alarm lines are page state kept per project, not messages, so they outlived
 * the conversation they described and reappeared above the fresh chat (1 Nov:
 * eleven folds and an alarm under the "Compacted" post). They are that chat's
 * evidence — the run log still has them — so they go with it.
 */
export function forgetConversation(dir, oldSessionId) {
  const key = dir ? dirKey(dir) : '';
  if (key) {
    for (const [k, t] of [...state.traces]) if (dirKey(t.dir) === key) state.traces.delete(k);
  }
  state.alarms = state.alarms.filter((a) => {
    if (oldSessionId && a.sessionId === oldSessionId) return false;
    if (key && a.dir && dirKey(a.dir) === key) return false;
    return true;
  });
}


/**
 * What a worker is doing, in the chat, while it does it.
 *
 * A worker's session is its own, so its turns never reach this transcript — the
 * operator watched a nine-minute design run with nothing on screen and then one
 * report. Its newest tool call (from the runner) and its newest sentence (read
 * from its session, because that is the only honest source) are shown light grey
 * so the chat is visibly alive, and the whole thing folds to a single line once
 * the run ends: the report is the thing to read, not the transcript behind it.
 */
/**
 * The line a steer is shown as: one spacing, capped at a paragraph's worth.
 *
 * Shared, because two places paint the same steer — the page when the operator presses
 * Steer, and the runner's report when the worker has taken it — and they have to be the
 * same string or the second one arrives as a duplicate (10 Nov).
 */
export function steerLine(text) {
  const said = String(text || '').replace(/\s+/g, ' ').trim();
  return said.length > 300 ? `${said.slice(0, 299)}…` : said;
}

function compactMark(mark, key = '') {
  return compactRow({
    running: Boolean(mark.running),
    size: Number(mark.size) || 0,
    limit: Number(mark.limit) || 0,
    line: key ? ` data-line="${esc(key)}"` : '',
  });
}

function loopMark(mark, key = '') {
  const count = Math.max(1, Number(mark.count) || 1);
  const limit = Math.max(1, Number(mark.limit) || 3);
  const tail = mark.stop || count >= limit
    ? ' — marked ISSUES, next coder'
    : ` of ${limit} — asking it to carry on`;
  return `<div class="trace-line is-loop"${key ? ` data-line="${esc(key)}"` : ''}><span class="trace-mark">↻</span>Loop detected ×${count}${esc(tail)}</div>`;
}

export function renderTrace(t) {
  const name = roleLabel(t.role);
  const head = [name, t.task, t.title].filter(Boolean);
  // A tool call drawn the way the Architect draws one: a dot, the tool, its target
  // on one line, with the whole command in the tooltip. The switch is
  // `ui.workerCards`; off returns the plain note the trace used to show (8 Nov).
  const cardsOn = () => state.config?.ui?.workerCards !== false;
  // A lease this worker is holding: its countdown rides the call that asked for it.
  const lease = leaseFor({ dir: t.dir, task: t.task });
  const toolLine = (tool, fallback, line = '', live = false) => {
    const name = String(tool?.name || '').trim();
    if (!name) return `<div class="trace-line"${line}>${esc(fallback)}</div>`;
    // The arguments ride the note now, so the target is read the same way the chat's
    // card reads it — an edit's prompt is its row target, not the tool's id twice
    // (11 Dec; prompt target 16 Dec).
    const input = String(tool?.input || '');
    let parsed = null;
    try {
      parsed = input ? JSON.parse(input) : null;
    } catch {
      parsed = null;
    }
    const target = (parsed && toolTarget({ name, input: parsed })) || String(tool?.target || '').trim() || fallback;
    const made = toolGeneratedImage({ ...tool, name });
    const file = String(tool?.file || '').trim() || made;
    const fileAttr = file ? ` data-file="${esc(file)}"` : '';
    const openChip = made
      ? `<button type="button" class="tool-open state-pill ok" data-open-file="${esc(made)}" title="Open the generated picture: ${esc(made)}">open</button>`
      : '';
    const getChip = made
      ? `<button type="button" class="tool-get state-pill ok" data-get-file="${esc(made)}" title="Download the generated picture to this computer: ${esc(made)}">get</button>`
      : '';
    const key = line ? line.replace(/^ data-line="|"$/g, '') : '';
    const open = key && state.open.has(key);
    // The renderer's own step, while this is the call the worker is waiting on: the
    // chat's card says "Generating [###-------]" and a worker's said nothing at all.
    const isImage = /(^|[_:])imagegen(_(create|edit))?$/i.test(name);
    let liveHtml = '';
    if (live && isImage) {
      const p = state.comfyProgress || null;
      const ratio = p && Number(p.steps) > 0 ? Number(p.step) / Number(p.steps) : null;
      liveHtml = `<span class="tool-live" data-live="imagegen">${ratio === null ? 'Drawing' : `Generating ${stepBar(ratio)}`}</span>`;
    }
    // How long it took, from the tool's own sentence — the chat's "(194 sec)", on the
    // worker's card too.
    const took = /(?:Rendered|Edited|Downloaded)\b[\s\S]*?\bin ([\d.]+)s/i.exec(String(tool?.output || ''));
    const tookHtml = took ? `<span class="tool-took" title="the whole render, cleanup included">(${Math.round(Number(took[1]))} sec)</span>` : '';
    const output = String(tool?.output || '').trim();
    const refusal = String(tool?.error || '').trim();
    const warning = Boolean(tool?.warning) || /^Edit refused:/.test(refusal || output);
    const errorBody = warning && (refusal || output)
      ? `<div class="tool-body"><pre class="is-warning">${esc(refusal || output)}</pre></div>`
      : '';
    const bodies = [
      input ? `<div class="tool-body"><pre>${esc(input)}</pre></div>` : '',
      warning ? errorBody : output ? `<div class="tool-body"><pre>${esc(output)}</pre></div>` : '',
    ].join('');
    // The same card the Architect's tool call wears, body and all: one component, one
    // place, and the head's toggle is the chat's own (11 Dec).
    const head =
      `<div class="tool-head" role="button" tabindex="0" data-tool-toggle="${esc(key)}" ` +
      `aria-expanded="${open ? 'true' : 'false'}" aria-controls="${esc(key)}-detail">` +
      `<span class="status-dot ${warning ? 'warn' : 'ok'}" role="img" aria-label="${warning ? 'edit refused' : 'tool call'}"></span>` +
      `<span class="tool-name">${esc(toolNameLabel(name))}</span>` +
      `${liveHtml}${tookHtml}${leaseClock(tool, lease)}${openChip}${getChip}` +
      `<span class="tool-target" title="${esc(target)}">${esc(target)}</span>` +
      `${bodies ? '<span class="tool-chev" aria-hidden="true">›</span>' : ''}` +
      `</div>`;
    return (
      `<div class="tool-card trace-card${warning ? ' is-warning' : ''}${open ? ' open' : ''}" data-tool-card="${esc(key)}"${line}${fileAttr}>` +
      head +
      (bodies ? `<div class="tool-detail" id="${esc(key)}-detail"${open ? '' : ' hidden'}>${bodies}</div>` : '') +
      `</div>`
    );
  };
  const note = (n, k = '', live = false) => {
    // The name this line slides in under; a redraw of the same step is the same name.
    const line = k ? ` data-line="${esc(k)}"` : '';
    if (n?.perm) return permLine(n.perm, line);
    // A lease the run posted itself: the same card the call would have worn, in the same
    // place in the stream, with the countdown on it.
    if (n?.lease && typeof n.lease === 'object') return leaseCard(n.lease, line);
    const text = typeof n === 'string' ? n : String(n?.text || '');
    const steer = typeof n === 'object' && n?.steer === true;
    // A steer is the operator's own instruction: its own line shape, so the tag
    // and the sentence can be centred against each other and the sentence wraps
    // instead of being cut with the steps.
    if (steer) {
      // A steer that carried a file shows it the way the chat shows any attachment:
      // the same chip, the same picture on hover. The bytes are in the project
      // (`.project/attachments/`), because a worker's own session is not the chat
      // and its message is the one place the operator cannot see.
      const files = Array.isArray(n?.files) ? n.files : [];
      const chips = files.map((f) => fileChip(f, { src: f.path })).join('');
      // The cap belongs at render as well as at insertion: a note from a replay or a
      // hand-edited trace must not become a wall either (10 Nov, strength tests).
      const said = steerLine(text);
      // `pending` is the operator's own line, painted the moment they pressed Steer,
      // before the server has confirmed the worker took it (10 Nov). It keeps the
      // place they sent it from, and the state stops being pending when the run
      // reports it, or the line comes off if it failed.
      const state = n.pending ? ' is-pending' : '';
      const tip = n.pending ? 'Sent — the worker reads it at its next step.' : '';
      const dot = n.pending ? '<span class="steer-dot" aria-hidden="true"></span>' : '';
      return `<div class="trace-line is-steer${state}"${line}${tip ? ` title="${esc(tip)}"` : ''}>${dot}<span class="msg-steer">STEER:</span><span class="trace-steer-text">${esc(said)}</span>${chips}</div>`;
    }
    if (n?.prose) {
      // The worker's own words, drawn exactly like an Architect answer: same
      // markdown, same type. Off with the same switch, so the old silent trace is
      // one click away (8 Nov).
      return cardsOn() ? `<div class="trace-prose msg-answer"${line}>${renderMarkdown(String(n.text || ''))}</div>` : '';
    }
    if (cardsOn() && n?.tool) return toolLine(n.tool, text, line, live);
    return `<div class="trace-line"${line}>${esc(text)}</div>`;
  };
  // A permission the worker asked for and the harness's answer — the Architect's
  // component, not a lookalike: the same tool card with the same chip in the same
  // place. The operator asked for "the same exact format", and a second row shape is
  // how the two drift apart (10 Nov). The card has no detail to open because a
  // worker's answer is the whole record; the tool name is the action and the target
  // is what it named.
  const permLine = (d, line = '') => {
    const action = String(d.action || 'tool').toLowerCase();
    const target = (d.resolved && d.resolved.length ? d.resolved : d.resources || []).join(' ');
    const cls = d.effect === 'deny' ? 'err' : d.asked ? 'warn' : 'ok';
    return `<div class="tool-card trace-card"${line}><div class="tool-head">` +
      `<span class="status-dot ${cls}" role="img" aria-label="${esc(d.effect === 'deny' ? 'refused' : 'allowed')}"></span>` +
      `<span class="tool-name">${esc(action)}</span>` +
      `<span class="tool-target" title="${esc(target)}">${esc(target)}</span>` +
      permissionChip(d) +
      `</div></div>`;
  };
  const notes = t.notes || [];
  // A worker's line of work is the same list a chat post has: steps, tool calls and the
  // thinking between them, in the order they happened. It obeys the same window — the
  // newest twenty nodes, the rest behind the chip (1 Dec). It used to be ten reasoning
  // folds plus the last four steps, with everything older rolled into a second fold
  // called "Older entries" — two rules for one run, and neither of them the operator's.
  //
  // A steer is not a node: it is the operator speaking at a moment, so it keeps that
  // moment and is never hidden. It used to be dragged to the bottom with the compaction
  // line, which meant an hour-old instruction sat beside the live thinking as if it had
  // just been said (8 Nov).
  const isSteer = (n) => typeof n === 'object' && n?.steer === true;
  const steps = notes.filter((n) => !isSteer(n));
  const steers = notes.filter(isSteer);
  // What it is saying *now*. The words stream in as they are written, and the last
  // window stays on screen when the step ends — still, and dimmed. Removing it took
  // eleven lines out of the chat and put them back at every step boundary, which a
  // fast model does several times a second. The whole block is rendered and the
  // panel keeps its window; nothing is sliced here, so a re-render never changes a
  // line break.
  // A finished trace has no live pane: whatever it wrote is behind a reasoning fold now, and
  // a pane left over from a run that ended would sit there saying "Thinking…" (4 Dec).
  const streaming = !t.finishedAt && t.stream && t.stream.text ? paneMarkup(t) : '';
  // What the worker finished thinking: the chat's rule exactly — the newest ten as
  // folds of their own, everything older as one "N earlier reasoning" fold. The
  // trace is the only record of a worker's reasoning, so the words are kept behind
  // the line rather than thrown away with the panel. Twelve open lines was the
  // first cut and it read as a wall: the operator counted them (8 Nov).
  const reasons = Array.isArray(t.reasons) ? t.reasons : [];
  // The key is what the toggle handler stores, and the open state is read back from it:
  // without this a trace's reasoning shut itself on the next render, which the operator
  // met as "the chat collapsed my history" (18 Nov).
  const foldKey = (suffix) => `${t.key}:${suffix}`;
  const foldOpen = (key) => (state.open.has(key) ? ' open' : '');
  const reasonKey = (r) => foldKey(`r${Number(r.at) || 0}`);
  const reasonFold = (r) =>
    `<details class="reasoning is-trace" data-k="${esc(reasonKey(r))}"${foldOpen(reasonKey(r))}>` +
    `<summary>${esc(reasoningGist(r.text))}</summary><div class="fold-wrap" data-fold-body><pre>${esc(r.text)}</pre></div></details>`;
  // Steps and thinking are one timeline: a tool call belongs between the thought
  // that asked for it and the thought after it. They used to be two lists — every
  // tool line above every fold — so a long run read as "all the tools, then all the
  // thinking" (8 Nov). Each entry carries its own `at`; an entry without one sorts
  // first, which is where its line already was.
  const when = (x) => Number(x?.at) || 0;
  // The name a line slides in under: its moment and what it says. The words do not
  // change once the line is on screen, so a redraw is the same row and does not move
  // again — only a line that is genuinely new slides in (20 Nov).
  const textHash = (text) => {
    let h = 2166136261;
    for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    return (h >>> 0).toString(36);
  };
  const noteKey = (n) => {
    const text = typeof n === 'string' ? n : String(n?.text || '');
    const tool = n?.tool ? `${n.tool.name || ''} ${n.tool.target || ''}` : '';
    return `${t.key}:n:${when(n)}:${textHash(`${text}|${tool}`)}`;
  };
  const entries = [];
  // The call the worker is waiting on right now: the newest step, while the run is live
  // and nothing has been thought since it. That is the card that gets the renderer's step
  // (11 Dec) — a trace whose call is still open, with reasoning after it, is not waiting
  // on the renderer any more.
  const lastReasonAt = reasons.reduce((newest, r) => Math.max(newest, when(r)), 0);
  const liveStep =
    !t.finishedAt && steps.length && when(steps[steps.length - 1]) >= lastReasonAt
      ? steps[steps.length - 1]
      : null;
  // One window for a run, the chat's window exactly: the newest NODE_PAGE nodes are the
  // run as it stands, and everything older is behind the chip. A run still going obeys
  // the same rule — the oldest node drops as the newest arrives, open or closed.
  const windowKey = `nodes:trace:${t.key}`;
  const nodes = [
    ...steps.map((n) => ({ at: when(n), html: note(n, noteKey(n), n === liveStep) })),
    ...reasons.map((r) => ({ at: when(r), html: reasonFold(r) })),
  ].sort((a, b) => a.at - b.at);
  const { shown: shownNodes, hidden: hiddenNodes } = nodeWindow(windowKey, nodes.length);
  entries.push({ at: nodes[0] ? nodes[0].at : 0, html: loadNodesHtml(windowKey, hiddenNodes, 'step(s) and reasoning block(s)') });
  for (const node of nodes.slice(hiddenNodes)) entries.push(node);
  for (const s of steers) entries.push({ at: when(s), html: note(s, noteKey(s)) });
  // A compaction is a moment in the run, not a permanent footer. Each one sits where
  // it happened, like a steer or a step, and stays there when the run folds.
  for (const mark of (t.marks || []).filter((m) => m && (m.kind === 'compact' || m.kind === 'loop'))) {
    const key = `${t.key}:${mark.kind}:${when(mark)}`;
    entries.push({ at: when(mark), html: mark.kind === 'loop' ? loopMark(mark, key) : compactMark(mark, key) });
  }
  entries.sort((a, b) => a.at - b.at || (a.html < b.html ? -1 : a.html > b.html ? 1 : 0));
  const timeline = entries.map((e) => e.html).join('');
  // A compaction is drawn where it happened, from its mark and nothing else — the mark is
  // what `/api/runs` carries too (`run.compactMarks`), so a reloaded trace shows the same
  // rows at the same moments. There is no footer line and no count behind one any more:
  // "Compacted ×3" was the number of compactions a run had had, and the operator does not
  // want it (14 Dec).
  // A loop rescue is a moment too: it explains the shorter thinking that follows it,
  // not the thinking an hour later. It used to be pinned under the live step for the
  // whole run; that read as a status line and made the operator ask why it never
  // moved (17 Nov).
  const looped = Number(t.loops) || 0;
  const loopLimit = Number(t.loopLimit) || 3;
  const loopLine = looped
    ? `<div class="trace-line is-loop"><span class="trace-mark">↻</span>Loop detected ×${looped}` +
      (looped >= loopLimit
        ? ` — marked ISSUES, next coder`
        : ` of ${loopLimit} — asking it to carry on`) +
      '</div>'
    : '';
  const hasLoopMarks = (t.marks || []).some((m) => m && m.kind === 'loop');
  // The fallback footer is only for a trace whose loop marks did not survive a reload.
  const pinned = hasLoopMarks ? '' : loopLine;
  // A lease is one line in the stream, like the call that asked for it: `noteLeaseLine` puts
  // it in the timeline at its moment, so it arrives as the newest line and moves up with
  // everything else (21 Nov).
  const body = `${timeline}${pinned}${streaming}`;
  const rest = [t.task, t.title].filter(Boolean).join(' · ');
  if (!t.finishedAt) {
    return `<div class="trace is-live" data-trace="${esc(t.key)}">
      <div class="trace-head" title="${esc(head.join(' · '))}"><span class="trace-role">${esc(name)}</span>${rest ? esc(` · ${rest}`) : ''}${leaseChip(lease)}</div>
      <div class="trace-lines">${body || '<div class="trace-line">starting…</div>'}</div>
    </div>`;
  }
  const took = t.ms ? ` · ${shortSpan(t.ms)}` : '';
  const written = t.files ? ` · ${t.files} file${t.files === 1 ? '' : 's'}` : '';
  // A compaction is not a step of the work, and it is the one thing the operator
  // needs to still see an hour later, so the folded line says one happened — the row
  // itself, with its sizes, is in the body. It says how many it was not.
  const packedNote = (t.marks || []).some((m) => m && m.kind === 'compact') ? ' · compacted' : '';
  const loopedNote = looped ? ` · looped ×${looped}` : '';
  // A steer is the operator's own instruction, so a folded trace says it is in
  // there — the text itself is one click away, but it cannot become invisible.
  const steeredNote = notes.some(isSteer) ? ' · steered' : '';
  // The task's own title belongs on the folded line: "Coder 1 · t8" says where,
  // not what. It ellipsizes when the column is short, and the tooltip has the lot.
  const foldHead = [name, t.task, t.title].filter(Boolean).join(' · ');
  return `<details class="trace is-fold" data-trace="${esc(t.key)}" data-k="${esc(foldKey('fold'))}"${foldOpen(foldKey('fold'))}>
    <summary title="${esc(foldHead)}"><span class="trace-role">${esc(name)}</span>${rest ? esc(` · ${rest}`) : ''}${took}${written}${packedNote}${loopedNote}${steeredNote}</summary>
    <div class="trace-lines" data-fold-body>${body}</div>
  </details>`;
}

/** The traces that belong to a project, in the order they started. */
export function tracesFor(dir) {
  const key = dirKey(dir);
  return [...state.traces.values()].filter((t) => dirKey(t.dir) === key);
}

export const traceKeyOf = (run) => `${dirKey(run.dir)}|${run.task}|${Number(run.startedAt) || 0}`;
// A steer is a note on the run, and it must survive a reload: `/api/runs` carries
// the list, so a page opened mid-run can rebuild the yellow STEER lines — with the
// picture that came with them, which the runner saved in the project.
export const steerNotes = (run) =>
  (Array.isArray(run?.steers) ? run.steers : []).map((s) => ({
    steer: true,
    text: s.text,
    // A live run that has not reported delivery yet: the line breathes until the
    // runner's `run.steer` says the worker reached it (25 Nov).
    ...(s.deliveredAt ? {} : { pending: true }),
    ...(Array.isArray(s.files) && s.files.length ? { files: s.files } : {}),
  }));
export function traceOf(run) {
  return run ? state.traces.get(traceKeyOf(run)) || null : null;
}

/**
 * Close a trace whose run is not on the board any more.
 *
 * A worker that ends a turn with nothing — the model simply stops after thinking — finishes
 * with a normal "completed" event, so nothing marks the trace over. Its pane then stayed
 * open on the last reasoning it wrote, and collapsing it left the pane's own "Thinking…"
 * chip behind: a live promise about a turn that ended minutes ago (4 Dec).
 *
 * The run list is the authority (`/api/runs` and the runner's own events keep it). A trace
 * older than the grace window whose run is gone is therefore finished: its open stream is
 * folded into the reasoning it belongs to, so the words stay behind a fold, and it stops
 * being drawn as live.
 */
const SETTLE_GRACE_MS = 45_000;
export function settleTraces(now = Date.now()) {
  const alive = new Set([...state.runs.values()].map((run) => traceKeyOf(run)));
  const settled = [];
  for (const t of state.traces.values()) {
    if (t.finishedAt || alive.has(t.key)) continue;
    const started = Number(t.startedAt) || 0;
    if (!started || now - started < SETTLE_GRACE_MS) continue;
    // The stream becomes one more reasoning fold; `foldStream` is the one place that knows
    // how, and it does nothing for a stream that is not a worker's thinking.
    try {
      wiredFold?.(t);
    } catch { /* a fold that cannot close must not stop the draw */ }
    t.finishedAt = now;
    t.outcome = t.outcome || 'finished';
    t.settled = true;
    settled.push(t);
  }
  return settled;
}

// `foldStream` lives in chat-scroll.js, which imports this module; the wiring keeps the
// cycle out of the module graph.
let wiredFold = null;

/**
 * The trace a runner event belongs to.
 *
 * Its own key when the page saw the run start, and otherwise the newest trace for
 * that task in that project: the same run before a reload has a different
 * `startedAt` (the page rebuilds it from `/api/runs`), and a note that lands in
 * that gap must still reach the right line rather than being dropped in silence.
 */
export function traceFor(ev) {
  const exact = state.traces.get(traceKeyOf(ev));
  if (exact) return exact;
  const dir = dirKey(ev.dir);
  let best = null;
  for (const t of state.traces.values()) {
    if (dirKey(t.dir) !== dir || t.task !== ev.task) continue;
    if (!best || (Number(t.startedAt) || 0) > (Number(best.startedAt) || 0)) best = t;
  }
  return best;
}

/**
 * One compaction's own numbers, arriving a moment after it ended.
 *
 * `at` is when the runner saw it, and it is the mark's identity: the note may be sent
 * twice (a re-sent event, two pages open) and the second copy must update that row
 * rather than add one. `used` is the prompt the engine sent to write the summary, and
 * `context` the window.
 *
 * There used to be a `times` here — the transcript's tally — and it was what did the
 * matching: the count only went up, so a repeated note could not become "Compacting ×2"
 * for one compaction. The tally is gone with the number it printed (operator, 14 Dec),
 * so a mark carries whether it has had its numbers yet instead.
 */
export function noteCompaction(trace, { used, context, at = 0 } = {}) {
  trace.marks = Array.isArray(trace.marks) ? trace.marks : [];
  const measuredAt = Number(at) || 0;
  const settle = (mark) => {
    mark.running = false;
    mark.size = Number(used) || mark.size || 0;
    mark.limit = Number(context) || mark.limit || 0;
    if (measuredAt) mark.measuredAt = measuredAt;
  };
  // The one still in flight is the one this note is about.
  const running = trace.marks.find((m) => m.kind === 'compact' && m.running);
  if (running) return settle(running);
  // The note came before the page saw the end event, or without one at all: the newest
  // mark that has not been given its numbers is still this compaction.
  const waiting = [...trace.marks].reverse().find((m) => m.kind === 'compact' && !m.measuredAt);
  if (waiting) return settle(waiting);
  // A copy of a note already taken: the same moment is the same compaction.
  const same = measuredAt && trace.marks.find((m) => m.kind === 'compact' && m.measuredAt === measuredAt);
  if (same) {
    if (Number(used)) same.size = Number(used);
    if (Number(context)) same.limit = Number(context);
    return;
  }
  trace.marks.push({
    kind: 'compact',
    at: measuredAt || Date.now(),
    size: Number(used) || 0,
    limit: Number(context) || 0,
    running: false,
    measuredAt: measuredAt || Date.now(),
  });
}

/**
 * A lease on the run's timeline, as one more line in the stream of calls.
 *
 * The card posts when the lease is granted — it is the newest line, so it sits directly
 * above the thinking pane, and it moves up like any tool call as the run goes on. A second
 * call is an extension: the older card loses its clock and keeps its estimate. `expired`
 * is the harness asking whether it needs more, on the card that is still the newest.
 */
export function noteLeaseLine(trace, ev = {}) {
  if (!trace) return false;
  const what = String(ev.leaseKind || ev.kind || '');
  trace.notes = Array.isArray(trace.notes) ? trace.notes : [];
  if (what === 'expired') {
    const last = [...trace.notes].reverse().find((n) => n && n.lease);
    if (!last) return false;
    last.lease.expired = true;
    return true;
  }
  if (what !== 'granted' && what !== 'extended') return false;
  const until = Number(ev.until) || 0;
  const minutes = Number(ev.minutes) || 0;
  if (!until && !minutes) return false;
  // One clock at a time: the card a later call replaced keeps its estimate, no countdown.
  for (const n of trace.notes) if (n && n.lease) n.lease.past = true;
  trace.notes.push({
    at: Number(ev.at) || Date.now(),
    lease: {
      dir: ev.dir || trace.dir || null,
      task: ev.task || trace.task || '',
      role: ev.role || trace.role || '',
      minutes,
      reason: String(ev.reason || ''),
      until: until || Date.now() + minutes * 60_000,
      extended: Boolean(ev.extended) || what === 'extended',
      expired: false,
      past: false,
    },
  });
  if (trace.notes.length > 60) trace.notes.splice(0, trace.notes.length - 60);
  return true;
}

/** One loop rescue, on a trace. Like a compaction, the count only goes up: a
 *  re-sent event must not turn one rescue into "×2". `to` is the effort it was
 *  lowered to; no `to` means there was nowhere left to go. */export function noteLoop(trace, { times, limit, at = 0 } = {}) {
  const counted = Number(times) || 0;
  const known = Number(trace.loops) || 0;
  trace.loops = counted > known ? counted : known || 1;
  if (Number(limit)) trace.loopLimit = Number(limit);
  trace.loopStop = trace.loops >= trace.loopLimit;
  trace.marks = Array.isArray(trace.marks) ? trace.marks : [];
  const existing = trace.marks.find((m) => m.kind === 'loop' && m.count === trace.loops);
  if (existing) {
    existing.limit = trace.loopLimit;
    existing.stop = trace.loopStop;
    return;
  }
  trace.marks.push({
    kind: 'loop',
    at: Number(at) || Date.now(),
    count: trace.loops,
    limit: trace.loopLimit,
    stop: trace.loopStop,
  });
}

/** The trace of a delegated run whose worker session is this one, if any. */
export function traceForSession(sessionId) {
  if (!sessionId) return null;
  for (const run of state.runs.values()) {
    if (run.workerId === sessionId) return traceOf(run);
  }
  return null;
}

/**
 * The engine compacting a worker's transcript, seen on its own stream.
 *
 * `started` puts the line in the chat while it is happening — the operator watched
 * "compaction.started" sit in the status rail with nothing in the chat beside it,
 * which is the one moment they could have used a word in the conversation. `ended`
 * settles that line; `failed` clears it. The size beside it is the prompt the run last
 * reported, which is the size that caused it.
 */
export function noteCompactionEvent(ev, { used = 0, limit = 0 } = {}) {
  const trace = traceForSession(ev.sessionId);
  if (!trace) return;
  if (ev.type === EV.compactionStarted) {
    trace.marks = Array.isArray(trace.marks) ? trace.marks : [];
    if (!trace.marks.some((m) => m.kind === 'compact' && m.running)) {
      // The size that caused it: the last prompt this run reported, taken from the
      // run on screen. The compaction message's own usage is only readable once the
      // summary is written, and waiting for it means the line says nothing while it
      // runs — which is exactly when the operator wants the number (8 Nov).
      trace.marks.push({
        kind: 'compact',
        at: Date.now(),
        size: Number(used) || 0,
        limit: Number(limit) || 0,
        running: true,
      });
    }
  } else if (ev.type === EV.compactionEnded) {
    // Settle the row; do not guess its size. The runner reads the compaction's own
    // usage out of the transcript and sends it a moment later, and that is the
    // only number worth printing — `run.ctx` here is *this* poll's prompt, which
    // is the small one if the transcript has already shrunk. Showing that was
    // the "Compacted · context at 11K" the operator was rightly suspicious of.
    noteCompaction(trace, {});
  } else if (ev.type === EV.compactionFailed) {
    trace.marks = (trace.marks || []).filter((m) => !(m.kind === 'compact' && m.running));
  }
  wired.renderTranscript();
}

/**
 * One note's state, as a cheap string the render signature can compare.
 *
 * The notes list is capped at sixty. Adding a steer to a full trace pushes out an
 * older note, so the length stays sixty; comparing only the count skipped the
 * redraw and the steer did not appear until something else changed (1 Jan). A
 * pending steer turning read, or a tool call getting its result, is the same kind
 * of in-place change with the same count.
 */
function noteSig(n) {
  if (typeof n === 'string') return `s:${n.length}:${n.slice(0, 32)}`;
  if (!n || typeof n !== 'object') return '';
  const text = String(n.text || '');
  const parts = [Number(n.at) || 0, text.length, text.slice(0, 32)];
  if (n.steer) {
    parts.push('steer', n.pending ? 'pending' : 'read');
    const files = Array.isArray(n.files) ? n.files : [];
    parts.push(files.map((f) => `${String(f?.name || '')}:${String(f?.path || '')}`).join(','));
  }
  if (n.prose) parts.push('prose');
  if (n.tool) {
    const t = n.tool;
    parts.push(
      'tool',
      String(t.id || ''),
      String(t.name || ''),
      String(t.target || ''),
      String(t.input || '').length,
      String(t.output || '').length,
      String(t.error || '').length,
      t.warning ? 'warn' : 'ok',
    );
  }
  if (n.perm) {
    const p = n.perm;
    parts.push(
      'perm',
      String(p.toolCallId || ''),
      String(p.action || ''),
      String(p.effect || ''),
      p.asked ? 'asked' : '',
      (p.resolved || p.resources || []).join(','),
      p.outside ? 'outside' : '',
    );
  }
  if (n.lease) {
    const l = n.lease;
    parts.push(
      'lease',
      String(l.until || 0),
      String(l.minutes || 0),
      String(l.reason || '').length,
      l.expired ? 'expired' : '',
      l.past ? 'past' : '',
      l.extended ? 'extended' : '',
    );
  }
  return parts.join(':');
}

/** What the traces are showing, so a rebuilt transcript is not rebuilt for
 *  nothing while they sit still.
 *
 *  A compaction's marks are part of it and have to be: a compaction changes no note
 *  and no stream, so without its mark here the `run.note` arrived, added the row,
 *  asked for a re-render — and the re-render found nothing new in this signature and
 *  returned, which is why the operator saw "compaction" in the chip and nothing
 *  in the chat. */
export function traceSig() {
  const own = state.sessionTrace;
  const sessionPart = own?.stream
    ? `own:${own.key}:${own.stream.text.length}:${own.stream.ended ? 1 : 0}:${own.thinkCollapsed ? 1 : 0}:${own.reserved ? 1 : 0}`
    : own?.thinkCollapsed
      ? `own:none:${own.thinkCollapsed ? 1 : 0}`
      : '';
  return [
    [...state.traces.values()]
      .map(
        (t) =>
          `${t.key}:${t.finishedAt || 0}:${(t.notes || []).length}:${(t.notes || []).map(noteSig).join('|')}:` +
          `${t.stream ? t.stream.text.length : 0}:` +
          `${t.stream?.ended ? 1 : 0}:${(t.marks || []).map((m) => `${m.kind}:${m.count || ''}:${m.at}:${m.size}:${m.limit}:${m.stop ? 1 : 0}:${m.running ? 1 : 0}:${m.measuredAt || 0}`).join('.')}:` +
          `${(t.reasons || []).length}:${(t.reasons || []).map((r) => String(r.text || '').length).join('.')}:` +
          `${Number(t.loops) || 0}:${Number(t.loopLimit) || 0}:${t.loopStop ? 1 : 0}:${t.reserved ? 1 : 0}:${t.thinkCollapsed ? 1 : 0}`,
      )
      .join(';'),
    sessionPart,
    // A lease changes no note, no stream and no mark: on its own it is invisible to
    // this signature, so a grant or an expiry arrived, asked for a redraw, found
    // nothing new and returned — the card never appeared (21 Nov).
    [...state.leases.values()]
      .map((l) => `${l.task}:${l.until}:${l.expired ? 1 : 0}:${String(l.reason || '').length}`)
      .join('.'),
  ].join(';');
}

/**
 * The open session's own live step, drawn in the panel the workers get.
 *
 * It belongs to the turn and stays for all of it. It used to hide itself the moment the
 * step's words reached the message — the message is the record, so the paragraph would
 * otherwise be on screen twice — and the next delta brought it back: the pane vanished and
 * reappeared at every step boundary, which the operator saw in a live Architect turn and
 * named as the one thing that must never happen (19 Nov). The two ways it may go are the
 * turn ending, and nothing else.
 */
export function renderSessionStream() {
  const t = state.sessionTrace;
  const text = String(t?.stream?.text || '');
  if (!t?.key || !text.trim()) return '';
  // The pane is this chat's or it is not drawn: a key from another session — a
  // reconnect across a switch, a turn that outlived its chat — must never sit under
  // this post (reported 21 Nov).
  if (String(t.key).startsWith('sess:') && t.key !== `sess:${state.sessionId}`) return '';
  // The pane belongs to a live turn. Once the turn is over its reasoning is the
  // message's own folds, and a pane that outlived it is a stray box under a finished
  // post — the operator's one-line "digit-count computations depend" under the
  // Architect's delegation (13 Nov). Dropped here as well as hidden, so it cannot be
  // resumed by the next turn's first delta.
  if (!turnLive()) {
    t.stream = null;
    t.key = '';
    return '';
  }
  // No head line and no rule of its own: this panel sits *inside* the Architect's
  // post, so the post's green line is the only rule and the reasoning keeps its
  // grey. `is-own` is the whole difference from a worker's trace.
  return `<div class="trace is-live is-own" data-trace="${esc(t.key)}">
    ${paneMarkup(t)}
  </div>`;
}
