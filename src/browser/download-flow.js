// How the browser tool gets a file, not just a URL that happens to be one.
//
// A download page is often a page first and a file second: its own button runs a script,
// waits a countdown, or opens a dialog with another button. The model used to drive that
// by hand (open, snapshot, click, wait) and three small things went wrong in one run:
// a click hit its wait limit and reported "Downloading ... 12%" as a successful call, the
// browser then dropped the transfer at 15 KB and left a truncated archive under its final
// name, and a direct download() on the page URL gave up after four seconds while the
// page's own script was still about to start the file. A page-triggered download is still
// a download; this module follows its one clear control, watches the transfer, retries a
// dropped one, and reports an unfinished one as unfinished.
import { formatBytes, isActiveDownload } from './downloads.js';

/** How many times one tool call may start the file: the first try plus its retries. */
export const DOWNLOAD_ATTEMPTS = 3;

/** A transfer with no new bytes for this long is treated as stalled. */
export const DOWNLOAD_STALL_MS = 60_000;

/** The wait between attempts. The third attempt waits longer than the second. */
export const DOWNLOAD_RETRY_MS = 1500;

/**
 * A control that plainly means "download the file", not the site's download history.
 *
 * One control is followed; more than one at the best match is an ambiguity and the tool
 * says so rather than choosing a file for the operator. That matters on a page with
 * several files: clicking the wrong Download button can cost a quota or fetch the wrong
 * archive.
 */
const DOWNLOAD_WORDS =
  /^(?:(?:free|slow|manual|direct|normal|standard|regular|file)\s+)?download(?:\s+(?:file|now|mod|mod\s+file))?$/i;
const NOT_A_DOWNLOAD = /(history|folder|manager|settings|account|profile|list|queue|help|support|premium|fast|upgrade|purchase|subscription|collection)/i;

/** Controls from an agent-browser snapshot: role, label and ref. */
export function snapshotControls(text) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^\s*-\s+([A-Za-z][\w-]*)\s+"((?:[^"\\]|\\.)*)"(.*)$/.exec(line);
    if (!match) continue;
    const role = match[1].toLowerCase();
    if (!['button', 'link', 'menuitem', 'option', 'tab'].includes(role)) continue;
    const label = match[2].replace(/\\(["\\])/g, '$1').replace(/\s+/g, ' ').trim();
    if (!label) continue;
    const ref = /\[(?:[^\]]*?\bref=([^,\]]+))[^\]]*\]/.exec(match[3] || '');
    rows.push({ role, label, ref: ref ? ref[1].trim() : '' });
  }
  return rows;
}

function controlRank(label) {
  const value = String(label || '').trim().toLowerCase();
  if (value === 'download') return 1;
  if (value === 'slow download') return 2;
  if (value === 'manual download') return 3;
  if (value === 'free download' || /^download\s+(?:file|now|mod|mod\s+file)$/.test(value)) return 4;
  return 5;
}

/**
 * The one download control a page offers, or an explicit ambiguity.
 *
 * Returns null when there is no such control, `{ label, ref }` when one stands out, and
 * `{ ambiguous: true, choices }` when the best match names more than one place to click.
 */
