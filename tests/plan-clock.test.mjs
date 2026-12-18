// The clock at the foot of the plan: the total time since this plan was written.
//
// It is not the chat's working stopwatch and it does not pause while the project is
// idle. The number comes straight from the plan file's birth time, so a reload keeps
// it and only a replacement plan starts it again (18 Dec).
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

test('the footer counts total wall time since the plan was written, not active time', () => {
  state.clocks = {
    session: { ms: 9 * 3600_000, since: T0 - 10 * 60_000 },
    // A stale accumulator from an older page is not part of the answer.
    plan: { ms: 0, since: null, bornAt: T0 - 5 * 3600_000 },
  };
  state.planState = { bornAt: T0 - 5 * 3600_000 };
  assert.equal(planClockText(T0), '05:00:00', 'the whole time the plan has been in hand');
  const markup = planClockMarkup();
  assert.match(markup, /id="planClock"/, 'the footer keeps its span');
  assert.match(markup, /Total time since this plan was written/, 'and its title says which clock it is');
  assert.match(markup, /keeps counting while the project is idle/, 'the tooltip states it does not pause');

  // Idle time is part of the total: an hour and one second later, it has moved on.
  assert.equal(planClockText(T0 + 3600_000 + 1000), '06:00:01', 'an idle project still adds total plan time');

  // The chat's stopwatch is nine hours and does not vote.
  assert.notEqual(planClockText(T0), '09:00:00');
});

test('a reload with fresh clocks keeps the plan total; a plan made now reads zero', () => {
  // A newly loaded page starts its role/session stopwatches empty. The plan's
  // total must still come from the file, not from anything accumulated on the page.
  state.clocks = { session: { ms: 0, since: null }, roles: {} };
  state.planState = { bornAt: T0 - 5 * 3600_000 };
  assert.equal(planClockText(T0), '05:00:00', 'a reload restarted the plan timer');

  state.planState = { bornAt: T0 };
  assert.equal(planClockText(T0), '00:00:00');
  // A clock that has not caught up shows zero, not a minus.
  assert.equal(planClockText(T0 - 1000), '00:00:00');
});

test('with no plan file the chat keeps its stopwatch', () => {
  state.clocks = { session: { ms: 60_000, since: T0 - 30_000 }, roles: {} };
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
