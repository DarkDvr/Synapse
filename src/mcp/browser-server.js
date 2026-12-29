// SynaBrowse's MCP server: the tools a model uses to drive the harness's own browser.
//
// Registered next to synapse-search, synapse-delegate and synapse-lease in the engine's
// isolated config. The browser is real Edge — its own profile, never the operator's, never
// Brave — hidden until a human is needed; see src/browser/browser.js for why each launch
// flag is there.
//
// Rules this server keeps, because a tool is a promise:
//   - a page must be an http(s) address — no file://, nothing that reaches past a URL;
//   - nothing here reads a cookie, exports a session or runs an arbitrary script: the
//     toolset is a fixed list of operations;
//   - a screenshot or a strip of frames is written under the **project** (`.project\browser\`),
//     so it is deleted with the project and never mixes two projects' browsing; the path is
//     answered, so the model can look at it.
//
// stdout carries JSON-RPC and nothing else. All logging goes to stderr.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, WEB_DIR, PROJECTS_ROOT } from '../paths.js';
import { artifactDir, shotDir } from '../browser/artifacts.js';
import { browserDownloadsPanel, clickSummary, createBrowser, findEdge, savedAnswer, requestAnswer, domAnswer } from '../browser/browser.js';
import { askToSignIn } from '../browser/signin.js';
import { browserSettings } from '../browser/settings.js';
import { takeDownloadStop } from '../browser/stop-request.js';
import { formatBytes, recentDownload, newestFileIn, RECENT_DOWNLOAD_MS, safeDownloadName, uniqueDownloadPath, isActiveDownload } from '../browser/downloads.js';
import { downloadWithRetries, createDownloadWatch, DOWNLOAD_STALL_MS } from '../browser/download-flow.js';
import { checkUrl, hostOf, localPageAllowed } from '../browser/allow.js';
import { askOperator } from '../browser/handoff.js';
import { watchForSignIn } from '../browser/session-watch.js';
// The descriptions a model reads live in their own file, so they can be tested without
// starting this server — importing this one starts it, and it waits on stdin (13 Nov).
import { TOOLS } from './browser-tools.js';

const PROTOCOL_VERSION = '2024-11-05';

// Shown to the model once, when it connects: what SynaBrowse is for, the tools in one
// screen, and the two mistakes that cost a run (webfetch for discovery; looking for an
// `input` tool instead of clicking the site's search control and pressing Enter).
const BROWSER_HELP = `SynaBrowse is a real browser with its own profile. Use it for a page that needs JavaScript, a signed-in session, or a download. To find a page, use web_search first; webfetch is for a URL you already know (search engines block scripted fetches).

open(url): start at a URL. snapshot(): the controls on the page, each with a ref; use the newest refs. click({ref}): click a control; snapshot again after a change. type({ref, text}): type into a field; press Enter with press({key:"Enter"}). press({key}): Enter, Escape, Tab. read({maxChars}): the page's text and links. wait({ms}) and scroll(...): let it load or move. download({url?}): save a file under .project/downloads; url may be the file or a page whose own clear download control starts it. It follows that control, retries a dropped transfer, removes partial files, and waits; leave url out to wait for a click-started download. handoff({what, url?}): show the window for a person to sign in or clear a check; wait for them. close(): stop; the profile and session stay.

A site's own search: click its search control — it may be an unnamed button but it still has a ref — then type the words into the field and press Enter. There is no input tool; the write tool is type. An unnamed button can also be focused and activated with Enter. The first download after a fresh host is a warm-up; the real file follows.`;
// Its own sound: two hollow knocks on a plastic cup, not the finished-work chime.
const CHIME = path.join(WEB_DIR, 'sounds', 'hollow.wav');

/** The browser settings, read once: the operator edits the config file, not a UI here. */
const cfg = browserSettings();

// The engine starts this server with the *project* as its working directory, which is how
// the artifacts folder is found — and a process whose cwd is inside a folder keeps that
// folder undeletable on Windows: deleting the project then failed with "The directory is
// not empty" from the Recycle Bin (11 Nov, reproduced: EPERM). So the path is taken once,
// and then the process steps out of the project and holds nothing of the operator's.
const ARTIFACTS = artifactDir();
// A picture the chat can show goes where every brief says pictures go. The snapshot
// text and the frame strips stay in ARTIFACTS: they are the tool's own evidence.
const SHOTS = shotDir();
const START_DIR = process.cwd();
// A download is a project file. A server whose cwd is not a project (the projects root,
// the harness) has no folder to put one in; it must not invent one under the harness.
const IN_PROJECT = path.resolve(START_DIR).toLowerCase().startsWith(`${path.resolve(PROJECTS_ROOT).toLowerCase()}${path.sep}`);
const DOWNLOADS = IN_PROJECT ? path.join(START_DIR, '.project', 'downloads') : null;
try { process.chdir(DATA_DIR); } catch { /* the harness folder exists; nothing to do */ }

/**
 * Tell the page about a download. The browser owns the bytes; Synapse only draws the
 * progress. Progress is throttled to four a second — a fast download would otherwise
 * put hundreds of SSE frames on the page for one file — and every state change is sent.
 */
const reported = new Map();
function reportDownload(rec) {
  const now = Date.now();
  const final = !['starting', 'inProgress', 'saving'].includes(rec.state);
  const last = reported.get(rec.id) || 0;
  if (!final && now - last < 250) return;
  reported.set(rec.id, now);
  const rel = rec.path ? path.relative(START_DIR, rec.path).replace(/\\/g, '/') : '';
  fetch('http://127.0.0.1:8700/api/browser/download', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      dir: START_DIR,
      id: rec.id,
      name: rec.name,
      received: rec.received,
      total: rec.total,
      state: rec.state,
      path: rel,
      error: rec.error || '',
      reason: rec.reason || '',
      canceledBy: rec.canceledBy || '',
      startedAt: rec.startedAt,
      at: now,
    }),
  }).catch(() => { /* the app may be down; the file is still saved */ });
}