export function downloadControl(text) {
  const rows = snapshotControls(text).filter((row) => DOWNLOAD_WORDS.test(row.label) && !NOT_A_DOWNLOAD.test(row.label));
  const seen = new Set();
  const unique = [];
  for (const row of rows) {
    const key = `${row.label.toLowerCase()}|${row.ref}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(row);
  }
  if (!unique.length) return null;
  unique.sort((a, b) => controlRank(a.label) - controlRank(b.label));
  const best = controlRank(unique[0].label);
  const same = unique.filter((row) => controlRank(row.label) === best);
  if (same.length > 1) {
    return {
      ambiguous: true,
      choices: same.map((row) => ({ label: row.label, ref: row.ref })),
    };
  }
  return { label: unique[0].label, ref: unique[0].ref };
}

/**
 * Is this failed transfer worth starting again?
 *
 * A network drop, timeout or crashed downloader may succeed on the next try. A refused
 * permission, a cancelled download, a full disk or a site's own refusal is an answer, not
 * a transient fault. The caller checks the page's own refusal text separately.
 */
export function isRetryableDownload(rec) {
  if (!rec || !['interrupted', 'canceled'].includes(rec.state) || rec.canceledBy === 'operator') return false;
  const error = String(rec.error || '');
  return /(network|timed?\s*out|timeout|server|unreachable|connection|reset|aborted|crash|stalled|no bytes|no new bytes)/i.test(error);
}

/**
 * A silence watchdog for one download record at a time.
 *
 * It only looks at an active record and only resets when the byte count moves (or a new
 * download starts). A repeated progress line with the same byte count is still silence:
 * the host emits progress lines when state changes, not only when bytes arrive.
 */
export function createDownloadWatch({ stallMs = DOWNLOAD_STALL_MS, now = Date.now } = {}) {
  let id = '';
  let received = -1;
  let since = null;
  return {
    stalled(rec) {
      if (!isActiveDownload(rec)) {
        id = '';
        received = -1;
        since = null;
        return false;
      }
      const nextId = String(rec.id || '');
      const nextBytes = Number(rec.received) || 0;
      if (nextId !== id || nextBytes !== received) {
        id = nextId;
        received = nextBytes;
        since = now();
        return false;
      }
      return since !== null && now() - since >= stallMs;
    },
    reset() {
      id = '';
      received = -1;
      since = null;
    },
  };
}

function pageOutcome(page) {
  if (!page) return '';
  if (page.wall) return 'wall';
  if (page.refused) return 'refused';
  if (page.missing) return 'missing';
  return '';
}

/**
 * Run one URL through the browser until a file is saved, a person has to act, or the
 * wait runs out. `url` may be the file itself or a page whose own control starts it.
 *
 * The helper knows nothing about any site: it reads controls by their labels, follows one
 * clear download control, and refuses to guess when there are several. It returns an
 * outcome for the server to word; it does not write the model's answer itself.
 */
export async function downloadWithRetries({
  browser,
  url,
  timeoutMs = 120_000,
  maxAttempts = DOWNLOAD_ATTEMPTS,
  stallMs = DOWNLOAD_STALL_MS,
  retryMs = DOWNLOAD_RETRY_MS,
  onTick = async () => {},
  onLog = () => {},
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (!browser || !url) throw new Error('a download needs a browser and a url');
  const deadline = now() + Math.max(1000, Number(timeoutMs) || 0);
  const remaining = () => Math.max(0, deadline - now());
  let attempts = 0;
  let lastRec = null;
  let lastPage = null;

  for (let attempt = 1; attempt <= Math.max(1, Number(maxAttempts) || 1); attempt += 1) {
    if (remaining() <= 0) break;
    attempts = attempt;
    const started = now();
    let aborted = false;
    const watch = createDownloadWatch({ stallMs, now });
    const tick = async (latest) => {
      await onTick(latest);
      if (aborted || !latest || !isActiveDownload(latest)) return;
      if (!watch.stalled(latest)) return;
      aborted = true;
      const why = `no new bytes arrived for ${Math.round(Number(stallMs) / 1000)} s`;
      onLog(`download stalled at ${formatBytes(latest.received)} of ${formatBytes(latest.total)}; restarting`);
      await browser.abortDownload?.(latest.id, why);
    };
    const waitForStart = async (graceMs) => {
      const left = remaining();
      if (left <= 0) return null;
      return browser
        .waitForDownload({ since: started, graceMs: Math.min(graceMs, left), timeoutMs: left, onTick: tick })
        .catch(() => null);
    };

    let rec = null;
    try {
      rec = await browser.downloadFrom(url, { timeoutMs: Math.max(1, remaining()), onTick: tick });
    } catch (err) {
      onLog(`download navigation failed: ${err.message}`);
    }
    let page = null;
    if (!rec) rec = await waitForStart(1200);
    if (!rec) {
      page = await browser.read({ maxChars: 1600, links: 0 }).catch(() => null);
      lastPage = page;
      const stop = pageOutcome(page);
      if (stop) return { outcome: stop, page, attempts };
      // A page can start its own download after a short countdown.
      rec = await waitForStart(2500);
    }
    if (!rec) {
      const snapshot = await browser.snapshot({ interactive: true, compact: false }).catch(() => '');
      let chosen = downloadControl(snapshot);
      if (chosen?.ambiguous) return { outcome: 'ambiguous', ambiguous: chosen, page, attempts };
      for (let step = 0; chosen && step < 3 && remaining() > 0; step += 1) {
        try {
          const res = await browser.click({
            ref: chosen.ref || null,
            text: chosen.ref ? null : chosen.label,
            onTick: tick,
            downloadTimeoutMs: Math.max(1, remaining()),
          });
          if (res?.download) {
            rec = res.download;
            break;
          }
        } catch (err) {
          onLog(`download control "${chosen.label}" could not be clicked: ${err.message}`);
          break;
        }
        rec = await waitForStart(2500);
        if (rec) break;
        page = await browser.read({ maxChars: 1600, links: 0 }).catch(() => page);
        lastPage = page;
        const stop = pageOutcome(page);
        if (stop) return { outcome: stop, page, attempts };
        const nextText = await browser.snapshot({ interactive: true, compact: false }).catch(() => '');
        const next = downloadControl(nextText);
        if (!next) break;
        if (next.ambiguous) return { outcome: 'ambiguous', ambiguous: next, page, attempts };
        // The same control still showing after a click is a countdown or a no-op; do not
        // click it a second time and risk starting two copies.
        if (next.label.toLowerCase() === chosen.label.toLowerCase()) break;
        chosen = next;
      }
    }
    if (!rec) {
      page = await browser.read({ maxChars: 1600, links: 0 }).catch(() => page);
      lastPage = page;
      const stop = pageOutcome(page);
      if (stop) return { outcome: stop, page, attempts };
      return { outcome: 'no-download', page, attempts };
    }

    lastRec = rec;
    if (rec.state === 'completed') return { outcome: 'completed', rec, page: page || lastPage, attempts };
    if (rec.state === 'canceled' && rec.canceledBy === 'operator') {
      return { outcome: 'canceled', rec, page: page || lastPage, attempts };
    }
    // Still moving when the wait ended: this is not a failure to retry. Leave it running
    // and tell the caller the truth; a later download call can keep waiting for it.
    if (isActiveDownload(rec)) return { outcome: 'timeout', rec, page: page || lastPage, attempts };

    page = await browser.read({ maxChars: 1600, links: 0 }).catch(() => page);
    lastPage = page;
    const stop = pageOutcome(page);
    if (stop) return { outcome: stop, rec, page, attempts };
    if (!isRetryableDownload(rec) || attempt >= maxAttempts || remaining() <= 0) {
      return { outcome: 'failed', rec, page, attempts };
    }
    onLog(`download attempt ${attempt} failed (${rec.error || rec.state}); retrying`);
    await sleep(Math.min(retryMs * attempt, remaining()));
  }

  if (lastRec) return { outcome: 'failed', rec: lastRec, page: lastPage, attempts };
  return { outcome: 'no-download', page: lastPage, attempts };
}
