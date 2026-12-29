// What to show a model when it asks what is open on the desktop.
//
// Pure on purpose: the rules below are the ones that were wrong in the first test round
// (30 Nov) — a list of 51 rows of helper windows, minimized windows dropped entirely, and
// a `match` that picked the biggest window instead of the one named. They are here so a
// test can ask for them without a desktop.
//
// A row is the shape `windows.ps1 -Action list` returns: { hwnd, title, process, class,
// w, h, visible, minimized }.

/** Windows that exist but that no person would call a window. */
const JUNK = /^(?:hidden window|window|cicero\w*|default ime|msctfime ui|program manager|placeholder|nvogldc invisible|__wgl\w*|dde server window|systemresourcenotifywindow|mediacontextnotificationwindow|\.net-broadcasteventwindow[\w.]*|gdi\+ window.*|fancyzones_\w*|ms_webcheckmonitor|\w+notificationareaiconwindowclass|broadcastlistenerwindow|ptoytrayiconwindow|qtrayiconmessagewindow|task host window|windows push notifications platform)$/i;

/** Is this a helper window a reader would only be confused by? */
export function junkWindow(row) {
  const title = String(row?.title || '').trim();
  if (JUNK.test(title)) return true;
  const cls = String(row?.class || '').trim();
  if (cls && JUNK.test(cls)) return true;
  // A window with no size at all cannot be photographed, and is never what a person means.
  if (Number(row?.w) <= 0 || Number(row?.h) <= 0) return true;
  return false;
}

/** The processes Windows uses to *host* another app's window. */
const HOST = /^(applicationframehost|textinputhost|shellexperiencehost|startmenuexperiencehost|searchhost|inputapp)$/i;

/** Is this the frame Windows draws around a packaged app, rather than the app itself? */
export const hostWindow = (row) => HOST.test(String(row?.process || '').trim());

/** 0 open, 1 minimized, 2 hidden: the order a person scans them in. */
export function windowRank(row) {
  if (row?.visible && !row?.minimized) return 0;
  if (row?.visible || row?.minimized) return 1;
  return 2;
}

/**
 * One row per program and title: five 200×200 helpers of one app are one line.
 *
 * A packaged app such as Calculator appears twice — an `ApplicationFrameHost` frame and the
 * app's own window — with the same title. The frame is dropped when the app itself is here:
 * photographing it returns the window's blue splash, which reads as a broken app (30 Nov).
 */
export function dedupeWindows(rows) {
  const candidates = (Array.isArray(rows) ? rows : []).filter((row) => !junkWindow(row));
  const appTitles = new Set(
    candidates.filter((row) => !hostWindow(row))
      .map((row) => String(row.title || '').trim().toLowerCase())
      .filter(Boolean),
  );
  const best = new Map();
  for (const row of candidates) {
    const title = String(row.title || '').trim().toLowerCase();
    if (hostWindow(row) && appTitles.has(title)) continue;
    const key = `${String(row.process || '').toLowerCase()}|${title}`;
    const area = (Number(row.w) || 0) * (Number(row.h) || 0);
    const held = best.get(key);
    if (!held || windowRank(row) < windowRank(held) || (windowRank(row) === windowRank(held) && area > (Number(held.w) || 0) * (Number(held.h) || 0))) {
      best.set(key, row);
    }
  }
  return [...best.values()].sort((a, b) => windowRank(a) - windowRank(b)
    || (Number(b.w) * Number(b.h)) - (Number(a.w) * Number(a.h)));
}

/**
 * The window a `match` means.
 *
 * Fit before size: an exact title, then a title that starts with the words, then any title
 * that contains them, then the program name. Within a class, open before minimized before
 * hidden, and the largest first. The first round answered "Synapse" with the biggest
 * window containing the word — which was a different application entirely.
 */
export function pickWindow(rows, match) {
  const needle = String(match || '').trim().toLowerCase();
  const pool = dedupeWindows(rows);
  if (!needle) return pool[0] || null;
  const fit = (row) => {
    const title = String(row.title || '').trim().toLowerCase();
    const process = String(row.process || '').trim().toLowerCase();
    if (title === needle) return 0;
    if (title.startsWith(needle)) return 1;
    if (title.includes(needle)) return 2;
    if (process === needle) return 3;
    if (process.includes(needle)) return 4;
    return -1;
  };
  const scored = pool
    .map((row) => ({ row, score: fit(row) }))
    .filter((entry) => entry.score >= 0)
    .sort((a, b) => a.score - b.score
      || windowRank(a.row) - windowRank(b.row)
      || (Number(b.row.w) * Number(b.row.h)) - (Number(a.row.w) * Number(a.row.h)));
  return scored[0]?.row || null;
}

