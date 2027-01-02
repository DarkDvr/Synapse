// The plan rows and the footer: one node clock per step, and the footer is their
// sum. A node keeps its time when the model returns to it; only a different node
// (goal, id or title) starts again. Role cards are separate: their totals belong
// to the project and never follow a plan.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  planClockText,
  roleTime,
  loadClocks,
  flushClocks,
  clockKey,
  roleClockKey,
} from '../web/clocks.js';
import { planClockMarkup } from '../web/plan-pane.js';
import {
  noteRunFinished,
  nodeRecordedMs,
  roleRecorded,
  resetWorkTimes,
  pruneWorkTimes,
} from '../web/work-times.js';
import { state } from '../web/state.js';

const T0 = 1_796_500_000_000;
const GOAL = 'Deploy the first batch';
const task = (id, title, role = 'coder-1') => ({ id, title, role, status: 'todo' });
const blankClocks = (projectKey = 'project-1') => ({
  sessionId: 'ses_plan',
  projectKey,
  session: { ms: 0, since: null, last: 0 },
  roles: {},
  ticks: 0,
  at: 0,
});
const planState = ({
  goal = GOAL,
  tasks = [task('t1', 'First'), task('t2', 'Second')],
  spent = {},
  roleTotals = {},
  calls = [],
} = {}) => ({
  exists: true,
  sessionId: 'ses_plan',
  plan: { goal, tasks },
  spent,
  roleTotals,
  calls,
});
const reset = (st) => {
  state.sessionId = 'ses_plan';
  state.mode = 'multi';
  state.clocks = blankClocks();
  state.planState = st;
  state.work = null;
  state.runs = new Map();
  state.projects = [{ id: 'p1', directory: 'F:/p', sessions: [{ id: 'ses_plan' }] }];
};

test('the footer is the sum of the node clocks above it, live run included', () => {
  reset(planState({ spent: { t1: 10_000, t2: 5_000 } }));
  assert.equal(planClockText(T0), '00:00:15');

  // A worker on t2: only its row grows, and the footer grows by the same amount.
  state.runs.set('f:/p', {
    dir: 'F:/p', task: 't2', title: 'Second', role: 'coder-1', startedAt: T0 - 2_000,
  });
  assert.equal(planClockText(T0), '00:00:17');
  state.runs.clear();
  assert.equal(planClockText(T0), '00:00:15');
});

test('a node clock keeps its history when the model returns to it', () => {
  reset(planState({ spent: { t1: 10_000, t2: 0 } }));
  // The second run on t1 starts while the server still reports the first run.
  state.runs.set('f:/p', {
    dir: 'F:/p', task: 't1', title: 'First', role: 'coder-1', startedAt: T0 - 3_000,
  });
  assert.equal(nodeRecordedMs(state.planState, state.planState.plan.tasks[0]), 10_000);
  assert.equal(planClockText(T0), '00:00:13');
  // When the server has recorded the second run as well, the sum does not drop.
  state.planState.spent.t1 = 22_000;
  assert.equal(planClockText(T0), '00:00:25');
});

test('only a changed plan node starts its clock at zero', () => {
  reset(planState({ spent: { t1: 10_000, t2: 5_000 } }));
  // Rewriting the plan with the same nodes keeps their time (the server would
  // still match the same goal + id + title).
  state.planState = planState({ spent: { t1: 10_000, t2: 5_000 } });
  assert.equal(planClockText(T0), '00:00:15');
  // A new goal is a different node: the server records no work for it.
  state.planState = planState({ goal: 'Another job', spent: {} });
  assert.equal(planClockText(T0), '00:00:00');
  // Same goal, a renamed task: a different node too.
  state.planState = planState({
    tasks: [task('t1', 'First, renamed')],
    spent: {},
  });
  assert.equal(planClockText(T0), '00:00:00');
});

test('a role card is a project stopwatch, not a plan stopwatch', () => {
  reset(
    planState({
      roleTotals: { 'coder-1': { total: 100_000, last: 12_000 } },
    }),
  );
  state.clocks.roles['coder-1'] = {
    ms: 0, since: null, last: 0, pausedMs: 0, waitSince: null, runKey: 't1|1000',
  };
  state.runs.set('f:/p', {
    dir: 'F:/p', task: 't1', title: 'First', role: 'coder-1', startedAt: T0 - 3_000,
  });
  let card = roleTime('coder-1', T0);
  assert.equal(card.total, 103_000);
  assert.equal(card.running, 3_000);
  assert.equal(card.active, true);
  // The first timer is this turn, so it starts again at zero when a turn starts.
  card = roleTime('coder-1', T0 - 3_000);
  assert.equal(card.running, 0);
  assert.equal(card.active, true);

  // A rewritten plan and a new chat do not change the project's total.
  state.planState = planState({ goal: 'Another job', spent: {}, roleTotals: {} });
  state.planState.roleTotals = { 'coder-1': { total: 100_000, last: 12_000 } };
  state.runs.clear();
  card = roleTime('coder-1', T0);
  assert.equal(card.total, 100_000);
  assert.equal(card.last, 12_000);
  assert.equal(card.active, false);
});

