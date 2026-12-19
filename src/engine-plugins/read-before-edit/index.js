// Refuse a write or edit based on a copy of the file the model has not seen.
//
// The operator and a model edit the same project in turns. The engine's edit tool
// already refuses an `oldString` that is missing, but that only catches a conflict
// inside the replaced text: a whole-file write, or a patch anchored elsewhere, can
// still carry away an edit the model never read. This plugin records the SHA-256 of
// each file at the moment a read saw it and compares that with the file on disk
// immediately before a file tool writes.
//
// A successful read of the current version sets the baseline. The model's own
// successful write advances it to what it just wrote, so consecutive edits do not
// need a read after every one. A read that overlaps an external save is not a clean
// observation and does not become a baseline. A newly created file has nothing to
// lose and is allowed without a read. Baselines live in the engine's durable
// per-plugin storage, so the engine evicting and later reloading an idle location
// does not forget what the session already read. The file's hash still decides:
// an unchanged file keeps its baseline, a changed one is refused as stale.
//
// The refusal is a `permission.evaluate` decision, which runs after the engine's
// explicit rules have been evaluated and before a prompt or execution. An explicit
// deny therefore stays the engine's own denial; the guard never preempts policy.
// For an allowed or ask-with-no-policy-rule call, the guard's deny carries its
// words to the model as the failed call's result and the turn continues. Synapse's
// page paints that one call amber, not red; it is a request to read, not a broken
// tool.
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const PLUGIN_ID = 'synapse.read-before-edit';

const FILE_EDIT_TOOLS = new Set(['edit', 'write']);
const SHELL_TOOLS = new Set(['shell', 'bash']);
const STORAGE_PREFIX = 'read-before-edit:';
const REFUSAL = 'Edit refused:';

const hashFile = async (file) => {
  try {
    return createHash('sha256').update(await fs.readFile(file)).digest('hex');
  } catch {
    // A missing, locked or unreadable file has no version to protect; leave the
    // engine's own read/edit failure to explain that to the model.
    return null;
  }
};

// Cheap identity of a file's current on-disk version. The guard hashes only a
// tracked file whose fingerprint changed while the model's shell command ran;
// unchanged files cost one stat before and one after, not two full reads.
const fingerprintFile = async (file) => {
  try {
    const stat = await fs.stat(file, { bigint: true });
    if (!stat.isFile()) return null;
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    // Deleted, locked or unreadable files cannot be refresh candidates.
    return null;
  }
};

/**
 * The wording the model receives, and the page uses to recognise this one warning.
 *
 * `changed` means a baseline exists but the disk has moved past it. Without a
 * baseline there is no version the model has seen, not necessarily a user edit.
 */
export function readRefusal(shown, changed) {
  const name = String(shown || 'this file');
  return changed
    ? `${REFUSAL} ${name} changed on disk since you last read it. Read the updated version before editing it again. Nothing was written.`
    : `${REFUSAL} you have not read the current version of ${name}. Read the file before editing it. Nothing was written.`;
}

/** True only for the read-before-edit plugin's deliberate warning. */
export function isReadRefusal(message) {
  return String(message || '').trim().startsWith(REFUSAL);
}

/**
 * The per-session guard, separated from the engine plugin wrapper so its file rules
 * can be tested without booting an engine.
 *
 * `directoryFor(sessionID)` resolves a relative input path. Paths are otherwise kept
 * as the canonical absolute path for this platform; Windows compares them without
 * case, as its filesystem does.
 */
