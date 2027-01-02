// What the plan pane and role cards may claim from the project's run log.
//
// A plan node's clock is its lifetime: every run on the same goal + task id +
// title adds up, even after the model returns to it, and across rounds and chats.
// Only a different node starts again. A role card's total is the whole project's
// log for that role. "Handed back" stays a session/round fact, because the review
// mark belongs to the chat that asked.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  runLedger,
  nodeSpent,
  roleTotals,
  recentResultCalls,
  sameNode,
} from '../src/plans.js';

const MINE = 'ses_mine';
const THEIRS = 'ses_theirs';
const GOAL = 'Deploy the first batch';
const plan = (tasks = [{ id: 't2', title: 'Second', role: 'coder-1' }], goal = GOAL) => ({
  goal,
  tasks,
});

const delegate = (callId, architect, role = 'coder-1', task = 't2', extra = {}) => ({
  kind: 'delegate',
  callId,
  task,
  role,
  architect,
  ...extra,
});

const result = (
  callId,
  {
    task = 't2',
    ms = 60_000,
    outcome = 'completed',
    role = 'coder-1',
    architect,
    title = 'Second',
    goal = GOAL,
    at = 0,
  } = {},
) => ({
  kind: 'result',
  callId,
  task,
  role,
  outcome,
  ms,
  title,
  goal,
  at,
  ...(architect ? { architect } : {}),
});

test('a node keeps the total of every run on it, including returns', () => {
  const records = [
    delegate('a', MINE, 'coder-1', 't2', { title: 'Second', goal: GOAL }),
    result('a', { ms: 60_000 }),
    delegate('b', MINE, 'coder-1', 't2', { title: 'Second', goal: GOAL }),
    result('b', { ms: 20_000 }),
  ];
  assert.deepEqual(nodeSpent(records, plan()), { t2: 80_000 });
});

test('a round marker no longer wipes a node that is still the same node', () => {
  const records = [
    result('a', { ms: 480_000 }),
    { kind: 'round', event: 'closed', at: 1000 },
    result('b', { ms: 12_000 }),
  ];
  assert.deepEqual(nodeSpent(records, plan()), { t2: 492_000 });
});

test('another session’s runs on this same node count for the node', () => {
  const records = [
    result('a', { architect: MINE, ms: 60_000 }),
    result('b', { architect: THEIRS, ms: 3_600_000 }),
  ];
  assert.deepEqual(nodeSpent(records, plan()), { t2: 3_660_000 });
});

test('a different goal, id or title is a different node', () => {
  const records = [
    result('a', { task: 't2', title: 'Second', goal: GOAL, ms: 60_000 }),
    result('b', { task: 't2', title: 'Renamed', goal: GOAL, ms: 9_000 }),
    result('c', { task: 't2', title: 'Second', goal: 'Another job', ms: 8_000 }),
    result('d', { task: 't3', title: 'Second', goal: GOAL, ms: 7_000 }),
  ];
  assert.deepEqual(nodeSpent(records, plan()), { t2: 60_000 });
});

test('older records without a title or goal still match by id', () => {
  const legacy = { task: 't2', title: null, goal: null };
  assert.equal(sameNode(legacy, { id: 't2', title: 'Second' }, GOAL), true);
  assert.deepEqual(nodeSpent([result('a', { title: null, goal: null, ms: 500 })], plan()), { t2: 500 });
});

test('the review mark stays scoped to this session and round', () => {
  const records = [
    delegate('a', MINE, 'coder-1', 't2', { title: 'Second', goal: GOAL }),
    result('a', { ms: 60_000 }),
    delegate('b', THEIRS, 'coder-1', 't2', { title: 'Second', goal: GOAL }),
    result('b', { ms: 3_600_000 }),
  ];
  const mine = runLedger(records, MINE, plan());
  assert.deepEqual(mine.reported, ['t2']);
  assert.deepEqual(mine.spent, { t2: 3_660_000 });
  assert.deepEqual(runLedger(records, THEIRS, plan()).reported, ['t2']);

  // A closed round starts a new review mark, but not a new node clock.
  const next = [...records, { kind: 'round', event: 'closed', at: 2000 }];
  const fresh = runLedger(next, MINE, plan());
  assert.deepEqual(fresh.reported, []);
  assert.deepEqual(fresh.spent, { t2: 3_660_000 });
});

test('only a completed run is “handed back”', () => {
  const records = [
    delegate('a', MINE, 'coder-1', 't2', { title: 'Second', goal: GOAL }),
    result('a', { outcome: 'stopped' }),
    delegate('b', MINE, 'coder-1', 't2', { title: 'Second', goal: GOAL }),
    result('b', { outcome: 'failed' }),
  ];
  const ledger = runLedger(records, MINE, plan());
  assert.deepEqual(ledger.reported, []);
  assert.equal(ledger.spent.t2, 120_000);
});

test('a role total is the whole project, across rounds and sessions', () => {
  const records = [
    result('a', { task: 't1', role: 'coder-1', ms: 10_000 }),
    result('b', { task: 't2', role: 'qc', ms: 5_000 }),
    { kind: 'round', event: 'closed', at: 1000 },
    result('c', { task: 't3', role: 'coder-1', architect: THEIRS, ms: 20_000 }),
    result('d', { task: 't4', role: 'hacker', ms: 7_000 }),
  ];
  assert.deepEqual(roleTotals(records), {
    'coder-1': { total: 30_000, last: 20_000 },
    qc: { total: 12_000, last: 7_000 },
  });
});

test('the role’s newest run is its last result, even if an older one took longer', () => {
  const records = [
    result('a', { task: 't1', role: 'coder-1', ms: 900_000 }),
    result('b', { task: 't2', role: 'coder-1', ms: 3_000 }),
  ];
  assert.equal(roleTotals(records)['coder-1'].last, 3_000);
});

test('a record with no usable time is history, not a clock', () => {
  const records = [
    result('a', { ms: 0 }),
    result('b', { ms: 'nonsense' }),
    result('c', { ms: -50 }),
    result('d', { ms: 1_000 }),
  ];
  assert.deepEqual(nodeSpent(records, plan()), { t2: 1_000 });
  assert.deepEqual(roleTotals(records)['coder-1'], { total: 1_000, last: 1_000 });
});

test('the log is read, not transformed: junk lines are ignored', () => {
  const records = [null, { kind: 'delegate' }, { kind: 'result' }, result('a', { ms: 60_000 })];
  assert.deepEqual(nodeSpent(records.filter(Boolean), plan()), { t2: 60_000 });
});

test('the page can tell which recent results it should stop bridging', () => {
  const records = [
    result('a', { ms: 1 }),
    { kind: 'delegate', callId: 'not-a-result' },
    result('b', { ms: 2 }),
    result('', { ms: 3 }),
  ];
  assert.deepEqual(recentResultCalls(records), ['a', 'b']);
  assert.deepEqual(recentResultCalls(records, 1), ['b']);
});
