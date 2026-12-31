// Reading the operator's desktop: what is open, and what one window looks like.
//
// The rules this server exists for, in the order they matter:
//
//   1. **Nothing shows.** A window is photographed where it stands (`PrintWindow`), or a
//      program is started on a Windows desktop of its own, photographed there and closed.
//      Moving a window "out of the way" is not a mechanism — a launched app is visible the
//      moment it creates its window, and moving it then is a flash the operator sees
//      (measured 30 Nov, twice).
//   2. **A black rectangle is a refusal, not a picture.** `PW_RENDERFULLCONTENT` is tried,
//      then the plain `WM_PRINT`; if both come back blank or black the answer says so.
//      Some apps — Chromium, WinUI, exclusive fullscreen — cannot be captured this way,
//      and there is no silent route around them.
//   3. **Say how it was taken.** The answer carries the rung (`printwindow` or
//      `hidden-desktop`), so a reader knows whether it is a live window or a fresh start.
//
// stdout carries JSON-RPC and nothing else. All logging goes to stderr.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { SCRIPT as SCREEN_SCRIPT, INPUT_SCRIPT } from '../desktop/paths.js';
import { DATA_DIR, CONFIG_FILE } from '../paths.js';
import { formatWindows, minimizedNote, pickWindow, matchWindows, replacementWindow } from '../desktop/windows-list.js';
import { windowFor } from '../desktop/window-target.js';
import { shotDir } from '../browser/artifacts.js';
import { TOOLS } from './screen-tools.js';

const PROTOCOL_VERSION = '2024-11-05';
const START_DIR = process.cwd();
const SHOTS = shotDir();
// The engine starts this server with the project as its working directory. A process
// whose cwd is inside a folder keeps that folder undeletable on Windows, so step out
// after taking the paths the tool needs; it holds nothing of the project after this.
try { process.chdir(DATA_DIR); } catch { /* the harness folder exists; nothing to do */ }

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, payload) {
  send({ jsonrpc: '2.0', id, result: payload });
}

function toolText(id, text, isError = false) {
  result(id, { content: [{ type: 'text', text }], isError });
}

/** Run the Windows helper and read its one JSON line. */
function runHelper(args, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    const child = spawn('powershell', [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-File', SCREEN_SCRIPT,
      ...args,
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => {
      clearTimeout(timer);
      const line = String(out).trim().split(/\r?\n/).filter(Boolean).pop() || '';
      let parsed = null;
      try { parsed = JSON.parse(line); } catch { parsed = null; /* not JSON: a failure we cannot read */ }
      resolve({ code, json: parsed, stderr: String(err).trim() });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, json: null, stderr: error.message });
    });
  });
}

/** The mouse and keyboard helper: one action, one JSON line (src/desktop/input.ps1). */
function runInput(args, { timeoutMs = 20_000 } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    const child = spawn('powershell', [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-File', INPUT_SCRIPT,
      ...args,
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => {
      clearTimeout(timer);
      const line = String(out).trim().split(/\r?\n/).filter(Boolean).pop() || '';
      let parsed = null;
      try { parsed = JSON.parse(line); } catch {
        // Not JSON: the helper's own failure, which its stderr explains instead.
        parsed = null;
      }
      resolve({ code, json: parsed, stderr: String(err).trim() });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, json: null, stderr: error.message });
    });
  });
}

/**
 * The Synapse server this engine belongs to, read from the config the harness and the
 * engine already share. The lease lives there (src/desk.js): the tools ask it, it asks
 * the operator, and the operator can take the screen back at any moment.
 */
function harnessBase() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    const port = Number(cfg?.server?.port) || 8700;
    return `http://127.0.0.1:${port}`;
  } catch {
    // No config to read: the default port, and a call that fails loudly if nothing is there.
    return 'http://127.0.0.1:8700';
  }
}

