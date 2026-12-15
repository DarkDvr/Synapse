// Starting the renderer is a permission, not a side effect.
//
// The image tool needs ComfyUI up. When it is already running, nothing here happens: no
// card, no window, no question. When it is down, the operator is asked first — a launch
// opens a console window on their desktop and loads several gigabytes of model, and that
// is their machine, not the model's.
//
// The ask is the same card the screen lease uses (Allow, Reject, Reject With Reason,
// Stop Run), and it is armed like one when Auto-Permissions is on for the project: it
// counts down, and an operator who is watching can still take it back with Reject.
//
// **The card can be full.** A render needs ~7 GB of free video memory, and an allow that
// would fail inside ComfyUI is a permission the harness should not have offered. So a card
// that arrives when the driver says there is less than that is not answerable: Allow and
// Always Allow are refused (here as well as on the page), Auto-Permissions does not arm it
// — it would have to answer the same "no" — and a five-minute clock runs, after which the
// answer is a denial with a sentence the model can act on. The card is re-read while it
// waits, so freeing memory makes it answerable again instead of wasting the wait.
//
// A registry, not a promise on the request: the card is drawn from `list()` on the next
// poll, the answer arrives on a different request, and the asking call is holding the
// line between the two.
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_MIN_FREE_GB, readFreeVram } from './vram.js';

/** How long a full card waits before the answer is a denial. */
export const BLOCK_WAIT_MS = 5 * 60_000;
/** How often the card is re-read while it waits. One process start, ~30–45 ms. */
export const BLOCK_POLL_MS = 5000;

/**
 * A project's "Always Allow" marker. It lives inside the project's own `.project`
 * folder, so a restart keeps the answer, a rename moves it with the folder and a
 * delete or wipe takes it away. Deleting the file revokes the grant.
 */
export const GRANT_FILE = path.join('.project', 'imagegen-allow');
export function grantFile(directory) {
  return path.join(String(directory || ''), GRANT_FILE);
}

