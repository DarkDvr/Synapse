// The machine's shared resources are granted by one ledger. A request takes all of its
// resources together and keeps its place in line for each one; it never checks a flag and
// hopes nobody else checked the same flag before it acted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createResourceArbiter, normalizeResources, resourceLabel } from '../src/resource-arbiter.js';

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
const owner = (label, extra = {}) => ({ kind: 'local-model', label, ...extra });

test('resource names normalise, and their human label lists what was claimed', () => {
  assert.deepEqual(normalizeResources(['RAM', 'vram', 'ram', 'unknown', 'input']), ['ram', 'vram', 'input']);
  assert.equal(resourceLabel(['vram', 'ram']), 'VRAM + RAM');
  assert.equal(resourceLabel('screen,input'), 'Screen + keyboard and mouse');
  assert.deepEqual(normalizeResources(['nothing']), []);
  assert.deepEqual(normalizeResources(['__proto__', 'constructor', 'ram']), ['ram'], 'inherited names never enter the catalogue');
});

test('prototype-name requests are invalid and absurd hold times are bounded', async () => {
  const ra = createResourceArbiter({ defaultHoldMs: 1000 });
  for (const name of ['__proto__', 'constructor']) {
    const out = await ra.request({ resources: [name], owner: owner('Prototype probe') });
    assert.deepEqual([out.ok, out.code], [false, 'invalid']);
  }
  assert.equal(ra.snapshot().leases.length, 0);
  const held = await ra.request({ resources: ['ram'], owner: owner('Long hold'), holdMs: 1e20 });
  assert.equal(held.ok, true);
  assert.equal(held.expiresAt - held.at, 24 * 60 * 60 * 1000, 'timers never overflow into an instant expiry');
  ra.release(held.token);
});

test('a request gets all its resources or waits, and FIFO fairness covers every shared resource', async () => {
  const ra = createResourceArbiter({ defaultHoldMs: 1000 });
  const a = await ra.request({ resources: ['vram', 'ram'], owner: owner('Alpha') });
  assert.equal(a.ok, true);
  assert.deepEqual(a.resources, ['vram', 'ram']);

  let bResolved = false;
  let dResolved = false;
  const bPromise = ra.request({ resources: ['ram', 'vram'], owner: owner('Beta') }).then((x) => { bResolved = true; return x; });
  const c = await ra.request({ resources: ['screen', 'input'], owner: owner('Gamma') });
  assert.equal(c.ok, true, 'unrelated screen/input work does not wait behind the VRAM');
  assert.equal(bResolved, false, 'the VRAM+RAM request has not been granted');
  const dPromise = ra.request({ resources: ['ram'], owner: owner('Delta') }).then((x) => { dResolved = true; return x; });
  await tick();
  assert.equal(dResolved, false, 'a later RAM-only request cannot jump a queued RAM+VRAM request');

  const snap = ra.snapshot();
  assert.equal(snap.queue.length, 2);
  assert.equal(snap.queue[0].owner.label, 'Beta');
  assert.deepEqual(snap.resources.find((x) => x.id === 'vram').held.owner.label, 'Alpha');
  assert.equal(JSON.stringify(snap).includes(a.token), false, 'snapshot never leaks the opaque token');

  assert.equal(ra.release(a.token, 'test finished').ok, true);
  const b = await bPromise;
  assert.equal(b.ok, true);
  await tick();
  assert.equal(dResolved, false, 'Delta still waits for the RAM lease Beta now owns');
  assert.equal(ra.release(c.token).ok, true);
  ra.release(b.token);
  const d = await dPromise;
  assert.equal(d.ok, true);
  ra.release(d.token);
  assert.deepEqual(ra.snapshot().leases, []);
  assert.deepEqual(ra.snapshot().queue, []);
});

test('cancelling or timing out removes just that waiter and lets the next request run', async () => {
  const ra = createResourceArbiter({ defaultHoldMs: 1000 });
  const hold = await ra.request({ resources: ['vram'], owner: owner('Holder') });
  const abort = new AbortController();
  const cancelled = ra.request({ resources: ['vram'], owner: owner('Cancel me'), signal: abort.signal });
  const timed = await ra.request({ resources: ['vram'], owner: owner('Timeout'), waitMs: 15 });
  assert.deepEqual([timed.ok, timed.code], [false, 'timeout']);
  assert.equal(ra.snapshot().queue.length, 1, 'the timed-out waiter left the queue');
  abort.abort();
  const cancelledOutcome = await cancelled;
  assert.deepEqual([cancelledOutcome.ok, cancelledOutcome.code], [false, 'cancelled']);
  ra.release(hold.token);
  const next = await ra.request({ resources: ['vram'], owner: owner('Next'), waitMs: 100 });
  assert.equal(next.ok, true);
  ra.release(next.token);
});

