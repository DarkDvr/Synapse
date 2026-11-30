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
import { SCRIPT as SCREEN_SCRIPT } from '../desktop/paths.js';
import { formatWindows, minimizedNote, pickWindow, matchWindows } from '../desktop/windows-list.js';
import { shotDir } from '../browser/artifacts.js';
import { TOOLS } from './screen-tools.js';

const PROTOCOL_VERSION = '2024-11-05';
const START_DIR = process.cwd();
const SHOTS = shotDir();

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
          'means the app refuses to draw itself — ask the operator, do not retry.',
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
