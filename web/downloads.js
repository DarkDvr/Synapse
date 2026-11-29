// A browser download, drawn in the chat.
//
// The browser process owns the bytes and reports progress over SSE; the page needs one
// row per file. It is the ordinary tool call row — a dot, the action, what it is doing
// it to, and a state pill — because a download is one more thing a turn did. The name
// is said once: the card used to repeat it in a body under the head, with an ASCII bar
// and the destination spelled out on every frame.
import { state } from './state.js';
import { currentProject, dirKey } from './run-view.js';
import { esc } from './format.js';

const MAX_AGE_MS = 10 * 60 * 1000;

export function formatBytes(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function downloadLabel(state) {
  switch (String(state || '')) {
    case 'completed': return 'Saved';
    case 'canceled': return 'Cancelled';
    case 'interrupted': return 'Failed';
    case 'starting': return 'Starting';
    default: return 'Downloading';
  }
}

/** The current project's downloads, active first and then recent completions. */
export function downloadsForProject(dir = currentProject()?.directory) {
  const key = dirKey(dir);
  if (!key || !(state.downloads instanceof Map)) return [];
  const now = Date.now();
  return [...state.downloads.values()]
    .filter((d) => dirKey(d.dir) === key)
    .filter((d) => !d.endedAt || now - Number(d.endedAt) < MAX_AGE_MS)
    .sort((a, b) => (Number(a.startedAt) || 0) - (Number(b.startedAt) || 0))
    .slice(-4);
}

/**
 * The one row of a download.
 *
 * `download` is the action, the file name is what it acted on, and the pill is where
 * it has got to: **9%** while the bytes arrive, **Saved**, **Failed**, **Cancelled**.
 * The bytes and the destination are in the row's tooltip — the path was the noisiest
 * part of the old body and it is the same folder for every download in the chat.
 */
export function downloadBody(d) {
  const kind = String(d.state || 'inProgress');
  const done = kind === 'completed';
  const bad = kind === 'canceled' || kind === 'interrupted';
  const pct = Number(d.total) > 0 ? Math.round((Number(d.received) / Number(d.total)) * 100) : null;
  const size = Number(d.total) > 0
    ? `${formatBytes(d.received)} / ${formatBytes(d.total)}`
    : formatBytes(d.received);
  const where = done
    ? `Saved to ${d.path || `.project/downloads/${d.name}`}`
    : bad
      ? (d.error || 'The browser stopped it.')
      : 'Saving to .project/downloads';
  // "9%" rather than "Downloading 9%": the action and the dot already say what this is,
  // and the old head said the word three times on one line.
  const pill = done || bad || pct === null ? downloadLabel(kind) : `${pct}%`;
  return `<div class="tool-head" title="${esc(`${size ? `${size} · ` : ''}${where}`)}">
      <span class="status-dot ${done ? 'ok' : bad ? 'err' : 'warn'}" role="img" aria-label="${esc(downloadLabel(kind))}"></span>
      <span class="tool-name">download</span>
      <span class="tool-target" title="${esc(d.name)}">${esc(d.name)}</span>
      <span class="tool-state state-pill ${done ? 'ok' : bad ? 'err' : 'warn'}">${esc(pill)}</span>
    </div>`;
}

export function downloadCard(d) {
  return `<div class="tool-card tool-download" data-download-card="${esc(d.id)}">${downloadBody(d)}</div>`;
}

/**
 * Where a card sits in the conversation.
 *
 * It belongs to the **action that started it** — the click or the download call — not to
 * the moment the bytes finished. A finish can land after the report has begun, which put
 * the card under the report instead of among the tool calls that earned it (22 Nov).
 * A record with no start time (an old one) falls to the end of the conversation.
 */
export const downloadAt = (d) => {
  const started = Number(d?.startedAt) || 0;
  if (started > 0) return started;
  const ended = Number(d?.endedAt) || 0;
  return ended > 0 ? ended : Number.MAX_SAFE_INTEGER;
};

/**
 * The downloads that belong to one post: from its start up to the next post's start.
 *
 * A card inside a message's body sits within the role's green rule, where the operator
 * expects it, and scrolls with that post instead of waiting at the bottom of the page
 * (18 Nov). It is anchored by `startedAt`, so a file that finishes after the report was
 * written still sits with the click that began it (22 Nov).
 */
export function downloadsInWindow(downloads, from, until = Number.POSITIVE_INFINITY) {
  return (Array.isArray(downloads) ? downloads : []).filter((d) => {
    const at = downloadAt(d);
    return at >= from && at < until;
  });
}
