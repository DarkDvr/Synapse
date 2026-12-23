// The stopwatches: one per role card, one for the session, on a single interval.
//
// They are persisted per chat in localStorage, because a stopwatch that resets when
// the page reloads is a stopwatch that lies about how long a turn took. One interval
// for all of them: HH:MM:SS needs a second's resolution, and a text node per tick
// costs nothing measurable.
//
// One thing comes from app.js: the status line's "last event" age, which shares the
// tick.
import { state } from './state.js';
import { $ } from './dom.js';
import { hhmmss } from './format.js';
import { currentRun } from './run-view.js';
import { isBusy } from './projects.js';
import { paintRates } from './rate-view.js';
import { durationText } from './compact-row.js';


const missing = (name) => () => {
  throw new Error(`clocks.js: ${name} was not wired at boot`);
};
const wired = { renderLastEventAge: missing('renderLastEventAge') };

/** Hand this module the one thing that lives in app.js. Called once, at boot. */
export function clocksWiring(fns) {
  Object.assign(wired, fns);
}

// ── clocks ──────────────────────────────────────────────────────
// The role cards' stopwatches (the current stretch and this session's total) plus
// the plan's own working total. The plan clock runs while any role is working,
// pauses on idle, and belongs to task t1's identity; it is kept here beside the
// session and role totals so a reload does not restart it.
//
// Deliberately client-side and derived from what is already on screen — a live
// run for a worker, the open turn for the Architect — because the server has no
// opinion about "working" that the cards do not already show. Totals are kept in
// localStorage per session, so a reload restores them; the current interval is
// restarted from now on load, since time spent with the page closed is not time
// we can honestly claim to have measured.

export const clockKey = (id) => `synapse.clocks.${id}`;

export function loadClocks(sessionId) {
  const c = {
    sessionId: sessionId || null,
    session: { ms: 0, since: null, last: 0 },
    plan: { ms: 0, since: null, key: '', bornAt: 0, spentBase: 0 },
    roles: {},
    ticks: 0,
    at: 0,
  };
  if (!sessionId) return c;
  try {
    const raw = JSON.parse(localStorage.getItem(clockKey(sessionId)) || 'null');
    if (raw && typeof raw === 'object') {
      c.session.ms = Math.max(0, Number(raw.session?.ms) || 0);
      // `since` is absolute: the turn may have started before the page was closed or
      // before this project was opened. Keeping it is what lets the time away count
      // (16 Nov). A stale one is reconciled against the transcript on open.
      c.session.since = Number(raw.session?.since) || null;
      c.session.last = Math.max(0, Number(raw.session?.last) || 0);
      c.at = Math.max(0, Number(raw.at) || 0);
      c.plan.ms = Math.max(0, Number(raw.plan?.ms) || 0);
      c.plan.since = Number(raw.plan?.since) || null;
      // `key` is new here. An older page stored only bornAt beside ms/since; that
      // record is adopted once when bornAt matches the loaded plan.
      c.plan.key = String(raw.plan?.key || '');
      c.plan.bornAt = Number(raw.plan?.bornAt) || 0;
      // Server-recorded work that belonged to an earlier plan with the same file.
      // It is subtracted from the current recorded total so a rewritten plan can
      // start its own total at zero.
      c.plan.spentBase = Math.max(0, Number(raw.plan?.spentBase) || 0);
      for (const [role, v] of Object.entries(raw.roles || {})) {
        c.roles[role] = {
          ms: Math.max(0, Number(v?.ms) || 0),
          since: Number(v?.since) || null,
          last: Math.max(0, Number(v?.last) || 0),
          pausedMs: Math.max(0, Number(v?.pausedMs) || 0),
          waitSince: Number(v?.waitSince) || null,
          runKey: String(v?.runKey || ''),
        };
      }
    }
  } catch { /* a corrupt stopwatch is not worth an error */ }
  return c;
}

/** Write the reading now; called on a transition, on a timer, and before a page goes. */
export function flushClocks() {
  saveClocks();
}