test('an expired lease is released and the queued request gets its resources', async () => {
  const ra = createResourceArbiter({ defaultHoldMs: 1000 });
  const first = await ra.request({ resources: ['vram'], owner: owner('Short'), holdMs: 20 });
  const nextPromise = ra.request({ resources: ['vram'], owner: owner('Next'), waitMs: 200 });
  const next = await nextPromise;
  assert.equal(next.ok, true, 'expiry did not strand the queue');
  assert.equal(ra.snapshot().leases.length, 1);
  assert.equal(ra.snapshot().leases[0].owner.label, 'Next');
  assert.equal(ra.release(first.token).ok, false, 'the expired token cannot free the new lease');
  ra.release(next.token);
});

test('the chat view names the holder and how many requests are ahead without exposing a token', async () => {
  const ra = createResourceArbiter({ defaultHoldMs: 1000 });
  const hold = await ra.request({ resources: ['vram', 'ram'], owner: owner('Yuliya image tool', { dir: 'F:\\p\\yuliya' }) });
  const one = ra.request({ resources: ['vram', 'ram'], owner: owner('Alpha turn', { dir: 'F:\\p\\alpha', sessionId: 's1' }) });
  const two = ra.request({ resources: ['vram'], owner: owner('Beta turn', { dir: 'F:\\p\\beta', sessionId: 's2' }) });
  const view = ra.forOwner({ dir: 'F:\\p\\beta', sessionId: 's2' });
  assert.deepEqual(view.waiting.resources, ['vram']);
  assert.equal(view.waiting.holder, 'Yuliya image tool');
  assert.match(view.waiting.id, /^rq_/, 'the request id lets a live snapshot update its own count');
  assert.deepEqual(view.ahead, ['Alpha turn']);
  assert.equal(view.aheadCount, 1);
  assert.equal(view.tasksAhead, 2, 'the task using RAM+VRAM is also ahead, plus the queued task');
  const hidden = ra.forOwner({ dir: 'F:\\p\\beta' }, { skip: (dir) => String(dir).includes('alpha') });
  assert.deepEqual(hidden.ahead, ['another request']);
  assert.equal(JSON.stringify(view).includes(hold.token), false);
  ra.release(hold.token);
  const a = await one;
  ra.release(a.token);
  const b = await two;
  ra.release(b.token);
});

test('the first waiter behind an active holder has one task ahead, not zero', async () => {
  const ra = createResourceArbiter({ defaultHoldMs: 1000 });
  const holder = await ra.request({ resources: ['ram', 'vram'], owner: owner('Holder', { dir: 'F:\\p\\holder' }) });
  const pending = ra.request({ resources: ['ram', 'vram'], owner: owner('First waiter', { dir: 'F:\\p\\first' }), waitMs: 500 });
  const view = ra.forOwner({ dir: 'F:\\p\\first' });
  assert.equal(view.aheadCount, 0, 'no earlier queued request');
  assert.equal(view.tasksAhead, 1, 'the active holder is one task ahead');
  ra.release(holder.token);
  const got = await pending;
  ra.release(got.token);
});

test('a queued request counts its nested imagegen project once, whichever lease holds the pools', async () => {
  const ra = createResourceArbiter({ defaultHoldMs: 5000 });
  const parent = await ra.request({
    resources: ['ram', 'vram'], owner: owner('Duck - your message', { kind: 'local-model', dir: 'F:\\p\\duck', sessionId: 'ses_duck' }),
  });
  const waiting = ra.request({
    resources: ['ram', 'vram'], owner: owner('Later project', { dir: 'F:\\p\\later' }), waitMs: 5000,
  });
  const child = await ra.request({
    resources: ['ram', 'vram'], owner: owner('Duck image tool', { kind: 'imagegen', dir: 'F:\\p\\duck' }),
  });
  assert.equal(child.nested, true);
  const view = ra.forOwner({ dir: 'F:\\p\\later' });
  assert.equal(view.aheadCount, 0);
  assert.equal(view.tasksAhead, 1, 'child and suspended parent are leases of one active project');
  ra.release(child.token);
  ra.release(parent.token);
  const later = await waiting;
  ra.release(later.token);
});

