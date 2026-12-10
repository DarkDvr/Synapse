// Compacting while the answer is read: the decision, and the scheduler that acts
// on it.
//
// Two things are pinned here. The decision has to be conservative — every shape of
// "we cannot see it" must be a no, because a compaction that was not needed costs
// the operator a summary and the detail it throws away. And the scheduler must
// never run one while the harness is busy, and never twice for the same size.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { turnGrowths, idleCompactPlan, createIdleCompactor, GROWTH_TURNS } from '../src/idle-compact.js';

// A turn is an assistant step and the `idle` that closes it. `used` is the whole
// prompt that step sent, which is what the engine measures against its window.
const step = (used, created = 1) => ({ type: 'assistant', created, raw: { tokens: { input: used, cache: { read: 0 } } } });
const idle = (created = 2) => ({ type: 'idle', created });
const compact = (created = 3, status = 'completed') => ({ type: 'compaction', created, raw: { status, summary: 'summary' } });

/** A chat whose last turn grew by `growth`, ending at `used`. */
function chat({ from = 10_000, used = 50_000, turns = 2 } = {}) {
  const out = [];
  let at = 1;
  for (let i = 0; i < turns; i += 1) {
    out.push(step(i === 0 ? from : from + ((used - from) * i) / Math.max(1, turns - 1), at++));
    out.push(idle(at++));
  }
  return out;
}

const context = 100_000; // engine compacts at 100,000 - 16,000 = 84,000

test('a chat with room left is left alone', () => {
  const plan = idleCompactPlan({ messages: chat({ from: 10_000, used: 30_000 }), context });
  assert.equal(plan.due, false);
  assert.equal(plan.room, 84_000);
  assert.equal(plan.growth, 20_000);
  assert.equal(plan.left, 54_000);
});

test('a turn whose growth no longer fits in the room means the next turn crosses it', () => {
  // The last turn added 40,000 and only 34,000 is left: the next turn of the same
  // shape cannot fit.
  const plan = idleCompactPlan({ messages: chat({ from: 10_000, used: 50_000 }), context });
  assert.equal(plan.due, true);
  assert.equal(plan.used, 50_000);
  assert.equal(plan.left, 34_000);
  assert.equal(plan.growth, 40_000);
  assert.match(plan.reason, /cross/);
});

test('an open turn is the operator\'s, and its own end asks again', () => {
  const messages = [...chat({ from: 10_000, used: 50_000 }), step(70_000, 9)];
  const plan = idleCompactPlan({ messages, context });
  assert.equal(plan.due, false);
  assert.match(plan.reason, /still open/);
});

test('a chat that has already compacted has no size to judge', () => {
  const messages = [step(80_000, 1), idle(2), compact(3), idle(4)];
  const plan = idleCompactPlan({ messages, context });
  assert.equal(plan.due, false);
  assert.match(plan.reason, /compacted/);
});

test('a model with no known window is never guessed at', () => {
  const plan = idleCompactPlan({ messages: chat({ from: 10_000, used: 50_000 }), context: 0 });
  assert.equal(plan.due, false);
  assert.match(plan.reason, /no window/);
});

test('one turn on its own proves nothing about the next one', () => {
  const messages = [step(80_000, 1), idle(2)];
  const plan = idleCompactPlan({ messages, context });
  assert.equal(plan.due, false);
  assert.match(plan.reason, /no finished turn/);
});

test('a turn the engine compacted inside is not measured', () => {
  // The step after the compaction reports the fresh context, so the difference
  // between the two prompts in that turn means nothing at all. The turn before it
  // still does.
  const messages = [
    step(10_000, 1), idle(2),
    step(20_000, 3), idle(4),
    step(90_000, 5), compact(6), step(25_000, 7), idle(8),
  ];
  const growths = turnGrowths(messages);
  assert.equal(growths.length, 1);
  assert.equal(growths[0].growth, 10_000);
  const plan = idleCompactPlan({ messages, context });
  assert.equal(plan.due, false); // used 25,000 and 59,000 left
  assert.equal(plan.growth, 10_000);
});

test('the growth figure is the largest of the recent turns, not only the last', () => {
  // Three turns of 5k, 60k and 2k. The last one is tiny, and a rule that only
  // looked at it would miss a chat that is one tool-heavy turn from the ceiling.
  const messages = [
    step(5_000, 1), idle(2),
    step(65_000, 3), idle(4),
    step(67_000, 5), idle(6),
  ];
  const plan = idleCompactPlan({ messages, context });
  assert.equal(plan.growth, 60_000);
  assert.equal(plan.due, true); // left is 17,000
});

test('the growth figure only looks at the newest few turns', () => {
  const messages = [];
  let at = 1;
  // A huge turn long ago, then five tiny ones.
  messages.push(step(1_000, at++), idle(at++));
  messages.push(step(81_000, at++), idle(at++));
  for (let i = 0; i < 5; i += 1) {
    messages.push(step(81_000 + (i + 1) * 100, at++), idle(at++));
  }
  const growths = turnGrowths(messages);
  assert.ok(growths.length >= GROWTH_TURNS);
  const plan = idleCompactPlan({ messages, context });
  // 81,600 used, 2,400 left, and the last three turns each added 100: there is
  // room for the next turn, even though a turn long ago was huge.
  assert.equal(plan.growth, 100);
  assert.equal(plan.due, false);
});