test('the footer markup explains the sum instead of the old plan reset', () => {
  reset(planState({ spent: { t1: 1000 } }));
  const markup = planClockMarkup();
  assert.match(markup, /id="planClock"/);
  assert.match(markup, /Total time spent on the plan steps above: the sum of their clocks\./);
  assert.doesNotMatch(markup, /starts again from zero when task t1 changes/);
});

test('a finished run bridges the gap until its result reaches the plan response', () => {
  reset(
    planState({
      spent: { t1: 5_000, t2: 0 },
      roleTotals: { 'coder-1': { total: 5_000, last: 5_000 } },
      calls: ['old'],
    }),
  );
  const ev = {
    callId: 'run-1',
    task: 't1',
    title: 'First',
    role: 'coder-1',
    ms: 7_000,
  };
  noteRunFinished(ev);
  assert.equal(nodeRecordedMs(state.planState, state.planState.plan.tasks[0]), 12_000);
  assert.deepEqual(roleRecorded(state.planState, 'coder-1'), { total: 12_000, last: 7_000 });
  assert.equal(planClockText(T0), '00:00:12');
  // A repeated event cannot bill the same run twice.
  noteRunFinished(ev);
  assert.equal(nodeRecordedMs(state.planState, state.planState.plan.tasks[0]), 12_000);

  // The server catches up: its total now includes the run and names its callId.
  state.planState.spent.t1 = 12_000;
  state.planState.roleTotals['coder-1'] = { total: 12_000, last: 7_000 };
  state.planState.calls.push('run-1');
  pruneWorkTimes();
  assert.equal(nodeRecordedMs(state.planState, state.planState.plan.tasks[0]), 12_000);
  assert.deepEqual(roleRecorded(state.planState, 'coder-1'), { total: 12_000, last: 7_000 });
});

test('a bridge for a node that changed is discarded with that node', () => {
  reset(planState({ spent: { t1: 0 }, roleTotals: { 'coder-1': { total: 0, last: 0 } } }));
  noteRunFinished({ callId: 'r1', task: 't1', title: 'First', role: 'coder-1', ms: 9000 });
  assert.equal(planClockText(T0), '00:00:09');
  // Same id, new title: the node changed. The role's project clock keeps the run.
  state.planState = planState({
    tasks: [task('t1', 'First, rewritten')],
    spent: {},
    roleTotals: { 'coder-1': { total: 0, last: 0 } },
    calls: [],
  });
  pruneWorkTimes();
  assert.equal(planClockText(T0), '00:00:00');
  assert.equal(roleRecorded(state.planState, 'coder-1').total, 9000);
});

test('role records belong to the project, so another chat reads the same total', () => {
  const box = new Map();
  const previous = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (key) => box.get(key) || null,
    setItem: (key, value) => box.set(key, String(value)),
    removeItem: (key) => box.delete(key),
  };
  try {
    state.sessionId = 's1';
    state.clocks = loadClocks('s1', 'project-a');
    state.clocks.roles.architect = { ms: 42_000, since: null, last: 7_000 };
    state.clocks.session = { ms: 9_000, since: null, last: 1000 };
    flushClocks();
    assert.ok(box.has(roleClockKey('project-a')));
    assert.equal(JSON.parse(box.get(roleClockKey('project-a'))).roles.architect.ms, 42_000);

    // Another chat in the same project keeps the architect's project total and
    // gets its own session stopwatch.
    state.sessionId = 's2';
    state.clocks = loadClocks('s2', 'project-a');
    assert.equal(state.clocks.roles.architect.ms, 42_000);
    assert.equal(state.clocks.session.ms, 0);

    state.sessionId = 's3';
    state.clocks = loadClocks('s3', 'project-b');
    assert.equal(state.clocks.roles.architect, undefined);
  } finally {
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  }
});

test('an older session-keyed role total is adopted before the project key exists', () => {
  const box = new Map();
  const previous = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (key) => box.get(key) || null,
    setItem: (key, value) => box.set(key, String(value)),
    removeItem: (key) => box.delete(key),
  };
  try {
    box.set(
      clockKey('old-session'),
      JSON.stringify({
        session: { ms: 1000, since: null, last: 1000 },
        roles: { architect: { ms: 55_000, since: null, last: 5000 } },
        at: 1,
      }),
    );
    const loaded = loadClocks('old-session', 'project-migrated');
    assert.equal(loaded.roles.architect.ms, 55_000);
  } finally {
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  }
});