test('resource snapshots and owner views carry the monotonic change revision', async () => {
  const ra = createResourceArbiter({ defaultHoldMs: 5000 });
  const start = ra.snapshot().revision;
  const hold = await ra.request({ resources: ['ram'], owner: owner('Holder', { dir: 'F:\\p\\hold' }) });
  const granted = ra.snapshot().revision;
  assert.ok(granted > start);
  const waiting = ra.request({
    resources: ['ram'], owner: owner('Waiter', { dir: 'F:\\p\\wait' }), waitMs: 5000,
  });
  const queued = ra.snapshot().revision;
  assert.ok(queued > granted);
  assert.equal(ra.forOwner({ dir: 'F:\\p\\wait' }).revision, queued, 'the owner view is stamped with the same change');
  ra.release(hold.token);
  const later = await waiting;
  ra.release(later.token);
});

test('a synchronous claim records an already-approved screen grant and refuses a conflicting one', async () => {
  const ra = createResourceArbiter({ defaultHoldMs: 1000 });
  const claim = ra.claim({ resources: ['screen', 'input'], owner: owner('Desk'), holdMs: 1000 });
  assert.equal(claim.ok, true);
  assert.equal(ra.snapshot().resources.find((x) => x.id === 'screen').held.owner.label, 'Desk');
  assert.equal(ra.claim({ resources: ['input'], owner: owner('Other') }).ok, false);
  const pending = ra.request({ resources: ['input'], owner: owner('Queued'), waitMs: 200 });
  ra.release(claim.token);
  const got = await pending;
  assert.equal(got.ok, true);
  ra.release(got.token);
});

test('broadcast events expose who has resources but never the opaque release token', async () => {
  const events = [];
  const ra = createResourceArbiter({ defaultHoldMs: 1000, notify: (ev) => events.push(ev) });
  const wait = ra.request({ resources: ['vram'], owner: owner('Image tool') });
  const got = await wait;
  assert.equal(events[0].type, 'resources.queued');
  assert.equal(events[1].type, 'resources.granted');
  assert.equal(JSON.stringify(events).includes(got.token), false);
  assert.match(JSON.stringify(events), /Image tool/);
  ra.release(got.token);
  assert.equal(events.at(-1).type, 'resources.released');
  assert.equal(JSON.stringify(events).includes(got.token), false);
});

test('stopping imagegen revokes its lease and immediately lets the next project take the pools', async () => {
  const ra = createResourceArbiter({ defaultHoldMs: 5000 });
  const render = await ra.request({
    resources: ['ram', 'vram'],
    owner: owner('Alpha image tool', { kind: 'imagegen', dir: 'F:\\p\\alpha' }),
  });
  assert.equal(render.ok, true);
  const waiting = ra.request({
    resources: ['ram', 'vram'],
    owner: owner('Beta turn', { kind: 'local-model', dir: 'F:\\p\\beta' }),
    waitMs: 5000,
  });
  const out = ra.revokeOwner('imagegen', 'the operator stopped the renderer');
  assert.equal(out.released, 1);
  assert.deepEqual(out.ids, [render.id]);
  const next = await waiting;
  assert.equal(next.ok, true, 'the queued project was left waiting after the renderer stopped');
  assert.equal(ra.snapshot().leases.length, 1);
  assert.equal(ra.snapshot().leases[0].owner.kind, 'local-model');
  assert.equal(ra.release(render.token).ok, false, 'the revoked token cannot release the new holder');
  ra.release(next.token);
});

test('revoking a nested imagegen lease resumes its paused local turn and keeps other work queued', async () => {
  const ra = createResourceArbiter({ defaultHoldMs: 5000 });
  const parent = await ra.request({
    resources: ['ram', 'vram'],
    owner: owner('Alpha - your message', { kind: 'local-model', dir: 'F:\\p\\alpha', sessionId: 'ses_a' }),
  });
  const child = await ra.request({
    resources: ['ram', 'vram'],
    owner: owner('Alpha image tool', { kind: 'imagegen', dir: 'F:\\p\\alpha' }),
  });
  assert.equal(child.nested, true);
  const waiting = ra.request({
    resources: ['ram', 'vram'],
    owner: owner('Beta - your message', { kind: 'local-model', dir: 'F:\\p\\beta' }),
    waitMs: 5000,
  });
  let betaGranted = false;
  waiting.then(() => { betaGranted = true; });

  const out = ra.revokeOwner('imagegen', 'the operator stopped the renderer');
  assert.equal(out.released, 1);
  assert.equal(ra.renew(parent.token).ok, true, 'the paused local turn did not get its lease back');
  await tick();
  assert.equal(ra.snapshot().leases.length, 1);
  assert.equal(ra.snapshot().leases[0].owner.kind, 'local-model');
  assert.equal(betaGranted, false, 'unfinished local parent still owns the pools');
  ra.release(parent.token);
  const beta = await waiting;
  assert.equal(beta.ok, true);
  ra.release(beta.token);
});
