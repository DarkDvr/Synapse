// The screen: one project at a time may use it, and only because the operator
// said so.
//
// A worker that launches an app or photographs a window takes the mouse, the
// keyboard and the focus of whatever the operator was doing — a game, a sentence
// half typed. That is not a question about a file; it is "may I use your PC for a
// moment". So it is asked once, in the operator's own words, and the answer is a
// lease they can take back at any moment (5 Nov).
//
// The lease is machine-wide on purpose: there is one mouse and one keyboard. Timed
// tool asks and allowed shell permissions wait in the Resource Arbiter's FIFO line;
// one unanswered screen card at a time keeps the operator from receiving duplicates.
//
// It ends when the work that asked ends (the run), when the operator takes it back,
// when the worker says it is done with the screen, or when the time it asked for is
// over. Every ending is announced: the operator needs to know when their PC is theirs
// again.
//
// Two ways in, one lease. A permission card for a shell command that injects input
// (src/permissions.js asks with scope `desk`), and — since 7 Dec — `screen.ask`, a
// timed request a tool makes: the operator sees what it wants and for how long, and
// gives control for that long. The tools then hold the screen only for as long as
// they said, and they can be taken back at any moment.
import { normDir } from './paths.js';
import { SCREEN_RESOURCES } from './resource-arbiter.js';

/** What the tools may ask for, in seconds: short enough to be a loan, long enough
 *  for a click, a wait and another click. */
export const SCREEN_ASK_MIN_SEC = 5;
export const SCREEN_ASK_MAX_SEC = 120;
export const SCREEN_ASK_DEFAULT_SEC = 20;
/** How long the operator has to answer a request. An unanswered ask is a no. */
export const SCREEN_ASK_WAIT_MS = 60_000;

/**
 * Has the tool call that took the screen finished?
 *
 * The lease is about the call, not the run: a worker that clicks one button and
 * carries on must not keep the operator's mouse for the rest of a two-hour turn.
 * A call that is not in the transcript yet is not over — the poll will see it.
 */
export function screenCallOver(messages, callId) {
  if (!callId) return false;
  const part = (messages || [])
    .flatMap((message) => message?.parts || [])
    .find((p) => p?.type === 'tool' && p.id === callId);
  return Boolean(part && part.status && part.status !== 'running');
}

const clampSeconds = (value) => {
  const n = Math.round(Number(value) || 0);
  if (!Number.isFinite(n) || n <= 0) return SCREEN_ASK_DEFAULT_SEC;
  return Math.min(SCREEN_ASK_MAX_SEC, Math.max(SCREEN_ASK_MIN_SEC, n));
};

/** The program a timed lease was given for, compared without case. */
const sameApp = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

