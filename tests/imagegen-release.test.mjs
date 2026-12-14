// The unload experiment: stop the model host after permission, load the same model back
// after the render. These are the facts the tool relies on, against a fake host.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  inspectHost,
  releaseVerdict,
  releaseHost,
  restoreHost,
} from '../src/imagegen/engine-release.js';

const MODEL = 'Qwen4-35b-Swift-Q5-Uncensored-128k';
const HOST = 'http://127.0.0.1:8080';

function fakeGlia({
  loaded = [{ id: MODEL, ownedBy: 'basalt' }],
  state = 'ready',
  service = 'glia',
  stopFails = false,
  neverReady = false,
} = {}) {
  const world = { state, loaded: loaded.map((row) => ({ ...row })) };
  const calls = [];
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const fetchImpl = async (url, options = {}) => {
    const path = new URL(String(url)).pathname;
    const method = String(options.method || 'GET').toUpperCase();
    calls.push({ method, path, body: options.body ? JSON.parse(String(options.body)) : null });
    if (path === '/api/health') {
      return reply(200, { service, state: world.state, model: world.loaded[0]?.id ?? null });
    }
    if (path === '/v1/models') {
      return reply(200, {
        data: world.loaded.map((row) => ({
          id: row.id,
          owned_by: row.ownedBy,
          status: { value: 'loaded' },
        })),
      });
    }
    if (path === '/api/server/stop' && method === 'PUT') {
      if (stopFails) return reply(500, { error: { message: 'stop refused' } });
      world.loaded = [];
      world.state = 'idle';
      return reply(200, { state: 'idle', port_free: true });
    }
    if (path === '/api/models/restart' && method === 'POST') {
      const model = JSON.parse(String(options.body)).model;
      world.loaded = [{ id: model, ownedBy: 'basalt' }];
      world.state = 'loading';
      if (!neverReady) setTimeout(() => (world.state = 'ready'), 5);
      return reply(200, { model, state: 'running' });
    }
    return reply(404, { error: { message: 'not found' } });
  };
  return { world, calls, fetchImpl };
}

test('the loaded model is stopped, and the same one is loaded back', async () => {
  const host = fakeGlia();
  const released = await releaseHost(HOST, { fetchImpl: host.fetchImpl });
  assert.equal(released.ok, true);
  assert.equal(released.released, true);
  assert.deepEqual(released.models, [MODEL]);
  assert.ok(released.unloadMs >= 0);
  assert.deepEqual(
    host.calls.filter((call) => call.path === '/api/server/stop'),
    [{ method: 'PUT', path: '/api/server/stop', body: null }],
  );
  assert.deepEqual(host.world.loaded, [], 'the host really was emptied');

  const restored = await restoreHost(HOST, released.models[0], {
    fetchImpl: host.fetchImpl,
    waitMs: 500,
    pollMs: 2,
  });
  assert.equal(restored.ok, true);
  assert.equal(restored.state, 'ready');
  assert.equal(host.world.loaded[0].id, MODEL, 'the same model is back');
  assert.ok(host.calls.some((call) => call.path === '/api/models/restart' && call.body.model === MODEL));
});

test('a quiet host is not stopped, and nothing is loaded back', async () => {
  const host = fakeGlia({ loaded: [], state: 'idle' });
  const released = await releaseHost(HOST, { fetchImpl: host.fetchImpl });
  assert.equal(released.ok, true);
  assert.equal(released.released, false);
  assert.deepEqual(released.models, []);
  assert.equal(host.calls.some((call) => call.path === '/api/server/stop'), false);
});

test('a host that is working is refused rather than interrupted', async () => {
  const host = fakeGlia({ state: 'working' });
  const released = await releaseHost(HOST, { fetchImpl: host.fetchImpl, waitMs: 5, pollMs: 1 });
  assert.equal(released.ok, false);
  assert.match(released.why, /generating for another request/);
  assert.equal(host.calls.some((call) => call.path === '/api/server/stop'), false);
  assert.equal(host.world.loaded.length, 1, 'the running model was left alone');
});

test('a host finishing the request that produced the tool call is waited for, not called busy', async () => {
  // Measured on 14 Dec: the tool call begins a few milliseconds after the model's
  // response closes, and the host can still say `working` for that moment. The wait
  // must let that pass; only a request that really is running for the whole grace is a
  // refusal.
  const host = fakeGlia({ state: 'working' });
  setTimeout(() => (host.world.state = 'ready'), 20);
  const released = await releaseHost(HOST, { fetchImpl: host.fetchImpl, waitMs: 500, pollMs: 2 });
  assert.equal(released.ok, true, released.why);
  assert.equal(released.released, true);
  assert.equal(released.models[0], MODEL);
  assert.ok(host.calls.some((call) => call.path === '/api/server/stop'), 'the host was stopped once it was ready');
});

test('a loading or broken host is refused, and says what it saw', async () => {
  const loading = fakeGlia({ state: 'loading' });
  assert.match(releaseVerdict({ health: loading.world, loaded: loading.world.loaded }).why, /still loading/);
  const broken = releaseVerdict({
    health: { state: 'error', problem: 'weights unreadable' },
    loaded: [],
  });
  assert.equal(broken.ok, false);
  assert.match(broken.why, /weights unreadable/);
});

test('an external endpoint cannot be unloaded by stopping Glia', async () => {
  const host = fakeGlia({ loaded: [{ id: 'remote-qwen', ownedBy: 'openai' }] });
  const released = await releaseHost(HOST, { fetchImpl: host.fetchImpl });
  assert.equal(released.ok, false);
  assert.match(released.why, /external endpoint Glia only proxies/);
  assert.equal(host.calls.some((call) => call.path === '/api/server/stop'), false);
});

test('a host that is not Glia is refused; a host that cannot be reached has nothing to unload', async () => {
  const other = fakeGlia({ service: 'somethingelse' });
  const notGlia = await inspectHost(HOST, { fetchImpl: other.fetchImpl });
  assert.equal(notGlia.ok, false);
  assert.match(notGlia.why, /does not answer as Glia/);
  const refused = await releaseHost(HOST, { fetchImpl: other.fetchImpl });
  assert.equal(refused.ok, false, 'a reachable host that is not Glia cannot be released by this tool');

  const downFetch = async () => {
    throw new Error('connect ECONNREFUSED');
  };
  const down = await inspectHost(HOST, { fetchImpl: downFetch });
  assert.equal(down.ok, false);
  assert.equal(down.unreachable, true);
  assert.match(down.why, /could not be asked/);
  const skipped = await releaseHost(HOST, { fetchImpl: downFetch });
  assert.equal(skipped.ok, true, 'a render can go ahead with no host answering');
  assert.equal(skipped.released, false);
  assert.equal(skipped.skipped, true);
});

test('a stop that fails does not claim to have unloaded the model', async () => {
  const host = fakeGlia({ stopFails: true });
  const released = await releaseHost(HOST, { fetchImpl: host.fetchImpl });
  assert.equal(released.ok, false);
  assert.match(released.why, /could not unload/);
});

test('a reload that never becomes ready is reported, not spun on for ever', async () => {
  const host = fakeGlia({ neverReady: true });
  const restored = await restoreHost(HOST, MODEL, {
    fetchImpl: host.fetchImpl,
    waitMs: 20,
    pollMs: 2,
  });
  assert.equal(restored.ok, false);
  assert.match(restored.why, /did not report .* ready/);
});
