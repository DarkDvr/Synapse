// One rule for a long list of work: show the newest twenty nodes, hide the rest behind a
// chip that says how many it is holding.
//
// A "node" is work the model did — a reasoning block or a tool call — in a chat post or in
// a worker's trace. Before 1.93 the page decided for itself: ten reasoning folds here, four
// steps there, everything older rolled into a second fold. That was the page's arithmetic
// about how much thinking was worth reading, and the operator could not ask for more.
//
// Now the window is theirs: a chip at the top of the post or trace, carrying the exact
// count, and each press adds another twenty. The budget lives in page state keyed by the
// window's own name, so it survives every redraw and one post opening does not open
// another. Nothing is deleted: the transcript is rebuilt from the same messages, so the
// window is only a decision about what to draw.
import { state } from './state.js';
import { esc } from './format.js';

/** How many nodes a window shows before the chip, and how many each press adds. */
export const NODE_PAGE = 20;

/**
 * What a window shows: `hidden` nodes behind the chip, `shown` drawn.
 *
 * The caller keeps the **newest** nodes visible and hides the oldest, so it slices with
 * these numbers; nothing here reorders anything.
 */
export function nodeWindow(key, total) {
  const budget = Math.max(NODE_PAGE, Number(state.nodeShown?.get(key)) || 0);
  const hidden = Math.max(0, total - budget);
  return { budget, hidden, shown: total - hidden };
}

/** Another page of nodes for one window. Returns the new budget. */
export function moreNodes(key) {
  const budget = Math.max(NODE_PAGE, Number(state.nodeShown?.get(key)) || 0) + NODE_PAGE;
  state.nodeShown.set(key, budget);
  return budget;
}

/** The chip itself: small, left-aligned, and carrying how many are behind it. */
export function loadNodesHtml(key, hidden, what = 'line(s) of thinking, speech and tool calls') {
  if (!hidden) return '';
  return (
    `<button type="button" class="load-nodes" data-load-nodes="${esc(key)}" ` +
    `title="${hidden} earlier ${what} are hidden here — press to show ${NODE_PAGE} more">` +
    `Load Earlier<span class="load-nodes-count">×${hidden}</span></button>`
  );
}

// ── the exceptions: work that is happening right now ───────────
// A window is a count of history, and some nodes are not history while they run: a timer
// that is still armed will wake the chat, a lease that is still held is on the operator's
// screen, a download that is still running has bytes arriving. Those stay visible until
// they end, and then they are history like everything else.
//
// "Ending" is not instant on screen, or it reads as a glitch. The node holds for a moment
// after its reason is gone — long enough to see the pill say cancelled, or the card say
// Downloaded — and then fades out (1 Dec).
export const LEAVE_HOLD_MS = 1000;
export const LEAVE_FADE_MS = 320;

/**
 * Which nodes a window draws: the newest `budget`, plus anything still pinned, plus a node
 * that has just stopped being pinned (held for LEAVE_HOLD_MS, then faded for LEAVE_FADE_MS).
 *
 * `keys` is every node key in order, oldest first. `pinned` is the set of keys that must
 * not disappear. `leaving` is the previous frame's map of key → when it started leaving,
 * and the answer is the map to keep: the caller stores it back.
 */
export function settleWindow({ keys, budget, pinned, leaving, pinnedBefore, now }) {
  const overflow = Math.max(0, keys.length - budget);
  const visible = new Set(keys.slice(overflow));
  const next = new Map(leaving || new Map());
  // Back in the window (or pinned again): stop leaving.
  for (const key of visible) next.delete(key);
  for (const key of keys.slice(0, overflow)) {
    if (pinned.has(key)) {
      next.delete(key);
      visible.add(key);
      continue;
    }
    // It was pinned a moment ago and is not any more: give the operator a second to see
    // what happened before it goes.
    if (pinnedBefore?.has(key) && !next.has(key)) next.set(key, now);
    const since = next.get(key);
    if (since === undefined) continue;
    const age = now - since;
    if (age < LEAVE_HOLD_MS + LEAVE_FADE_MS) {
      visible.add(key);
      continue;
    }
    next.delete(key);
  }
  return { visible, leaving: next };
}

