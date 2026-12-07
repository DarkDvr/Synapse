// Getting the renderer up, and only when it is not already up.
//
// The order is the whole design: ask the renderer first, and if it answers there is no
// permission, no window and no wait. A launch is the exception, and it is visible — a
// console window the operator can watch, read and close, never a hidden process. A model
// that started something invisible on someone's desktop would be a thing they cannot see
// and did not agree to.
import { spawn } from 'node:child_process';
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Is ComfyUI answering? Its own API is the authority, not a port being open. */
export async function comfyUp(url, timeoutMs = 2500) {
  const base = String(url || '').replace(/\/+$/, '');
  if (!base) return false;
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
 */
export function launchComfy(script, { log = null } = {}) {
  const file = String(script || '').trim();
  if (!file) return { ok: false, why: 'no launcher is configured' };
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
  const deadline = Date.now() + Math.max(10, Number(seconds) || 120) * 1000;
  while (Date.now() < deadline) {
    if (await comfyUp(url)) return { ok: true, waitedMs: 0 };
    await sleep(1500);
  }
  return { ok: false, waitedMs: Math.max(10, Number(seconds) || 120) * 1000 };
}