export function createReadBeforeEditGuard({
  directoryFor = async () => '',
  hash = hashFile,
  fingerprint = fingerprintFile,
  platform = process.platform,
  fallbackDirectory = '',
  storage = null,
} = {}) {
  // Durable key (hash of session + canonical path) -> hash of the seen version.
  const seen = new Map();
  // Files with a baseline, so a successful model shell command can advance the
  // hashes of the tracked files it rewrote.
  const tracked = new Map();
  let hydrated = false;
  // Calls in flight. execute.after pairs by the engine's own call id.
  const reads = new Map();
  const writes = new Map();
  const shells = new Map();
  // Calls the guard wants refused, paired to permission.evaluate by call id.
  // Explicit policy denials never reach permission.evaluate: their own error wins
  // and execute.after clears this pending refusal without using it.
  const refusals = new Map();

  async function target(event) {
    const raw = event?.input && typeof event.input === 'object' ? event.input : null;
    const entered = raw ? [raw.path, raw.filePath, raw.file_path].find((v) => typeof v === 'string' && v.trim()) : '';
    if (!entered) return null;
    let directory = '';
    if (!path.isAbsolute(entered)) {
      try {
        directory = String((await directoryFor(event.sessionID)) || fallbackDirectory || '');
      } catch {
        // A failed session lookup only loses relative-path resolution; an engine
        // location is the fallback, and without one this call is left to the tool.
        directory = String(fallbackDirectory || '');
      }
      if (!directory) return null;
    }
    const absolute = path.resolve(directory, entered);
    const canonical = path.normalize(platform === 'win32' ? absolute.toLowerCase() : absolute);
    const key = STORAGE_PREFIX + createHash('sha256')
      .update(`${String(event.sessionID || '')}\0${canonical}`)
      .digest('hex');
    return { key, absolute, shown: entered.trim(), sessionID: String(event.sessionID || '') };
  }

  function callKey(event) {
    return event?.id ? `${String(event.sessionID || '')}\0${String(event.id)}` : '';
  }

  const toolOf = (event) => String(event?.tool || '').toLowerCase();
  const digestOf = (value) => {
    const digest = typeof value === 'string' ? value : value?.hash;
    return typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest) ? digest : '';
  };

  function track(at) {
    if (at?.key && at.absolute) tracked.set(at.key, { key: at.key, absolute: at.absolute, sessionID: at.sessionID });
  }

  async function hydrateTracked() {
    if (hydrated) return;
    hydrated = true;
    if (!storage || typeof storage.scan !== 'function') return;
    let after;
    try {
      for (let pages = 0; pages < 10000; pages++) {
        const page = await storage.scan({ prefix: STORAGE_PREFIX, limit: 200, ...(after ? { after } : {}) });
        for (const entry of page?.entries || []) {
          const value = entry?.value;
          if (value && typeof value === 'object' && typeof value.path === 'string' && digestOf(value)) {
            track({ key: entry.key, absolute: value.path, sessionID: String(value.sessionID || '') });
          }
        }
        if (!page?.next || page.next === after) break;
        after = page.next;
      }
    } catch {
      // Old durable values carried only a digest. They keep working when their
      // path is next read or edited; this instance just cannot refresh them by
      // scanning after an unrelated shell command.
    }
  }

  async function baselineOf(key) {
    if (seen.has(key)) return seen.get(key);
    if (!storage) return undefined;
    try {
      const saved = await storage.get(key);
      const digest = digestOf(saved);
      if (digest) {
        seen.set(key, digest);
        if (saved && typeof saved === 'object' && typeof saved.path === 'string') {
          track({ key, absolute: saved.path, sessionID: String(saved.sessionID || '') });
        }
        return digest;
      }
    } catch {
      // Persistence is best effort: an unavailable store only loses a baseline
      // after a reload; the guard still refuses to edit on an unseen version.
    }
    return undefined;
  }

  async function remember(at, digest) {
    track(at);
    seen.set(at.key, digest);
    if (!storage) return;
    try {
      await storage.set(at.key, { hash: digest, path: at.absolute, sessionID: at.sessionID });
    } catch {
      // Keep the in-memory baseline so the current location instance still works.
      // A later edit that needs a fresh read is safer than one on a guessed copy.
    }
  }

  async function forget(key) {
    seen.delete(key);
    if (!storage) return;
    try {
      await storage.remove(key);
    } catch {
      // A failed delete cannot make an unchanged disk hash match another version;
      // a stale baseline is compared by content hash before it is ever trusted.
    }
  }

  async function before(event) {
    const tool = toolOf(event);
    const call = callKey(event);
    if (tool === 'read') {
      const at = await target(event);
      // Hash before the read starts. A save while the read runs makes the two
      // hashes differ, and after() then refuses to bless that mixed observation.
      if (call && at) {
        track(at);
        reads.set(call, { ...at, before: await hash(at.absolute) });
      }
      return;
    }
    if (SHELL_TOOLS.has(tool)) {
      if (!call) return;
      await hydrateTracked();
      const files = [...tracked.values()].filter((file) => file.sessionID === String(event.sessionID || ''));
      const before = (await Promise.all(files.map(async (file) => {
        const stamp = await fingerprint(file.absolute);
        return stamp === null ? null : { ...file, stamp };
      }))).filter(Boolean);
      shells.set(call, before);
      return;
    }
    if (!FILE_EDIT_TOOLS.has(tool)) return;
    const at = await target(event);
    if (!at) return;
    track(at);
    const current = await hash(at.absolute);
    const known = await baselineOf(at.key);
    // No file yet: write is creating one. A missing/unreadable file is left to the
    // engine's own not-found error; it has no content for this guard to protect.
    if (current === null) {
      if (call && tool === 'write') writes.set(call, at);
      return;
    }
    if (known === current) {
      if (call) writes.set(call, at);
      return;
    }
    const message = readRefusal(at.shown, Boolean(known));
    // No engine call id means permission.evaluate cannot pair the refusal; fail
    // closed here rather than letting the stale edit through unguarded.
    if (!call) throw new Error(message);
    refusals.set(call, message);
  }

  /**
   * OpenCode calls this after resolving the session's permission rules. A final
   * `deny` is never offered to plugins, so this runs only for a call the policy
   * would allow or ask about. Turn our pending refusal into a denial with the
   * read-first wording; any other call keeps the policy's decision untouched.
   */
  async function evaluate(event) {
    const source = event?.source;
    if (!source || source.type !== 'tool' || !source.id) return false;
    const key = `${String(event.sessionID ?? event.sessionId ?? '')}\0${String(source.id)}`;
    const message = refusals.get(key);
    if (!message) return false;
    event.effect = 'deny';
    event.message = message;
    return true;
  }

  async function after(event) {
    const tool = toolOf(event);
    const call = callKey(event);
    if (!call) return;
    refusals.delete(call);
    if (tool === 'read') {
      const pending = reads.get(call);
      reads.delete(call);
      if (!pending || event.status !== 'completed') return;
      const now = await hash(pending.absolute);
      // Only an unchanged file across the read proves the version the model saw.
      if (now !== null && now === pending.before) await remember(pending, now);
      else await forget(pending.key);
      return;
    }
    if (SHELL_TOOLS.has(tool)) {
      const before = shells.get(call);
      shells.delete(call);
      if (!before || event.status !== 'completed') return;
      const updates = (await Promise.all(before.map(async (file) => {
        const stamp = await fingerprint(file.absolute);
        if (stamp === null || stamp === file.stamp) return null;
        const digest = await hash(file.absolute);
        return digest === null ? null : { file, digest };
      }))).filter(Boolean);
      for (const { file, digest } of updates) {
        await remember(file, digest);
      }
      return;
    }
    if (!FILE_EDIT_TOOLS.has(tool)) return;
    const pending = writes.get(call);
    writes.delete(call);
    if (!pending || event.status !== 'completed') return;
    const now = await hash(pending.absolute);
    if (now !== null) await remember(pending, now);
    else await forget(pending.key);
  }

  return { before, evaluate, after };
}

/** OpenCode V2 local plugin. It needs no package import: a plain definition loads. */
export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const directories = new Map();
    const directoryFor = async (sessionId) => {
      if (directories.has(sessionId)) return directories.get(sessionId);
      let info = null;
      try {
        info = await ctx.session.get({ sessionID: sessionId });
      } catch { /* absolute paths still work */ }
      const directory = String(
        info?.location?.directory || info?.data?.location?.directory || info?.directory || '',
      );
      if (directory) directories.set(sessionId, directory);
      return directory;
    };
    const guard = createReadBeforeEditGuard({
      directoryFor,
      fallbackDirectory: String(ctx.location?.directory || ''),
      storage: ctx.storage || null,
    });
    await ctx.tool.hook('execute.before', (event) => guard.before(event));
    await ctx.permission.hook('evaluate', (event) => guard.evaluate(event));
    await ctx.tool.hook('execute.after', (event) => guard.after(event));
  },
};
