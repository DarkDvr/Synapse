// The clock at the foot of the plan: total time a role has been active on this plan.
//
// It counts while any role is active, pauses when none is, and starts again at zero
// only when task t1 changes. It is saved with the session, so a page reload keeps it.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  planClockText,
  planResetKey,
  recordedPlanWorkMs,
  advancePlanClock,
  loadClocks,
  flushClocks,
} from '../web/clocks.js';
import { planClockMarkup } from '../web/plan-pane.js';
import { state } from '../web/state.js';

const T0 = 1_796_500_000_000;
const BORN = T0 - 5 * 3600_000;

const planWith = (title = 'Propose optional editor features', extra = {}) => ({
  exists: true,
  bornAt: BORN,
  plan: { tasks: [{ id: 't1', title, role: 'inventor', status: 'todo', ...extra }] },
});

test('the plan clock counts while any role is active and pauses when none is', () => {
  state.sessionId = 'ses_plan';
  state.clocks = { session: { ms: 0, since: null }, plan: { ms: 0, since: null, key: '', bornAt: 0 }, roles: {} };
  state.planState = planWith();
  const rec = state.clocks.plan;
  const key = planResetKey();
  assert.equal(key, 't1:Propose optional editor features');
  advancePlanClock(rec, { key, working: false, bornAt: BORN, now: T0 });
  assert.equal(rec.ms, 0);
  assert.equal(rec.since, null, 'nothing is counted while no role is active');

  // A role starts working: the interval begins once.
  advancePlanClock(rec, { key, working: true, bornAt: BORN, now: T0 + 1000 });
  assert.equal(rec.since, T0 + 1000);
  assert.equal(planClockText(T0 + 6000), '00:00:05');
  // Continuing to tick while active must not restart the interval.
  advancePlanClock(rec, { key, working: true, bornAt: BORN, now: T0 + 9000 });
  assert.equal(rec.since, T0 + 1000);
  // Every role becomes idle at T0 + 11s: bank 10 seconds and stop.
  advancePlanClock(rec, { key, working: false, bornAt: BORN, now: T0 + 11_000 });
  assert.equal(rec.ms, 10_000);
  assert.equal(rec.since, null);
  // Time passing with no active role changes nothing.
  advancePlanClock(rec, { key, working: false, bornAt: BORN, now: T0 + 100_000 });
  assert.equal(rec.ms, 10_000);
  assert.equal(planClockText(T0 + 100_000), '00:00:10');

  // A later role becomes active again; the paused stretch is not added.
  advancePlanClock(rec, { key, working: true, bornAt: BORN, now: T0 + 200_000 });
  assert.equal(planClockText(T0 + 215_000), '00:00:25');
});

test('t1 changing resets the total; status and role changes do not', () => {
  state.sessionId = 'ses_plan';
  state.clocks = {
    session: { ms: 0, since: null },
    plan: { ms: 60_000, since: T0 - 5000, key: 't1:Propose optional editor features', bornAt: BORN },
    roles: {},
  };
  state.planState = planWith();
  assert.equal(planClockText(T0), '00:01:05', 'the running interval belongs to the same t1');
  // Progress within the same task is not a new plan.
  state.planState = planWith('Propose optional editor features', { status: 'done', role: 'designer', note: 'changed' });
  assert.equal(planResetKey(), 't1:Propose optional editor features');
  assert.equal(planClockText(T0), '00:01:05', 'updating t1 changed its value, not its identity');

  // A rewritten plan changes task t1's title: the display is zero at once.
  state.planState = planWith('Design the editor look and feel');
  assert.notEqual(planResetKey(), 't1:Propose optional editor features');
  assert.equal(planClockText(T0), '00:00:00');
  const rec = state.clocks.plan;
  assert.equal(advancePlanClock(rec, { key: planResetKey(), working: true, bornAt: BORN, now: T0 }), true);
  assert.equal(rec.ms, 0);
  assert.equal(rec.since, T0, 'an active role starts the new plan clock at the reset tick');
  advancePlanClock(rec, { key: planResetKey(), working: false, bornAt: BORN, now: T0 + 4000 });
  assert.equal(planClockText(T0 + 4000), '00:00:04');

  state.planState = {
    exists: true,
    bornAt: BORN + 50_000,
    plan: { tasks: [{ id: 't1', title: 'Design the editor look and feel', status: 'todo', role: 'designer' }] },
  };
  const markup = planClockMarkup();
  assert.match(markup, /id="planClock"/, 'the footer keeps its span');
  assert.match(markup, /Time this plan has spent with a role active/);
  assert.match(markup, /pauses when no role is active/);
  assert.match(markup, /starts again from zero when task t1 changes/);
});

