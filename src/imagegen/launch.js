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
import { DATA_DIR, COMFY_LAUNCH_FILE, COMFY_LAUNCH_TEMPLATE } from '../paths.js';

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

/** ComfyUI's own report of device memory. A refused connection is an absent renderer;
 *  a timeout or malformed answer is unknown and must not be mistaken for "free". */
export async function comfyMemory(url, timeoutMs = 1500) {
  const base = String(url || '').replace(/\/+$/, '');
  if (!base || !/^https?:\/\//i.test(base)) return { ok: false, absent: true, why: 'no renderer address' };
  try {
    const res = await fetch(`${base}/system_stats`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { ok: false, why: `HTTP ${res.status}` };
    const body = await res.json();
    const devices = (Array.isArray(body?.devices) ? body.devices : []).map((d) => {
      const total = Number(d?.vram_total);
      const free = Number(d?.vram_free);
      return Number.isFinite(total) && Number.isFinite(free) && total > 0 && free >= 0
        ? { total, free, used: Math.max(0, total - free) }
        : null;
    }).filter(Boolean);
    return devices.length ? { ok: true, devices } : { ok: false, why: 'the renderer reported no device memory' };
  } catch (err) {
    const code = err?.cause?.code || err?.code || '';
    return { ok: false, absent: code === 'ECONNREFUSED' || code === 'ENOTFOUND', why: err.message };
  }
}

const MiB = 1024 * 1024;
const lowMemory = (device) => device.used <= Math.max(256 * MiB, device.total * 0.05);

/** Did this renderer actually give memory back? Low already counts; otherwise a
 *  material drop counts. Unreadable counters never prove release. */
export function comfyMemoryReleased(before, after) {
  if (!before?.ok || !after?.ok || before.devices.length !== after.devices.length) return false;
  if (before.devices.every(lowMemory)) return true;
  return before.devices.every((was, i) => {
    if (lowMemory(was)) return true;
    const now = after.devices[i];
    return lowMemory(now) || was.used - now.used >= Math.max(128 * MiB, was.used * 0.2);
  });
}

/**
 * Make ComfyUI hand RAM/VRAM back before a local turn. Ask it to free, watch its
 * own memory counters for up to N seconds, then terminate the configured renderer
 * if it did not comply. Killing it is safe here: the caller already owns the
 * heavy lease and no imagegen batch is active. The next render starts it again.
 */
export async function releaseComfyMemory(box = {}, {
  waitSec = Number(box.releaseSec) || 15,
  pollMs = 250,
  log = null,
  read = comfyMemory,
  ask = freeComfy,
  stop = stopComfy,
  up = comfyUp,
  sleepFn = sleep,
  signal = null,
} = {}) {
  const url = String(box.url || '').trim();
  if (!/^https?:\/\//i.test(url)) return { ok: true, absent: true };
  const before = await read(url);
  if (before.absent) return { ok: true, absent: true };
  if (before.ok && before.devices.every(lowMemory)) return { ok: true, alreadyFree: true, waitedMs: 0 };
  const started = Date.now();
  const deadline = started + Math.max(0.05, Number(waitSec) || 15) * 1000;
  try {
    // Do not let a hung /free extend N: the ask gets at most the remaining budget.
    Promise.resolve(ask(url, Math.min(3000, Math.max(1, deadline - Date.now())))).catch(() => {});
  } catch { /* the memory counter and the decisive timeout decide what happened */ }
  let last = before;
  for (;;) {
    if (signal?.aborted) return { ok: false, cancelled: true, why: 'the local turn was cancelled' };
    last = await read(url);
    if (last.absent) return { ok: true, gone: true, waitedMs: Date.now() - started };
    if (last.ok && before.ok && comfyMemoryReleased(before, last)) {
      return { ok: true, released: true, waitedMs: Date.now() - started };
    }
    if (last.ok && !before.ok && last.devices.every(lowMemory)) {
      return { ok: true, released: true, waitedMs: Date.now() - started };
    }
    if (Date.now() >= deadline) break;
    await sleepFn(Math.min(Math.max(10, Number(pollMs) || 250), Math.max(0, deadline - Date.now())));
  }
  if (signal?.aborted) return { ok: false, cancelled: true, why: 'the local turn was cancelled' };
  log?.warn?.(`image tool: renderer did not release RAM/VRAM within ${waitSec}s — terminating it for the resource lease`);
  const stopped = await stop({ home: box.home || '', launcher: box.launch || COMFY_LAUNCH_FILE, log });
  if (!stopped?.ok) return { ok: false, why: stopped?.why || 'the renderer could not be stopped' };
  let answering = await up(url, 600);
  for (let i = 0; i < 12 && answering; i += 1) {
    await sleepFn(200);
    answering = await up(url, 600);
  }
  if (answering) return { ok: false, why: 'the renderer is still answering after it was terminated' };
  log?.info?.(`image tool: renderer terminated (${Number(stopped.killed) || 0} process(es)); RAM/VRAM released for the local turn`);
  return { ok: true, killed: true, killedCount: Number(stopped.killed) || 0, waitedMs: Date.now() - started };
}

/**
 * Ask ComfyUI to give up one prompt, and say whether it really left the queue.
 *
 * A timed-out job may still be pending or running; `/queue` deletes the queued item and
 * `/interrupt` with its own `prompt_id` marks the running one. The queue is polled
 * afterwards because accepting the HTTP call is not proof: a GPU kernel stuck in one
 * sampler step can leave both route and worker alive without ever noticing the flag.
 * The caller uses `ok:false` to terminate and restart the renderer instead.
 */
export async function cancelComfyJob(url, promptId, { graceMs = 5000, intervalMs = 250, timeoutMs = 3000 } = {}) {
  const base = String(url || '').replace(/\/+$/, '');
  const id = String(promptId || '').trim();
  if (!base || !id) return { ok: false, why: 'no prompt was named for cancellation' };
  const post = async (pathname, body) => {
    try {
      const res = await fetch(`${base}${pathname}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res.text().catch(() => {});
    } catch {
      // The queue poll below decides whether anything is left; a refused cancel is not a verdict.
    }
  };
  await post('/interrupt', { prompt_id: id });
  await post('/queue', { delete: [id] });
  const deadline = Date.now() + Math.max(0, Number(graceMs) || 0);
  for (;;) {
    let queue;
    try {
      const res = await fetch(`${base}/queue`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      queue = await res.json();
    } catch (err) {
      return { ok: false, reachable: false, why: `the renderer did not answer while cancelling: ${err.message}` };
    }
    const live = [...(queue?.queue_running || []), ...(queue?.queue_pending || [])]
      .some((entry) => Array.isArray(entry) && String(entry[1]) === id);
    if (!live) return { ok: true, cancelled: true };
    if (Date.now() >= deadline) return { ok: false, stillRunning: true, why: 'the job was still in the queue after cancellation' };
    await sleep(Math.max(20, Number(intervalMs) || 250));
  }
}

/**
 * Terminate a renderer that would not release a stuck job, then bring up a fresh one.
 *
 * HTTP cancellation cannot reach a GPU kernel that is spinning inside one node. Killing
 * the process inside the configured ComfyUI folder is the hard stop, and starting again
 * from the same config clears the old queue before the next call is posted. The caller's
 * chat model stays unloaded: the batch owns the card until its restore step.
 */
export async function restartComfy(box = {}, { log = null } = {}) {
  const url = String(box.url || '').trim();
  const home = String(box.home || '').trim();
  const script = String(box.launch || '').trim();
  if (!/^https?:\/\//i.test(url)) return { ok: false, why: 'No ComfyUI address is configured for the image tool.' };
  if (!script && !/^[A-Za-z]:\\/.test(home)) {
    return { ok: false, why: 'No ComfyUI folder or launcher is configured, so the stuck renderer could not be restarted.' };
  }
  const file = script || COMFY_LAUNCH_FILE;
  log?.info?.('image tool: a render got stuck — terminating and restarting the renderer');
  const stopped = await stopComfy({ home, launcher: file, log });
  if (!stopped.ok) return { ok: false, why: stopped.why || 'the renderer could not be stopped' };
  let answering = true;
  for (let i = 0; i < 20 && answering; i += 1) {
    answering = await comfyUp(url, 600);
    if (answering) await sleep(150);
  }
  if (answering) return { ok: false, why: 'the stuck renderer is still answering after being stopped' };
  if (!script) {
    const made = writeLauncher({
      templateFile: COMFY_LAUNCH_TEMPLATE,
      target: COMFY_LAUNCH_FILE,
      home,
      args: box.args,
    });
    if (!made.ok) return { ok: false, why: made.why || 'the launcher could not be written' };
  }
  const launched = launchComfy(file, { log });
  if (!launched.ok) return { ok: false, why: launched.why || 'the renderer could not be started' };
  const ready = await waitForComfy(url, Number(box.readySec) || 120);
  if (!ready.ok) {
    return {
      ok: false,
      why: `the restarted renderer did not answer within ${Math.round(Number(box.readySec) || 120)}s`,
    };
  }
  return { ok: true, restarted: true, killed: Number(stopped.killed) || 0, waitedMs: ready.waitedMs };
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
export async function stopComfy({ home, launcher = '', log = null, timeoutMs = 10_000 } = {}) {
  const dir = String(home || '').trim();
  if (!dir || !/^[A-Za-z]:\\/.test(dir)) {
    return { ok: false, why: 'No ComfyUI folder is configured, so there is nothing to stop.' };
  }
  const script = comfyStopScript(dir, launcher);
  if (!script) return { ok: false, why: 'That is not a folder path, so nothing was stopped.' };
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    let child;
    let killer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (killer) clearTimeout(killer);
      resolve(value);
    };
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch (err) {
      finish({ ok: false, why: err.message });
      return;
    }
    killer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      finish({ ok: false, why: `stopping the renderer took more than ${Math.round(timeoutMs / 1000)}s` });
    }, Math.max(50, Number(timeoutMs) || 10_000));
    killer.unref?.();
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
    });
    child.on('error', (err) => finish({ ok: false, why: err.message }));
    child.on('close', () => {
      const killed = out.split(/\r?\n/).map((s) => s.trim()).filter((s) => /^\d+$/.test(s));
      log?.info?.(`image tool: stopped the renderer — ${killed.length} process(es)`);
      finish({ ok: true, killed: killed.length, pids: killed.map(Number) });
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