// The operator's Stop With Reason on a running download arrives as a small file
// written by the API (src/browser/stop-request.js). Keep the request this server
// has taken but not yet matched, so a download that is still starting is caught as
// soon as its record appears.
let pendingStop = null;
function stopRequestFor(callStartedAt) {
  if (!IN_PROJECT) return null;
  const fresh = takeDownloadStop(START_DIR);
  if (fresh) pendingStop = fresh;
  const req = pendingStop;
  if (!req) return null;
  if (Date.now() - req.at > 60_000) {
    pendingStop = null;
    return null;
  }
  // A request written before this call started belongs to an older call, if any.
  if (callStartedAt && req.at < callStartedAt - 1000) return null;
  return req;
}
async function stopRunningDownload(callStartedAt) {
  const req = stopRequestFor(callStartedAt);
  if (!req) return false;
  const active = browser.downloads().filter((d) => ['starting', 'inProgress', 'saving'].includes(String(d.state || '')));
  const target = req.downloadId
    ? active.find((d) => String(d.id) === req.downloadId)
    : active.sort((a, b) => (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0))[0];
  if (!target) return false;
  pendingStop = null;
  const out = await browser.cancelDownload(target.id, req.reason).catch((err) => ({ ok: false, error: err.message }));
  process.stderr.write(
    `download stop ${out?.ok ? 'canceled' : 'failed'} ${target.id || '?'}${out?.error ? `: ${out.error}` : ''}\n`,
  );
  return Boolean(out?.ok);
}

/**
 * The poll callback for a download wait: the operator's Stop first, then the silent-
 * transfer watchdog. A stalled transfer is ended and its partial file removed; the caller
 * decides whether to try again.
 */
function makeDownloadTick(callStartedAt, stallMs = DOWNLOAD_STALL_MS) {
  const watch = createDownloadWatch({ stallMs });
  let abortedId = '';
  return async (latest) => {
    await stopRunningDownload(callStartedAt);
    if (!latest || !isActiveDownload(latest) || abortedId === String(latest.id || '')) return;
    if (!watch.stalled(latest)) return;
    abortedId = String(latest.id || '');
    const why = `no new bytes arrived for ${Math.round(stallMs / 1000)} s`;
    process.stderr.write(
      `download stalled: ${latest.name || 'file'} at ${latest.received || 0} bytes; ending it before a retry\n`,
    );
    await browser.abortDownload(latest.id, why).catch((err) => {
      process.stderr.write(`download abort failed: ${err.message}\n`);
    });
  };
}

const browser = createBrowser({
  profile: cfg.profile,
  idleMs: cfg.idleMinutes * 60 * 1000,
  hiddenDesktop: cfg.hiddenDesktop,
  downloadDir: DOWNLOADS,
  onDownload: reportDownload,
  host: cfg.engine === 'webview2' ? cfg.host : null,
  log: { info: (m) => process.stderr.write(`${m}\n`) },
});
// The visible window a hand-off is using, if one is open. On stdin end both browsers are
// stopped; if this process is killed instead, visible-watch.ps1 does it by pid.
let handoffBrowser = null;



function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
const result = (id, payload) => send({ jsonrpc: '2.0', id, result: payload });
// The call in flight, for the one line that says how long it took and whether it worked. A
// tool that answers nothing is invisible in the logs; a tool that answers "click 41ms failed"
// is a bug with a shape.
let timing = null;
const toolText = (id, text, isError = false) => {
  if (timing) {
    process.stderr.write(`tool ${timing.name} ${Date.now() - timing.began}ms ${isError ? 'failed' : 'ok'}\n`);
    timing = null;
  }
  return result(id, { content: [{ type: 'text', text }], isError });
};

// ── helpers ──────────────────────────────────────────────────────
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

/**
 * A readable outline: what the page says, and what can be clicked.
 *
 * `maxChars` and `links` are the caller's, not this function's: the tool used to cut every
 * page at 6,000 characters however much was asked for, and said nothing when it did, so a
 * model reading a long thread believed it had the whole thing (13 Nov — two models benched
 * against one thread, both handed a cut).
 *
 * A cut now says so, with the size of what is missing and the two ways to get it.
 */
const outline = (page, { maxChars = 6000, links = 60 } = {}) => {
  const lines = [`# ${page.title || '(no title)'}`, page.url, ''];
  const total = Number(page.total) || String(page.text || '').length;
  const shown = String(page.text || '').slice(0, maxChars);
  lines.push(shown);
  if (total > shown.length) {
    lines.push(
      '',
      `[… truncated: ${shown.length.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} characters. ` +
        'Ask again with a larger maxChars (up to 30000), or scroll and read again for the rest.]',
    );
  }
  if (page.links?.length) {
    lines.push('', 'Links:');
    for (const link of page.links.slice(0, links)) lines.push(`- ${link.text} -> ${link.href} (${link.at.join(',')})`);
  }
  // Not everything clickable is a link. A button, a tab or a row that behaves like one is
  // listed with its coordinate, so a model clicks what it read instead of guessing from a
  // picture: the Nexus download row was invisible here, and the guess landed on a link.
  if (page.controls?.length) {
    lines.push('', 'Buttons and tabs (click by text, or by x,y as it is):');
    for (const c of page.controls) lines.push(`- ${c.text} (${c.at.join(',')})`);
  }
  return lines.join('\n');
};

