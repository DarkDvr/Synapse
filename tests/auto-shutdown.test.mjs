// Auto-Shutdown and a timer: the machine must not go to sleep on a promise the harness
// has already made.
//
// A timer is work in the future. The wake starts a turn, and the sweep comes back to
// this file when that turn ends — so a powered-off machine does the work late, or not at
// all. These tests ask the sweep directly: with a timer armed it does not arm the
// countdown, it drops one it had armed, and once the timer is gone it starts again.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createAutoShutdown } from '../src/auto-shutdown.js';

const MINUTE = 60_000;

/** One project with Auto-Shutdown on, nothing running, and a machine that is idle. */
function bench({ timers = [], startedAt = 0 } = {}) {
  const armed = [];
  const cancelled = [];
  const log = [];
  let clock = startedAt;
  const api = {
    runs: async () => ({ runs: [] }),
    timers: () => ({ timers: timers, recent: [] }),
    powerOffState: async () => ({ armed: armed.length > 0 }),
    armPowerCountdown: async () => {
      armed.push(clock);
      return { ok: true };
    },
    cancelPowerOff: async () => {
      cancelled.push(clock);
      return { ok: true };
    },
  };
  const engine = {
    listSessions: async () => [
      { id: 's1', directory: 'F:/projects/one', raw: { metadata: { synapse: { automation: { autoShutdown: true } } } } },
    ],
    listActiveSessions: async () => [],
    listForms: async () => [],
    listPendingPermissions: async () => [],
  };
  const sweep = createAutoShutdown({
    engine,
    api,
    logger: { channel: () => ({ info: (m) => log.push(m), warn: (m) => log.push(m), debug() {}, error() {} }) },
    getConfig: () => ({ automation: { shutdownMin: 5 } }),
    now: () => clock,
    // The machine itself has been untouched for an hour: only Synapse decides.
    userIdle: () => 60 * MINUTE,
  });
  return {
    sweep,
    armed,
    cancelled,
    log,
    /** Move the clock and run one sweep, optionally swapping the armed timers. */
    at(ms, options = {}) {
      clock = ms;
      if (options.timers) {
        timers.length = 0;
        timers.push(...options.timers);
      }
      return sweep.tick();
    },
  };
}

const timer = (due, dir = 'F:/projects/one') => ({ sessionId: 's1', dir, callId: 'call-1', comment: 'check it', due });

test('a timer holds the power-off while it is armed', async () => {
  const b = bench({ timers: [timer(Date.now() + 10 * MINUTE)] });
  for (let i = 0; i < 12; i += 1) await b.at(Date.now() + i * 30_000);
  assert.deepEqual(b.armed, [], 'the machine was armed to power off under a wake that was owed');
  const last = await b.at(Date.now() + 20 * MINUTE);
  assert.ok(last.skipped, 'the sweep claims to be waiting on something else');
  assert.match(String(last.skipped), /timer wakes/, 'the log does not say the machine is held by a timer');
});

test('the countdown it had armed is dropped when a timer appears', async () => {
  const b = bench();
  const start = Date.now();
  // Quiet long enough to arm, then a timer is set by the model.
  await b.at(start);
  const armedNow = await b.at(start + 6 * MINUTE);
  assert.equal(armedNow.armed?.ok, true, 'the sweep did not arm the countdown when it was quiet');
  assert.equal(b.armed.length, 1);

  const after = await b.at(start + 7 * MINUTE, { timers: [timer(start + 20 * MINUTE)] });
  assert.deepEqual(b.cancelled.length, 1, 'the armed countdown was not cancelled');
  assert.match(String(after.skipped), /timer wakes/, 'the log does not say why it was cancelled');
});

test('when the timer is gone the countdown starts again', async () => {
  const b = bench({ timers: [timer(Date.now() + 10 * MINUTE)] });
  const start = Date.now();
  await b.at(start);
  assert.equal(b.armed.length, 0, 'armed while the wake was owed');

  // The operator cancelled it: the armed set is empty, and the wait starts now.
  await b.at(start + 2 * MINUTE, { timers: [] });
  const early = await b.at(start + 3 * MINUTE);
  assert.ok(early.waiting > 0, 'the wait did not restart from the cancellation');
  const later = await b.at(start + 10 * MINUTE);
  assert.equal(later.armed?.ok, true, 'the countdown never started again after the cancel');
  assert.equal(b.armed.length, 1);
});

test('a run or a question still outranks a timer in the reason it gives', async () => {
  const b = bench({ timers: [timer(Date.now() + 10 * MINUTE)] });
  const start = Date.now();
  // Something running is the first thing to say, and the timer is not the answer.
  const run = await b.at(start);
  assert.match(String(run.skipped), /timer wakes|nothing/, 'the sweep did not run');
  // With a live turn, `quiet` is false for the turn's sake, and the timer is only the
  // second reason on the list.
  const sweepWithRun = createAutoShutdown({
    engine: {
      listSessions: async () => [{ id: 's1', directory: 'F:/p', raw: { metadata: { synapse: { automation: { autoShutdown: true } } } } }],
      listActiveSessions: async () => ['s2'],
      listForms: async () => [],
      listPendingPermissions: async () => [],
    },
    api: {
      runs: async () => ({ runs: [] }),
      timers: () => ({ timers: [timer(start + 10 * MINUTE)] }),
      powerOffState: async () => ({ armed: false }),
      armPowerCountdown: async () => ({ ok: true }),
      cancelPowerOff: async () => ({ ok: true }),
    },
    logger: { channel: () => ({ info() {}, warn() {}, debug() {}, error() {} }) },
    getConfig: () => ({ automation: { shutdownMin: 5 } }),
    now: () => start,
    userIdle: () => 60 * MINUTE,
  });
  const out = await sweepWithRun.tick();
  assert.match(String(out.skipped), /turn\(s\) running/, 'a live turn is not the reason it gives');
});

test('a timer in another project also holds the power-off', () => {
  // The promise is to the machine, not to a folder: the wake would start a turn on a
  // computer that is asleep.
  const other = createAutoShutdown({
    engine: {
      listSessions: async () => [{ id: 's1', directory: 'F:/a', raw: { metadata: { synapse: { automation: { autoShutdown: true } } } } }],
      listActiveSessions: async () => [],
      listForms: async () => [],
      listPendingPermissions: async () => [],
    },
    api: {
      runs: async () => ({ runs: [] }),
      timers: () => ({ timers: [{ sessionId: 's9', dir: 'F:/b', callId: 'c', due: Date.now() + 60_000 }] }),
      powerOffState: async () => ({ armed: false }),
      armPowerCountdown: async () => ({ ok: true }),
      cancelPowerOff: async () => ({ ok: true }),
    },
    logger: { channel: () => ({ info() {}, warn() {}, debug() {}, error() {} }) },
    getConfig: () => ({ automation: { shutdownMin: 5 } }),
    now: () => Date.now(),
    userIdle: () => 60 * MINUTE,
  });
  return other.tick().then((out) => {
    assert.match(String(out.skipped), /timer wakes/, 'a wake in another project did not hold the power-off');
  });
});