function saveClocks() {
  const c = state.clocks;
  if (!c?.sessionId) return;
  try {
    const roles = {};
    for (const [role, v] of Object.entries(c.roles)) {
      roles[role] = {
        ms: v.ms,
        since: v.since,
        last: v.last,
        pausedMs: v.pausedMs || 0,
        waitSince: v.waitSince || null,
        runKey: v.runKey || '',
      };
    }
    c.at = Date.now();
    localStorage.setItem(
      clockKey(c.sessionId),
      JSON.stringify({
        session: { ms: c.session.ms, since: c.session.since, last: c.session.last },
        plan: {
          ms: c.plan?.ms || 0,
          since: c.plan?.since || null,
          key: c.plan?.key || '',
          bornAt: c.plan?.bornAt || 0,
          spentBase: c.plan?.spentBase || 0,
        },
        roles,
        at: c.at,
      }),
    );
  } catch { /* full or blocked storage must not break a turn */ }
}

/** Is this card doing work right now? The same reading its dot uses. */
export function roleIsWorking(role) {
  const run = currentRun();
  const waiting = (sessionId) => Boolean(sessionId) && (
    (state.forms || []).some((form) => form.sessionId === sessionId) ||
    (state.permissions || []).some((perm) => perm.sessionId === sessionId)
  );
  if (role === 'architect') {
    // Waiting on the operator is not work, and neither is waiting on a worker —
    // the worker's own card is the one that should be counting.
    if (waiting(state.sessionId)) return false;
    if (run) return false;
    return isBusy(state.sessionId) || state.busy === true;
  }
  if (!run || run.role !== role) return false;
  // A worker stopped on its own question or permission card is waiting, exactly as
  // its card says. The card used to look only for a form, and it compared the form's
  // session with the *open* chat, so a worker's permission kept its clock running
  // while the operator was looking at the card (16 Nov).
  return !waiting(run.workerId);
}

/**
 * The identity the plan timer belongs to: task t1's title.
 *
 * Status, note, role and the rest of t1's fields change as the work proceeds and
 * must not touch the clock. A new plan gives t1 a different title, and that is
 * the one event that resets it. `null` means the page does not know this chat's
 * plan yet (still loading, or the previous chat's plan); it must not reset.
 */
export function planResetKey(planState = state.planState) {
  if (!planState || typeof planState !== 'object') return null;
  if (planState.sessionId && state.sessionId && planState.sessionId !== state.sessionId) return null;
  const tasks = planState.plan?.tasks;
  if (!Array.isArray(tasks) || !tasks.length) return '';
  const first = tasks.find((task) => String(task?.id || '') === 't1');
  if (!first) return '';
  return `t1:${String(first.title || '').replace(/\s+/g, ' ').trim()}`;
}

/**
 * Work already on record for the open plan's tasks.
 *
 * This is a floor for the clock, not only a first-run seed. A browser is not
 * always looking at the project while its workers run: the plan may be created
 * in the background, or the operator may switch away. The recorded work is then
 * the only truthful measure, and it must lift the saved total even when an older
 * page already wrote an empty plan accumulator. Architect time observed on the
 * page can stand above the floor, but the clock never shows less than the work
 * the server recorded for this plan.
 */
export function recordedPlanWorkMs(planState = state.planState) {
  const tasks = Array.isArray(planState?.plan?.tasks) ? planState.plan.tasks : [];
  const spent = planState?.spent && typeof planState.spent === 'object' ? planState.spent : {};
  let total = 0;
  for (const task of tasks) {
    const ms = Number(spent[String(task?.id || '')]);
    if (Number.isFinite(ms) && ms > 0) total += ms;
  }
  return total;
}