/**
 * Refuse what the browser must not open, in words the model can act on.
 *
 * There is no host list any more: the operator's short answer was "the sites I am logged
 * into", so the fence is the master switch, and the Sites table is a record of the
 * sessions rather than a permission list. What is still refused is a scheme a browser
 * would not treat as a page, and a local file outside the projects folder — `file://` must
 * not become a way around the harness's own rules (14 Nov: a model's own mock is allowed,
 * the harness and the rest of the machine are not).
 */
function guard(url) {
  const text = String(url || '').trim();
  if (/^file:/i.test(text)) {
    const local = localPageAllowed(text, { root: PROJECTS_ROOT });
    if (!local.ok) throw new Error(local.reason);
    return { ok: true, host: '', local: true, path: local.path };
  }
  const verdict = checkUrl(text, ['*']);
  if (!verdict.ok) throw new Error(verdict.reason);
  return verdict;
}

/**
 * Did the operator close the window, rather than the ten-minute wait running out?
 *
 * The two endings need opposite sentences: one is "you have the page now", the other is
 * "nothing happened". The watcher reports `closed` for the first and `timeout` for the
 * second (src/browser/session-watch.js).
 */
function endedByOperator(why) {
  return String(why || '').toLowerCase() === 'closed';
}

/** The sentence a download leaves in the tool answer. */
function downloadAnswer(rec, attempts = 0) {
  if (!rec) return '';
  const rel = rec.path
    ? path.relative(START_DIR, rec.path).replace(/\\/g, '/')
    : path.relative(START_DIR, path.join(DOWNLOADS || START_DIR, rec.name)).replace(/\\/g, '/');
  if (rec.state === 'completed') {
    // The seconds are the browser's own clock, from the record's start to the moment it
    // finished: the card shows them, so it must not estimate (10 Dec).
    const spent = Number(rec.endedAt) && Number(rec.startedAt) ? (Number(rec.endedAt) - Number(rec.startedAt)) / 1000 : 0;
    const took = spent > 0 ? ` in ${spent.toFixed(1)}s` : '';
    return `Downloaded ${rec.name} (${formatBytes(rec.received || rec.total)}) to ${rel}${took}. ` +
      `In the chat, cite it as [${rec.name}](${rel}).`;
  }
  if (rec.state === 'canceled' && rec.canceledBy === 'operator') {
    return `The operator stopped the download of ${rec.name}. They said: "${rec.reason || 'no reason given'}". ` +
      'Do not try it again unless the operator asks.';
  }
  if (rec.state === 'canceled' || rec.state === 'interrupted') {
    const at = Number(rec.received) > 0
      ? ` at ${formatBytes(rec.received)}${Number(rec.total) > 0 ? ` of ${formatBytes(rec.total)}` : ''}`
      : '';
    const tries = attempts > 1 ? ` after ${attempts} attempts` : '';
    return `No complete file was saved${tries}: the download of ${rec.name} was ${rec.state}${at} ` +
      `(${rec.error || 'the browser stopped it'}). The partial file was removed.`;
  }
  const pct = rec.total > 0 ? ` (${Math.round((rec.received / rec.total) * 100)}%)` : '';
  return `The download of ${rec.name} is still running at ${formatBytes(rec.received || 0)}` +
    `${rec.total ? ` of ${formatBytes(rec.total)}` : ''}${pct}; it has NOT finished, and no complete file is saved yet. ` +
    `It is still being saved to ${rel}. Call download without a url to keep waiting, or Stop it.`;
}

/**
 * Say it plainly when the page is a sign-in wall.
 *
 * The wall is visible to the page itself (a password box, a sign-in form), so the model
 * does not have to infer it from the prose; and the answer names the tool that fixes it.
 * A model that scrapes around a login page burns a turn and returns junk.
 */
function wallNote(page) {
  if (!page?.wall) return '';
  const host = hostOf(page.url) || 'this site';
  // A bot check is not a sign-in, and the two have different answers: a person clears a
  // captcha once and the session keeps the clearance, while a saved sign-in that expired
  // needs the password again. Saying "sign in" to a Cloudflare challenge sends a model to
  // the wrong move (22 Nov: "Just a moment…" read as a page, then a 403 on the fetch).
  if (/bot check/i.test(page.wall)) {
    return `\n\nThis page is ${page.wall}, and it has to be cleared by a person. ` +
      'Call `handoff` with what="clear the check on ' + host + '", wait for the operator, then try again. ' +
      'Do not keep retrying: a challenge that is clicked at gets longer, not shorter.';
  }
  const known = (cfg.sites || []).some((site) => host === site.host || host.endsWith(`.${site.host}`));
  if (known) {
    return `\n\nThis page is asking you to sign in again (${page.wall}) — the saved session for ${host} has expired. ` +
      `Call \`handoff\` with what="sign in to ${host}", wait for the operator, then read again.`;
  }
  return `\n\nThis page needs a sign-in only the operator can give (${page.wall}), and ${host} is not in the Signed In table. ` +
    `Call \`handoff\` with what="sign in to ${host}", wait for them to finish, then read again. ` +
    'Do not scrape around it or guess at the content.';
}

/** A page that says it does not exist. The address is the problem; another guess is not the fix. */
function missingNote(page) {
  if (!page?.missing) return '';
  return '\n\nThis page says **Page not found (404)** — the address is wrong, not the site. ' +
    "Do not retry the same route or guess another one; use the site's own search or a link from a page that works.";
}

/** A file page that already has a download date. Free downloads may enforce it. */
function downloadedNote(page) {
  if (!page?.downloaded) return '';
  return `\n\nThe page marks this file as **already downloaded on ${page.downloaded}**. ` +
    'A free slow download may be refused; if the site says the download link could not be retrieved, report that rather than retrying.';
}

