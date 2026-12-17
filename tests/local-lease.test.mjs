// One turn at a time per local server (20 Nov).
//
// The failure this exists for: two projects on the same local model server, both
// turns sending their whole prompt at once. The server re-reads both, may reload a
// different model between them, and both crawl — "the model got slow" was really two
// turns on one server. The harness holds a lease per server and the second turn waits.
//
// These assert the rules without an engine: which models are local, and the queue.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { localServer, createLocalLease } from '../src/local-lease.js';
import { createResourceArbiter } from '../src/resource-arbiter.js';

const CONFIG = {
  engine: {
    opencode: {
      providers: [
        { id: 'local', name: 'Local LLM', type: 'local', baseURL: 'http://localhost:1235/v1' },
        { id: 'polystrata', name: 'PolyStrata', type: 'openai', baseURL: 'http://127.0.0.1:8080/v1' },
        { id: 'oc-go', name: 'OpenCode Go', type: 'openai', baseURL: 'https://opencode.ai/zen/go/v1' },
      ],
    },
  },
};

test('a localhost address is a local server, whatever its type says', () => {
  const server = localServer(CONFIG, 'polystrata/qwen3.8-flash');
  assert.equal(server.label, 'PolyStrata');
  assert.match(server.key, /127\.0\.0\.1:8080/);
  assert.equal(localServer(CONFIG, 'local/some-model')?.label, 'Local LLM');
});

test('a cloud model never waits, and a ref without a provider is not a server', () => {
  assert.equal(localServer(CONFIG, 'oc-go/deepseek-v4.1-flash'), null);
  assert.equal(localServer(CONFIG, 'unknown-model'), null);
  assert.equal(localServer(CONFIG, ''), null);
});

test('the second turn on one server waits for the first, and gets it in order', async () => {
  const lease = createLocalLease();
  const server = localServer(CONFIG, 'polystrata/a');
  const order = [];
  const first = await lease.acquire({ serverKey: server.key, label: server.label, sessionId: 's1', holder: 'Alpha - Coder 1 t1' });
  assert.ok(first, 'the first turn takes the server');
  const second = lease.acquire({ serverKey: server.key, label: server.label, sessionId: 's2', holder: 'Beta - Coder 1 t1' }).then((h) => {
    order.push('second');
    return h;
  });
  const third = lease.acquire({ serverKey: server.key, label: server.label, sessionId: 's3', holder: 'Gamma' }).then((h) => {
    order.push('third');
    return h;
  });
  // Nothing moves while the first turn holds it.
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, []);
  assert.equal(lease.state().queue.length, 2);
  assert.equal(lease.holderOf(server.key)?.sessionId, 's1');

  lease.release(first);
  const h2 = await second;
  assert.deepEqual(order, ['second']);
  assert.equal(h2.sessionId, 's2', 'the first waiter gets it, not the last');

  lease.release(h2);
  const h3 = await third;
  assert.deepEqual(order, ['second', 'third']);
  lease.release(h3);
  assert.deepEqual(lease.state(), { held: [], queue: [] });
});

test('a turn is freed by its session’s idle, and a waiting turn can be cancelled', async () => {
  const lease = createLocalLease();
  const server = localServer(CONFIG, 'polystrata/a');
  const held = await lease.acquire({ serverKey: server.key, label: server.label, sessionId: 's1', holder: 'Alpha' });
  const waiting = lease.acquire({ serverKey: server.key, label: server.label, sessionId: 's2', holder: 'Beta' });
  assert.equal(lease.waiting('s2'), true);
  lease.releaseSession('s2'); // Stop pressed while it waited
  assert.equal(await waiting, null);
  lease.releaseSession('s1'); // the engine's idle
  assert.equal(lease.holderOf(server.key), null);
  assert.equal(held.sessionId, 's1');
});

test('two different local servers do not wait for each other', async () => {
  const config = {
    engine: { opencode: { providers: [...CONFIG.engine.opencode.providers, { id: 'other', name: 'Other', type: 'local', baseURL: 'http://127.0.0.1:9999/v1' }] } },
  };
  const lease = createLocalLease();
  const a = localServer(config, 'polystrata/a');
  const b = localServer(config, 'other/b');
  const first = await lease.acquire({ serverKey: a.key, label: a.label, sessionId: 's1', holder: 'Alpha' });
  const second = await lease.acquire({ serverKey: b.key, label: b.label, sessionId: 's2', holder: 'Beta' });
  assert.ok(first && second, 'one server waiting must not block the other');
  lease.release(first);
  lease.release(second);
});

