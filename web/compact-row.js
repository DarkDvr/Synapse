// One compaction, drawn as an ordinary tool call: dot, name, target, state, chevron.
// A compaction is a Synapse event, so its text keeps the harness yellow; otherwise
// the card is the same one every other tool uses, with the same fold.
import { esc } from './format.js';

/** 172000 -> "172K"; a million is one decimal. */
const compactK = (n) =>
  !n ? '0' : n >= 1000000 ? `${(n / 1000000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n);

/** `71000` -> `1m 11s`. Shared with the one-second ticker in clocks.js. */
export const durationText = (ms) => {
  const s = Math.max(0, Math.round(Number(ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

/**
 * `running` says "Compacting", otherwise "Compacted"; `count` is its place in the
 * chat, `size` the prompt that caused it, `limit` the window. `line` is the optional
 * `data-line` attribute the transcript's arrival animation gives a row.
 */
export function compactRow({
  id = '',
  running = false,
  count = 1,
  size = 0,
  limit = 0,
  after = 0,
  // When the page first saw this compaction running, in ms. The ticker updates the
  // seconds from it, so a running row's clock moves without rebuilding the chat.
  since = 0,
  durationMs = 0,
  status = '',
  error = '',
  open = false,
  line = '',
} = {}) {
  const n = Math.max(1, Number(count) || 1);
  const action = running ? 'Compacting' : 'Compacted';
  const window = Number(limit) ? `/${compactK(Number(limit))}` : '';
  const afterTokens = Number(after) || 0;
  const before = Number(size) || 0;
  // A finished compaction with no measured second number yet. The engine does not report
  // the new context when it finishes — `session.compaction.ended` carries only the
  // summary call's own usage — so the first honest figure is the next step's prompt.
  // The row says so instead of looking like it lost half of itself (14 Dec).
  const nextStep = !running && Boolean(before) && !afterTokens;
  const context = before
    ? `context at ${compactK(before)}${window}${afterTokens ? ` → ${compactK(afterTokens)}${window}` : nextStep ? ' → next step' : ''}`
    : 'the conversation is being summarised';
  const sinceMs = Number(since) || 0;
  const elapsed = running && sinceMs ? Math.max(0, Date.now() - sinceMs) : Math.max(0, Number(durationMs) || 0);
  const clock = running && sinceMs
    ? `<span class="compact-for" data-compact-since="${sinceMs}">${durationText(elapsed)}</span>`
    : elapsed
      ? `<span class="compact-for">${durationText(elapsed)}</span>`
      : '';
  const where = `${context}${elapsed ? ` · ${durationText(elapsed)}` : ''}`;
  const failed = !running && (String(status) === 'failed' || Boolean(error));
  const tip = nextStep
    ? `${where}. The new size is measured by the chat's next step — the engine does not report it when the compaction finishes.`
    : where;
  const cls = running ? 'warn' : failed ? 'err' : 'ok';
  const stateLabel = running ? 'running' : failed ? 'failed' : 'completed';
  const key = `compact:${id || 'latest'}`;
  const detail = running
    ? 'The engine is summarising this conversation. The chat continues in a new session when it finishes.'
    : failed
      ? (error || 'The compaction did not finish.')
      : 'The conversation was compacted; the handover is in .project/project.md and the chat continues in a new session.';
  return `<div class="tool-card is-compact-card${open ? ' open' : ''}" data-tool-card="${esc(key)}"${line}>
    <div class="tool-head" role="button" tabindex="0" data-tool-toggle="${esc(key)}" aria-expanded="${open ? 'true' : 'false'}" aria-controls="${esc(key)}-detail">
      <span class="status-dot ${cls}" role="img" aria-label="${esc(stateLabel)}"></span>
      <span class="tool-name">${esc(action)} ×${n}</span>
      <span class="tool-target" title="${esc(tip)}">${esc(context)}${clock ? ` · ${clock}` : ''}</span>
      <span class="tool-state state-pill ${cls}">${esc(stateLabel)}</span>
      <span class="tool-chev" aria-hidden="true">›</span>
    </div>
    <div class="tool-detail" id="${esc(key)}-detail"${open ? '' : ' hidden'}>
      <div class="tool-body"><pre>${esc(detail)}</pre></div>
    </div>
  </div>`;
}
