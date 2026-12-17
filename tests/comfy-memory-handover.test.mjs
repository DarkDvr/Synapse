// Before a local turn, a warm ComfyUI must actually give RAM/VRAM back. The arbiter
// already owns the heavy lease here, so an uncooperative renderer can be terminated
// and started again when the next picture needs it.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { comfyMemoryReleased, releaseComfyMemory } from '../src/imagegen/launch.js';
import { createResourceArbiter } from '../src/resource-arbiter.js';
import { createLocalLease } from '../src/local-lease.js';

const GB = 1024 ** 3;
const stats = (used, total = 10 * GB) => ({ ok: true, devices: [{ total, free: total - used, used }] });
const box = { url: 'http://renderer:8188', home: 'C:\\ComfyUI', launch: 'C:\\Synapse\\data\\comfy-launch.cmd' };
const quiet = { info() {}, warn() {} };

test('memory counts prove a material drop, not merely that the HTTP request succeeded', () => {
  assert.equal(comfyMemoryReleased(stats(3 * GB), stats(400 * 1024 ** 2)), true);
  assert.equal(comfyMemoryReleased(stats(3 * GB), stats(2.9 * GB)), false, 'unchanged allocated memory is not release');
  assert.equal(comfyMemoryReleased(stats(100 * 1024 ** 2), stats(100 * 1024 ** 2)), true, 'already low memory needs no drop');
  assert.equal(comfyMemoryReleased({ ok: false }, stats(0)), false, 'unreadable counters never prove a release');
});

test('a renderer already free or not running costs no request and no kill', async () => {
  const calls = [];
  const free = await releaseComfyMemory(box, {
    log: quiet, read: async () => stats(40 * 1024 ** 2),
    ask: async () => { calls.push('ask'); }, stop: async () => { calls.push('stop'); },
  });
  assert.equal(free.ok, true);
  assert.equal(free.alreadyFree, true);
  assert.deepEqual(calls, []);
  const absent = await releaseComfyMemory(box, {
    log: quiet, read: async () => ({ ok: false, absent: true }),
    ask: async () => { calls.push('ask'); }, stop: async () => { calls.push('stop'); },
  });
  assert.equal(absent.ok, true);
  assert.equal(absent.absent, true);
  assert.deepEqual(calls, [], 'a refused connection holds no memory');
});

test('asking ComfyUI to free succeeds when its counters fall below the wait deadline', async () => {
  let reads = 0;
  const calls = [];
  const out = await releaseComfyMemory(box, {
    waitSec: 1, pollMs: 5, log: quiet,
    read: async () => (++reads === 1 ? stats(4 * GB) : reads === 2 ? stats(4 * GB) : stats(350 * 1024 ** 2)),
    ask: async (url) => { calls.push(['ask', url]); return { ok: true }; },
    stop: async () => { calls.push(['stop']); return { ok: true, killed: 1 }; },
    up: async () => false,
  });
  assert.equal(out.ok, true);
  assert.equal(out.released, true);
  assert.equal(out.killed, undefined);
  assert.deepEqual(calls, [['ask', box.url]]);
});

test('a stuck renderer is terminated after N seconds and release is not claimed too early', async () => {
  const calls = [];
  const out = await releaseComfyMemory(box, {
    waitSec: 0.04, pollMs: 8, log: quiet,
    read: async () => stats(4 * GB),
    ask: async () => { calls.push('ask'); return { ok: true }; },
    stop: async (opts) => { calls.push(['stop', opts.home, opts.launcher]); return { ok: true, killed: 2 }; },
    up: async () => false,
  });
  assert.equal(out.ok, true);
  assert.equal(out.killed, true);
  assert.equal(out.killedCount, 2);
  assert.ok(out.waitedMs >= 30, 'the renderer got its full grace');
  assert.deepEqual(calls, ['ask', ['stop', box.home, box.launch]]);
});

test('unreadable memory also ends in a kill, and failure to stop blocks the local turn', async () => {
  const calls = [];
  const killed = await releaseComfyMemory(box, {
    waitSec: 0.03, pollMs: 5, log: quiet,
    read: async () => ({ ok: false, why: 'timed out' }),
    ask: async () => { calls.push('ask'); },
    stop: async () => { calls.push('stop'); return { ok: true, killed: 1 }; },
    up: async () => false,
  });
  assert.equal(killed.ok, true);
  assert.equal(killed.killed, true);
  assert.deepEqual(calls, ['ask', 'stop']);

  const failed = await releaseComfyMemory(box, {
    waitSec: 0.03, pollMs: 5, log: quiet,
    read: async () => stats(4 * GB), ask: async () => {},
    stop: async () => ({ ok: false, why: 'not my folder' }), up: async () => true,
  });
  assert.equal(failed.ok, false);
  assert.match(failed.why, /not my folder/);
  const stubborn = await releaseComfyMemory(box, {
    waitSec: 0.03, pollMs: 5, log: quiet, sleepFn: async () => {},
    read: async () => stats(4 * GB), ask: async () => {},
    stop: async () => ({ ok: true, killed: 0 }), up: async () => true,
  });
  assert.equal(stubborn.ok, false);
  assert.match(stubborn.why, /still answering/);
});

test('cancelling the local turn stops the handover without killing the renderer', async () => {
  const controller = new AbortController();
  const calls = [];
  const out = await releaseComfyMemory(box, {
    waitSec: 1, pollMs: 5, log: quiet, signal: controller.signal,
    read: async () => stats(4 * GB),
    ask: async () => { controller.abort(); calls.push('ask'); },
    stop: async () => { calls.push('stop'); return { ok: true, killed: 1 }; },
  });
  assert.equal(out.ok, false);
  assert.equal(out.cancelled, true);
  assert.deepEqual(calls, ['ask']);
});

test('a hung /free cannot extend the release deadline', async () => {
  const calls = [];
  const started = Date.now();
  const out = await releaseComfyMemory(box, {
    waitSec: 0.04, pollMs: 8, log: quiet,
    read: async () => stats(4 * GB),
    ask: () => { calls.push('ask'); return new Promise(() => {}); },
    stop: async () => { calls.push('stop'); return { ok: true, killed: 1 }; },
    up: async () => false,
  });
  assert.equal(out.ok, true);
  assert.equal(out.killed, true);
  assert.deepEqual(calls, ['ask', 'stop']);
  assert.ok(Date.now() - started < 800, 'the kill happens on the N-second budget, not the HTTP timeout');
});

test('a local lease does not start its prompt when memory handover fails, and frees the queue', async () => {
  const resources = createResourceArbiter({ defaultHoldMs: 60_000 });
  let started = 0;
  const lease = createLocalLease({
    resourceArbiter: resources,
    beforeStart: async () => ({ ok: false, why: 'renderer would not die' }),
  });
  const server = { key: 'local:http://renderer', label: 'Local' };
  const handle = await lease.acquire({ serverKey: server.key, label: server.label, sessionId: 's1', holder: 'Alpha' });
  assert.equal(handle, null);
  assert.equal(started, 0);
  assert.equal(resources.snapshot().leases.length, 0, 'the heavy lease is given back for the next waiter');
});
