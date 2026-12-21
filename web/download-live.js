// A browser download's live numbers: current bytes, the total when the server knows it,
// the percentage, and the speed.
//
// The WebView2 host reports bytes about four times a second and carries no speed field,
// so the row cannot ask for one - it measures speed from the recent byte samples. A
// download whose total is unknown still shows its current size and speed; a field the
// server did not send is left out instead of being shown as zero.
import { fmtBytes } from './format.js';

/** How much recent history a speed is averaged over. */
export const DOWNLOAD_SPEED_WINDOW_MS = 3000;
const MAX_SAMPLES = 80;

/** Fold one browser-download report into the live row state. */
export function nextDownloadLive(prev, rec, now = Date.now()) {
  const id = String(rec?.id || prev?.id || '');
  const name = String(rec?.name || prev?.name || '');
  const same = Boolean(
    prev &&
      (prev.id && id ? prev.id === id : name && name === prev.name),
  );
  const received = Math.max(0, Number(rec?.received) || 0);
  const total = Math.max(0, Number(rec?.total) || 0);
  const state = String(rec?.state || prev?.state || '');

  const kept = same && Array.isArray(prev.samples)
    ? prev.samples
        .filter((s) => s && Number.isFinite(Number(s.at)) && now - Number(s.at) <= DOWNLOAD_SPEED_WINDOW_MS)
        .map((s) => ({ at: Number(s.at), received: Number(s.received) || 0 }))
    : [];
  // Keep one older sample as the anchor when the rest has aged out, so a slow download
  // still has a measured speed before the window refills.
  const older = same && Array.isArray(prev?.samples)
    ? prev.samples
        .filter((s) => s && Number.isFinite(Number(s.at)) && now - Number(s.at) > DOWNLOAD_SPEED_WINDOW_MS)
        .sort((a, b) => a.at - b.at)
        .pop()
    : null;
  if (older) kept.unshift({ at: Number(older.at), received: Number(older.received) || 0 });

  const samples = kept;
  const last = samples[samples.length - 1];
  if (!last || last.received !== received) samples.push({ at: now, received });
  else last.at = now;
  while (samples.length > MAX_SAMPLES) samples.shift();

  let speed = null;
  if (samples.length >= 2) {
    const first = samples[0];
    const end = samples[samples.length - 1];
    const ms = end.at - first.at;
    const bytes = end.received - first.received;
    if (ms > 0 && bytes > 0) speed = Math.round((bytes * 1000) / ms);
    else if (ms > 0 && bytes === 0 && (first.received > 0 || prev?.speed !== null && prev?.speed !== undefined)) speed = 0;
  }
  if (speed === null && same && Number.isFinite(prev?.speed) && received === prev?.received) speed = prev.speed;

  return { id, name, received, total, state, speed, samples, at: now };
}

/** Everything the row can say about the bytes, or '' before there is any. */
export function downloadDetail(record) {
  if (!record || typeof record !== 'object') return '';
  const receivedRaw = record.received;
  const totalRaw = record.total;
  const received = Number(receivedRaw);
  const total = Number(totalRaw);
  const hasReceived = receivedRaw !== null && receivedRaw !== undefined && Number.isFinite(received) && received >= 0;
  const hasTotal = totalRaw !== null && totalRaw !== undefined && Number.isFinite(total) && total > 0;
  const parts = [];
  if (hasReceived && hasTotal) parts.push(`${fmtBytes(received)} / ${fmtBytes(total)}`);
  else if (hasReceived) parts.push(fmtBytes(received));
  else if (hasTotal) parts.push(`of ${fmtBytes(total)}`);
  if (hasReceived && hasTotal) {
    const pct = Math.max(0, Math.min(100, Math.round((received / total) * 100)));
    parts.push(`${pct}%`);
  }
  const speedRaw = record.speed;
  const speed = Number(speedRaw);
  if (speedRaw !== null && speedRaw !== undefined && Number.isFinite(speed) && speed >= 0) {
    parts.push(`${fmtBytes(speed)}/s`);
  }
  return parts.join(' · ');
}

/** A comparison key for a redraw: any visible change moves the row. */
export function downloadLiveKey(record) {
  if (!record) return '';
  return [
    record.id || '',
    record.state || '',
    Number(record.received) || 0,
    Number(record.total) || 0,
    record.speed ?? '',
  ].join(':');
}

/**
 * The finished sentence a browser download leaves in its tool output.
 *
 * `downloadAnswer` writes "Downloaded <name> (<size>) to <path> in <seconds>s."
 * when the file lands. The page reads that sentence after a reload too, so the
 * finished row can carry the total size and elapsed time beside the file name.
 */
export function finishedDownloadInfo(output) {
  const text = typeof output === 'string' ? output : '';
  const found = /\bDownloaded\s+(.+?)\s+\(([^()]+)\)\s+to\s+/i.exec(text);
  if (!found) return null;
  const name = found[1].trim();
  const size = found[2].trim().replace(/\s+(B|KB|MB|GB|TB)$/i, '$1');
  if (!name || !size) return null;
  const after = text.slice(found.index + found[0].length);
  const took = /\s+in\s+(\d+(?:\.\d+)?)s\.(?:\s|$)/i.exec(after);
  const seconds = took && Number(took[1]) > 0 ? Math.max(1, Math.round(Number(took[1]))) : null;
  return {
    name,
    size,
    seconds,
    detail: `(${size}${seconds !== null ? `, ${seconds}s` : ''})`,
  };
}