/** How long the screen tool waits for the harness to answer its request.
 *
 * Auto-Permissions can hold a request for the configured wait (up to an hour),
 * then the resource queue may hold the grant for up to another minute. The
 * harness answers far sooner when a person rejects it or the ask expires. */
function screenAskTimeout() {
  let wait = 0;
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    wait = Math.max(0, Math.min(3600, Number(cfg?.automation?.permissionsSec) || 0)) * 1000;
  } catch { /* defaults */ }
  return Math.max(2 * 60_000, wait + 2 * 60_000);
}

/** One call to the harness. A null answer is "it did not answer", never a yes. */
async function harnessJson(pathname, { method = 'GET', body = null, timeoutMs = 5000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(500, timeoutMs));
  timer.unref?.();
  try {
    const res = await fetch(`${harnessBase()}/api/${pathname}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    return await res.json();
  } catch {
    // The harness is down or busy: a null answer, never a yes.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The lease this process is working under.
 *
 * The harness holds the truth (who, until when, and whether it was taken back); this is
 * only what the tools need to act — the window the operator granted, and where the
 * harness last left the pointer, so a hand on the mouse is noticed before a click.
 */
const held = { hwnd: 0, title: '', process: '', lastX: 0, lastY: 0 };

/** Is the screen still ours, according to the harness? Null when it did not answer. */
async function leaseNow() {
  return harnessJson('screen/lease', { timeoutMs: 2500 });
}

const secondsLeft = (until) => Math.max(0, Math.round((Number(until) - Date.now()) / 1000));

async function takeControl(args = {}) {
  const window = await windowFor(args, { listWindows });
  if (!window.ok) return window;
  const seconds = Math.min(120, Math.max(5, Math.round(Number(args.seconds) || 20)));
  const reason = String(args.reason || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!reason) return { ok: false, text: 'Say in one line what you will do — the operator reads it on the card.' };
  const answer = await harnessJson('screen/ask', {
    method: 'POST',
    body: { seconds, reason, window: window.title, app: window.process || '', dir: START_DIR },
    // The harness may wait for the operator, or outlast an Auto-Permissions wait and
    // the resource queue behind another screen holder: outlast all of them.
    timeoutMs: screenAskTimeout(),
  });
  if (!answer) return { ok: false, text: 'Synapse did not answer, so the screen was not asked for. Try again in a moment.' };
  if (!answer.ok) return { ok: false, text: `The screen was not given: ${answer.reason || 'the operator did not answer'}.` };
  // The operator granted the window: bring it forward once, inside the lease, and leave
  // the pointer where it was. A click that lands in the model's own chat is the thing
  // window-relative coordinates exist to prevent.
  const focus = await runInput(['-Action', 'focus', '-Hwnd', String(window.hwnd)]);
  if (!focus.json?.ok) {
    if (!answer.already) {
      await harnessJson('desk/release', { method: 'POST', body: { why: 'the window could not be brought forward' } });
    }
    return {
      ok: false,
      text: answer.already
        ? `“${window.title}” could not be brought forward: ${focus.json?.error || focus.stderr || 'no answer'}. The lease already held is unchanged.`
        : `The screen was given, but “${window.title}” could not be brought forward: ${focus.json?.error || focus.stderr || 'no answer'}. Nothing was clicked.`,
    };
  }
  held.hwnd = window.hwnd;
  held.title = window.title;
  held.process = window.process || '';
  held.lastX = 0;
  held.lastY = 0;
  const left = Number(answer.until) ? Math.max(1, Math.round((Number(answer.until) - Date.now()) / 1000)) : seconds;
  if (answer.already) {
    return {
      ok: true,
      text:
        `The screen is already yours for about ${left} s; the active lease is now on “${window.title}”. ` +
        'Coordinates are from that window’s top-left corner. The lease ends at the same time as before; ' +
        'call release when you are done.',
    };
  }
  return {
    ok: true,
    text:
      `Screen is yours for about ${left} s, in “${window.title}”. Coordinates are from that window’s ` +
      'top-left corner. Work quickly, in as few calls as the job allows, and call release when you are done; ' +
      'the lease ends by itself when the time is up.',
  };
}

/**
 * A modal dialog closed and its app opened a fresh one with a new handle. The operator
 * already granted this app's windows under the running lease; find the replacement only
 * when it is unambiguous (same process, same title, one visible window).
 */
async function retargetClosedWindow(lease) {
  if (!held.process || !held.title) return null;
  const listed = await listWindows('');
  if (!listed.ok) {
    return {
      ok: false,
      text:
        `The window the lease was on closed, and the window list could not be read now. ` +
        'Call windows and take_control with the new window; the active lease is reused.',
    };
  }
  const title = String(held.title).trim();
  const found = replacementWindow(listed.all || [], { hwnd: held.hwnd, title, process: held.process });
  if (found.ok) {
    const row = found.matches[0];
    const focus = await runInput(['-Action', 'focus', '-Hwnd', String(row.hwnd)]);
    if (!focus.json?.ok) {
      return {
        ok: false,
        text:
          `The window “${title}” was replaced, but the new one could not be brought forward: ` +
          `${focus.json?.error || focus.stderr || 'no answer'}.`,
      };
    }
    held.hwnd = Number(row.hwnd);
    held.title = String(row.title || held.title);
    held.process = String(row.process || held.process);
    return { ok: true, hwnd: held.hwnd };
  }
  const left = secondsLeft(lease?.until);
  if (found.count > 1) {
    return {
      ok: false,
      text:
        `The window the lease was on closed. ${found.count} ${held.process} windows titled “${title}” are open now; ` +
        'call take_control with the hwnd you want — the active lease moves there without a new card.',
    };
  }
  return {
    ok: false,
    text:
      `The window the lease was on closed. The lease is still yours for about ${left} s in ${held.process}. ` +
      'Call windows and take_control with the new window — the active lease moves there without a new card.',
  };
}

/** One input action, inside the lease. `args` are the helper's own. */
async function act(action, args, say) {
  const now = await leaseNow();
  if (!now?.held) {
    held.hwnd = 0;
    held.process = '';
    return { ok: false, text: 'The screen is not yours: call take_control first. An input call without the lease clicks nothing.' };
  }
  if (!held.hwnd) {
    return { ok: false, text: 'No window is held in this process: call take_control again for the window you want.' };
  }
  const run = () => runInput([
      '-Action', action,
      '-Hwnd', String(held.hwnd),
      ...(held.lastX || held.lastY ? ['-LastX', String(held.lastX), '-LastY', String(held.lastY)] : []),
      ...args,
    ]);
  let out = await run();
  if (!out.json?.ok && /window is gone/i.test(String(out.json?.error || out.stderr || ''))) {
    const moved = await retargetClosedWindow(now);
    if (!moved?.ok) {
      return {
        ok: false,
        text:
          moved?.text ||
          'Nothing was done: the leased window closed. Call windows and take_control with the new window — ' +
            'the active lease moves there without a new card.',
      };
    }
    out = await run();
  }
  if (!out.json?.ok) {
    const why = String(out.json?.error || out.stderr || 'the helper did not answer');
    if (/operator moved the mouse/i.test(why)) {
      // A hand on the mouse is the operator taking the screen back. Say it, end the
      // lease, and let them decide whether to give it again — do not click into it.
      await harnessJson('desk/release', { method: 'POST', body: { why: 'the operator moved the mouse' } });
      held.hwnd = 0;
      held.process = '';
      return { ok: false, text: `The operator moved the mouse, so the screen was released and nothing was clicked. Ask again with take_control when they are ready.` };
    }
    return { ok: false, text: `Nothing was done: ${why}` };
  }
  if (Number.isFinite(Number(out.json.x))) held.lastX = Number(out.json.x);
  if (Number.isFinite(Number(out.json.y))) held.lastY = Number(out.json.y);
  const left = Number(now.until) ? Math.max(0, Math.round((Number(now.until) - Date.now()) / 1000)) : 0;
  return { ok: true, text: say(out.json) + (left > 0 ? ` The lease has about ${left} s left.` : '') };
}

async function releaseScreen() {
  const out = await harnessJson('desk/release', { method: 'POST', body: { why: 'the model is done with the screen' } });
  held.hwnd = 0;
  held.process = '';
  held.lastX = 0;
  held.lastY = 0;
  return { ok: true, text: out?.released ? 'Screen released. The operator has their mouse and keyboard back.' : 'The screen was already free.' };
}

/** One window per line, in the words the operator uses. */
function listText(rows, match = '') {
  return formatWindows(rows, { match });
}

/** The classes Windows uses to draw a packaged app's content. */
const PACKAGED = /^(?:Windows\.UI\.Core\.CoreWindow|ApplicationFrameWindow)$/i;

/** The stamp a shot is named by: no colons, and sortable. */
function stamp(at = new Date()) {
  return at.toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function shotPath() {
  try { fs.mkdirSync(SHOTS, { recursive: true }); } catch { /* the helper will report the write failure */ }
  return path.join(SHOTS, `window-${stamp()}.png`);
}

/** The line a capture leaves: what, which way, and where the picture is. */
function captureAnswer(json, { title = '', process = '' } = {}) {
  const rel = path.relative(START_DIR, json.path || '').replace(/\\/g, '/');
  const how = json.rung === 'hidden-desktop'
    ? 'started on a hidden desktop, photographed, and closed — it never appeared on the operator’s screen'
    : 'photographed where it stood: it was not moved, raised or focused';
  const who = [title, process ? `(${process})` : ''].filter(Boolean).join(' ');
  return (
    `Captured ${json.w}×${json.h} of ${who || 'the window'} — ${how}.\n` +
    `Picture: ${rel}${rel ? `  (markdown: ![${who || 'window'}](${rel}))` : ''}\n` +
    `Evidence: ${json.colours} colours, ${Math.round(Number(json.dark || 0) * 100)}% near-black.`
  );
}

async function listWindows(match = '') {
  const { json, stderr, code } = await runHelper(['-Action', 'list']);
  if (!json?.ok) {
    return {
      ok: false,
      text:
        `Could not list the windows: ${json?.error || stderr || `exit ${code}`}.\n` +
        'Try once more; if it fails again the desktop helper cannot run here — say so and carry on ' +
        'without looking at the screen.',
    };
  }
  const rows = Array.isArray(json.windows) ? json.windows : [];
  const needle = String(match || '').trim();
  const windows = matchWindows(rows, needle);
  return { ok: true, windows, all: rows, text: listText(rows, needle) };
}

async function captureOne(args) {
  if (args.launch) {
    const exe = String(args.launch).trim();
    if (!exe) return { ok: false, text: 'launch needs the path to a program.' };
    // Said before the helper runs: a bare name is the common mistake, and "the program
    // would not start" sent a model hunting for a broken binary (30 Nov).
    if (!/^[a-zA-Z]:[\\/]|^\\\\/.test(exe) || !fs.existsSync(exe)) {
      return {
        ok: false,
        text:
          `There is no program at “${exe}”. Give the full path to the .exe — for example ` +
          '"C:\\\\Windows\\\\System32\\\\notepad.exe" — or ask the operator where it is installed.',
      };
    }
    // The picture is written by the helper on the hidden desktop, then read back.
    const out = shotPath();
    const { json, stderr, code } = await runHelper([
      '-Action', 'launch',
      '-Exe', exe,
      ...(args.args ? ['-AppArgs', String(args.args)] : []),
      '-Out', out,
    ], { timeoutMs: 60_000 });
    if (!json?.ok) {
      try { fs.rmSync(out, { force: true }); } catch { /* nothing to remove */ }
      return {
        ok: false,
        text:
          `Could not photograph ${exe}: ${json?.error || stderr || `exit ${code}`}.\n` +
          'Nothing was shown on the operator’s screen. If the program needs a person to sign in or pick a ' +
          'file, ask the operator instead of trying again.',
      };
    }
    return { ok: true, text: captureAnswer(json, { title: json.title, process: json.process }) };
  }

  // An open window: find it, then photograph it where it is.
  let hwnd = Number(args.hwnd) || 0;
  let chosen = null;
  if (!hwnd && args.match) {
    const listed = await listWindows(args.match);
    if (!listed.ok) return listed;
    // Fit before size: an exact title, then a title that starts with the words, then the
    // program name. The first round answered "Synapse" with a different application.
    chosen = pickWindow(listed.all || [], args.match);
    if (!chosen) {
      return {
        ok: false,
        text: `No window matches “${String(args.match).trim()}”. Call windows to see what is open.`,
      };
    }
    hwnd = Number(chosen.hwnd) || 0;
  }
  if (!hwnd) return { ok: false, text: 'Give a window handle from `windows`, a `match`, or a program to `launch`.' };
  // A minimized window renders only its title bar; refusing here is the difference between
  // a picture and a lie (30 Oct: a 160×28 strip of buttons reported as `ok`).
  if (chosen?.minimized) return { ok: false, text: minimizedNote(chosen) };

  const out = shotPath();
  const { json, stderr, code } = await runHelper(['-Action', 'capture', '-Hwnd', String(hwnd), '-Out', out]);
  if (!json?.ok) {
    try { fs.rmSync(out, { force: true }); } catch { /* nothing to remove */ }
    const kind = String(json?.kind || '');
    if (kind === 'no-handle') {
      return {
        ok: false,
        text: `No window has the handle ${hwnd}. Call \`windows\` again and use a handle from the list — a handle is not a title, and it changes when a window is reopened.`,
      };
    }
    if (kind === 'minimized') {
      return {
        ok: false,
        text: minimizedNote({ title: json?.title || 'That window' }),
      };
    }
    if (kind === 'gone') {
      return {
        ok: false,
        text: `That window closed between the list and the capture. Call \`windows\` again and use the new handle.`,
      };
    }
    return {
      ok: false,
      // `error` is the helper's word for every refusal now; `reason` was the blank-bitmap
      // key, and reading only `error` printed "exit 0" at the operator (30 Nov).
      text:
        `Could not photograph that window: ${json?.error || json?.reason || stderr || `exit ${code}`}.\n` +
        // A packaged app (Settings, Calculator, Photos) draws its content through the
        // compositor: the frame and the content window both refuse, and a picture of the
        // frame's splash reads as a broken app.
        (PACKAGED.test(String(json?.class || ''))
          ? 'That is a packaged Windows app: its content is drawn by the system, not by the window, so ' +
            'there is no picture to take this way. Ask the operator to describe it, or to show you their screen.\n'
          : '') +
        'A hidden, minimized or protected window renders blank, and so do many Chromium/WinUI apps and ' +
        'an exclusive-fullscreen game. There is no silent way around that: ask the operator to bring it ' +
        'up, or — only if the program is not already running — name it with `launch` and it will be ' +
        'started where nobody can see it. Do not repeat the same capture.',
    };
  }
  return {
    ok: true,
    text: captureAnswer(json, { title: json.title || chosen?.title || '', process: json.process || chosen?.process || '' }),
  };
}