/** The site's own answer to a download request. It is not a missing click. */
function refusedNote(page) {
  if (!page?.refused) return '';
  return '\n\nThe site refused the download: “the download link could not be retrieved / try again later”. ' +
    'That is the site, not a missing click. Report it and stop; do not click the same control again or guess a private endpoint.';
}

/** Record that the profile opened a host it has a session for (best effort). */
function noteUsed(url) {
  const host = hostOf(url);
  if (!host || !(cfg.sites || []).some((site) => host === site.host || host.endsWith(`.${site.host}`))) return;
  fetch('http://127.0.0.1:8700/api/browser/used', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ host }),
  }).catch(() => { /* the app may not be listening; a date is not worth an error */ });
}

async function handle(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize':
      return result(id, {
        protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'synapse-browser', version: '1.0.0' },
        instructions: BROWSER_HELP,
      });
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return undefined;
    case 'ping':
      return result(id, {});
    case 'tools/list':
      return result(id, { tools: TOOLS });

    case 'tools/call': {
      const name = String(params?.name || '');
      const args = params?.arguments || {};
      // Every call is timed, and every call answers in words. Three clicks came back with no
      // text at all on 22 Nov, which leaves a model with nothing to act on; the log line is
      // how the next one is found instead of guessed at.
      timing = { name, began: Date.now() };
      try {
        if (cfg.engine === 'edge' && !findEdge()) {
          return toolText(id, 'There is no Edge on this machine, so the Edge test fallback cannot run.', true);
        }

        switch (name) {
          case 'open': {
            const verdict = guard(args.url);
            const url = await browser.goto(args.url, { settle: Number(args.settleMs ?? 900) });
            const page = await browser.read({});
            noteUsed(page.url);
            process.stderr.write(`open ${verdict.local ? verdict.path : verdict.host} -> ${url}\n`);
            return toolText(id, `Opened ${url}\n\n${outline(page, { maxChars: 6000, links: 60 })}${wallNote(page)}${missingNote(page)}${downloadedNote(page)}${refusedNote(page)}\n\nTo click a control, call snapshot and use the ref it gives you.`);
          }
          case 'read': {
            // `full` walks the page to its end and leaves the whole of it in the project,
            // because a long thread cannot fit in one answer and a model stitching six
            // pieces together is a model working from a guess (13 Nov).
            if (args.full === true) {
              const whole = await browser.captureFull({
                links: Math.min(120, Math.max(0, Number(args.links ?? 0))),
                mode: args.mode === 'text' ? 'text' : 'article',
              });
              const pages = path.join(ARTIFACTS, 'pages');
              fs.mkdirSync(pages, { recursive: true });
              const slug =
                String(whole.title || whole.url || 'page')
                  .replace(/[^a-z0-9]+/gi, '-')
                  .replace(/^-+|-+$/g, '')
                  .slice(0, 60) || 'page';
              const file = path.join(pages, `${slug}-${stamp()}.md`);
              const headings = (whole.text || '')
                .split('\n')
                .filter((line) => /^#{1,3} /.test(line))
                .slice(0, 40);
              fs.writeFileSync(
                file,
                [
                  `# ${whole.title || '(no title)'}`,
                  '',
                  `Source: ${whole.url}`,
                  `Captured: ${new Date().toISOString()} (${whole.chars} characters, ${whole.scrolled} scroll step(s))`,
                  '',
                  headings.length ? '## In this page' : '',
                  ...headings.map((h) => `- ${h.replace(/^#+ /, '')}`),
                  '',
                  '---',
                  '',
                  whole.text || '',
                ].join('\n'),
                'utf8',
              );
              noteUsed(whole.url);
              const rel = path.relative(START_DIR, file).replace(/\\/g, '/');
              const k = Math.round((whole.chars || 0) / 4000);
              return toolText(
                id,
                `The whole page is saved: ${file}\n` +
                  `${whole.chars} characters (about ${k}K tokens), ${headings.length} heading(s)` +
                  `${whole.capped ? ', cut at the capture ceiling' : ''}.\n` +
                  'Read it in pieces with the read tool (offset and limit), or grep it — ' +
                  'do not ask this page for the same text again.\n' +
                  `It is a file, not a picture: cite it as ${rel} if you need to name it.` +
                  `${wallNote(whole)}${missingNote(whole)}${downloadedNote(whole)}${refusedNote(whole)}`,
              );
            }
            const page = await browser.read({
              maxChars: Math.min(100000, Math.max(1000, Number(args.maxChars) || 6000)),
              links: Math.min(120, Math.max(0, Number(args.links ?? 60))),
              mode: args.mode === 'text' ? 'text' : 'article',
            });
            noteUsed(page.url);
            return toolText(id, `${outline(page, { maxChars: args.maxChars, links: args.links })}${wallNote(page)}${missingNote(page)}${downloadedNote(page)}${refusedNote(page)}`);
          }
          case 'snapshot': {
            // The action surface: named controls with refs, not a picture and a guess.
            let text = await browser.snapshot({
              interactive: args.interactive !== false,
              compact: args.compact === true,
              depth: Number(args.depth) || null,
              selector: args.selector || null,
            });
            let recovered = '';
            if (browserDownloadsPanel(text)) {
              // The browser's own downloads panel is not the page, and page input cannot
              // close it: its Downloads button opens the full hub and Escape does nothing.
              // A restart is the only way back to the page (22 Nov, the second mod).
              const saving = browser.downloads().some((d) => ['starting', 'inProgress', 'saving'].includes(d.state));
              if (saving) {
                return toolText(
                  id,
                  'The browser\'s downloads panel is covering the page while a file is still being saved. ' +
                    'Wait for it to finish, then snapshot again.',
                  true,
                );
              }
              let at = '';
              try { at = String((await browser.pageState()).url || ''); } catch { /* the page is gone */ }
              if (!/^https?:/i.test(at)) {
                return toolText(
                  id,
                  'The page snapshot is the browser\'s downloads panel, not the page. Close the browser and open the page again.',
                  true,
                );
              }
              await browser.stop();
              await browser.start();
              await browser.goto(at, { settle: 900 });
              text = await browser.snapshot({
                interactive: args.interactive !== false,
                compact: args.compact === true,
                depth: Number(args.depth) || null,
                selector: args.selector || null,
              });
              recovered = `\n\nThe browser's downloads panel was covering the page; the browser was restarted at ${at}. ` +
                'Any half-filled form was lost.';
              if (!String(text || '').trim()) {
                return toolText(
                  id,
                  `The downloads panel was closed and the browser reopened at ${at}, but the page has no controls to snapshot yet. ` +
                    'Wait, then snapshot again.',
                  true,
                );
              }
            }
            if (!String(text || '').trim()) {
              return toolText(
                id,
                'The page has no controls to snapshot. It may still be loading, or it is all text — ' +
                  'call read for the text, or snapshot again after a wait.',
                true,
              );
            }
            const listed = String(text).split('\n').filter((line) => /^\s*-\s/.test(line)).length;
            const narrowed = Boolean(args.selector) || args.compact === true || Number(args.depth) > 0;
            const scope = narrowed
              ? `\n\nThis snapshot was narrowed${args.selector ? ` to \`${args.selector}\`` : ''}. ` +
                'If a dialog or menu is open and its controls are not here, call snapshot with **no selector, compact or depth**: ' +
                'a depth limit can cut a dialog that is deeper, and a selector can return only the page behind it.' +
                (args.selector && listed < 3 ? ` The selector matched only ${listed} control(s).` : '')
              : '';
            return toolText(
              id,
              `Controls with refs (a ref is good until the page changes):\n\n${text}${scope}${recovered}\n\n` +
                'Click one with click { "ref": "e12" }; after a navigation or a page change, snapshot again.',
            );
          }
          case 'click': {
            const callStartedAt = Date.now();
            const onTick = makeDownloadTick(callStartedAt);
            const at = Number.isFinite(args.x) && Number.isFinite(args.y) ? [Number(args.x), Number(args.y)] : null;
            const res = await browser.click({
              ref: args.ref || null,
              selector: args.selector || null,
              text: args.text || null,
              at,
              onTick,
            });
            // The click answers where it landed; a string is the address alone, which is
            // what every earlier caller expected.
            const url = typeof res === 'string' ? res : res?.url || '';
            const snap = typeof res === 'object' && res?.snapped ? res.snapped : null;
            const landed = typeof res === 'object' && Array.isArray(res?.at) ? res.at : null;
            // A click can navigate anywhere; the landing page is judged like a new open.
            // But a click that reloads the document can come back with no address at all —
            // the evaluate ran while the page was being replaced — and judging "no address"
            // as a refused page turned a working click into an error on a local mock
            // (14 Nov: "click failed: that is not an http(s) address").
            if (url) guard(url);
            const download = typeof res === 'object' ? res?.download : null;
            const what = args.ref
              ? 'that control'
              : args.selector || args.text || `${args.x},${args.y}`;
            return toolText(
              id,
              `Clicked ${what}${clickSummary(res)}${url ? ` -> ${url}` : ''}` +
                `${download ? `\n${downloadAnswer(download)}` : ''}`,
              Boolean(download && download.state !== 'completed'),
            );
          }
          case 'download': {
            // A direct file URL, a page whose own download control starts the file, or the
            // download a click just started. The URL route follows the page's one clear
            // download control, retries a dropped transfer, and removes partial files.
            const callStartedAt = Date.now();
            const onTick = makeDownloadTick(callStartedAt);
            const url = String(args.url || '').trim();
            const timeoutMs = Math.min(600_000, Math.max(1000, Number(args.timeoutMs) || 120_000));
            if (url) {
              guard(url);
              const result = await downloadWithRetries({
                browser,
                url,
                timeoutMs,
                onTick,
                onLog: (line) => process.stderr.write(`${line}\n`),
              });
              if (result.outcome === 'completed') return toolText(id, downloadAnswer(result.rec));
              if (result.outcome === 'canceled' || result.outcome === 'timeout') {
                return toolText(id, downloadAnswer(result.rec), true);
              }
              if (result.outcome === 'failed') {
                return toolText(id, downloadAnswer(result.rec, result.attempts), true);
              }
              if (result.outcome === 'wall') {
                return toolText(id, `No download was saved.${wallNote(result.page)}`, true);
              }
              if (result.outcome === 'refused') {
                return toolText(id, `No download was saved.${refusedNote(result.page)}`, true);
              }
              if (result.outcome === 'missing') {
                return toolText(id, `No download was saved.${missingNote(result.page)}`, true);
              }
              if (result.outcome === 'ambiguous') {
                const choices = result.ambiguous.choices.map((c) => c.label);
                const labels = [...new Set(choices)].join(', ');
                return toolText(
                  id,
                  `No download was saved: the page has ${result.ambiguous.choices.length} possible download controls (${labels}). ` +
                    'I did not guess which file. Take a snapshot and click the right one with click { ref }, then call download ' +
                    'without a url to wait, or pass the direct file address.',
                  true,
                );
              }
              return toolText(
                id,
                'No download was saved: nothing started after following the page’s own download control. ' +
                  'If the page shows an error or a wall, report it. Otherwise take a snapshot, click the page’s own download ' +
                  'control, then call download without a url to wait; or pass the direct file address.',
                true,
              );
            }
            let rec = null;
            // True when the record came from "what just landed" rather than from a wait:
            // the answer says so, because a file from ninety seconds ago is not the one
            // this call was watching.
            let landedRatherThanWaiting = false;
            {
              const active = browser.downloads().find((d) => isActiveDownload(d));
              if (active) {
                rec = await browser.waitForDownload({ since: active.startedAt, graceMs: 1000, timeoutMs, onTick });
              } else {
                // Nothing in flight does not mean nothing happened: a small file lands
                // between the click and this call, and the old answer was "No download
                // started" with the file already in .project/downloads (30 Nov).
                rec = recentDownload(browser.downloads(), { withinMs: RECENT_DOWNLOAD_MS });
                landedRatherThanWaiting = Boolean(rec);
              }
            }
            if (!rec) {
              // The browser's record can be empty — it was restarted, or the host did not
              // write a line. The folder is the evidence that a file arrived, so look there
              // before calling it a failure.
              const landed = newestFileIn(DOWNLOADS, { sinceMs: Date.now() - RECENT_DOWNLOAD_MS });
              if (landed) {
                rec = {
                  name: landed.name,
                  path: landed.path,
                  state: 'completed',
                  received: landed.size,
                  total: landed.size,
                };
                landedRatherThanWaiting = true;
              }
            }
            if (!rec) {
              // The click may have been answered by a wall, by the site's own refusal, or
              // by a download-options dialog. Say which; a repeated click is not the fix.
              const page = await browser.read({ maxChars: 1600, links: 0 }).catch(() => null);
              const wall = page?.wall || '';
              return toolText(
                id,
                wall
                  ? `No download started: the page is now ${wall}. A person has to clear it — use handoff, ` +
                      'or ask the operator to take the download from here.'
                  : page?.refused
                    ? 'No download started: the site says the download link could not be retrieved / try again later. ' +
                      'That is the site refusing, not a missing click — report it and stop. Do not click the same control again ' +
                      'or guess a private endpoint.'
                    : 'No download started. Nothing is in flight, and nothing new appeared in .project/downloads in the last ' +
                      'two minutes. If the click opened a download-options dialog (Slow/Fast), take a plain snapshot ' +
                      'and click the download control in it; if it is a direct address, call download with that url. ' +
                      'If the page shows its own error, report it and stop.',
                true,
              );
            }
            const answer = downloadAnswer(rec);
            // Said plainly: this is a file that arrived while the call was not watching,
            // not one the call waited for. The model should not report it as "started".
            const prefix = landedRatherThanWaiting && rec.state === 'completed'
              ? 'Nothing was in flight, but a file landed in the last two minutes: '
              : '';
            return toolText(id, `${prefix}${answer}`, rec.state !== 'completed');
          }
          case 'save': {
            const url = String(args.url || '').trim();
            if (!url) return toolText(id, 'save needs a url.', true);
            guard(url);
            const dir = browser.saveDir && browser.saveDir();
            if (!dir) {
              return toolText(id, 'This browser session is not inside a project, so there is nowhere to put a file.', true);
            }
            const timeoutMs = Math.min(300_000, Math.max(1000, Number(args.timeoutMs) || 120_000));
            const method = String(args.method || 'GET').toUpperCase();
            const form = args.form && typeof args.form === 'object' ? args.form : null;
            const xhr = args.xhr === true;
            const asJson = args.json === true;
            const rec = await browser.saveFrom(url, { method, form, xhr, json: asJson, timeoutMs });
            if (asJson) {
              const answer = requestAnswer(rec);
              // A request refused while the page is a challenge is the challenge, not the
              // address: say so, and say what clears it (22 Nov, 403 "Just a moment…").
              if (answer.isError) {
                const page = await browser.read({ maxChars: 600, links: 0 }).catch(() => null);
                if (page?.wall) {
                  return toolText(id, `${answer.text}${wallNote(page)}`, true);
                }
              }
              return toolText(id, answer.text, answer.isError);
            }
            const answer = savedAnswer(rec);
            if (answer?.isError) return toolText(id, answer.text, true);
            fs.mkdirSync(dir, { recursive: true });
            const name = safeDownloadName(
              rec.name || decodeURIComponent((String(url).split('?')[0].split('/').pop() || '').slice(0, 120)) || 'download',
            );
            const file = uniqueDownloadPath(dir, name);
            fs.writeFileSync(file, Buffer.from(String(rec.b64 || ''), 'base64'));
            const bytes = fs.statSync(file).size;
            const rel = path.relative(START_DIR, file).replace(/\\/g, '/');
            noteUsed(url);
            process.stderr.write(`save ${method} ${url} -> ${rel} (${bytes} bytes, via ${rec.via || 'page'})\n`);
            const done = savedAnswer({ ...rec, size: bytes, name: path.basename(file) || name }, { dir, rel });
            return toolText(id, done.text, done.isError);
          }
          case 'dom': {
            const rows = await browser.domQuery({
              selector: String(args.selector || ''),
              limit: Math.min(40, Math.max(1, Number(args.limit) || 12)),
            });
            if (!rows.length) {
              return toolText(
                id,
                `Nothing matches ${args.selector} on this page. A selector is CSS: "a[href*=download]", ".mod-file-download", "[data-file-id]". ` +
                  'If the page is a widget, its content is in a frame — read lists the frames.',
                true,
              );
            }
            return toolText(id, domAnswer(String(args.selector || ''), rows));
          }
          case 'type':
            await browser.type({
              text: args.text,
              ref: args.ref || null,
              selector: args.selector || null,
              submit: args.submit === true,
            });
            return toolText(
              id,
              `${args.ref ? `Filled ${args.ref} with` : 'Typed'} ${String(args.text).length} characters` +
                `${args.submit ? ' and pressed Enter' : ''}.`,
            );
          case 'press':
            await browser.press(args.key);
            return toolText(id, `Pressed ${args.key}.`);
          case 'wait': {
            const waited = await browser.wait({
              text: args.text || null,
              selector: args.selector || null,
              ms: args.ms ?? null,
              timeoutMs: Math.min(120000, Math.max(1000, Number(args.timeoutMs) || 20000)),
            });
            const secs = `${Math.round((Number(waited.elapsedMs) || 0) / 100) / 10}s`;
            if (waited.ok) return toolText(id, `It happened after ${secs}.`);
            // The answer to a timeout is the useful part: missing from the page, or in
            // it and hidden — a collapsed comment, a closed menu, a tooltip (14 Nov).
            const what = args.selector ? `the selector ${args.selector}` : `the text "${args.text}"`;
            if (waited.hidden) {
              return toolText(
                id,
                `Not shown: after ${secs} ${what} is not displayed, but it is in the page's HTML — a collapsed comment, ` +
                  `a closed menu or a tooltip. Open that, then wait again; or read the page to see what is rendered.`,
                true,
              );
            }
            return toolText(
              id,
              `Not there: after ${secs} ${what} is in neither the page's text nor its HTML ` +
                `(${waited.textLength} characters of text). Check the spelling, or read the page to see what it says.`,
              true,
            );
          }
          case 'scroll': {
            const y = await browser.scroll({ dy: Number(args.dy ?? 600) });
            return toolText(id, `Scrolled to ${y}.`);
          }
          case 'screenshot': {
            fs.mkdirSync(SHOTS, { recursive: true });
            const file = path.join(SHOTS, `browser-${stamp()}.png`);
            const png = await browser.screenshot({ full: args.full === true, file });
            const rel = path.relative(START_DIR, file).replace(/\\/g, '/');
            // The size, and what a pixel of it is worth, because a model reading a picture
            // guesses coordinates from it: the viewport is one CSS pixel per image pixel
            // (measured 16 Nov), and a whole-page image is the document, so its y is a
            // page coordinate rather than a viewport one.
            const w = png.readUInt32BE(16);
            const h = png.readUInt32BE(20);
            const mapping = args.full
              ? ' The image is the whole document: a y taken from it is a page coordinate, so click with the page at the top, or use the `at` values read gives you.'
              : ' One image pixel is one CSS pixel of the viewport, so an x/y read off it can be clicked as it is.';
            return toolText(
              id,
              `Screenshot: ${file} (${Math.round(png.length / 1024)} KB, ${w}x${h} px, ${args.full ? 'whole page' : 'viewport'}).` +
                `${mapping} In the chat, cite it exactly as ![](${rel}) — it is already inside the project, so there is nothing to copy.`,
            );
          }
          case 'watch': {
            const dir = path.join(ARTIFACTS, `watch-${stamp()}`);
            const frames = await browser.watch({ ms: Math.min(5000, Math.max(200, Number(args.ms) || 1200)), dir });
            const span = frames.length > 1
              ? ` over ${Math.round(((frames.at(-1).at || 0) - (frames[0].at || 0)) * 1000)} ms`
              : '';
            return toolText(id, `${frames.length} frame(s)${span} in ${dir}: ${frames.slice(0, 6).map((f) => path.basename(f.file)).join(', ')}${frames.length > 6 ? ', …' : ''}. Read them in order to see the movement.`);
          }
          case 'tabs': {
            const list = await browser.tabs();
            return toolText(id, list.map((t) => `- ${t.title} — ${t.url}`).join('\n') || 'No pages open.');
          }
          case 'handoff': {
            // A sign-in is a permission, not a window that appears. The card is raised by
            // the app; this server owns the browser lifecycle because it is the only side
            // holding the hidden browser. Allow -> park hidden, open a visible window on
            // the operator's desktop, wait for them to close it, restart hidden, continue.
            const target = String(args.url || (await browser.tabs())[0]?.url || '');
            if (!target) return toolText(id, 'There is no page to hand off — open one first.', true);
            if (args.url) guard(args.url);
            let answer = null;
            try {
              const res = await fetch('http://127.0.0.1:8700/api/browser/ask', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  url: target,
                  host: args.host || '',
                  what: args.what || '',
                  // The chat that asked. This server starts in the project's folder,
                  // and a card that cannot name its chat is drawn in whichever one is
                  // open — which is how a sign-in for one project appeared in another
                  // (20 Nov). Empty when the server was started outside a project.
                  directory: IN_PROJECT ? START_DIR : '',
                  // The card only: the window lifecycle is below, because the hidden
                  // browser has to stop before the visible one can use the profile.
                  cardOnly: true,
                }),
              });
              answer = await res.json();
            } catch (err) {
              return toolText(id, `Could not ask the operator: ${err.message}`, true);
            }
            if (!answer?.allowed) {
              return toolText(
                id,
                `The operator did not allow a sign-in window. ${answer?.message || ''} Treat the page as unavailable and carry on without it.`.trim(),
                true,
              );
            }

            // One browser per profile: the hidden one is parked cleanly (so its cookies
            // flush) and comes back in the finally, whatever the operator does.
            const t0 = Date.now();
            const step = (m) => process.stderr.write(`handoff +${Date.now() - t0}ms ${m}\n`);
            let signedUrl = '';
            let ending = '';
            let visible = null;
            try {
              await browser.stop();
              step('hidden stopped');
              visible = createBrowser({
                profile: cfg.profile,
                hiddenDesktop: false,
                actionLayer: false,
                downloadDir: DOWNLOADS,
                onDownload: reportDownload,
                host: cfg.engine === 'webview2' ? { ...cfg.host, visible: true } : null,
                log: { info: (m) => process.stderr.write(`${m}\n`) },
              });
              handoffBrowser = visible;
              const shown = await askToSignIn({
                url: target,
                profile: cfg.profile,
                browser: visible,
                // The operator closes the window when the step is done: a bot check has no
                // password box, so an auto-hide would take the window away mid-challenge.
                autoHide: false,
                // A close is news the model is waiting for: the default two-second poll is
                // up to two seconds of a model sitting in a call that is already over.
                watchIntervalMs: 750,
                restore: true,
                focus: true,
                sound: CHIME,
                log: { info: (m) => process.stderr.write(`${m}\n`) },
                onSignedIn: (u) => { signedUrl = String(u || ''); },
                onGone: (why) => { ending = String(why || 'closed'); step(`window ended (${ending})`); },
              });
              step('window shown');
              if (!shown.ok) throw new Error(shown.error || 'the sign-in window did not come up');
              // The watcher has its own ten-minute deadline; this only guards a watcher
              // that never fired at all. It watches the same clock the watcher does — a
              // close is reported the moment the watcher sees it, not up to a poll later.
              const began = Date.now();
              while (!ending && Date.now() - began < 10 * 60 * 1000) await new Promise((r) => setTimeout(r, 250));
              if (!ending) ending = 'timeout';
            } catch (err) {
              return toolText(id, `The sign-in window failed: ${err.message}. Treat the site as unavailable.`, true);
            } finally {
              try { await visible?.stop?.(); } catch { /* already gone */ }
              step('visible stopped');
              if (handoffBrowser === visible) handoffBrowser = null;
              // Whatever happened, the model's browser comes back on the page it was on.
              try {
                await browser.start();
                step('hidden back');
                await browser.goto(target, { settle: 900 });
              } catch (err) {
                process.stderr.write(`handoff: the hidden browser did not come back: ${err.message}\n`);
              }
            }

            // The operator has closed the window: say so at once, and give the model the
            // next move. Waiting for proof before answering left it sitting in a tool call
            // with nothing to do — the window was gone and the model was not told (30 Nov).
            // A check can take a few seconds to clear, so this reads the page once, quickly,
            // and reports what it found rather than deciding the outcome.
            const after = await browser.read({ maxChars: 800, links: 0 }).catch(() => null);
            if (endedByOperator(ending) && !signedUrl) {
              const next = after?.wall
                ? `The page still looks like ${after.wall}, so read it again in a moment; if it is still walled, ask for another hand-off.`
                : 'Read the page now — if a check has cleared, it is yours to use again; if it is still walled, ask for another hand-off.';
              return toolText(
                id,
                `The operator closed the hand-off window (${ending}). ${next} ` +
                  'Do not treat the site as unavailable until you have looked.',
              );
            }
            if (!signedUrl) {
              return toolText(
                id,
                `The hand-off wait ended on its own (${ending}) after ten minutes, with no session in the profile. ` +
                  'Ask the operator again if the page still matters, or carry on without it.',
                true,
              );
            }
            if (after?.wall) {
              return toolText(
                id,
                `The operator signed in, but the page is still ${after.wall}. A person has to clear it: ` +
                  'use handoff again, or carry on without the site.',
                true,
              );
            }
            try {
              await fetch('http://127.0.0.1:8700/api/browser/signed-in', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ url: signedUrl }),
              });
            } catch { /* the app may be down; the session is still in the profile */ }
            return toolText(
              id,
              `The operator finished at ${signedUrl}. The window is closed and the hidden browser is back on ${target}; ` +
                'read the page to see the signed-in one.',
            );
          }
          case 'close':
            await browser.stop();
            return toolText(id, 'Browser closed. The profile and its session stay for next time.');
          default:
            return toolText(id, `Unknown tool: ${name}`, true);
        }
      } catch (err) {
        // An error with no message used to answer with an empty string — a model has nothing
        // to act on, and the log had a blank line where the reason should be (22 Nov).
        const why = String(err?.message || err?.description || err || '').trim()
          || 'the browser did not say why — read the page and try again';
        process.stderr.write(`${name} failed: ${why}\n`);
        return toolText(id, `${name} failed: ${why}`, true);
      }
    }

    case 'resources/list':
      return result(id, { resources: [] });
    case 'resources/templates/list':
      return result(id, { resourceTemplates: [] });
    case 'prompts/list':
      return result(id, { prompts: [] });

    default:
      if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
      return undefined;
  }
}

// One browser, one action at a time.
//
// Two tool calls can arrive in the same model batch. The browser is a single page and a
// single download map, so running both at once let the second navigation replace the
// first: two downloads in one batch both returned the second file and the first vanished
// (29 Dec). Every tools/call now waits for the one before it. Protocol requests that do
// not touch the browser (ping, tools/list) are not queued. Each call's timeout starts when
// its own work starts, not while it is waiting in this line.
let toolQueue = Promise.resolve();
function queueToolCall(run) {
  const next = toolQueue.then(run, run);
  toolQueue = next.then(() => undefined, () => undefined);
  return next;
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; /* not JSON */ }
    const run = () => Promise.resolve(handle(msg));
    const task = msg?.method === 'tools/call' ? queueToolCall(run) : run();
    task.catch((err) => {
      if (msg?.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message } });
    });
  }
});
process.stdin.on('end', () => {
  Promise.allSettled([browser.stop(), handoffBrowser?.stop?.()]).finally(() => process.exit(0));
});
process.stderr.write(`synapse-browser MCP ready (profile=${cfg.profile})\n`);