/**
 * Advance the plan's working total for one tick.
 *
 * - While any role is active: a single `since` interval runs from the first tick.
 * - With no role active: the interval is banked into `ms` and stops.
 * - When t1's identity changes: the total and interval start again at zero; if a
 *   role is working right now, the new interval starts at this tick. Recorded
 *   work already in the ledger at that moment belongs to the previous plan;
 *   `spentBase` keeps it out of the new total.
 * - In every case the recorded work not already excluded by `spentBase` is a
 *   floor: if the page was closed or on another project while a worker ran, the
 *   total rises to include what the server recorded. Any visible running
 *   interval is kept on top, so observing Architect work is not lost.
 * - While the plan is unknown (a page still loading it): touch nothing.
 *
 * Pure, so all four rules are tested without a browser. Returns whether anything
 * changed so the caller knows to persist it.
 */
export function advancePlanClock(
  rec,
  { key = null, working = false, bornAt = 0, seedMs = 0, now = Date.now() } = {},
) {
  if (!rec || key === null) return false;
  let changed = false;
  const oldBorn = Number(rec.bornAt) || 0;
  const born = Number(bornAt) || 0;
  // An empty key is a plan that has not been written yet (the record was started
  // while the plan was empty), or the previous active-time record. Adopt it when
  // its bornAt belongs to this same file; a fresh record (no bornAt) is adopted
  // too. This is what lets a plan clock survive being first saved with no tasks.
  const adopting = !rec.key && (oldBorn === born || !oldBorn || !born);
  const same = key ? rec.key === key || adopting : rec.key === '';
  const recorded = Math.max(0, Number(seedMs) || 0);
  const base = Math.max(0, Number(rec.spentBase) || 0);
  if (!same) {
    rec.ms = 0;
    rec.since = null;
    // The work already on record when a plan is replaced belongs to the old
    // plan. A first plan (previous key empty) keeps the full recorded total.
    const nextBase = key && rec.key ? recorded : 0;
    if (base !== nextBase) {
      rec.spentBase = nextBase;
    }
    changed = true;
  }
  if (rec.key !== key) {
    rec.key = key;
    changed = true;
  }
  if (oldBorn !== born) {
    rec.bornAt = born;
    changed = true;
  }
  if (key && working) {
    if (!rec.since) {
      rec.since = now;
      changed = true;
    }
  } else if (rec.since) {
    rec.ms += Math.max(0, now - rec.since);
    rec.since = null;
    changed = true;
  }
  // Reconcile with the server's recorded work for this plan. Keep any running
  // interval on top: if the recorded floor is higher than what this page has
  // banked plus its current stretch, raise the banked total so the displayed
  // number is exactly the floor now and keeps moving from there.
  const credit = Math.max(0, recorded - Math.max(0, Number(rec.spentBase) || 0));
  const running = rec.since ? Math.max(0, now - rec.since) : 0;
  if (key && credit > rec.ms + running) {
    rec.ms = Math.max(0, credit - running);
    changed = true;
  }
  return changed;
}

/**
 * Advance one role's stopwatch, whether or not its card is on screen.
 *
 * The clock used to be driven by the cards in the DOM, so switching to another project
 * stopped it: the reading belonged to a chat that was no longer displayed, and the time
 * spent looking elsewhere was lost (12 Nov). Now the reading is tied to the *session*:
 * it stops only when that session stops working, and a visit to another chat leaves it
 * alone — the card shows the full time when you come back.
 *
 * Pure, so the rule can be tested without a page.
 */
export function advanceClock(rec, { sessionId = null, busy = false, busySince = null, endedAt = null, now = Date.now() } = {}) {
  let changed = false;
  if (busy) {
    // Start where the session became busy, not when this page noticed: a turn that began
    // before the page was opened still reads its true length.
    if (!rec.since) { rec.since = Number(busySince) || now; changed = true; }
    if (rec.sessionId !== sessionId) { rec.sessionId = sessionId; changed = true; }
    return changed;
  }
  // Not busy for the chat on screen. If the open reading belongs to another chat, leave
  // it: that chat may be working while we look elsewhere.
  if (rec.since && rec.sessionId === sessionId) {
    // The transcript knows when the turn really ended; a page that opens after a
    // project finished behind it would otherwise bill the time it was closed (16 Nov).
    const end = Number(endedAt) >= rec.since ? Number(endedAt) : now;
    rec.last = Math.max(0, end - rec.since);
    rec.ms += rec.last;
    rec.since = null;
    changed = true;
  }
  return changed;
}

