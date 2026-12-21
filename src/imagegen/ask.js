// Starting the renderer is a permission, not a side effect.
//
// The image tool needs ComfyUI up. When it is already running, nothing here happens: no
// card, no window, no question. When it is down, the operator is asked first — a launch
// opens a console window on their desktop and loads several gigabytes of model, and that
// is their machine, not the model's.
//
// The ask is the standard permission card (Allow, Reject, Reject With Reason, Stop Run),
// and it is armed like one when Auto-Permissions is on for the project: it counts down,
// and an operator who is watching can still take it back with Reject.
//
// "Always Allow" is the project's and lives in its `.project` folder, so it survives a
// restart and leaves with the folder. There is no memory check here: Glia allocates its
// model's memory, so a render is an ordinary permission and not a memory judgement.
//
// A registry, not a promise on the request: the card is drawn from `list()` on the next
// poll, the answer arrives on a different request, and the asking call is holding the
// line between the two.
import fs from 'node:fs';
import path from 'node:path';

/**
 * A project's "Always Allow" marker. It lives inside the project's own `.project`
 * folder, so a restart keeps the answer, a rename moves it with the folder and a
 * delete or wipe takes it away. Deleting the file revokes the grant.
 */
export const GRANT_FILE = path.join('.project', 'imagegen-allow');
export function grantFile(directory) {
  return path.join(String(directory || ''), GRANT_FILE);
}

export function createImagegenAsks({ notify = null, log = null, autoTerms = null } = {}) {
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
    entry.timer = null;
  }

  /**
   * Auto-Permissions, armed the moment the card exists. `autoTerms` is the gate's
   * answer to "would a card here be allowed on its own, and after how long": null
   * when the switch is off, a number of milliseconds otherwise, including zero,
   * which means the answer is already made.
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

  /** Ask the operator for a render. Resolves `{ allow, message }`. */
  function ask({
    why = '',
    directory = '',
    launch = '',
    running = false,
    count = 1,
    at = Date.now(),
  } = {}) {
    const id = `imagegen_${at.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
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
    };
    // The project's standing Always Allow answers with no card.
    if (entry.directory && hasGrant(entry.directory)) {
      log?.info?.(`image tool: allowed for this project already — ${entry.why}`);
      return Promise.resolve({ allow: true, message: '', granted: true });
    }
    // One card per turn. A model asked for three versions in one step; the operator
    // answered one card and should not be asked the same question twice more (8 Dec).
    // The grant is the answer they already gave, and it ends with the turn — see
    // clearTurn, which the engine's turn-end event calls.
    if (entry.directory && turnGranted.has(entry.directory)) {
      log?.info?.(`image tool: already allowed in this turn — ${entry.why}`);
      return Promise.resolve({ allow: true, message: '', turn: true });
    }
    const promise = new Promise((resolve) => { entry.resolve = resolve; });
    pending.set(id, entry);
    armAuto(entry, at);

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
    clearTimers(entry);
    pending.delete(id);
    if (allow && entry.directory) {
      // The rest of this turn rides on this answer; the next turn asks again unless
      // Always Allow was clicked for the project.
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
    return [...pending.values()].map(({ resolve, timer, ...entry }) => ({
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
      autoPermissionsAt: entry.autoAt,
      at: entry.at,
    }));
  }

  /**
   * The turn is over: the next render asks again unless the project has its Always Allow.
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
