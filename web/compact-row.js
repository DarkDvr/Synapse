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
 * `running` says "Compacting", otherwise "Compacted"; `size` is the prompt that caused
 * it, `limit` the window. `line` is the optional `data-line` attribute the transcript's
 * arrival animation gives a row.
 *
 * There is no "×N" beside the name. It counted the compactions in a chat, and a chat has
 * no use for that number: what matters is that it happened and what the context was
 * before and after (operator, 14 Dec: "it's no longer relevant how many we had").
 */
export function compactRow({
  id = '',
  running = false,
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
  const failed = !running && (String(status) === 'failed' || Boolean(error));
  const action = running ? 'Compacting' : failed ? 'Compaction failed:' : 'Compacted';
  const window = Number(limit) ? `/${compactK(Number(limit))}` : '';
  const afterTokens = Number(after) || 0;
  const before = Number(size) || 0;
  // The change is printed only when both ends of it were measured: the prompt that
  // caused the compaction, and the first prompt after it. Until a step has measured the
  // new size there is nothing to say, so the row says nothing — no placeholder and no
  // sentence about what is missing (operator, 14 Dec: "simply don't show it").
  //
  // "Being summarised" is the in-flight row's stand-in for a size it does not have yet,
  // and only that row's: a failed compaction with no size used to wear it too, which
  // read as work still going on beside a red "failed" pill.
  const context = before
    ? `context at ${compactK(before)}${window}${afterTokens ? ` → ${compactK(afterTokens)}${window}` : ''}`
    : running
      ? 'the conversation is being summarised'
      : '';
  const sinceMs = Number(since) || 0;
  const elapsed = running && sinceMs ? Math.max(0, Date.now() - sinceMs) : Math.max(0, Number(durationMs) || 0);
  const clock = running && sinceMs
    ? `<span class="compact-for" data-compact-since="${sinceMs}">${durationText(elapsed)}</span>`
    : elapsed
      ? `<span class="compact-for">${durationText(elapsed)}</span>`
      : '';
  const failureText = error || 'The compaction did not finish.';
  const where = failed
    ? failureText
    : [context, elapsed ? durationText(elapsed) : ''].filter(Boolean).join(' · ');
  // A failed compaction is not "Compacted": say what went wrong on the row itself,
  // with the full sentence in its tooltip. The row keeps reading the error for as
  // much width as the chat has, and the fold still holds the same sentence.
  const target = failed ? esc(failureText) : [esc(context), clock].filter(Boolean).join(' · ');
  const cls = running ? 'warn' : failed ? 'err' : 'ok';
  const stateLabel = running ? 'running' : failed ? 'failed' : 'completed';
  const key = `compact:${id || 'latest'}`;
  const detail = running
    ? 'The engine is summarising this conversation for a handover. The chat stays where it is.'
    : failed
      ? failureText
      : 'The conversation was compacted; the handover is in .project/project.md and the chat stays in place.';
  return `<div class="tool-card is-compact-card${failed ? ' is-failed' : ''}${open ? ' open' : ''}" data-tool-card="${esc(key)}"${line}>
    <div class="tool-head" role="button" tabindex="0" data-tool-toggle="${esc(key)}" aria-expanded="${open ? 'true' : 'false'}" aria-controls="${esc(key)}-detail">
      <span class="status-dot ${cls}" role="img" aria-label="${esc(stateLabel)}"></span>
      <span class="tool-name">${esc(action)}</span>
      <span class="tool-target" title="${esc(where)}">${target}</span>
      <span class="tool-state state-pill ${cls}">${esc(stateLabel)}</span>
      <span class="tool-chev" aria-hidden="true">›</span>
    </div>
    <div class="tool-detail" id="${esc(key)}-detail"${open ? '' : ' hidden'}>
      <div class="tool-body"><pre>${esc(detail)}</pre></div>
    </div>
  </div>`;
}
