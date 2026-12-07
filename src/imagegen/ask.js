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
// A registry, not a promise on the request: the card is drawn from `list()` on the next
// poll, the answer arrives on a different request, and the asking call is holding the
// line between the two.
export function createImagegenAsks({ notify = null, log = null, autoTerms = null } = {}) {
  const pending = new Map();
  // "Always Allow" on a render card means this project, until Synapse restarts. A render
  // loop is eight pictures; eight cards would teach the operator to allow without reading,
  // which is the opposite of what a permission is for.
  const granted = new Set();

  /**
   * Ask the operator to start ComfyUI. Resolves `{ allow, message }`.
   *
   * `autoTerms` is the gate's answer to "would a card here be allowed on its own, and
   * after how long" — null when the switch is off, a number of milliseconds otherwise,
   * including zero, which means the answer is already made.
   */
  function ask({ why = '', directory = '', launch = '', running = false, at = Date.now() } = {}) {
    const id = `imagegen_${at.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const entry = {
      id,
      why: String(why || 'render an image'),
      directory: String(directory || ''),
      launch: String(launch || ''),
      running: running === true,
      at,
      autoAt: null,
      timer: null,
    };
    if (entry.directory && granted.has(entry.directory)) {
      log?.info?.(`image tool: allowed for this project already — ${entry.why}`);
      return Promise.resolve({ allow: true, message: '', granted: true });
    }
    const promise = new Promise((resolve) => { entry.resolve = resolve; });
    pending.set(id, entry);

    const wait = autoTerms ? autoTerms(entry.directory) : null;
    if (wait !== null) {
      entry.autoAt = at + wait;
      const fire = () => {
        if (!pending.has(id)) return;
        log?.info?.(`image tool: starting the renderer without a click (Auto-Permissions)`);
        answer(id, { allow: true, message: '', auto: true });
      };
      if (wait === 0) queueMicrotask(fire);
      else {
        entry.timer = setTimeout(fire, wait);
        entry.timer.unref?.();
      }
    }

    // The project, never the prompt. A prompt is the operator's own text, it can name
    // people or describe work they would not put in a shared log, and this log is read by
    // anyone debugging the machine.
    const where = String(entry.directory || '').split(/[\\/]/).filter(Boolean).pop() || 'no project';
    log?.info?.(`image tool: asking for a render${entry.running ? '' : ' (renderer is down)'} in ${where}`);
    notify?.({ kind: 'imagegen-ask', type: 'imagegen.ask', id, why: entry.why, at });
    return promise;
  }

  /** The operator answered. An unknown id is a card that has already gone. */
  function answer(id, { allow = false, message = '', auto = false, always = false } = {}) {
    const entry = pending.get(id);
    if (!entry) return { ok: false, error: 'that ask is not open' };
    if (entry.timer) clearTimeout(entry.timer);
    pending.delete(id);
    if (always && allow && entry.directory) {
      granted.add(entry.directory);
      log?.info?.(`image tool: allowed for ${entry.directory} until restart`);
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
          `your GPU for about half a minute to make one image${entry.why ? ` — ${entry.why}` : ''}. ` +
          `Stop Run ends it the same as any other work.`
        : `Starting ComfyUI opens a console window on your desktop and loads the image model, which takes ` +
          `about twenty seconds before the render even begins, and then about half a minute for the ` +
          `picture${entry.why ? ` — ${entry.why}` : ''}. The window is yours to close.`,
      // The card names "a model", not the Architect: a worker can ask for this too, and a
      // tool call does not carry the session that made it (7 Dec, the screen card's lesson).
      imagegenAsk: true,
      // True when the renderer is down, so the card can say a window is about to open.
      imagegenLaunch: Boolean(entry.launch),
      autoPermissionsAt: entry.autoAt,
      at: entry.at,
    }));
  }

  /** Is a launch waiting on the operator? The stall clock must not call that a stall. */
  function holding() {
    return pending.size > 0;
  }

  return { ask, answer, list, holding, get size() { return pending.size; } };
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