/**
 * A rough total for a chat whose stopwatch was never written down: the sum of the
 * completed assistant turns the transcript still holds. Used only when a project has
 * no saved reading at all — a chat that ran entirely in the background can still show
 * that it did some work when it is first opened (16 Nov).
 */
export function transcriptWorkMs(messages = []) {
  let total = 0;
  for (const m of messages) {
    if (m?.type !== 'assistant' || !m.completed) continue;
    const started = Number(m.created) || 0;
    const ended = Number(m.completed) || 0;
    if (started && ended > started) total += ended - started;
  }
  return total;
}

/**
 * Close a stopwatch whose chat finished while this page was elsewhere or closed.
 *
 * The transcript's last completed assistant message is the honest end time; the last
 * local save is the fallback when there is no such message. Without this, opening a
 * project after its turn finished billed the downtime as work (16 Nov).
 */
export function reconcileClocks({ busy = false, endedAt = null, fallbackMs = 0, now = Date.now() } = {}) {
  const c = state.clocks;
  if (!c) return;
  let changed = false;
  // A chat never opened while it worked has no saved `since`; the transcript's own turn
  // lengths are the only honest record left.
  if (Number(fallbackMs) > 0) {
    for (const rec of [c.session, c.roles.architect]) {
      if (rec && !rec.since && !rec.ms) {
        rec.ms = Number(fallbackMs);
        rec.last = Number(fallbackMs);
        changed = true;
      }
    }
  }
  if (busy) {
    if (changed) {
      saveClocks();
      paintClocks(now);
    }
    return;
  }
  const known = Number(endedAt) || 0;
  const saved = Number(c.at) || 0;
  for (const rec of [c.session, c.roles.architect, c.plan]) {
    if (!rec?.since) continue;
    const end = known >= rec.since ? known : saved >= rec.since ? saved : now;
    rec.last = Math.max(0, end - rec.since);
    rec.ms += rec.last;
    rec.since = null;
    changed = true;
  }
  if (changed) {
    saveClocks();
    paintClocks(now);
  }
}