export function createDesk({ log = null, notify = null, getMessages = null, now = () => Date.now(), resourceArbiter = null } = {}) {
  let held = null; // { dir, key, role, task, sessionId, callId, at, until, reason, window }
  let screenResource = null; // opaque arbiter grant for screen + input; never exposed in held()
  // The lease is watched, not assumed: whoever asked may be a worker in a run or
  // the Architect's own turn, and only the transcript knows when the call is over.
  // Measured 6 Nov: a launch in a Single-mode chat held the badge for two and a
  // half minutes, because the per-call release only existed in the run loop.
  let watcher = 0;
  let expiry = 0;
  let pending = null; // { id, seconds, reason, window, at, resolve, timer, autoTimer, autoAt }
  let askCount = 0;

  function stopWatching() {
    if (watcher) clearInterval(watcher);
    watcher = 0;
  }

  function watch(lease) {
    stopWatching();
    if (!getMessages || !lease?.sessionId || !lease?.callId) return;
    let ticks = 0;
    watcher = setInterval(async () => {
      if (!held || held !== lease || (ticks += 1) > 1800) {
        stopWatching();
        return;
      }
      let messages = null;
      try {
        messages = await getMessages(lease.sessionId);
      } catch {
        return; // the engine is restarting; the next tick decides
      }
      if (screenCallOver(messages, lease.callId)) release('the call finished with the screen', lease.dir);
    }, 1000);
    watcher.unref?.();
  }

  const announce = (type, extra = {}) => {
    notify?.({
      kind: 'desk',
      type,
      desk: held ? { ...held } : null,
      ...extra,
      ts: now(),
    });
  };

  /** Is this project holding the screen right now? */
  const holds = (dir) => Boolean(held) && held.key === normDir(dir);

  /** The project that holds it, or null. */
  const holder = () => (held ? { ...held } : null);

  /** Is the screen held by anyone, whoever asked? The tools care; a project does not. */
  const busy = () => Boolean(held);

  /**
   * Give this project the screen. Refused when another project holds it: the
   * operator can only be using one of them.
   *
   * `until` is the deadline a timed request asked for; 0 means "until the work
   * finishes", which is the shell route's old contract.
   */
  function take({ dir = '', role = null, task = null, sessionId = null, callId = null, seconds = 0, reason = '', window = '', app = '' } = {}) {
    const key = normDir(dir);
    if (!key) return { ok: false, reason: 'no directory' };
    if (held && held.key !== key) {
      return { ok: false, reason: `${held.dir} already has the screen`, held: { ...held } };
    }
    const already = Boolean(held);
    if (!already && resourceArbiter) {
      const claimed = resourceArbiter.claim({
        resources: SCREEN_RESOURCES,
        owner: {
          kind: 'screen',
          label: task || role || (reason ? `${reason}` : dir ? `${String(dir).split(/[\\/]/).filter(Boolean).pop()} screen` : 'screen tool'),
          role,
          dir,
          sessionId,
          callId,
          reason,
        },
        holdMs: seconds ? Math.max(60_000, clampSeconds(seconds) * 1000 + 5000) : 24 * 60 * 60 * 1000,
      });
      if (!claimed.ok) return { ok: false, reason: claimed.reason || 'the screen resources are in use', held: claimed.holder || null };
      screenResource = claimed;
    }
    const at = held?.at || now();
    const until = already ? held.until : (seconds ? at + clampSeconds(seconds) * 1000 : 0);
    held = {
      dir, key, role, task, sessionId, callId: callId || held?.callId || null,
      at, until, reason, window, app: String(app || held?.app || '').trim().slice(0, 120),
    };
    watch(held);
    if (expiry) clearTimeout(expiry);
    if (until) {
      expiry = setTimeout(() => release('the time it asked for is over'), Math.max(0, until - now()));
      expiry.unref?.();
    }
    if (!already) {
      log?.info(`the screen was given to ${task || role || (reason ? `a tool (${reason})` : 'a worker')} (${dir})`);
      announce('desk.taken');
    }
    return { ok: true, already, held: { ...held } };
  }

  /** Give it back. `why` is the sentence the operator sees; `onlyDir` limits the
   *  release to that project, so a run ending cannot take another project's lease. */
  function release(why = '', onlyDir = null) {
    if (!held) return { ok: false, released: false };
    if (onlyDir && held.key !== normDir(onlyDir)) return { ok: false, released: false };
    stopWatching();
    if (expiry) clearTimeout(expiry);
    expiry = 0;
    const was = held;
    held = null;
    if (screenResource) {
      resourceArbiter?.release(screenResource.token, 'desk released the screen');
      screenResource = null;
    }
    log?.info(`the screen was released${why ? `: ${why}` : ''} (${was.dir})`);
    announce('desk.released', { why });
    return { ok: true, released: true, held: was };
  }

  /**
   * Queue for the screen resources, then install the same held record `take` makes.
   * The desk itself remains the authority for what the tools may do with the screen;
   * the arbiter decides when a timed screen request may begin.
   */
  async function takeQueued({
    dir = '', role = null, task = null, sessionId = null, callId = null,
    seconds = 0, reason = '', window = '', app = '', waitMs = SCREEN_ASK_WAIT_MS, signal = null,
  } = {}) {
    const key = normDir(dir);
    if (!key) return { ok: false, reason: 'no directory' };
    if (!resourceArbiter || held?.key === key) return take({ dir, role, task, sessionId, callId, seconds, reason, window, app });
    const grant = await resourceArbiter.request({
      resources: SCREEN_RESOURCES,
      owner: {
        kind: 'screen',
        label: task || role || reason || `${String(dir).split(/[\\/]/).filter(Boolean).pop()} screen tool`,
        role, dir, sessionId, callId, reason,
      },
      holdMs: seconds ? Math.max(60_000, clampSeconds(seconds) * 1000 + 5000) : 24 * 60 * 60 * 1000,
      waitMs,
      signal,
    });
    if (!grant.ok) return { ok: false, reason: grant.code === 'timeout' ? 'the screen stayed busy until the request expired' : grant.reason || 'the screen was not granted' };
    if (signal?.aborted) {
      resourceArbiter.release(grant.token, 'screen request was cancelled');
      return { ok: false, reason: 'the request was cancelled' };
    }
    // Another desk grant can only have ended while this queued request waited. Clear its
    // old bookkeeping; the arbiter's token is now the one authoritative permission.
    if (held && held.key !== key) {
      stopWatching();
      if (expiry) clearTimeout(expiry);
      expiry = 0;
      held = null;
    }
    screenResource = grant;
    const at = now();
    const until = seconds ? at + clampSeconds(seconds) * 1000 : 0;
    held = {
      dir, key, role, task, sessionId, callId, at, until, reason, window,
      app: String(app || '').trim().slice(0, 120),
    };
    watch(held);
    if (until) {
      expiry = setTimeout(() => release('the time it asked for is over'), Math.max(0, until - now()));
      expiry.unref?.();
    }
    log?.info(`the screen was given to ${task || role || (reason ? `a tool (${reason})` : 'a worker')} (${dir})`);
    announce('desk.taken');
    return { ok: true, already: false, held: { ...held } };
  }

  /** Arm or clear the Auto-Permissions answer on one open screen request. */
  function armAuto(entry, wait) {
    if (entry.autoTimer) clearTimeout(entry.autoTimer);
    entry.autoTimer = 0;
    entry.autoAt = null;
    entry.autoToken = (entry.autoToken || 0) + 1;
    if (wait === null || wait === undefined) return;
    const ms = Number(wait);
    if (!Number.isFinite(ms) || ms < 0) return;
    entry.autoAt = now() + ms;
    const token = entry.autoToken;
    const fire = () => {
      entry.autoTimer = 0;
      if (token !== entry.autoToken || !pending || pending.id !== entry.id) return;
      log?.info(`the screen request was allowed by Auto-Permissions after ${Math.round(ms / 1000)}s`);
      void answer(entry.id, true).catch?.(() => {});
    };
    if (ms === 0) queueMicrotask(fire);
    else {
      entry.autoTimer = setTimeout(fire, ms);
      entry.autoTimer.unref?.();
    }
  }

  /**
   * Ask for the screen for a number of seconds. Resolves with the lease or with the
   * reason it was not given — never with a guess.
   *
   * One ask at a time, machine-wide: two cards for one screen is the same question
   * twice, and the second answer would be about the first project.
   */
  function ask({ seconds = SCREEN_ASK_DEFAULT_SEC, reason = '', window = '', app = '', dir = '', signal = null, autoWait = null } = {}) {
    if (signal?.aborted) return Promise.resolve({ ok: false, reason: 'the screen request was cancelled' });
    // The expiry timer is unref'd, so a late call can catch a lease whose clock has
    // already run out. Treat it as over before deciding whether this is a reuse.
    if (held?.until && held.until <= now()) release('the time it asked for is over');
    // A project already holding a timed lease for this app keeps it. Moving to
    // another window of the same app (a dialog that is recreated per install) is
    // not another question for the operator, and it does not move the deadline.
    const key = normDir(dir);
    if (key && held?.key === key) {
      if (held.until && sameApp(app, held.app)) {
        if (window) held.window = String(window).slice(0, 160);
        if (reason) held.reason = String(reason).replace(/\s+/g, ' ').trim().slice(0, 200);
        if (app) held.app = String(app).trim().slice(0, 120);
        return Promise.resolve({
          ok: true,
          already: true,
          until: held.until,
          window: held.window,
          app: held.app,
          seconds: Math.max(0, Math.round((held.until - now()) / 1000)),
        });
      }
      const left = held.until ? Math.max(0, Math.round((held.until - now()) / 1000)) : 0;
      const forWhat = held.app ? ` for ${held.app}${held.window ? ` (“${held.window}”)` : ''}` : held.window ? ` (“${held.window}”)` : '';
      return Promise.resolve({
        ok: false,
        reason:
          `the screen is already leased to this project${forWhat}` +
          (held.until ? ` until it ends in about ${left} s` : '') +
          '. Finish with that lease or call release before asking for another window or app.',
      });
    }
    if (held && !resourceArbiter) {
      return Promise.resolve({ ok: false, reason: `${held.reason || 'a run'} already has the screen (${held.dir})` });
    }
    if (pending) return Promise.resolve({ ok: false, reason: 'another request is waiting for the screen' });
    const secs = clampSeconds(seconds);
    const auto = autoWait === null || autoWait === undefined ? null : Number(autoWait);
    const autoMs = auto !== null && Number.isFinite(auto) && auto >= 0 ? auto : null;
    // The no-answer timeout is the operator's door. A longer configured auto wait
    // must not close before the answer it is counting down to.
    const expiryMs = autoMs === null ? SCREEN_ASK_WAIT_MS : Math.max(SCREEN_ASK_WAIT_MS, autoMs + 5000);
    const id = `scr_${now().toString(36)}_${(askCount += 1).toString(36)}`;
    return new Promise((resolve) => {
      const entry = {
        id, seconds: secs,
        reason: String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 200),
        window: String(window || '').slice(0, 160),
        app: String(app || '').trim().slice(0, 120),
        dir: String(dir || '').slice(0, 1000),
        at: now(), resolve, timer: 0, autoTimer: 0, autoAt: null, autoToken: 0, signal, onAbort: null,
      };
      if (signal?.addEventListener) {
        entry.onAbort = () => {
          if (!pending || pending.id !== id) return;
          clearTimeout(pending.timer);
          if (pending.autoTimer) clearTimeout(pending.autoTimer);
          pending = null;
          entry.resolve({ ok: false, reason: 'the screen request was cancelled' });
          announce('screen.denied', { id, why: 'the caller withdrew' });
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      entry.timer = setTimeout(() => {
        pending = null;
        if (entry.autoTimer) clearTimeout(entry.autoTimer);
        entry.autoTimer = 0;
        if (entry.signal && entry.onAbort) entry.signal.removeEventListener?.('abort', entry.onAbort);
        entry.resolve({ ok: false, reason: 'no answer — the request expired' });
        announce('screen.denied', { id, why: 'no answer' });
      }, expiryMs);
      entry.timer.unref?.();
      pending = entry;
      if (autoMs !== null) armAuto(entry, autoMs);
      log?.info(`the screen was asked for ${secs}s${entry.reason ? `: ${entry.reason}` : ''}`);
      announce('screen.asked', { ask: { id, seconds: secs, reason: entry.reason, window: entry.window } });
    });
  }

  /** The operator's answer to an ask. `allow` gives the lease for its own seconds. */
  async function answer(id, allow) {
    if (!pending || pending.id !== id) return { ok: false, reason: 'that request is gone' };
    const entry = pending;
    pending = null;
    clearTimeout(entry.timer);
    if (entry.autoTimer) clearTimeout(entry.autoTimer);
    entry.autoTimer = 0;
    entry.autoToken = (entry.autoToken || 0) + 1;
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener?.('abort', entry.onAbort);
    if (!allow) {
      log?.info('the operator said no to the screen');
      entry.resolve({ ok: false, reason: 'the operator said no' });
      announce('screen.denied', { id, why: 'the operator said no' });
      return { ok: true, allowed: false };
    }
    const out = await takeQueued({
      dir: entry.dir || '<screen>',
      role: null,
      task: '',
      reason: entry.reason,
      window: entry.window,
      app: entry.app,
      seconds: entry.seconds,
      signal: entry.signal,
    });
    if (!out.ok) {
      entry.resolve({ ok: false, reason: out.reason });
      announce('screen.denied', { id, why: out.reason });
      return { ok: false, reason: out.reason };
    }
    // The tool is told the absolute deadline, not a count: a countdown it has to keep
    // is one it can get wrong, and the deadline is what the operator granted.
    const until = out.held.until;
    entry.resolve({ ok: true, id, until, seconds: entry.seconds, window: entry.window, app: entry.app, already: Boolean(out.already) });
    announce('screen.granted', { id, until, seconds: entry.seconds, window: entry.window });
    return { ok: true, allowed: true, until };
  }

  /** Arm or disarm an open screen request when the project's switch changes. */
  function setAutoForPending({ directory = '', enabled = false, wait = null } = {}) {
    if (!pending) return false;
    const key = normDir(directory || '');
    if (!key || normDir(pending.dir) !== key) return false;
    armAuto(pending, enabled ? wait : null);
    return true;
  }

  /** The ask as the permission card needs it: the same shape the gate's cards use. */
  function asks() {
    if (!pending) return [];
    const p = pending;
    const seconds = p.seconds;
    return [{
      requestId: p.id,
      sessionId: '',
      scope: 'desk',
      action: 'screen',
      // No role: a tool call does not carry the session that made it, and naming the
      // Architect for a worker's click would be a lie. The card says "A model".
      role: '',
      task: '',
      // The project that asked. The screen tool sends its project folder as `dir`;
      // without it the page could only draw the card in whichever chat was open, which
      // is how a screen request appeared in the wrong project (30 Dec).
      directory: p.dir && p.dir !== '<screen>' ? p.dir : '',
      resources: p.window ? [p.window] : [],
      reason:
        `Your mouse and keyboard for about ${seconds} second${seconds === 1 ? '' : 's'}` +
        `${p.reason ? `: ${p.reason}` : '.'}` +
        (p.window ? ` Window: ${p.window}.` : '') +
        ' The lease ends on its own when the time is up, and Take Back ends it sooner.',
      screenAsk: true,
      autoPermissionsAt: p.autoAt || null,
      at: p.at,
    }];
  }

  /** What a tool must know before it acts: is the screen still ours, and until when. */
  const lease = () => ({
    held: Boolean(held),
    until: held?.until || 0,
    window: held?.window || '',
    app: held?.app || '',
    dir: held?.dir || '',
    reason: held?.reason || '',
    remaining: held?.until ? Math.max(0, held.until - now()) : 0,
    asked: pending ? { id: pending.id, seconds: pending.seconds, reason: pending.reason, window: pending.window } : null,
  });

  return {
    take,
    takeQueued,
    release,
    ask,
    answer,
    asks,
    setAutoForPending,
    lease,
    holds,
    holder,
    busy,
    state: () => ({ desk: held ? { ...held } : null, ask: pending ? { ...pending, resolve: undefined } : null }),
  };
}