test('a waiting chat is described, and the description goes when its turn starts', async () => {
  const lease = createLocalLease();
  const server = localServer(CONFIG, 'polystrata/a');
  const held = await lease.acquire({
    serverKey: server.key,
    label: server.label,
    sessionId: 's1',
    holder: 'VPA - coder-1 b1',
    dir: 'F:\\p\\vpa',
  });
  const waiting = lease.acquire({
    serverKey: server.key,
    label: server.label,
    sessionId: 's2',
    holder: 'test - your message',
    dir: 'F:\\p\\test',
    kind: 'send',
  });
  const described = lease.forDir('F:\\p\\test');
  assert.equal(described.waiting.kind, 'send');
  assert.match(described.held.holder, /VPA/);
  assert.equal(lease.forDir('F:\\p\\vpa'), null, 'the holder is not waiting');
  lease.release(held);
  const granted = await waiting;
  assert.equal(lease.forDir('F:\\p\\test'), null, 'the post must go when the turn starts');
  lease.release(granted);
});

test('a wait that times out is null, not a turn', async () => {
  const lease = createLocalLease();
  const server = localServer(CONFIG, 'polystrata/a');
  const held = await lease.acquire({ serverKey: server.key, label: server.label, sessionId: 's1', holder: 'Alpha' });
  const timed = await lease.acquire({ serverKey: server.key, label: server.label, sessionId: 's2', holder: 'Beta', waitMs: 25 });
  assert.equal(timed, null);
  assert.equal(lease.state().queue.length, 0, 'a timed-out waiter left the queue');
  assert.equal(lease.holderOf(server.key)?.sessionId, 's1', 'and took nothing');
  lease.release(held);
});

test('the queue says how many turns are ahead of a waiting one', async () => {
  const lease = createLocalLease();
  const server = localServer(CONFIG, 'polystrata/a');
  const first = await lease.acquire({ serverKey: server.key, label: server.label, sessionId: 's1', holder: 'VPA - coder-1 b1', dir: 'F:\\p\\vpa' });
  const second = lease.acquire({ serverKey: server.key, label: server.label, sessionId: 's2', holder: 'test - your message', dir: 'F:\\p\\test', kind: 'send' });
  const third = lease.acquire({ serverKey: server.key, label: server.label, sessionId: 's3', holder: 'beta - your message', dir: 'F:\\p\\beta', kind: 'send' });
  assert.equal(lease.forDir('F:\\p\\test').aheadCount, 0, 'next in line is next in line');
  const behind = lease.forDir('F:\\p\\beta');
  assert.equal(behind.aheadCount, 1, 'the third project waits for two turns');
  assert.deepEqual(behind.ahead, ['test - your message']);
  lease.release(first);
  lease.release(await second);
  lease.release(await third);
});

test('a rename moves the queued turn and the name it shows', async () => {
  const lease = createLocalLease();
  const server = localServer(CONFIG, 'polystrata/a');
  const held = await lease.acquire({ serverKey: server.key, label: server.label, sessionId: 's1', holder: 'VPA - Architect', dir: 'F:\\p\\vpa' });
  const waiting = lease.acquire({ serverKey: server.key, label: server.label, sessionId: 's2', holder: 'queue-f - your message', dir: 'F:\\p\\queue-f', kind: 'send' });
  assert.equal(lease.renameDir('F:\\p\\queue-f', 'F:\\p\\queue-f2'), 1);
  const named = lease.forDir('F:\\p\\queue-f2');
  assert.equal(named.waiting.holder, 'queue-f2 - your message');
  assert.equal(lease.forDir('F:\\p\\queue-f'), null, 'the old folder no longer finds it');
  lease.release(held);
  lease.release(await waiting);
});

