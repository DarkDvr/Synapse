// Getting the renderer up, and only when it is not already up.
//
// The order is the whole design: ask the renderer first, and if it answers there is no
// permission and no wait. A launch is the exception. It used to open a console window the
// operator could watch; it is hidden now (9 Dec) and the rail's ComfyUI row is the thing
// that says whether it is running — the permission card is still the agreement, so nothing
// starts without it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../paths.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A path `start` will read as one command: no spaces, no quotes, no shell syntax. */
const SAFE_SCRIPT = /^[A-Za-z]:\\[^"&|<>^%\s]+\\[^"&|<>^%\s]+\.(bat|cmd)$/i;

/** Is ComfyUI answering? Its own API is the authority, not a port being open. */
export async function comfyUp(url, timeoutMs = 2500) {
  const base = String(url || '').replace(/\/+$/, '');
  if (!base) return false;
  if (!/^https?:\/\//i.test(base)) return false;
  try {
    const res = await fetch(`${base}/system_stats`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return false;
    const body = await res.json();
    return Array.isArray(body?.devices) && body.devices.length > 0;
  } catch {
    // Nothing is listening, or it answered with something that is not ComfyUI. Either
    // way it is not up, and the caller's next step is the same.
    return false;
  }
}

/**
 * Drop the renderer's loaded models and cache after a batch.
 *
 * `/free` sets flags for the queue worker; it is the safety path for a batch whose last
 * job failed before running its own cleanup nodes. A normal batch ends with the last
 * graph's cleanup and does not need this.
 */
export async function freeComfy(url, timeoutMs = 5000) {
  const base = String(url || '').replace(/\/+$/, '');
  if (!base || !/^https?:\/\//i.test(base)) return { ok: false, why: 'no renderer address' };
  try {
    const res = await fetch(`${base}/free`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok ? { ok: true } : { ok: false, why: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, why: err.message };
  }
}

/**
 * The VBScript that starts the launcher with no window at all.
 *
 * VBScript's literal for a quoted path is """<path>""": an escaped quote, the path, another
 * escaped quote. That is fiddly enough to have produced a "Expected end of statement"
 * dialog on the operator's screen once (9 Dec), so it is built in one place and tested.
 */
export function comfyHiddenVbs(file) {
  return `Set sh = CreateObject("WScript.Shell")\r\nsh.Run """${file}""", 0, False\r\n`;
}

/**
 * Start ComfyUI in a window of its own.
 *
 * `start ""` gives the new console its own title and its own window; without the empty
 * argument cmd treats the script path as the title and opens nothing. `detached` keeps it
 * alive after Synapse goes, because a renderer that dies with the harness would lose a
 * half-finished picture.
 *
 * The path is checked, not trusted: this runs a shell command, and a path with a space or
 * a `&` in it is either a broken launch or a second command. A launcher that lives in such
 * a path gets a sentence rather than a surprise.
 */
export function launchComfy(script, { log = null } = {}) {
  const file = String(script || '').trim();
  if (!file) return { ok: false, why: 'no launcher is configured' };
  if (!SAFE_SCRIPT.test(file)) {
    return {
      ok: false,
      why:
        `"${file}" cannot be started: a launcher must be a full .bat or .cmd path with no spaces, ` +
        'quotes or shell characters in it.',
    };
  }
  let stat = null;
  try {
    stat = fs.statSync(file);
  } catch {
    // A path that is not there is the answer, not a crash: the operator reads which one.
    return { ok: false, why: `${file} does not exist on this machine` };
  }
  if (!stat.isFile()) return { ok: false, why: `${file} is not a file` };
  // Hiding a console needs a launcher that has no console of its own. `cmd /c` opened a
  // window; `spawn(..., { detached, windowsHide })` opened one too, because a detached
  // child gets its own console; and `powershell -Command Start-Process` started nothing
  // visible at all — measured three times on 9 Dec. wscript is a GUI-subsystem process, so
  // it has no console to show, and `Run path, 0, False` starts the batch with SW_HIDE.
  // The wrapper lives in Synapse's own data folder, not beside the operator's script: their
  // install is theirs, and a launcher they pointed at must not grow a file of ours.
  const wrapperDir = path.join(DATA_DIR, 'comfy');
  const wrapper = path.join(wrapperDir, 'synapse-hidden.vbs');
  try {
    fs.mkdirSync(wrapperDir, { recursive: true });
    fs.writeFileSync(wrapper, comfyHiddenVbs(file), 'utf8');
  } catch (err) {
    return { ok: false, why: `the hidden launcher could not be written: ${err.message}` };
  }
  try {
    const child = spawn('wscript.exe', ['//B', '//nologo', wrapper], {
      cwd: path.dirname(file),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    log?.info?.(`image tool: started the renderer — ${file}`);
    return { ok: true, file };
  } catch (err) {
    return { ok: false, why: err.message };
  }
}

/** Wait for the renderer to answer, or give up saying how long it waited. */
export async function waitForComfy(url, seconds = 120) {
  const limit = Math.max(10, Number(seconds) || 120) * 1000;
  const started = Date.now();
  while (Date.now() - started < limit) {
    if (await comfyUp(url)) return { ok: true, waitedMs: Date.now() - started };
    await sleep(1500);
  }
  return { ok: false, waitedMs: Date.now() - started };
}

/**
 * Write this machine's launcher from the one the app ships.
 *
 * The app carries `scripts\comfy-launch.bat`; what it cannot carry is where ComfyUI was
 * installed. So the two meet here: the template is read, the folder and the arguments are
 * filled in, and the result is written into data\comfy — inside Synapse, never into
 * somebody else's install, and never a file the operator has to keep in step with an
 * upgrade.
 *
 * Quotes are stripped from the values rather than escaped: a path with a quote in it is
 * not a path, and a config file is not a place to discover that.
 */
export function writeLauncher({ templateFile, target, home, args = '' } = {}) {
  const base = String(home || '').trim();
  if (!base) return { ok: false, why: 'no ComfyUI folder is configured' };
  let template = '';
  try {
    template = fs.readFileSync(templateFile, 'utf8');
  } catch {
    // The shipped template is missing: without it there is nothing to generate, and the
    // caller says so instead of starting nothing.
    return { ok: false, why: `the launcher template is missing (${templateFile})` };
  }
  const clean = (s) => String(s || '').replace(/"/g, '').replace(/[\r\n]/g, ' ').trim();
  const text = template
    .replace(/@COMFY_HOME@/g, clean(base))
    .replace(/@COMFY_ARGS@/g, clean(args));
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, 'utf8');
  } catch (err) {
    return { ok: false, why: `the launcher could not be written: ${err.message}` };
  }
  return { ok: true, file: target };
}

/**
 * The PowerShell that finds the renderer and stops it, built from the folder.
 *
 * Exported so a test can read the selector without running it: the point of the rule is
 * that the folder *is* the identity, and a folder that is not an absolute path builds
 * nothing. A trailing separator stops "C:\Comfy" matching "C:\ComfyOld"; a single quote
 * is doubled, which is how PowerShell escapes one inside its literal.
 */
export function comfyStopScript(home, launcher = '') {
  const dir = String(home || '').trim();
  if (!dir || !/^[A-Za-z]:\\/.test(dir)) return '';
  const prefix = (dir.endsWith('\\') ? dir : `${dir}\\`).replace(/'/g, "''");
  // The launcher's own cmd is ours too: it runs the generated .bat, and an older copy of
  // that file ends in `pause`, which would keep a console open after the renderer dies.
  const bat = String(launcher || '').replace(/'/g, "''");
  const kill = (list) =>
    list +
    ' | ForEach-Object { $procId = $_.ProcessId; Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue;' +
    ' if (-not (Get-Process -Id $procId -ErrorAction SilentlyContinue)) { $procId } }';
  const python =
    'Get-CimInstance Win32_Process -Filter "Name=\'python.exe\'"' +
    " | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($target, 'OrdinalIgnoreCase') }";
  const cmd = bat
    ? 'Get-CimInstance Win32_Process -Filter "Name=\'cmd.exe\'"' +
      ' | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($launcher, \'OrdinalIgnoreCase\') -ge 0 }'
    : '';
  return (
    `$target = '${prefix}'` +
    (bat ? `; $launcher = '${bat}'` : '') +
    '; ' +
    kill(python) +
    (cmd ? '; ' + kill(cmd) : '')
  );
}

/**
 * Stop the renderer, now, with no question.
 *
 * The selector is the install folder, not a process name: only a `python.exe` whose own
 * executable lives inside the configured ComfyUI folder is the renderer (the portable
 * build puts it at `<home>\python_embeded\python.exe`). Matching on "python" would kill
 * somebody else's work — the machine is shared — so the path is the identity and the
 * folder comes from the operator's own config.
 */
export async function stopComfy({ home, launcher = '', log = null } = {}) {
  const dir = String(home || '').trim();
  if (!dir || !/^[A-Za-z]:\\/.test(dir)) {
    return { ok: false, why: 'No ComfyUI folder is configured, so there is nothing to stop.' };
  }
  const script = comfyStopScript(dir, launcher);
  if (!script) return { ok: false, why: 'That is not a folder path, so nothing was stopped.' };
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch (err) {
      resolve({ ok: false, why: err.message });
      return;
    }
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
    });
    child.on('error', (err) => resolve({ ok: false, why: err.message }));
    child.on('close', () => {
      const killed = out.split(/\r?\n/).map((s) => s.trim()).filter((s) => /^\d+$/.test(s));
      log?.info?.(`image tool: stopped the renderer — ${killed.length} process(es)`);
      resolve({ ok: true, killed: killed.length, pids: killed.map(Number) });
    });
  });
}

/**
 * Is the renderer drawing right now?
 *
 * ComfyUI answers this itself: `/queue` lists what is running and what is waiting. A
 * render queue inside Synapse could not see the renders (the image tool's queue lives in
 * the MCP process, which is not this one), and a port says nothing about whether a picture
 * is being drawn — the row read `idle` through a whole render (9 Dec).
 */
export async function comfyQueue(url, timeoutMs = 2500) {
  const base = String(url || '').replace(/\/+$/, '');
  if (!base || !/^https?:\/\//i.test(base)) return { running: 0, pending: 0, graph: null };
  try {
    const res = await fetch(`${base}/queue`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { running: 0, pending: 0, graph: null };
    const body = await res.json();
    const runningList = Array.isArray(body?.queue_running) ? body.queue_running : [];
    return {
      running: runningList.length,
      pending: Array.isArray(body?.queue_pending) ? body.queue_pending.length : 0,
      // The graph of the render that is running, so a progress event's node id can be named
      // for what it is ("this is the cleanup pass, not the sampler") — 10 Dec.
      graph: runningList[0]?.[2] && typeof runningList[0][2] === 'object' ? runningList[0][2] : null,
    };
  } catch {
    // Nothing answering, or a body that is not the queue: both are "not drawing", which
    // is what the row says when the renderer is not up at all.
    return { running: 0, pending: 0, graph: null };
  }
}

/** Is the renderer drawing? The node's own queue is the only honest answer. */
export async function comfyBusy(url, timeoutMs = 2500) {
  return (await comfyQueue(url, timeoutMs)).running > 0;
}