async function handle(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize':
      return result(id, {
        protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'synapse-screen', version: '1.0.0' },
        instructions:
          'Reading the operator’s desktop. Nothing here moves, raises or focuses a window: an open window is ' +
          'photographed where it stands, and a program you launch runs on a hidden desktop. A black rectangle ' +
          'means the app refuses to draw itself — ask the operator, do not retry. To click or type, call ' +
          'take_control first: the operator gives the screen for a few seconds and can take it back; every ' +
          'input tool refuses without that lease, and release gives it back early. While this project holds ' +
          'a lease, another window of the same app reuses it without a new card and without adding time.',
      });
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return undefined;
    case 'ping':
      return result(id, {});
    case 'tools/list':
      return result(id, { tools: TOOLS });
    case 'tools/call': {
      const name = params?.name;
      const args = params?.arguments || {};
      try {
        if (name === 'windows') {
          const out = await listWindows(args.match);
          process.stderr.write(`windows -> ${(out.windows || []).length} match(es)\n`);
          return toolText(id, out.text, !out.ok);
        }
        if (name === 'capture_window') {
          const out = await captureOne(args);
          process.stderr.write(`capture_window -> ${out.ok ? 'ok' : 'refused'} (${args.launch ? 'launch' : args.hwnd || args.match || '?'})\n`);
          return toolText(id, out.text, !out.ok);
        }
        if (name === 'take_control') {
          const out = await takeControl(args);
          process.stderr.write(`take_control -> ${out.ok ? 'granted' : 'refused'} (${args.seconds || '?'}s)\n`);
          return toolText(id, out.text, !out.ok);
        }
        if (name === 'release') {
          const out = await releaseScreen();
          process.stderr.write('release -> screen free\n');
          return toolText(id, out.text, !out.ok);
        }
        if (name === 'click') {
          const out = await act('click', ['-X', String(Number(args.x) || 0), '-Y', String(Number(args.y) || 0)],
            () => `Clicked (${Number(args.x) || 0}, ${Number(args.y) || 0}) in “${held.title}”.`);
          return toolText(id, out.text, !out.ok);
        }
        if (name === 'move') {
          const out = await act('move', ['-X', String(Number(args.x) || 0), '-Y', String(Number(args.y) || 0)],
            () => `Pointer is at (${Number(args.x) || 0}, ${Number(args.y) || 0}) in “${held.title}”.`);
          return toolText(id, out.text, !out.ok);
        }
        if (name === 'drag') {
          const out = await act('drag', [
            '-X', String(Number(args.x) || 0), '-Y', String(Number(args.y) || 0),
            '-X2', String(Number(args.toX) || 0), '-Y2', String(Number(args.toY) || 0),
          ], () => `Dragged (${Number(args.x) || 0}, ${Number(args.y) || 0}) to (${Number(args.toX) || 0}, ${Number(args.toY) || 0}) in “${held.title}”.`);
          return toolText(id, out.text, !out.ok);
        }
        if (name === 'scroll') {
          const out = await act('scroll', ['-Dy', String(Number(args.dy) || 0)],
            () => `Scrolled ${Number(args.dy) || 0} step(s) in “${held.title}”.`);
          return toolText(id, out.text, !out.ok);
        }
        if (name === 'type') {
          const text = String(args.text ?? '');
          if (!text) return toolText(id, 'Nothing to type.', true);
          const out = await act('type', ['-Text', text], () => `Typed ${text.length} character${text.length === 1 ? '' : 's'} into “${held.title}”.`);
          return toolText(id, out.text, !out.ok);
        }
        if (name === 'key') {
          const keys = String(args.keys || '').trim();
          if (!keys) return toolText(id, 'No key was named.', true);
          const out = await act('key', ['-Keys', keys], () => `Pressed ${keys} in “${held.title}”.`);
          return toolText(id, out.text, !out.ok);
        }
        return toolText(id, `Unknown tool: ${name}`, true);
      } catch (err) {
        return toolText(id, `${name} failed: ${err?.message || 'the tool did not say why'}`, true);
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
    try {
      msg = JSON.parse(line);
    } catch {
      // A line that is not JSON is not a request: skip it and keep reading.
      continue;
    }
    Promise.resolve(handle(msg)).catch((err) => {
      if (msg?.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message } });
    });
  }
});
process.stdin.on('end', () => process.exit(0));
process.stderr.write('synapse-screen MCP ready\n');