export function createImagegenAsks({
  notify = null,
  log = null,
  autoTerms = null,
  readVram = readFreeVram,
  blockMs = BLOCK_WAIT_MS,
  pollMs = BLOCK_POLL_MS,
} = {}) {
  const pending = new Map();
  // "Always Allow" on a render card is the project's, written to its `.project` folder so
  // it survives a restart. A render loop is eight pictures; eight cards would teach the
  // operator to allow without reading, which is the opposite of what a permission is for.
  // The set is only the fallback for a folder the marker could not be written to.
  const granted = new Set();
  const grantKey = (directory) => path.resolve(String(directory || '')).toLowerCase();
  // Allowed for the rest of the turn that asked: one card for a batch, cleared when the
  // model's turn ends. A project grant lives in the folder; this one lives until `idle`.
  const turnGranted = new Set();

  function hasGrant(directory) {
    if (!directory) return false;
    if (granted.has(grantKey(directory))) return true;
    try {
      return fs.existsSync(grantFile(directory));
    } catch {
      // An unreadable folder is not a grant: asking again is the safe half.
      return false;
    }
  }

  function keepGrant(directory) {
    try {
      const file = grantFile(directory);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${new Date().toISOString()}\n`, 'utf8');
      return true;
    } catch (err) {
      granted.add(grantKey(directory));
      log?.warn?.(`image tool: could not save Always Allow for this project: ${err.message}`);
      return false;
    }
  }

  function clearTimers(entry) {
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.denyTimer) clearTimeout(entry.denyTimer);
    if (entry.poll) clearInterval(entry.poll);
    entry.timer = null;
    entry.denyTimer = null;
    entry.poll = null;
  }

  /**
   * Auto-Permissions, armed the moment the card exists — or the moment it stops being
   * full. `autoTerms` is the gate's answer to "would a card here be allowed on its own,
   * and after how long": null when the switch is off, a number of milliseconds otherwise,
   * including zero, which means the answer is already made.
   */
  function armAuto(entry, at) {
    const wait = autoTerms ? autoTerms(entry.directory) : null;
    if (wait === null) return;
    entry.autoAt = at + wait;
    const fire = () => {
      if (!pending.has(entry.id)) return;
      log?.info?.('image tool: starting the renderer without a click (Auto-Permissions)');
      answer(entry.id, { allow: true, message: '', auto: true });
    };
    if (wait === 0) queueMicrotask(fire);
    else {
      entry.timer = setTimeout(fire, wait);
      entry.timer.unref?.();
    }
  }

  /** The card has room again: answerable, and armed if the project's switch is on. */
  function unlock(id) {
    const entry = pending.get(id);
    if (!entry?.blocked) return;
    entry.blocked = null;
    if (entry.denyTimer) clearTimeout(entry.denyTimer);
    if (entry.poll) clearInterval(entry.poll);
    entry.denyTimer = null;
    entry.poll = null;
    log?.info?.('image tool: the card has room now — a render may be allowed');
    // The memory check has passed: a standing Always Allow for this project answers it
    // now, with no click — the same result as an ask that arrived with room to spare.
    if (hasGrant(entry.directory)) {
      log?.info?.(`image tool: allowed for this project already — ${entry.why}`);
      answer(id, { allow: true, message: '' });
      return;
    }
    armAuto(entry, Date.now());
  }

  /** Five minutes of a full card: the answer is a denial, and it says what it was. */
  function denyFull(id) {
    const entry = pending.get(id);
    if (!entry?.blocked) return;
    const freeGb = entry.blocked.freeGb;
    clearTimers(entry);
    pending.delete(id);
    log?.info?.(`image tool: ${freeGb} GB free for five minutes — denied without a click`);
    notify?.({ kind: 'imagegen-ask', type: 'imagegen.answered', id, allow: false, auto: true, at: Date.now() });
    entry.resolve({ allow: false, message: '', expired: true, blocked: true, freeGb });
  }

  /**
   * Ask the operator for a render. Resolves `{ allow, message }`, or — when the card was
   * full and the wait ran out — `{ allow: false, expired: true, blocked: true, freeGb }`.
   */
  function ask({
    why = '',
    directory = '',
    launch = '',
    running = false,
    freeGb = null,
    minFreeGb = DEFAULT_MIN_FREE_GB,
    count = 1,
    // The renderer is already running, so the number above is the warm one: the card says
    // so, or it reads as a shortfall the operator can see is not there.
    warm = false,
    at = Date.now(),
  } = {}) {
    const id = `imagegen_${at.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const need = Number.isFinite(Number(minFreeGb)) ? Number(minFreeGb) : DEFAULT_MIN_FREE_GB;
    const low = Number.isFinite(freeGb) && freeGb < need;
    const batch = Math.max(1, Math.floor(Number(count) || 1));
    const entry = {
      id,
      why: String(why || 'render an image'),
      count: batch,
      directory: String(directory || ''),
      launch: String(launch || ''),
      running: running === true,
      at,
      autoAt: null,
      timer: null,
      denyTimer: null,
      poll: null,
      blocked: low ? { freeGb, minGb: need, denyAt: at + blockMs, warm: Boolean(warm) } : null,
    };
    // The memory check comes first: a standing Always Allow answers the ask with no card
    // only when the card has room. When it is full, the card below is still drawn and
    // unlock() answers it with the grant once memory is freed.
    if (!entry.blocked && entry.directory && hasGrant(entry.directory)) {
      log?.info?.(`image tool: allowed for this project already — ${entry.why}`);
      return Promise.resolve({ allow: true, message: '', granted: true });
    }
    // One card per turn. A model asked for three versions in one step; the operator
    // answered one card and should not be asked the same question twice more (8 Dec).
    // The grant is the answer they already gave, and it ends with the turn — see
    // clearTurn, which the engine's turn-end event calls. It is deliberately checked
    // before the full-card rule: the renderer is already loaded by the first render, so
    // the memory it holds is the render's own, not room somebody else took.
    if (entry.directory && turnGranted.has(entry.directory)) {
      log?.info?.(`image tool: already allowed in this turn — ${entry.why}`);
      return Promise.resolve({ allow: true, message: '', turn: true });
    }
    const promise = new Promise((resolve) => { entry.resolve = resolve; });
    pending.set(id, entry);

    if (entry.blocked) {
      // Not answerable yet, and not armed for auto: the five minutes are the operator's
      // chance to free memory, and the card is re-read while they do.
      entry.denyTimer = setTimeout(() => denyFull(id), blockMs);
      entry.denyTimer.unref?.();
      entry.poll = setInterval(() => {
        const now = readVram();
        // Against this card's own number, not the default: the operator may have lowered
        // the requirement since the card was drawn.
        if (now && Number(now.freeGb) >= entry.blocked.minGb) unlock(id);
      }, pollMs);
      entry.poll.unref?.();
      log?.info?.(
        `image tool: holding the card — ${entry.blocked.freeGb} GB free, ${entry.blocked.minGb} GB needed for a render`,
      );
    } else {
      armAuto(entry, at);
    }

    // The project, never the prompt. A prompt is the operator's own text, it can name
    // people or describe work they would not put in a shared log, and this log is read by
    // anyone debugging the machine.
    const where = String(entry.directory || '').split(/[\\/]/).filter(Boolean).pop() || 'no project';
    log?.info?.(
      `image tool: asking for ${entry.count > 1 ? `${entry.count} renders` : 'a render'}` +
        `${entry.running ? '' : ' (renderer is down)'} in ${where}`,
    );
    notify?.({ kind: 'imagegen-ask', type: 'imagegen.ask', id, why: entry.why, at });
    return promise;
  }

  /** The operator answered. An unknown id is a card that has already gone. */
  function answer(id, { allow = false, message = '', auto = false, always = false } = {}) {
    const entry = pending.get(id);
    if (!entry) return { ok: false, error: 'that ask is not open' };
    // The page disables the buttons; a stale tab or a script does not. Ask the driver
    // again before the click is believed — a click that would fail inside ComfyUI is the
    // exact thing this card exists to prevent.
    if (allow && entry.blocked) {
      const now = readVram();
      if (now && Number(now.freeGb) < entry.blocked.minGb) {
        return {
          ok: false,
          open: true,
          error: `Not now: the card has ${now.freeGb} GB free and a render needs ${entry.blocked.minGb} GB.`,
        };
      }
      unlock(id);
    }
    clearTimers(entry);
    pending.delete(id);
    if (allow && entry.directory) {
      // The rest of this turn rides on this answer; the next turn asks again.
      turnGranted.add(entry.directory);
    }
    if (always && allow && entry.directory) {
      const saved = keepGrant(entry.directory);
      log?.info?.(`image tool: allowed for ${entry.directory} from now on${saved ? '' : ' (not saved to disk)'}`);
    }
    notify?.({ kind: 'imagegen-ask', type: 'imagegen.answered', id, allow: Boolean(allow), auto, at: Date.now() });
    entry.resolve({ allow: Boolean(allow), message: String(message || '') });
    return { ok: true };
  }

  /** The asks as the permission card needs them: the same fields the engine's carry. */
  function list() {
    return [...pending.values()].map(({ resolve, timer, denyTimer, poll, ...entry }) => ({
      requestId: entry.id,
      scope: 'imagegen',
      // Not "launch": most renders never start anything, and the toast says
      // "<who> is waiting on <action>".
      action: 'image',
      role: null,
      task: null,
      // Which chat the card belongs to. A card that cannot name its chat is drawn in
      // whichever one is open (20 Nov).
      directory: entry.directory || '',
      resources: entry.launch ? [entry.launch] : [],
      reason: entry.running
        ? `The renderer is already running, so nothing is opened and nothing new is started. This is ` +
          `your GPU for ${entry.count > 1 ? 'a few minutes' : 'a minute or two'} to make ` +
          `${entry.count > 1 ? `${entry.count} images` : 'one image'}${entry.why ? ` — ${entry.why}` : ''}. ` +
          `Stop Run ends it the same as any other work.`
        : `Starting ComfyUI opens a console window on your desktop and loads the image model, which takes ` +
          `about twenty seconds before the render even begins, and then ` +
          `${entry.count > 1 ? 'a few minutes for the pictures' : 'a minute or two for the picture'}` +
          `${entry.why ? ` — ${entry.why}` : ''}. ` +
          'The window is yours to close.',
      // The card names "a model", not the Architect: a worker can ask for this too, and a
      // tool call does not carry the session that made it (7 Dec, the screen card's lesson).
      imagegenAsk: true,
      // True when the renderer is down, so the card can say a window is about to open.
      imagegenLaunch: Boolean(entry.launch),
      // A full card: the page disables the allows and shows what it is short of, and the
      // clock below is when the answer becomes a denial.
      imagegenBlocked: entry.blocked
        ? { freeGb: entry.blocked.freeGb, minGb: entry.blocked.minGb, denyAt: entry.blocked.denyAt, warm: Boolean(entry.blocked.warm) }
        : null,
      // Null while the card is full: Auto-Permissions would have to answer the same "no".
      autoPermissionsAt: entry.blocked ? null : entry.autoAt,
      at: entry.at,
    }));
  }

  /**
   * The turn is over: the next render asks again.
   *
   * `directory` is the project the finished session belongs to. An empty one clears every
   * grant — the caller could not place the session, and asking again is the safe half of
   * that mistake.
   */
  function clearTurn(directory) {
    const dir = String(directory || '');
    if (dir) turnGranted.delete(dir);
    else turnGranted.clear();
  }

  /** Is a launch waiting on the operator? The stall clock must not call that a stall. */
  function holding() {
    return pending.size > 0;
  }

  return { ask, answer, list, clearTurn, holding, get size() { return pending.size; } };
}

// One registry per process, created by the API (it owns the notify channel).
let shared = null;

export function configureImagegenAsks(options) {
  shared = createImagegenAsks(options);
  return shared;
}

export function imagegenAsks() {
  return shared;
}

export function imagegenAskHolding() {
  return Boolean(shared?.holding());
}
