// Memory is never a reason for Synapse to stop ComfyUI.
//
// A local model's resident VRAM is normal and Glia owns loading and allocation. When a
// local turn starts, a running and idle ComfyUI may be asked to free its image models
// without waiting for memory or stopping anything; an imagegen batch also asks when it
// ends. These tests pin that polite request, and the absence of the old VRAM probe,
// memory wait and memory-driven kill path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import * as launch from '../src/imagegen/launch.js';
import { normalize } from '../src/config.js';
import { createLocalLease } from '../src/local-lease.js';
import { createResourceArbiter } from '../src/resource-arbiter.js';

const ROOT = process.cwd();
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('the VRAM probe, memory wait and memory-driven kill are gone; the idle unload hook is wired', () => {
  assert.equal('releaseComfyMemory' in launch, false);
  assert.equal('comfyMemoryReleased' in launch, false);
  const launchSource = read('src/imagegen/launch.js');
  assert.doesNotMatch(launchSource, /releaseComfyMemory|comfyMemoryReleased|terminating it for the resource lease/);
  const index = read('src/index.js');
  assert.doesNotMatch(index, /releaseComfyMemory|beforeStart\s*:/);
  assert.match(index, /freeIdleComfyModels/);
  assert.match(index, /beforePrompt:\s*async/);
  const lease = read('src/local-lease.js');
  assert.doesNotMatch(lease, /\bbeforeStart\b|memory handover/i, 'the local lease still has a pre-start memory gate');
  assert.match(lease, /\bbeforePrompt\b/, 'the local lease has no pre-prompt idle-unload hook');
  assert.equal('releaseSec' in normalize({ imagegen: { releaseSec: 15 } }).imagegen, false);
  assert.doesNotMatch(read('web/settings-panes.js'), /imagegen\.releaseSec|Renderer release wait/);
});

test('a local turn starts from its own resource grant and ignores any old pre-start hook', async () => {
  const resources = createResourceArbiter({ defaultHoldMs: 5000 });
  let called = 0;
  const lease = createLocalLease({
    resourceArbiter: resources,
    beforeStart: async () => {
      called += 1;
      return { ok: false };
    },
  });
  const handle = await lease.acquire({
    serverKey: 'http://local-model',
    label: 'Local model',
    sessionId: 'ses_local',
    holder: 'Alpha',
  });
  assert.ok(handle, 'the local turn did not start');
  assert.equal(handle.started, true);
  assert.equal(called, 0, 'a pre-start hook still ran for the local turn');
  assert.equal(resources.snapshot().leases.length, 1, 'the local turn did not keep its own resource grant');
  lease.release(handle);
  assert.equal(resources.snapshot().leases.length, 0);
});

test('a granted local turn runs the advisory beforePrompt hook once after its grant and continues on failure', async () => {
  const resources = createResourceArbiter({ defaultHoldMs: 5000 });
  let called = 0;
  let sawGrant = false;
  const warnings = [];
  const lease = createLocalLease({
    resourceArbiter: resources,
    log: { info() {}, warn(line) { warnings.push(line); } },
    beforePrompt: async () => {
      called += 1;
      sawGrant = resources.snapshot().leases.length === 1;
      throw new Error('the free request timed out');
    },
  });
  const handle = await lease.acquire({
    serverKey: 'http://local-model',
    label: 'Local model',
    sessionId: 'ses_local',
    holder: 'Alpha',
  });
  assert.ok(handle);
  assert.equal(handle.started, true);
  assert.equal(called, 1);
  assert.equal(sawGrant, true, 'the hook ran before the local turn held its resource grant');
  assert.match(warnings.join('\n'), /pre-prompt request failed: the free request timed out/);
  lease.release(handle);
  assert.equal(resources.snapshot().leases.length, 0);
});

test('only a running, idle ComfyUI is asked to free its models; busy or absent is left alone', async () => {
  const freed = [];
  const free = async (...args) => {
    freed.push(args);
    return { ok: true };
  };
  const idle = await launch.freeIdleComfyModels('http://renderer:8188', {
    queue: async () => ({ ok: true, running: 0, pending: 0 }),
    free,
  });
  assert.deepEqual(idle, { ok: true, requested: true });
  assert.equal(freed.length, 1);
  assert.equal(freed[0][0], 'http://renderer:8188');

  const before = freed.length;
  for (const queue of [
    async () => ({ ok: true, running: 1, pending: 0 }),
    async () => ({ ok: true, running: 0, pending: 1 }),
    async () => ({ ok: false, running: 0, pending: 0 }),
    async () => { throw new Error('connection refused'); },
  ]) {
    const out = await launch.freeIdleComfyModels('http://renderer:8188', { queue, free });
    assert.equal(out.ok, true);
    assert.equal(freed.length, before, 'a busy or absent renderer received /free');
  }
  const invalid = await launch.freeIdleComfyModels('not-a-url', { queue: async () => { throw new Error('must not ask'); }, free });
  assert.deepEqual(invalid, { ok: true, skipped: 'no-renderer' });
  const refused = await launch.freeIdleComfyModels('http://renderer:8188', {
    queue: async () => ({ ok: true, running: 0, pending: 0 }),
    free: async () => ({ ok: false, why: 'HTTP 503' }),
  });
  assert.deepEqual(refused, { ok: false, skipped: 'request-failed', why: 'HTTP 503' });
});

test('ComfyUI can only be stopped by the operator Stop or stuck-render recovery', () => {
  const launchSource = read('src/imagegen/launch.js');
  assert.equal(
    (launchSource.match(/\bstopComfy\(/g) || []).length,
    2,
    'launch.js should hold the definition and the stuck-render call only',
  );
  const restart = /export async function restartComfy\([\s\S]*?\n}\n/.exec(launchSource);
  assert.ok(restart, 'restartComfy is missing');
  assert.match(restart[0], /stopComfy\(/, 'stuck-render recovery no longer owns its allowed kill');
  const api = read('src/api.js');
  assert.equal((api.match(/\bstopComfy\(/g) || []).length, 1, 'api.js has another renderer-stop path');
  const stopRoute = /imagegenStop: async \(\) => \{[\s\S]*?\n    \},/.exec(api);
  assert.ok(stopRoute, 'the operator Status Stop operation is missing');
  assert.match(stopRoute[0], /stopComfy\(/, 'the Status Stop chip no longer stops the renderer');
  assert.match(stopRoute[0], /revokeOwner\?\.\('imagegen'/, 'stopping the renderer leaves the batch holding RAM + VRAM');
  assert.match(read('src/mcp/imagegen-server.js'), /status\?\.renewed !== true[\s\S]*answer\.revoked = true/, 'a revoked lease is never silently kept alive');
  for (const rel of [
    'src/index.js',
    'src/imagegen/batch.js',
    'src/local-lease.js',
    'src/mcp/imagegen-server.js',
  ]) {
    assert.doesNotMatch(read(rel), /\bstopComfy\(/, `${rel} can still kill ComfyUI`);
  }
});

test('the image MCP sends one JSON-RPC answer per call and can confirm a revoked lease before recovery', () => {
  const server = read('src/mcp/imagegen-server.js');
  assert.doesNotMatch(
    server,
    /send\(result\(id/,
    'wrapping result() in send() writes a literal undefined after every tool answer',
  );
  assert.match(server, /return result\(id, payload/);
  assert.match(server, /answer\.refreshLease = \(\) => renewLease/);
  assert.match(
    read('src/imagegen.js'),
    /claim\.refreshLease\(\)[\s\S]*state\?\.revoked === true/,
    'renderer-loss recovery does not check for an operator stop first',
  );
});
