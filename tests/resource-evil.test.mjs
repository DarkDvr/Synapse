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
