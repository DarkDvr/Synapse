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
export function loadNodesHtml(key, hidden, what = 'reasoning block(s) and tool call(s)') {
  if (!hidden) return '';
  return (
    `<button type="button" class="load-nodes" data-load-nodes="${esc(key)}" ` +
    `title="${hidden} earlier ${what} are hidden here — press to show ${NODE_PAGE} more">` +
    `Load Earlier<span class="load-nodes-count">×${hidden}</span></button>`
  );
}
