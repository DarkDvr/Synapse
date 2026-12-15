// Download names and pictures, kept out of the browser so they can be tested alone.
//
// Chromium's `allowAndName` writes the bytes under the download's GUID. That is safe and
// ugly; this is the half that turns it into the name the site suggested, without letting a
// site choose a path, a reserved Windows name or a name that overwrites an earlier file.
import fs from 'node:fs';
import path from 'node:path';

/** A suggested filename as one safe leaf. Never a path, never a Windows device name. */
export function safeDownloadName(name, fallback = 'download') {
  let base = String(name ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+/g, '')
    .replace(/[. ]+$/g, '')
    .slice(0, 120)
    .trim();
  if (!base) base = fallback;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(base)) base = `_${base}`;
  return base;
}

/** The first free path for this name, with " (1)" before the extension on a collision. */
export function uniqueDownloadPath(dir, name) {
  const safe = safeDownloadName(name);
  const ext = path.extname(safe);
  const stem = ext ? safe.slice(0, -ext.length) : safe;
  let candidate = path.join(dir, safe);
  for (let n = 1; fs.existsSync(candidate) && n <= 999; n += 1) {
    candidate = path.join(dir, `${stem} (${n})${ext}`);
  }
  return candidate;
}

/** "4.2 MB" — one number the operator can read without counting bytes. */
export function formatBytes(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** How recent a finished download still counts as "the one that just landed". */
export const RECENT_DOWNLOAD_MS = 2 * 60 * 1000;

/** The states a download is still running in. Everything else is settled. */
export const ACTIVE_DOWNLOAD_STATES = new Set(['starting', 'inProgress', 'saving']);

export function isActiveDownload(rec) {
  return Boolean(rec && ACTIVE_DOWNLOAD_STATES.has(String(rec.state || '')));
}

/**
 * Wait for a download record to settle, always reading the map's newest copy.
 *
 * The host replaces a download's map entry on every progress line, so holding the first
 * object and polling its `state` saw `inProgress` forever: the file finished on disk, the
 * call timed out, and the model got the stale starting text instead of the saved path
 * (15 Dec). The id stays the identity; the state comes from whatever is in the map now.
 */
export async function waitForSettledDownload(
  records,
  rec,
  { timeoutMs = 120_000, pollMs = 100, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), onTick = null } = {},
) {
  const id = String(rec?.id || '');
  const current = () => (records instanceof Map && id ? records.get(id) : null) || rec;
  const began = now();
  let latest = current();
  const tick = async () => {
    if (typeof onTick !== 'function') return;
    try { await onTick(latest); } catch { /* a full poll must not end the wait */ }
  };
  while (isActiveDownload(latest) && now() - began < timeoutMs) {
    await tick();
    latest = current();
    if (!isActiveDownload(latest)) break;
    await sleep(pollMs);
    latest = current();
  }
  await tick();
  return latest;
}

/**
 * The download that has just finished, when nothing is in flight.
 *
 * A small file can land between the click and the model's `download()` call: there is no
 * active record any more, and answering "No download started" while the file sits in
 * `.project/downloads` is a lie the model then has to disprove with a shell listing
 * (30 Nov — an AudioUtil zip on disk, a tool card saying Failed).
 */
export function recentDownload(records, { withinMs = RECENT_DOWNLOAD_MS, now = Date.now() } = {}) {
  const ended = (Array.isArray(records) ? records : [])
    .filter((d) => d && Number(d.endedAt) > 0 && now - Number(d.endedAt) <= withinMs)
    .sort((a, b) => Number(b.endedAt) - Number(a.endedAt));
  return ended[0] || null;
}

/**
 * The newest file written into a folder since `sinceMs`, or null.
 *
 * The browser's record is the first source, but a restarted browser records nothing and a
 * download still saves to the project: the folder is the evidence that a file arrived.
 */
export function newestFileIn(dir, { sinceMs = Date.now() - RECENT_DOWNLOAD_MS, fsImpl = fs } = {}) {
  const folder = String(dir || '');
  if (!folder) return null;
  let entries = [];
  try {
    entries = fsImpl.readdirSync(folder, { withFileTypes: true });
  } catch {
    // No folder yet: nothing has ever been downloaded into this project.
    return null;
  }
  let newest = null;
  for (const entry of entries) {
    if (!entry?.isFile?.()) continue;
    const file = path.join(folder, entry.name);
    let stat = null;
    try {
      stat = fsImpl.statSync(file);
    } catch {
      // A file that vanished between the listing and the stat is not a download.
      continue;
    }
    if (!stat || stat.mtimeMs < sinceMs) continue;
    if (!newest || stat.mtimeMs > newest.mtimeMs) {
      newest = { name: entry.name, path: file, size: stat.size, mtimeMs: stat.mtimeMs };
    }
  }
  return newest;
}