/** One row by handle, including rows the readable list hides. */
export function windowByHwnd(rows, hwnd) {
  const wanted = Number(hwnd) || 0;
  if (!wanted) return null;
  return (Array.isArray(rows) ? rows : []).find((row) => Number(row?.hwnd) === wanted) || null;
}

/** What the operator calls a window: its title, or its program if the title is empty. */
export function windowName(row) {
  const title = String(row?.title || '').trim();
  if (title) return title;
  const process = String(row?.process || '').trim();
  return process ? `${process} window` : 'Untitled window';
}

/** Every row that matches, best fit first — what the list tool prints. */
export function matchWindows(rows, match) {
  const needle = String(match || '').trim().toLowerCase();
  const pool = dedupeWindows(rows);
  if (!needle) return pool;
  const hit = (row) => [row.title, row.process].some((v) => String(v || '').toLowerCase().includes(needle));
  return pool
    .map((row, index) => ({ row, index }))
    .filter((entry) => hit(entry.row))
    .sort((a, b) => windowRank(a.row) - windowRank(b.row) || a.index - b.index)
    .map((entry) => entry.row);
}

/**
 * The window an app opened in place of one that just closed, when there is exactly one
 * candidate. The lease names a window; a dialog that is recreated per step keeps its app
 * and title but gets a new handle. Only a visible, open window of the same process and
 * the same title is a replacement — never another app, and never a guess between several.
 */
export function replacementWindow(rows, { hwnd = 0, title = '', process = '' } = {}) {
  const old = Number(hwnd) || 0;
  const wantedTitle = String(title || '').trim();
  const wantedProcess = String(process || '').trim().toLowerCase();
  if (!wantedTitle || !wantedProcess) return { ok: false, count: 0, matches: [] };
  const seen = new Set();
  const matches = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || Number(row.hwnd) === old) continue;
    if (!row.visible || row.minimized) continue;
    if (String(row.process || '').trim().toLowerCase() !== wantedProcess) continue;
    if (String(row.title || '').trim() !== wantedTitle) continue;
    const handle = Number(row.hwnd) || 0;
    if (!handle || seen.has(handle)) continue;
    seen.add(handle);
    matches.push(row);
  }
  return { ok: matches.length === 1, count: matches.length, matches };
}

const stateOf = (row) => (row.visible ? (row.minimized ? 'minimized' : 'open') : 'hidden');

/**
 * The list as the model reads it: the state first, because "open" is what a person means
 * by a window, then one line each. A cap keeps a desktop of 200 helper windows from
 * spending a prompt; the tail says how to see the rest.
 */
export function formatWindows(rows, { match = '', limit = 30 } = {}) {
  const list = matchWindows(rows, match);
  if (!list.length) {
    return String(match || '').trim()
      ? `No window matches “${String(match).trim()}”. Call windows with no match to see what is open.`
      : 'No windows are open on this desktop.';
  }
  const rowsText = list.slice(0, limit).map((row) => {
    const title = String(row.title || '').trim().slice(0, 70);
    const process = String(row.process || '').trim() || '?';
    return `${String(row.hwnd).padStart(8)}  ${stateOf(row).padEnd(9)}  ${title}  [${process}]  ${row.w}×${row.h}`;
  });
  const rest = list.length > limit ? `\n… and ${list.length - limit} more; add a match to narrow it.` : '';
  return `handle    state      title  [program]  size\n${rowsText.join('\n')}${rest}\n\nRead one with capture_window({hwnd}).`;
}

/** The sentence for a window that is there but cannot be photographed without showing it. */
export function minimizedNote(row) {
  return `${String(row?.title || 'That window').trim()} is minimized. A minimized window renders only its ` +
    'title bar (160×28 of buttons), which is not the app — so Synapse will not pretend it is the picture. ' +
    'Ask the operator to restore it, or, if the program is not running, name it with `launch` and it will be ' +
    'started on a hidden desktop.';
}
