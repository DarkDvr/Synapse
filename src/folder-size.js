import fs from 'node:fs';

/**
 * How big is a folder? Enough of an answer, fast.
 *
 * The engine stages a revert by walking the session's workspace, and Synapse gives it
 * thirty seconds like every other call. A project that has quietly grown to 140 GB — a
 * model downloaded its own weights into `.project\scratch` — cannot be staged in any
 * amount of time that keeps a button honest, so the operator got "no answer within 30s"
 * and no way to know why (4 Dec, Glia).
 *
 * This measures the workspace before asking, with a walk that gives up on time rather
 * than size: a couple of seconds is invisible next to the click, and a walk that ran out
 * of time still knows the folder is enormous, which is the only question being asked.
 */

/** Bytes under `dir`, or the bytes counted so far when `budgetMs` runs out. */
export function folderBytes(dir, { budgetMs = 1500, io = fs } = {}) {
  const started = Date.now();
  let bytes = 0;
  let files = 0;
  let complete = true;
  const stack = [String(dir)];
  while (stack.length) {
    const here = stack.pop();
    let entries;
    try {
      entries = io.readdirSync(here, { withFileTypes: true });
    } catch {
      // unreadable or gone: nothing to count, and never a reason to fail the call
      continue;
    }
    for (const entry of entries) {
      const path = `${here}/${entry.name}`;
      if (entry.isDirectory()) {
        stack.push(path);
        continue;
      }
      try {
        bytes += io.statSync(path).size;
        files += 1;
      } catch {
        // a file that vanished mid-walk is not a finding
      }
      if (Date.now() - started > budgetMs) {
        complete = false;
        stack.length = 0;
        break;
      }
    }
    if (!complete) break;
  }
  return { bytes, files, complete, ms: Date.now() - started };
}

/** `140831` -> `138 GB`: the words a message can use. */
export function folderLabel(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 ** 4) return `${Math.round(n / 1024 ** 4)} TB`;
  if (n >= 1024 ** 3) return `${Math.round(n / 1024 ** 3)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  return `${Math.round(n / 1024)} KB`;
}
