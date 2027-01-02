// Compacting while the answer is read: the decision, and the moment it is asked.
//
// Two things are pinned here. The decision has to be conservative — every shape of
// "we cannot see it" must be a no, because a compaction that was not needed costs
// the operator a summary and the detail it throws away. And the moment has to be
// the runner's own ("the turn ended and nothing was delegated"), not a schedule:
// there is no timer in this module to test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  turnGrowths,
  idleCompactPlan,
  createIdleCompactor,
  GROWTH_TURNS,
  GROWTH_HEADROOM,
} from '../src/idle-compact.js';

// A turn is an assistant step and the `idle` that closes it. `used` is the whole
// prompt that step sent, which is what the engine measures against its window.
const step = (used, created = 1) => ({ type: 'assistant', created, raw: { tokens: { input: used, cache: { read: 0 } } } });
const idle = (created = 2) => ({ type: 'idle', created });
const compact = (created = 3, status = 'completed') => ({ type: 'compaction', created, raw: { status, summary: 'summary' } });

/** A chat whose last turn grew by `used - from`, ending at `used`. */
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
  assert.equal(plan.need, 30_000);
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

test('the next turn is assumed to be half again as big as the last one', () => {
  // 20,000 of growth against 29,000 of room would *just* fit, so a rule that
  // compared them directly would wait. Half again does not fit, and waiting is the
  // expensive mistake: the operator pays for it at the keyboard.
  const plan = idleCompactPlan({ messages: chat({ from: 35_000, used: 55_000 }), context });
  assert.equal(plan.growth, 20_000);
  assert.equal(plan.need, 30_000);
  assert.equal(plan.left, 29_000);
  assert.equal(plan.due, true);
  assert.equal(GROWTH_HEADROOM, 1.5);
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
  // between the two prompts in that turn means nothing at all. The turns before
  // it belong to the old context and are discarded with it.
  const messages = [
    step(10_000, 1), idle(2),
    step(20_000, 3), idle(4),
    step(90_000, 5), compact(6), step(25_000, 7), idle(8),
  ];
  const growths = turnGrowths(messages);
  assert.equal(growths.length, 0);
  const plan = idleCompactPlan({ messages, context });
  assert.equal(plan.due, false); // used 25,000 and 59,000 left
  assert.equal(plan.growth, 0);
  assert.match(plan.reason, /no finished turn/);
});

test('growth from before a compaction does not compact the fresh context', () => {
  // A tool-heavy turn before a manual compaction used to stay in the last-three
  // window. A fresh 117K context then compacted again because that old turn had
  // grown by 314K. The new context starts its own history.
  const messages = [
    step(30_000, 1), idle(2),
    step(92_000, 3), idle(4),
    step(406_000, 5), idle(6),
    compact(7),
    step(38_000, 8),
    step(116_000, 9), idle(10),
  ];
  const growths = turnGrowths(messages);
  assert.equal(growths.length, 0, 'the old turns were carried into the new context');
  const plan = idleCompactPlan({ messages, context: 614_400 });
  assert.equal(plan.due, false);
  assert.equal(plan.growth, 0);
  assert.match(plan.reason, /no finished turn/);
  // The first finished turn after the compaction is the new baseline; the next
  // one is measured from it.
  messages.push(step(130_000, 11), idle(12));
  const later = turnGrowths(messages);
  assert.equal(later.length, 1);
  assert.equal(later[0].before, 116_000);
  assert.equal(later[0].after, 130_000);
  assert.equal(later[0].growth, 14_000);
});

test('a failed compaction does not throw away the growth history', () => {
  const messages = [
    step(10_000, 1), idle(2),
    step(30_000, 3), compact(4, 'failed'), idle(5),
    step(50_000, 6), idle(7),
  ];
  const growths = turnGrowths(messages);
  assert.deepEqual(growths.map((g) => g.growth), [20_000, 20_000]);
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
  // 81,500 used, 2,500 left, and the last three turns each added 100: there is
  // room for the next turn, even though a turn long ago was huge.
  assert.equal(plan.growth, 100);
  assert.equal(plan.due, false);
});

// ── the moment ──────────────────────────────────────────────────

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function bench(overrides = {}) {
  const calls = [];
  const logs = [];
  const compactor = createIdleCompactor({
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
  return { compactor, calls, logs };
}

test('the moment the workflow stops, the compaction runs once', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const b = bench({
    compact: async (id) => {
      b.calls.push(id);
      await gate;
      return true;
    },
  });
  const first = b.compactor.consider('s1');
  await tick();
  assert.deepEqual(b.calls, ['s1']);
  // A second turn end while it is still running is not a second compaction.
  assert.equal(await b.compactor.consider('s1'), false);
  assert.deepEqual(b.calls, ['s1']);
  release();
  assert.equal(await first, true);
});

test('a chat that is not due does nothing at all', async () => {
  const b = bench({ readMessages: async () => chat({ from: 10_000, used: 30_000 }) });
  assert.equal(await b.compactor.consider('s1'), false);
  assert.deepEqual(b.calls, []);
});

test('a harness that says no is a no, with no retry behind it', async () => {
  const b = bench({ blocked: async () => 'a run is live' });
  assert.equal(await b.compactor.consider('s1'), false);
  assert.deepEqual(b.calls, []);
  assert.equal(b.logs.length, 1);
  assert.match(b.logs[0], /a run is live/);
});

test('the decision is taken on the transcript in hand, not remembered', async () => {
  let messages = chat({ from: 10_000, used: 50_000 });
  const b = bench({ readMessages: async () => messages });
  assert.equal(await b.compactor.consider('s1'), true);
  // The operator sent a message between the turn end and this call.
  messages = [...chat({ from: 10_000, used: 50_000 }), { type: 'user', created: 99 }];
  const after = bench({ readMessages: async () => messages });
  assert.equal(await after.compactor.consider('s1'), false);
  assert.deepEqual(after.calls, []);
});

test('a message sent while the compaction runs waits for it', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const startedAfter = Date.now();
  const b = bench({
    compact: async () => {
      await gate;
      return true;
    },
  });
  const running = b.compactor.check('s1');
  await tick();
  assert.equal(b.compactor.quietlyCompacting('s1'), true);
  const startedAt = b.compactor.quietlyCompactingSince('s1');
  assert.ok(startedAt >= startedAfter && startedAt <= Date.now(), 'the running compaction has no start time');
  let settled = false;
  b.compactor.settled('s1').then(() => { settled = true; });
  await tick();
  assert.equal(settled, false);
  release();
  await running;
  await tick();
  assert.equal(settled, true);
  assert.equal(b.compactor.quietlyCompacting('s1'), false);
  assert.equal(b.compactor.quietlyCompactingSince('s1'), 0, 'the finished compaction kept its old start time');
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
  assert.equal(await b.compactor.consider('s1'), false);
  assert.deepEqual(b.calls, []);
});

test('a compaction that throws is reported and leaves the chat alone', async () => {
  const b = bench({ compact: async () => { throw new Error('the engine said no'); } });
  await b.compactor.check('s1');
  assert.ok(b.logs.some((line) => /the engine said no/.test(line)));
  assert.equal(b.compactor.quietlyCompacting('s1'), false);
});
