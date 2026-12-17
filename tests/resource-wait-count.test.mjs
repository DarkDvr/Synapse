// "Tasks ahead of you" must move with the resource queue, not wait for the next
// slow pending poll. Resource SSE events carry the public snapshot; this module
// recomputes this request's place at once and omits the count while it cannot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resourceWaitFromSnapshot, tasksAheadSentence, localTurnSessions } from '../web/resource-wait.js';
import { waitPostHtml } from '../web/wait-post.js';

const waiting = {
  id: 'rq_mine', resources: ['ram', 'vram'], resourcesLabel: 'RAM + VRAM',
  holder: 'Alpha', holderResources: 'RAM + VRAM', since: 10,
};
const old = { waiting, ahead: [], aheadCount: 0, tasksAhead: 1 };
const snapshot = ({ holders = ['res_hold'], queue = ['rq_earlier', 'rq_mine', 'rq_after'] } = {}) => ({
  resources: [
    { id: 'ram', held: holders[0] ? { id: holders[0], owner: { dir: `F:\\p\\${holders[0]}` }, resources: ['ram', 'vram'] } : null },
    { id: 'vram', held: (holders[1] || holders[0]) ? { id: holders[1] || holders[0], owner: { dir: `F:\\p\\${holders[1] || holders[0]}` }, resources: ['vram'] } : null },
    { id: 'screen', held: { id: 'res_screen', resources: ['screen'] } },
  ],
  queue: queue.map((id) => ({ id, resources: id === 'rq_other' ? ['screen'] : ['ram', 'vram'] })),
});

test('a queued resource event immediately raises the count, counting one holder lease once', () => {
  const next = resourceWaitFromSnapshot(old, snapshot());
  assert.notEqual(next, old);
  assert.equal(next.aheadCount, 1, 'one earlier RAM/VRAM request');
  assert.equal(next.tasksAhead, 2, 'plus the one active holder lease');
  assert.equal(old.tasksAhead, 1, 'the prior object is not mutated');
  assert.match(waitPostHtml(null, next), /Tasks ahead of you: 2\./);
});

test('separate holder leases each count, while another resource queue is ignored', () => {
  const next = resourceWaitFromSnapshot(old, snapshot({ holders: ['res_ram', 'res_vram'], queue: ['rq_other', 'rq_mine'] }));
  assert.equal(next.aheadCount, 0);
  assert.equal(next.tasksAhead, 2);
});

test('a request that just left the queue shows no stale number until the pending answer returns', () => {
  const gone = resourceWaitFromSnapshot(old, snapshot({ queue: ['rq_earlier', 'rq_after'] }));
  assert.equal(gone.tasksAhead, null);
  assert.equal(tasksAheadSentence(gone), '');
  const html = waitPostHtml(null, gone);
  assert.match(html, /Your request needs host PC&#39;s RAM and VRAM/);
  assert.doesNotMatch(html, /Tasks ahead of you:/);
  // The page signature sees the explicit unknown, so the sentence disappears at once.
  assert.equal(resourceWaitFromSnapshot(gone, snapshot({ queue: ['rq_after'] })), gone);
});

test('a missing pool record is unknown rather than silently counted as zero', () => {
  const partial = snapshot();
  partial.resources = partial.resources.filter((row) => row.id !== 'vram');
  const next = resourceWaitFromSnapshot(old, partial);
  assert.equal(next.tasksAhead, null);
  assert.equal(tasksAheadSentence(next), '');
});

test('legacy snapshots without tasksAhead keep their holder-inclusive fallback', () => {
  const legacy = { waiting, ahead: ['Earlier'], aheadCount: 1 };
  assert.equal(tasksAheadSentence(legacy), ' Tasks ahead of you: 2.');
});

test('a nested imagegen child and its suspended local-model parent are one active project ahead', () => {
  const snap = snapshot({ queue: ['rq_mine'] });
  snap.leases = [
    { id: 'res_parent', resources: ['ram', 'vram'], owner: { kind: 'local-model', sessionId: 'ses_duck', label: 'duck - your message', dir: 'F:\\p\\duck' } },
    { id: 'res_child', resources: ['ram', 'vram'], owner: { kind: 'imagegen', label: 'duck image tool', dir: 'F:\\p\\duck' } },
  ];
  const next = resourceWaitFromSnapshot(old, snap);
  assert.equal(next.tasksAhead, 1, 'two leases of one active project count once');
  assert.match(waitPostHtml(null, next), /Tasks ahead of you: 1\./);
});

test('a granted local-model lease identifies its session as working before engine execution', () => {
  const snap = snapshot();
  snap.leases = [
    { id: 'res_local', resources: ['ram', 'vram'], owner: { kind: 'local-model', sessionId: 'ses_duck' } },
    { id: 'res_other', resources: ['screen'], owner: { kind: 'desk', sessionId: 'ses_screen' } },
  ];
  assert.deepEqual(localTurnSessions(snap), ['ses_duck']);
  assert.deepEqual(localTurnSessions({}), []);
});

test('an immediate snapshot stamps its revision so an older pending answer cannot replace it', () => {
  const snap = snapshot();
  snap.revision = 9;
  const next = resourceWaitFromSnapshot(old, snap);
  assert.equal(next.revision, 9);
  snap.revision = 10;
  const sameCounts = resourceWaitFromSnapshot(next, snap);
  assert.notEqual(sameCounts, next, 'a newer snapshot with unchanged numbers still advances the stamp');
  assert.equal(sameCounts.revision, 10);
  assert.equal(sameCounts.tasksAhead, next.tasksAhead);
});
