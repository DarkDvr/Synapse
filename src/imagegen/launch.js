// Getting the renderer up, and only when it is not already up.
//
// The order is the whole design: ask the renderer first, and if it answers there is no
// permission, no window and no wait. A launch is the exception, and it is visible — a
// console window the operator can watch, read and close, never a hidden process. A model
// that started something invisible on someone's desktop would be a thing they cannot see
// and did not agree to.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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
  try {
    const child = spawn('cmd.exe', ['/c', 'start', '', file], {
      cwd: path.dirname(file),
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: true,
      windowsHide: false,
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
