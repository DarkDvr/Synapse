// The bridge between a run that just ended on screen and the plan response.
//
// The runner appends its result a moment after the card stops, and the plan pane
// polls slowly. Without this bridge a finished node fell back to the previous
// recorded total for that gap, which read as the timer resetting whenever a model
// returned to the same node. A finished run is kept here by its result callId and
// added to the server's lifetime total until the plan response lists that callId.
//
// The server stays the authority for completed work. Nothing here is persisted:
// after a reload the run log already has the result, and a local tail would be a
// second claim about time the server now owns.
import { state } from './state.js';

const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const empty = () => ({ nodes: new Map(), roles: new Map(), seen: new Set() });
const book = () => (state.work ||= empty());

/** A chat switch drops the visual bridge; its server totals are still the truth. */
export function resetWorkTimes() {
  state.work = empty();
}

/** Which node this is: the same goal + id + title the server matches by. */
export function nodeKey(plan, task) {
  return `${clean(plan?.goal)}\u0001${clean(task?.id)}\u0001${clean(task?.title)}`;
}

function callsOf(planState) {
  const list = planState?.calls;
  if (list instanceof Set) return list;
  return new Set(Array.isArray(list) ? list.map(String) : []);
}

function add(map, key, callId, ms) {
  let entries = map.get(key);
  if (!entries) {
    entries = new Map();
    map.set(key, entries);
  }
  entries.set(callId, ms);
}

function taskOf(planState, ev) {
  const tasks = Array.isArray(planState?.plan?.tasks) ? planState.plan.tasks : [];
  return (
    tasks.find(
      (task) =>
        String(task?.id ?? '') === String(ev?.task ?? '') &&
        clean(task?.title) === clean(ev?.title),
    ) || null
  );
}

/**
 * Remember one finished run until its result is in the plan response.
 *
 * `ev.callId` is the runner's delegation id, the same one the result line will
 * carry. A repeated event is ignored, and a result the server already lists is
 * not bridged at all.
 */
export function noteRunFinished(ev) {
  if (!ev || !state.planState) return;
  const callId = String(ev.callId || '');
  const ms = Math.max(0, Number(ev.ms) || 0);
  if (!callId || !ms) return;
  const b = book();
  if (b.seen.has(callId) || callsOf(state.planState).has(callId)) {
    b.seen.add(callId);
    return;
  }
  const task = taskOf(state.planState, ev);
  if (task) add(b.nodes, nodeKey(state.planState.plan, task), callId, ms);
  const role = String(ev.role || '');
  if (role) add(b.roles, role, callId, ms);
  b.seen.add(callId);
  // A long-lived page only needs the recent bridges. The result is in the run
  // log by then; dropping old ids from the seen set cannot bill them twice.
  if (b.seen.size > 500) {
    for (const old of b.seen) {
      if (b.seen.size <= 400) break;
      b.seen.delete(old);
    }
  }
}

/** Drop bridges the plan response now accounts for. */
export function pruneWorkTimes(planState = state.planState) {
  if (!state.work) return;
  const calls = callsOf(planState);
  for (const map of [state.work.nodes, state.work.roles]) {
    for (const [key, entries] of map) {
      for (const callId of entries.keys()) if (calls.has(callId)) entries.delete(callId);
      if (!entries.size) map.delete(key);
    }
  }
  // A node that no longer exists cannot show its old bridge. Keep role bridges:
  // the role card is the project's, and a plan rewrite does not end that clock.
  const tasks = Array.isArray(planState?.plan?.tasks) ? planState.plan.tasks : [];
  const liveKeys = new Set(tasks.map((task) => nodeKey(planState.plan, task)));
  for (const key of state.work.nodes.keys()) if (!liveKeys.has(key)) state.work.nodes.delete(key);
}

/** Recorded work for one node: its lifetime server total plus an unrecorded tail. */
export function nodeRecordedMs(planState, task) {
  const base = Number(planState?.spent?.[String(task?.id ?? '')]) || 0;
  if (!planState || !task) return base;
  const entries = book().nodes.get(nodeKey(planState.plan, task));
  if (!entries) return base;
  const calls = callsOf(planState);
  let extra = 0;
  for (const [callId, ms] of entries) if (!calls.has(callId)) extra += ms;
  return base + extra;
}

/** Recorded work for one role over the project, and its newest recorded run. */
export function roleRecorded(planState, role) {
  const server = planState?.roleTotals?.[role] || {};
  let total = Number(server.total) || 0;
  let last = Number(server.last) || 0;
  // Before the server started sending project totals, a role card could only
  // sum this plan's rows. Keep that reading until the server is restarted, so a
  // page reloaded against the old process does not silently show zero.
  if (planState && !Object.prototype.hasOwnProperty.call(planState, 'roleTotals')) {
    for (const task of planState.plan?.tasks || []) {
      if (task.role !== role) continue;
      const ms = Number(planState.spent?.[String(task.id)]) || 0;
      total += ms;
      if (ms > last) last = ms;
    }
  }
  const entries = book().roles.get(role);
  if (!entries || !planState) return { total, last };
  const calls = callsOf(planState);
  let extra = 0;
  let tailLast = 0;
  for (const [callId, ms] of entries) {
    if (calls.has(callId)) continue;
    extra += ms;
    tailLast = ms;
  }
  if (extra) last = tailLast;
  return { total: total + extra, last };
}

/** Does the live run belong to this plan node? */
export function liveOnTask(live, plan, task) {
  if (!live || !task) return false;
  if (String(live.task ?? '') !== String(task.id ?? '')) return false;
  if (live.title != null && clean(live.title) !== clean(task.title)) return false;
  if (live.goal != null && plan?.goal != null && clean(live.goal) !== clean(plan.goal)) {
    return false;
  }
  return true;
}

/** One node's displayed clock: recorded lifetime plus this run so far. */
export function nodeClock(planState, task, live, now = Date.now()) {
  const base = nodeRecordedMs(planState, task);
  const since = liveOnTask(live, planState?.plan, task) ? Number(live.startedAt) || 0 : 0;
  const running = since ? Math.max(0, now - since) : 0;
  return { base, running, total: base + running };
}

/** The footer: the sum of every node clock above it. */
export function planNodeTotal(planState, live, now = Date.now()) {
  const tasks = Array.isArray(planState?.plan?.tasks) ? planState.plan.tasks : [];
  let total = 0;
  for (const task of tasks) total += nodeClock(planState, task, live, now).total;
  return total;
}