export function tickClocks() {
  const now = Date.now();
  wired.renderLastEventAge();
  // The lease clock: a plain text update, no rebuild. At zero it says so — a card that
  // still says "00:00:00" reads as a broken countdown rather than as a lease that ended.
  for (const el of document.querySelectorAll('[data-lease-until]')) {
    const until = Number(el.dataset.leaseUntil) || 0;
    const text = until > now ? hhmmss(until - now) : 'ended';
    if (el.textContent !== text) el.textContent = text;
  }
  // A model's own alarm: the same trick, a different word. "ended" is right for a
  // lease (the screen is given back) and wrong for a timer (the wake is next).
  for (const el of document.querySelectorAll('[data-timer-at]')) {
    const at = Number(el.dataset.timerAt) || 0;
    const text = at > now ? `wake in ${hhmmss(at - now)}` : 'due';
    if (el.textContent !== text) el.textContent = text;
  }
  // The shutdown countdown: seconds left before the machine goes. It says 0:00 rather
  // than a word, because the number is the fact — and the modal is what says "now".
  for (const el of document.querySelectorAll('[data-power-at]')) {
    const at = Number(el.dataset.powerAt) || 0;
    const text = hhmmss(Math.max(0, at - now));
    if (el.textContent !== text) el.textContent = text;
  }
  // The plan's per-step stopwatches, before the early return below: they are
  // driven by the harness's run records (data-ms) plus this run's start, so they
  // do not depend on the card clocks existing yet.
  for (const el of document.querySelectorAll('.plan-spent')) {
    // A settled step has no stopwatch: "not run" is the fact, and ticking it back
    // to 00:00:00 (and re-hiding it) undid the sentence a second after it appeared.
    if (el.dataset.settled) continue;
    const base = Number(el.dataset.ms) || 0;
    const since = Number(el.dataset.since) || 0;
    const ms = base + (since ? now - since : 0);
    el.classList.toggle('is-zero', ms === 0);
    const text = hhmmss(ms);
    if (el.textContent !== text) el.textContent = text;
  }
  // A running compaction's clock. Its seconds must move every second: the row is
  // part of the transcript, and that render is skipped while nothing else changes —
  // so the text is updated here instead, in place.
  for (const el of document.querySelectorAll('[data-compact-since]')) {
    const since = Number(el.dataset.compactSince) || 0;
    const text = durationText(Math.max(0, now - since));
    if (el.textContent !== text) el.textContent = text;
  }
  const c = state.clocks;
  if (!c) return;
  let changed = false;
  let anyWorking = false;

  // The Architect's clock follows its *session*, not the cards on screen: a different
  // project in the panel must not stop it (12 Nov).
  const arch = (c.roles.architect ||= { ms: 0, since: null, last: 0 });
  const open = state.sessionId;
  const archBusy = Boolean(open) && roleIsWorking('architect');
  if (advanceClock(arch, { sessionId: open, busy: archBusy, busySince: state.busySince?.get(open), now })) changed = true;
  if (archBusy) anyWorking = true;

  for (const card of document.querySelectorAll('#topology .role-card')) {
    const role = card.dataset.role;
    // The Architect was advanced above, from the session rather than from this card.
    if (role === 'architect') continue;
    const working = roleIsWorking(role);
    const live = currentRun();
    const runKey = live && live.role === role ? `${live.task}|${Number(live.startedAt) || 0}` : '';
    const rec = (c.roles[role] ||= { ms: 0, since: null, last: 0, pausedMs: 0, waitSince: null, runKey: '' });
    // A new run starts with no pause behind it; the same run keeps the pause already
    // accumulated (a page reload in the middle of a permission card).
    if (rec.runKey !== runKey) {
      rec.runKey = runKey;
      rec.pausedMs = 0;
      rec.waitSince = null;
      changed = true;
    }
    if (runKey) {
      if (!working && !rec.waitSince) {
        rec.waitSince = now;
        changed = true;
      } else if (working && rec.waitSince) {
        rec.pausedMs += Math.max(0, now - rec.waitSince);
        rec.waitSince = null;
        changed = true;
      }
    }
    if (working) anyWorking = true;
    if (working && !rec.since) rec.since = now;
    else if (!working && rec.since) {
      rec.last = now - rec.since;
      rec.ms += rec.last;
      rec.since = null;
      changed = true;
    }
  }

  // The session clock is the union of the cards: it runs while any of them works,
  // so it is stopped by a question, by a permission prompt, and by a finished
  // project — all of which show as "nobody is working" on the cards themselves.
  if (anyWorking && !c.session.since) c.session.since = now;
  else if (!anyWorking && c.session.since) {
    c.session.ms += now - c.session.since;
    c.session.since = null;
    changed = true;
  }

  // The plan's working total follows the same union of active roles. Its reset
  // is task t1's identity, not the file's timestamps and not a page load.
  const plan = (c.plan ||= { ms: 0, since: null, key: '', bornAt: 0 });
  if (
    advancePlanClock(plan, {
      key: planResetKey(),
      working: anyWorking,
      bornAt: Number(state.planState?.bornAt) || 0,
      seedMs: recordedPlanWorkMs(),
      now,
    })
  ) changed = true;

  paintClocks(now);
  // Persist on a real transition, and every so often while running: the totals
  // only move at transitions, so this is a handful of writes per run.
  c.ticks += 1;
  if (changed || c.ticks % 15 === 0) saveClocks();
}

/**
 * How long a role's work took, from the record rather than from this page.
 *
 * `GET /api/plan` sums every completed run for a task out of `runs.jsonl`, and the
 * live run adds its own elapsed time on top. That means the number is the same
 * after a reload as it was before one — which is what a stopwatch kept in
 * localStorage could never do: it started again from zero on every page load, and
 * knew nothing about time spent before this browser was open.
 */
