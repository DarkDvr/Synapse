// Regressions from the adversarial pass: orphaned grants, token collision, crash
// recovery, queue flooding and malformed request bodies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { createResourceArbiter } from '../src/resource-arbiter.js';
import { readBody, settleResourceGrant } from '../src/server.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('a grant whose client disconnected before delivery is released immediately', async () => {
  const released = [];
  const sent = [];
  const api = { resourcesRelease: async (body) => { released.push(body); return { ok: true, released: true }; } };
  const abort = new AbortController();
  abort.abort();
  const res = { destroyed: true, writableEnded: false, writableFinished: false };
  const out = { ok: true, token: 'private-token-not-logged', resources: ['ram'] };
  const result = await settleResourceGrant({ api, res, abort, out, send: (r, status, body) => sent.push(status) });
  assert.deepEqual(result, { delivered: false, released: true });
  assert.equal(released.length, 1);
  assert.equal(released[0].token, out.token);
  assert.equal(sent.length, 0, 'the undelivered token is never sent or exposed');
  let delivered = null;
  const live = new AbortController();
  const ok = await settleResourceGrant({
    api: { resourcesRelease: async () => assert.fail('must not release a delivered grant') },
    res: { destroyed: false, writableEnded: false, writableFinished: true },
    abort: live, out: { ok: true, token: 'delivered-token' },
    send: (_res, status, body) => { delivered = { status, body }; },
  });
  assert.deepEqual(ok, { delivered: true, released: false });
  assert.equal(delivered.status, 200);
  assert.equal(delivered.body.token, 'delivered-token');
});

test('a duplicate random token is regenerated instead of overwriting the first lease', async () => {
  const original = crypto.randomBytes;
  crypto.randomBytes = () => Buffer.alloc(24, 7);
  try {
    const ra = createResourceArbiter({ defaultHoldMs: 60 });
    const first = await ra.request({ resources: ['ram'], owner: { label: 'first' }, holdMs: 60 });
    const second = await ra.request({ resources: ['vram'], owner: { label: 'second' }, holdMs: 60 });
    assert.notEqual(first.token, second.token);
    assert.equal(ra.snapshot().leases.length, 2);
    assert.equal(ra.release(first.token).ok, true);
    assert.equal(ra.snapshot().resources.find((r) => r.id === 'ram').held, null);
    assert.equal(ra.snapshot().resources.find((r) => r.id === 'vram').held.owner.label, 'second');
    assert.equal(ra.release(second.token).ok, true);
    assert.equal(ra.snapshot().leases.length, 0);
  } finally {
    crypto.randomBytes = original;
  }
});

test('renew extends only a live lease, restarts its expiry, and cannot revive a dead token', async () => {
  const ra = createResourceArbiter({ defaultHoldMs: 1000 });
  const lease = await ra.request({ resources: ['ram'], owner: { label: 'heartbeat' }, holdMs: 40 });
  await wait(15);
  const renewed = ra.renew(lease.token, { holdMs: 100 });
  assert.equal(renewed.ok, true);
  assert.ok(renewed.expiresAt >= lease.at + 100, 'expiry is measured from the renewal');
  await wait(45);
  assert.equal(ra.snapshot().leases.length, 1, 'the original timer did not free the renewed lease');
  assert.equal(ra.release(lease.token).ok, true);
  assert.equal(ra.renew(lease.token).ok, false);
  await wait(110);
  assert.equal(ra.snapshot().leases.length, 0);
});

test('the queue refuses excess waiters without disturbing admitted ones', async () => {
  const ra = createResourceArbiter({ defaultHoldMs: 1000, maxQueue: 3 });
  const holder = await ra.request({ resources: ['ram'], owner: { label: 'holder' } });
  const ctrls = [];
  const admitted = [];
  for (let i = 0; i < 3; i += 1) {
    const c = new AbortController(); ctrls.push(c);
    admitted.push(ra.request({ resources: ['ram'], owner: { label: `waiter ${i}` }, signal: c.signal }));
  }
  assert.equal(ra.snapshot().queue.length, 3);
  assert.equal(ra.snapshot().queueLimit, 3);
  const refused = await ra.request({ resources: ['vram'], owner: { label: 'overflow' } });
  assert.deepEqual([refused.ok, refused.code], [false, 'busy']);
  assert.equal(ra.snapshot().queue.length, 3, 'overflow cannot displace an admitted waiter');
  ctrls.forEach((c) => c.abort());
  assert.equal((await Promise.all(admitted)).every((out) => out.code === 'cancelled'), true);
  assert.equal(ra.snapshot().queue.length, 0);
  ra.release(holder.token);
});