test('a reload keeps the saved plan total, including while its plan is still loading', () => {
  const box = new Map();
  const previous = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (key) => box.get(key) || null,
    setItem: (key, value) => box.set(key, String(value)),
    removeItem: (key) => box.delete(key),
  };
  try {
    state.sessionId = 'ses_plan';
    state.planState = planWith();
    state.clocks = loadClocks('ses_plan');
    state.clocks.plan = {
      ms: 125_000,
      since: null,
      key: 't1:Propose optional editor features',
      bornAt: BORN,
    };
    flushClocks();

    // Reload: fresh page state, same chat's saved clocks, plan not loaded yet.
    state.clocks = loadClocks('ses_plan');
    state.planState = null;
    assert.equal(state.clocks.plan.ms, 125_000, 'the saved total was lost');
    assert.equal(planClockText(T0), '00:02:05', 'loading the plan must not wipe or pause away the saved total');
    assert.equal(advancePlanClock(state.clocks.plan, { key: null, working: false, bornAt: 0, now: T0 + 5000 }), false);
    assert.equal(state.clocks.plan.ms, 125_000, 'an unknown plan reset the timer');
    assert.equal(state.clocks.plan.since, null);

    // The same plan arrives; it continues from 125s. A role becomes active later.
    state.planState = planWith();
    assert.equal(planClockText(T0), '00:02:05');
    advancePlanClock(state.clocks.plan, { key: planResetKey(), working: true, bornAt: BORN, now: T0 });
    assert.equal(planClockText(T0 + 5000), '00:02:10', 'a reload restarted or stopped the live interval');
  } finally {
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  }
});

test('with no plan file the chat keeps its stopwatch', () => {
  state.sessionId = 'ses_plan';
  state.clocks = { session: { ms: 60_000, since: T0 - 30_000 }, plan: { ms: 0, since: null, key: '', bornAt: 0 }, roles: {} };
  state.planState = { exists: false };
  assert.equal(planClockText(T0), '00:01:30', 'the stopwatch still counts while it runs');
});

test('a legacy active-time record is adopted only when its bornAt belongs to the plan', () => {
  const same = { ms: 120_000, since: null, key: '', bornAt: BORN };
  advancePlanClock(same, { key: 't1:First', working: false, bornAt: BORN, now: T0 });
  assert.equal(same.ms, 120_000, 'the previous active-time total was thrown away');
  assert.equal(same.key, 't1:First');

  const other = { ms: 120_000, since: null, key: '', bornAt: BORN - 1000 };
  advancePlanClock(other, { key: 't1:First', working: false, bornAt: BORN, now: T0 });
  assert.equal(other.ms, 0, 'a legacy record from another plan was adopted');
  assert.equal(other.key, 't1:First');
});

test('a chat with no saved plan clock is seeded once from work already on record', () => {
  state.sessionId = 'ses_plan';
  state.clocks = loadClocks('ses_fresh_clocks'); // no saved storage: the plan record is empty
  state.planState = planWith();
  state.planState.plan.tasks.push({ id: 't2', title: 'Second task' });
  state.planState.spent = { t1: 58_000, t2: 1_686_900, missing: 999_000 };
  const rec = state.clocks.plan;
  const seed = recordedPlanWorkMs();
  assert.equal(seed, 1_744_900, 'only the open plan tasks count toward its seed');
  advancePlanClock(rec, { key: planResetKey(), working: false, bornAt: BORN, seedMs: seed, now: T0 });
  assert.equal(rec.ms, 1_744_900, 'existing work was lost on the upgrade');
  assert.equal(planClockText(T0), '00:29:04');

  // The seed is for the first adoption only. A new t1 starts from zero.
  state.planState = { ...planWith('A different first task'), spent: { t1: 58_000, t2: 1_686_900 } };
  advancePlanClock(rec, { key: planResetKey(), working: false, bornAt: BORN, seedMs: seed, now: T0 + 1000 });
  assert.equal(rec.ms, 0, 'a rewritten plan inherited the previous plan work');
  assert.equal(rec.key, 't1:A different first task');
});

test('a plan loaded for another chat cannot reset the open chat', () => {
  state.sessionId = 'ses_new';
  state.clocks = { session: { ms: 0, since: null }, plan: { ms: 5000, since: null, key: 't1:New plan', bornAt: BORN }, roles: {} };
  state.planState = { ...planWith('Old plan'), sessionId: 'ses_old' };
  assert.equal(planResetKey(), null, 'the previous chat belongs to another session');
  assert.equal(advancePlanClock(state.clocks.plan, { key: planResetKey(), working: false, bornAt: BORN, now: T0 }), false);
  assert.equal(state.clocks.plan.ms, 5000);
});