export function roleTime(role, now) {
  // The Architect has no task in the plan, so the plan has nothing to say about
  // it. Its clock is the one tickClocks keeps per card: time it was actually
  // working, which the same reading that lights its dot stops for a waiting
  // question, a permission prompt and a delegation in flight.
  if (role === 'architect') {
    const rec = state.clocks?.roles?.architect;
    if (!rec) return { total: 0, running: 0, last: 0 };
    const running = rec.since ? Math.max(0, now - rec.since) : 0;
    return { total: rec.ms + running, running, last: rec.last || 0 };
  }
  const tasks = state.planState?.plan?.tasks || [];
  const spent = state.planState?.spent || {};
  const live = currentRun();
  let total = 0;
  let running = 0;
  let last = 0;
  for (const t of tasks) {
    if (t.role !== role) continue;
    const base = Number(spent[t.id]) || 0;
    total += base;
    if (base > 0) last = base;
    if (live && live.role === role && live.task === t.id) {
      const rec = state.clocks?.roles?.[role];
      const key = `${live.task}|${Number(live.startedAt) || 0}`;
      const paused = rec && rec.runKey === key
        ? (Number(rec.pausedMs) || 0) + (rec.waitSince ? Math.max(0, now - rec.waitSince) : 0)
        : 0;
      running = Math.max(0, now - (Number(live.startedAt) || now) - paused);
      total += running;
    }
  }
  return { total, running, last };
}

/**
 * What the plan footer's clock says now.
 *
 * The plan's total working time: every moment any role was active, paused while
 * none is. Its identity is task t1's title, so a new first task starts the total
 * again; status updates and a page reload do not. A page that has not loaded its
 * plan yet shows the saved total (or the session's stopwatch when there is none).
 *
 * With no plan file at all (Single mode, or a project that never had one) the chat's own
 * stopwatch is the only clock there is, and it stays as it was.
 */
export function planClockText(now = Date.now()) {
  const key = planResetKey();
  const c = state.clocks;
  const rec = c?.plan;
  if (key) {
    if (!rec) return '00:00:00';
    const born = Number(state.planState?.bornAt) || 0;
    const adopting = !rec.key && (Number(rec.bornAt) === born || !Number(rec.bornAt) || !born);
    if (rec.key !== key && !adopting) return '00:00:00';
    const recorded = recordedPlanWorkMs();
    const credit = Math.max(0, recorded - Math.max(0, Number(rec.spentBase) || 0));
    const observed = rec.ms + (rec.since ? now - rec.since : 0);
    return hhmmss(Math.max(0, observed, credit));
  }
  // Plan not loaded yet: show the saved total for this chat without resetting it.
  if (key === null && rec?.key) {
    return hhmmss(Math.max(0, rec.ms + (rec.since ? now - rec.since : 0)));
  }
  if (!c) return '';
  return hhmmss(c.session.ms + (c.session.since ? now - c.session.since : 0));
}

export function paintClocks(now) {
  if (typeof document === 'undefined') return;
  const c = state.clocks;
  if (!c) return;
  for (const card of document.querySelectorAll('#topology .role-card')) {
    const el = card.querySelector('.role-clock');
    if (!el) continue;
    const { total, running, last } = roleTime(card.dataset.role, now);
    if (!total) {
      el.textContent = '';
      continue;
    }
    // No air around the slash: at the narrowest card the pair is the widest thing on
    // the line, and two spaces there was 8px the rate could not have (13 Nov).
    el.textContent = `${hhmmss(running || last || 0)}/${hhmmss(total)}`;
  }
  const clock = $('planClock');
  if (clock) {
    // One function decides what that number means (a plan's age, or the chat's own
    // stopwatch when there is no plan) — the ticker only repaints it.
    const text = planClockText(now);
    if (text && clock.textContent !== text) clock.textContent = text;
  }
  paintRates(now);
}