test('a timer wake is a new turn and waits for the same session\'s running turn', async () => {
  const lease = createLocalLease();
  const server = localServer(CONFIG, 'polystrata/a');
  const turn = await lease.acquire({ serverKey: server.key, label: server.label, sessionId: 's1', holder: 'image-model - Architect' });
  let woke = false;
  const timer = lease.acquire({
    serverKey: server.key, label: server.label, sessionId: 's1', holder: 'image-model - timer',
    kind: 'timer', newTurn: true,
  }).then((handle) => { woke = true; return handle; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(woke, false, 'the wake took the running turn\'s lease and started beside it');
  assert.equal(lease.waiting('s1'), true, 'the wake did not queue behind the current turn');
  lease.releaseSession('s1');
  const wakeHandle = await timer;
  assert.equal(woke, true);
  assert.equal(lease.holderOf(server.key), wakeHandle, 'the wake got the server once the turn ended');
  assert.equal(lease.holderOf(server.key)?.kind, 'timer');
  lease.release(wakeHandle);
});

test('a local turn claims RAM+VRAM before it is reported as holding the server', async () => {
  const resources = createResourceArbiter({ defaultHoldMs: 1000 });
  const image = await resources.request({ resources: ['ram', 'vram'], owner: { kind: 'imagegen', label: 'image tool' } });
  const lease = createLocalLease({ resourceArbiter: resources });
  const server = localServer(CONFIG, 'polystrata/a');
  const pending = lease.acquire({ serverKey: server.key, label: server.label, sessionId: 's1', holder: 'Alpha - Architect', dir: 'F:\\p\\alpha' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(lease.holderOf(server.key), null, 'the pending turn is not the holder yet');
  assert.equal(resources.snapshot().leases[0].owner.label, 'image tool');
  assert.equal(resources.snapshot().queue.length, 1);
  assert.equal(resources.snapshot().queue[0].owner.kind, 'local-model');
  resources.release(image.token);
  const handle = await pending;
  assert.ok(handle, 'the turn starts once the arbiter grants it');
  assert.equal(lease.holderOf(server.key), handle);
  assert.deepEqual(handle.resourceLease.resources, ['ram', 'vram']);
  assert.equal(resources.snapshot().leases.length, 1);
  lease.release(handle);
  assert.equal(resources.snapshot().leases.length, 0, 'the turn frees the same resources on idle');
});

test('a cloud imagegen request cannot jump five local turns already queued for their model', async () => {
  const resources = createResourceArbiter({ defaultHoldMs: 5000 });
  const lease = createLocalLease({ resourceArbiter: resources });
  const server = localServer(CONFIG, 'polystrata/a');
  const waiting = [];
  for (let i = 1; i <= 5; i += 1) {
    waiting.push(lease.acquire({
      serverKey: server.key, label: server.label, sessionId: `s${i}`,
      holder: `Project ${i} - your message`, dir: `F:\\projects\\p${i}`,
    }));
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  const first = await waiting[0];
  assert.equal(first.holder, 'Project 1 - your message');
  assert.deepEqual(resources.snapshot().queue.map((q) => q.owner.label), [
    'Project 2 - your message', 'Project 3 - your message', 'Project 4 - your message', 'Project 5 - your message',
  ], 'all later local turns hold their machine-wide place before their own model slot opens');

  let cloudSettled = false;
  const cloud = resources.request({
    resources: ['ram', 'vram'], owner: { kind: 'imagegen', label: 'test6 image tool', dir: 'F:\\projects\\p6' },
    holdMs: 5000, waitMs: 5000,
  }).then((out) => { cloudSettled = true; return out; });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(resources.snapshot().queue.map((q) => q.owner.label), [
    'Project 2 - your message', 'Project 3 - your message', 'Project 4 - your message', 'Project 5 - your message', 'test6 image tool',
  ]);
  const view = resources.forOwner({ dir: 'F:\\projects\\p6' });
  assert.equal(view.aheadCount, 4, 'four queued turns are ahead');
  assert.equal(view.tasksAhead, 5, 'plus the active local turn: all five projects launched before it');
  assert.equal(cloudSettled, false, 'the later cloud image tool does not become second in line');

  lease.release(first);
  for (let i = 1; i < waiting.length; i += 1) {
    const next = await waiting[i];
    assert.equal(next.holder, `Project ${i + 1} - your message`);
    assert.equal(cloudSettled, false, 'it still waits behind the remaining local projects');
    lease.release(next);
  }
  const image = await cloud;
  assert.equal(image.ok, true);
  resources.release(image.token);
  assert.equal(resources.snapshot().leases.length, 0);
});

test('a granted local turn is owned and reported starting while its memory handover is still running', async () => {
  const resources = createResourceArbiter({ defaultHoldMs: 5000 });
  let finishHandover;
  const handover = new Promise((resolve) => { finishHandover = resolve; });
  const lease = createLocalLease({
    resourceArbiter: resources,
    beforeStart: async () => { await handover; return { ok: true }; },
  });
  const server = localServer(CONFIG, 'polystrata/a');
  const pending = lease.acquire({
    serverKey: server.key, label: server.label, sessionId: 'ses_duck',
    holder: 'duck - your message', dir: 'F:\\projects\\duck',
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(lease.owned(), [{
    sessionId: 'ses_duck', dir: 'F:\\projects\\duck', server: server.label,
    holder: 'duck - your message', started: false,
  }], 'the granted turn is visible before its local handover finishes');
  finishHandover();
  const handle = await pending;
  assert.equal(handle.started, true);
  assert.equal(lease.owned()[0].started, true);
  lease.release(handle);
  assert.deepEqual(lease.owned(), []);
});

test('project-scoped ownership stays parked between a project\'s turns while other projects keep waiting', async () => {
  const resources = createResourceArbiter({ defaultHoldMs: 5000 });
  const lease = createLocalLease({ resourceArbiter: resources, projectScoped: true });
  const server = localServer(CONFIG, 'polystrata/a');
  const alpha = { serverKey: server.key, label: server.label, dir: 'F:\\projects\\alpha', holder: 'Alpha - Architect' };
  const first = await lease.acquire({ ...alpha, sessionId: 'alpha-architect' });
  assert.equal(resources.snapshot().leases.length, 1);

  // The Architect turn ended, but Alpha's project is not done. Its grant remains
  // owned (parked), and a different project cannot take the slot.
  lease.releaseSession('alpha-architect');
  assert.equal(resources.snapshot().leases[0].owner.dir, alpha.dir, 'the RAM/VRAM grant is retained');
  assert.equal(lease.owned().length, 1);
  assert.equal(lease.owned()[0].parked, true);
  const betaNow = lease.acquire({ ...alpha, sessionId: 'beta-architect', dir: 'F:\\projects\\beta', holder: 'Beta - Architect' });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(resources.snapshot().leases.length, 1);
  assert.equal(resources.snapshot().leases[0].owner.dir, alpha.dir, 'Beta waits behind the still-active Alpha project');
  assert.equal(resources.snapshot().queue.length, 1);

  // Alpha's worker/report wake resumes the same project without asking for a
  // second grant and without joining behind Beta.
  const resumed = await lease.acquire({ ...alpha, sessionId: 'alpha-worker', holder: 'Alpha - coder' });
  assert.equal(resumed.started, true);
  assert.equal(resources.snapshot().leases.length, 1);
  assert.equal(resources.snapshot().leases[0].owner.dir, alpha.dir);
  lease.releaseSession('alpha-worker');
  assert.equal(resources.snapshot().leases.length, 1, 'another turn pause still holds ownership');

  // Only the project-done decision gives the slot to the next waiting project.
  lease.releaseProject({ dir: alpha.dir }, 'plan complete');
  const beta = await betaNow;
  assert.ok(beta?.started);
  assert.equal(resources.snapshot().leases[0].owner.dir, 'F:\\projects\\beta');
  assert.equal(resources.snapshot().leases.length, 1, 'parked and resumed turns never double-book RAM/VRAM');
  lease.releaseProject({ dir: 'F:\\projects\\beta' }, 'plan complete');
  assert.equal(resources.snapshot().leases.length, 0);
  assert.equal(resources.snapshot().queue.length, 0);
  lease.releaseProject({ dir: 'F:\\projects\\beta' }, 'plan complete');
  lease.release(first);
});

test('two queued turns of one project hand over the parked grant in order', async () => {
  const resources = createResourceArbiter({ defaultHoldMs: 5000 });
  const lease = createLocalLease({ resourceArbiter: resources, projectScoped: true });
  const server = localServer(CONFIG, 'polystrata/a');
  const base = { serverKey: server.key, label: server.label, dir: 'F:\\projects\\alpha' };
  const first = await lease.acquire({ ...base, sessionId: 'one', holder: 'Alpha - Architect' });
  const secondNow = lease.acquire({ ...base, sessionId: 'two', holder: 'Alpha - coder' });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(resources.snapshot().leases.length, 1, 'the queued same-project turn does not ask for a second grant');
  lease.releaseSession('one');
  const second = await secondNow;
  assert.equal(second.sessionId, 'two');
  assert.equal(resources.snapshot().leases.length, 1);
  lease.releaseProject({ dir: base.dir }, 'error');
  assert.equal(resources.snapshot().leases.length, 0);
  lease.release(first);
  lease.release(second);
});

test('a local turn cancelled while the resources are busy leaves the arbiter queue', async () => {
  const resources = createResourceArbiter({ defaultHoldMs: 1000 });
  const screen = await resources.request({ resources: ['screen'], owner: { label: 'desk' } });
  // Block the heavy bundle explicitly: screen alone would not conflict with a model turn.
  const other = await resources.request({ resources: ['ram', 'vram'], owner: { label: 'other work' } });
  const lease = createLocalLease({ resourceArbiter: resources });
  const server = localServer(CONFIG, 'polystrata/a');
  const pending = lease.acquire({ serverKey: server.key, label: server.label, sessionId: 's1', holder: 'Alpha' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(resources.snapshot().queue.length, 1);
  lease.releaseSession('s1');
  assert.equal(await pending, null);
  assert.equal(resources.snapshot().queue.length, 0, 'the cancelled request no longer blocks later work');
  resources.release(screen.token);
  resources.release(other.token);
});
