// The clock at the foot of the plan: how long this plan has been in hand.
//
// It used to be the chat's stopwatch — time the session had spent working, which pauses
// whenever no card is busy and carries across plans — so the number under a work list
// counted something else (4 Dec). The plan's own age comes from its file, which is the
// only thing that starts again when the plan is replaced.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { planClockText } from '../web/clocks.js';
import { planClockMarkup } from '../web/plan-pane.js';
import { state } from '../web/state.js';
import { readPlan } from '../src/plans.js';
import { tmpdir } from './tmpdir.mjs';

const T0 = 1_796_500_000_000;

test('the footer counts the plan\'s active time, not the chat\'s', () => {
  state.clocks = { session: { ms: 9 * 3600_000, since: null }, plan: { ms: 3600_000, since: null, bornAt: T0 - 5 * 3600_000 } };
  // An hour of active time on a plan that has been open for five hours.
  state.planState = { bornAt: T0 - 5 * 3600_000 };
  assert.equal(planClockText(T0), '01:00:00', 'the active time the plan has spent');
  const markup = planClockMarkup();
  assert.match(markup, /id="planClock"/, 'the footer keeps its span');
  assert.match(markup, /Time this plan has spent working/, 'and its title says which clock it is');

  // Idle is not plan time: the accumulated total stands still.
  state.clocks.plan = { ms: 900_000, since: null, bornAt: T0 - 5 * 3600_000 };
  assert.equal(planClockText(T0), '00:15:00', 'an idle project adds nothing');
  // A working one does, from the moment it started.
  state.clocks.plan = { ms: 900_000, since: T0 - 60_000, bornAt: T0 - 5 * 3600_000 };
  assert.equal(planClockText(T0), '00:16:00', 'a working project counts');

  // The chat's stopwatch is nine hours and does not vote.
  assert.notEqual(planClockText(T0), '09:00:00');
});

test('a plan made now reads zero, and never goes backwards', () => {
  state.clocks = { session: { ms: 5_000, since: null }, plan: { ms: 0, since: null, bornAt: T0 } };
  state.planState = { bornAt: T0 };
  assert.equal(planClockText(T0), '00:00:00');
  // A clock that has not caught up shows its total, not a minus.
  state.clocks.plan = { ms: 60_000, since: null, bornAt: T0 };
  assert.equal(planClockText(T0 - 1000), '00:01:00');
});

test('with no plan file the chat keeps its stopwatch', () => {
  state.clocks = { session: { ms: 60_000, since: T0 - 30_000 }, plan: { ms: 0, since: null, bornAt: 0 } };
  state.planState = { exists: false };
  assert.equal(planClockText(T0), '00:01:30', 'the stopwatch still counts while it runs');
});

test('the plan file reports when it was made, and a replaced file starts again', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-born-'));
  fs.mkdirSync(path.join(dir, '.project'), { recursive: true });
  const file = path.join(dir, '.project', 'plan.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, goal: 'first', tasks: [] }), 'utf8');
  const first = readPlan(dir);
  assert.ok(Number(first.bornAt) > 0, 'the plan carries its birth time');

  // Amending the same file keeps its birth: the same job, more work.
  fs.writeFileSync(file, JSON.stringify({ version: 1, goal: 'first, amended', tasks: [] }), 'utf8');
  const amended = readPlan(dir);
  assert.equal(amended.bornAt, first.bornAt, 'an amended plan does not restart the clock');

  // A replaced plan is a new job: the file is new, so the clock starts again.
  fs.rmSync(file);
  fs.writeFileSync(file, JSON.stringify({ version: 1, goal: 'second', tasks: [] }), 'utf8');
  const replaced = readPlan(dir);
  assert.ok(Number(replaced.bornAt) >= Number(first.bornAt), 'a new file is a new birth time');
  fs.rmSync(dir, { recursive: true, force: true });
});