test('malformed JSON is a 400 client error, not a server failure', async () => {
  const req = new PassThrough();
  const parsed = readBody(req);
  req.end('{not json');
  await assert.rejects(parsed, (err) => err.status === 400 && /invalid JSON/.test(err.message));
});

test('the external imagegen client renews its short lease while alive and stops on release', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/mcp/imagegen-server.js'), 'utf8');
  assert.match(src, /const RESOURCE_HOLD_MS = 5 \* 60 \* 1000/);
  assert.match(src, /const RESOURCE_RENEW_MS = 60 \* 1000/);
  assert.match(src, /\/api\/resources\/renew/);
  assert.match(src, /claim\.stopHeartbeat\?\.\(\)/);
  assert.doesNotMatch(src, /holdMs: 2 \* 60 \* 60 \* 1000/);
});

test('imagegen called by the active local turn borrows memory from that same project, then returns it', async () => {
  const ra = createResourceArbiter({ defaultHoldMs: 5000 });
  const project = 'F:/projects/bunny';
  const parent = await ra.request({ resources: ['ram', 'vram'], owner: { kind: 'local-model', label: 'Bunny - your message', dir: project }, holdMs: 5000 });
  let otherSettled = false;
  const other = ra.request({ resources: ['ram', 'vram'], owner: { kind: 'imagegen', label: 'Other project image tool', dir: 'F:/projects/other' }, holdMs: 5000 }).then((out) => { otherSettled = true; return out; });
  await wait(10);
  assert.equal(otherSettled, false);
  const child = await ra.request({ resources: ['ram', 'vram'], owner: { kind: 'imagegen', label: 'Bunny image tool', dir: `${project}/` }, holdMs: 5000 });
  assert.equal(child.ok, true);
  assert.equal(child.nested, true, 'same-project tool call is not queued behind its own paused turn');
  let snap = ra.snapshot();
  assert.equal(snap.queue.length, 1, 'the other project stays in FIFO');
  assert.equal(snap.resources.find((r) => r.id === 'ram').held.owner.kind, 'imagegen');
  assert.equal(snap.resources.find((r) => r.id === 'vram').held.owner.kind, 'imagegen');
  ra.release(child.token);
  snap = ra.snapshot();
  assert.equal(snap.resources.find((r) => r.id === 'ram').held.owner.label, 'Bunny - your message');
  assert.equal(otherSettled, false, 'restoring the parent does not hand its resources to another project');
  ra.release(parent.token);
  const gotOther = await other;
  assert.equal(gotOther.ok, true);
  ra.release(gotOther.token);
  assert.equal(ra.snapshot().leases.length, 0);
});

test('a nested tool lease that expires returns control to the still-live local turn', async () => {
  const ra = createResourceArbiter({ defaultHoldMs: 5000 });
  const dir = 'F:/projects/bunny';
  const parent = await ra.request({ resources: ['ram', 'vram'], owner: { kind: 'local-model', label: 'Bunny turn', dir }, holdMs: 500 });
  const child = await ra.request({ resources: ['ram', 'vram'], owner: { kind: 'imagegen', label: 'Bunny tool', dir }, holdMs: 30 });
  assert.equal(child.nested, true);
  await wait(65);
  const snap = ra.snapshot();
  assert.equal(snap.resources.find((r) => r.id === 'vram').held.owner.label, 'Bunny turn', 'parent resumes after a crashed child expires');
  assert.equal(snap.leases.some((l) => l.owner.label === 'Bunny tool'), false);
  ra.release(parent.token);
  assert.equal(ra.snapshot().leases.length, 0);
});

test('if the parent ends during a nested tool, the child finishes alone and releases normally', async () => {
  const ra = createResourceArbiter({ defaultHoldMs: 5000 });
  const dir = 'F:/projects/bunny';
  const parent = await ra.request({ resources: ['ram', 'vram'], owner: { kind: 'local-model', label: 'Bunny turn', dir }, holdMs: 5000 });
  const child = await ra.request({ resources: ['ram', 'vram'], owner: { kind: 'imagegen', label: 'Bunny tool', dir }, holdMs: 5000 });
  assert.equal(child.nested, true);
  assert.equal(ra.release(parent.token).ok, true, 'Stop can still release the local turn token while the tool runs');
  assert.equal(ra.snapshot().resources.find((r) => r.id === 'ram').held.owner.label, 'Bunny tool');
  assert.equal(ra.release(child.token).ok, true);
  assert.equal(ra.snapshot().leases.length, 0);
  assert.equal(ra.snapshot().resources.some((r) => r.held), false);
});
