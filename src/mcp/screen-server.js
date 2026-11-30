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
function formatWindows(list) {
  const rows = (Array.isArray(list) ? list : [])
    // Only what a person would call a window: a title and a size worth photographing.
    .filter((w) => w && w.title && Number(w.w) >= 120 && Number(w.h) >= 60)
    .map((w) => {
      const state = w.visible ? (w.minimized ? 'minimized' : 'open') : 'hidden';
      return `${String(w.hwnd).padStart(8)}  ${String(w.title).slice(0, 70)}  [${w.process || '?'}]  ${w.w}×${w.h}  ${state}`;
    });
  if (!rows.length) return 'No windows with a title are open.';
  return `handle    title  [program]  size  state\n${rows.join('\n')}\n\nRead one with capture_window({hwnd}).`;
}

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
  const needle = String(match || '').trim().toLowerCase();
  const list = (json.windows || []).filter((w) => !needle
    || String(w.title || '').toLowerCase().includes(needle)
    || String(w.process || '').toLowerCase().includes(needle));
  return { ok: true, windows: list, text: formatWindows(list) };
}

async function captureOne(args) {
  if (args.launch) {
    const exe = String(args.launch).trim();
    if (!exe) return { ok: false, text: 'launch needs the path to a program.' };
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
  if (!hwnd && args.match) {
    const listed = await listWindows(args.match);
    if (!listed.ok) return listed;
    const pick = (listed.windows || [])
      .filter((w) => w.visible || w.minimized)
      .sort((a, b) => Number(b.w) * Number(b.h) - Number(a.w) * Number(a.h))[0];
    if (!pick) return { ok: false, text: `No open window matches “${args.match}”. Call windows to see what is there.` };
    hwnd = Number(pick.hwnd);
  }
  if (!hwnd) return { ok: false, text: 'Give a window handle from `windows`, a `match`, or a program to `launch`.' };

  const out = shotPath();
  const { json, stderr, code } = await runHelper(['-Action', 'capture', '-Hwnd', String(hwnd), '-Out', out]);
  if (!json?.ok) {
    try { fs.rmSync(out, { force: true }); } catch { /* nothing to remove */ }
    // A window that closed between the listing and the shot is not a refusal: say the
    // difference, or the model retries the wrong thing.
    const gone = /no usable rectangle/i.test(String(json?.error || ''));
    return {
      ok: false,
      text: gone
        ? `That window is gone: it closed between the list and the capture. Call \`windows\` again and use the new handle.`
        :
        `Could not photograph that window: ${json?.error || stderr || `exit ${code}`}.\n` +
        'A hidden, minimized or protected window renders blank, and so do many Chromium/WinUI apps and ' +
        'an exclusive-fullscreen game. There is no silent way around that: ask the operator to bring it ' +
        'up, or — only if the program is not already running — name it with `launch` and it will be ' +
        'started where nobody can see it. Do not repeat the same capture.',
    };
  }
  const listed = Number(args.hwnd) ? null : await listWindows('');
  const found = listed?.windows?.find((w) => Number(w.hwnd) === hwnd) || {};
  return { ok: true, text: captureAnswer(json, { title: found.title || '', process: found.process || '' }) };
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