// ── the scheduler ───────────────────────────────────────────────

function fakeTimers() {
  let seq = 0;
  const queue = [];
  return {
    setTimeout(fn, ms) {
      seq += 1;
      queue.push({ id: seq, fn, ms });
      return seq;
    },
    clearTimeout(id) {
      const at = queue.findIndex((t) => t.id === id);
      if (at >= 0) queue.splice(at, 1);
    },
    runAll() {
      const pending = queue.splice(0, queue.length);
      for (const t of pending) t.fn();
      return pending.length;
    },
    pending: () => queue.length,
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function bench(overrides = {}) {
  const timers = overrides.timers || fakeTimers();
  const calls = [];
  const logs = [];
  const compactor = createIdleCompactor({
    timers,
    delays: [10, 20, 30],
    compact: async (id) => {
      calls.push(id);
      return true;
    },
    readMessages: async () => chat({ from: 10_000, used: 50_000 }),
    readSession: async () => ({ id: 's1', model: 'p/m', single: true, automation: { keepBuilding: false } }),
    contextFor: () => context,
    log: { info: (line) => logs.push(line), warn: (line) => logs.push(line) },
    ...overrides,
  });
  return { compactor, timers, calls, logs };
}

test('a turn end schedules one check, and the check compacts once', async () => {
  const b = bench();
  assert.equal(await b.compactor.consider('s1', 'F:/p', chat({ from: 10_000, used: 50_000 })), true);
  assert.equal(b.timers.pending(), 1);
  // A second turn end while it is already scheduled is not a second compaction.
  assert.equal(await b.compactor.consider('s1', 'F:/p', chat({ from: 10_000, used: 50_000 })), false);
  b.timers.runAll();
  await tick();
  await tick();
  assert.deepEqual(b.calls, ['s1']);
});

test('a chat that is not due is not even scheduled', async () => {
  const b = bench({ readMessages: async () => chat({ from: 10_000, used: 30_000 }) });
  assert.equal(await b.compactor.consider('s1', 'F:/p', chat({ from: 10_000, used: 30_000 })), false);
  assert.equal(b.timers.pending(), 0);
});

test('a harness that says no is asked again, and then left alone', async () => {
  const b = bench({ blocked: async () => 'a run is live' });
  await b.compactor.check('s1', 'F:/p', 0);
  assert.equal(b.calls.length, 0);
  assert.equal(b.timers.pending(), 1); // retry scheduled
  b.timers.runAll();
  await tick();
  await tick();
  b.timers.runAll();
  await tick();
  await tick();
  // Three attempts, then nothing: no compaction, and no fourth timer.
  assert.equal(b.calls.length, 0);
  assert.equal(b.timers.pending(), 0);
  assert.ok(b.logs.some((line) => /left alone/.test(line)));
});

test('the decision is taken again when the check runs, not remembered', async () => {
  let messages = chat({ from: 10_000, used: 50_000 });
  const b = bench({ readMessages: async () => messages });
  await b.compactor.check('s1', 'F:/p', 0);
  assert.deepEqual(b.calls, ['s1']);

  // The operator sent a message between the turn end and the check.
  messages = [...chat({ from: 10_000, used: 50_000 }), { type: 'user', created: 99 }];
  const other = bench({ readMessages: async () => messages });
  await other.compactor.check('s1', 'F:/p', 0);
  assert.deepEqual(other.calls, []);
});

test('a message sent while the compaction runs waits for it', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const b = bench({
    compact: async (id) => {
      await gate;
      return true;
    },
  });
  const running = b.compactor.check('s1', 'F:/p', 0);
  await tick();
  assert.equal(b.compactor.quietlyCompacting('s1'), true);
  let settled = false;
  b.compactor.settled('s1').then(() => { settled = true; });
  await tick();
  assert.equal(settled, false);
  release();
  await running;
  await tick();
  assert.equal(settled, true);
  assert.equal(b.compactor.quietlyCompacting('s1'), false);
});

test('a chat with nothing in flight is settled at once', async () => {
  const b = bench();
  let settled = false;
  b.compactor.settled('s1').then(() => { settled = true; });
  await tick();
  assert.equal(settled, true);
});

test('the switch turns the whole thing off', async () => {
  const b = bench({ enabled: () => false });
  assert.equal(await b.compactor.consider('s1', 'F:/p', chat({ from: 10_000, used: 50_000 })), false);
  assert.equal(b.timers.pending(), 0);
});

test('a compaction that throws is reported and leaves the chat alone', async () => {
  const b = bench({ compact: async () => { throw new Error('the engine said no'); } });
  await b.compactor.check('s1', 'F:/p', 0);
  assert.ok(b.logs.some((line) => /the engine said no/.test(line)));
  assert.equal(b.compactor.quietlyCompacting('s1'), false);
});
