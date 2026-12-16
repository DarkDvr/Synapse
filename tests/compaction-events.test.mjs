// The engine's compaction events are settled by job, not by "the newest running
// message in whatever snapshot the page has". Only the adapter knows the event id
// convention and which job is open in each session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenCodeEngine } from '../src/engines/opencode.js';

function engine() {
  const out = new OpenCodeEngine(
    {},
    {
      logger: { channel: () => ({ info() {}, debug() {}, warn() {}, error() {} }) },
      workspaceDir: '.',
      dataDir: '.',
    },
  );
  const seen = [];
  out.on('event', (ev) => seen.push(ev));
  return { out, seen };
}

test('start, delta and terminal events of one compaction carry its transcript message id', () => {
  const { out, seen } = engine();
  out.handleEvent({
    id: 'evt_one',
    type: 'session.compaction.started',
    data: { sessionID: 's1', reason: 'auto' },
  });
  out.handleEvent({
    id: 'evt_two',
    type: 'session.compaction.delta',
    data: { sessionID: 's1', text: 'summary' },
  });
  out.handleEvent({
    id: 'evt_three',
    type: 'session.compaction.failed',
    data: { sessionID: 's1', reason: 'auto', error: { message: 'Compaction was interrupted' } },
  });
  assert.deepEqual(seen.map((ev) => ev.compactionId), ['msg_one', 'msg_one', 'msg_one']);
  assert.equal(seen[2].type, 'session.compaction.failed');
});

test('a manual job keeps its input id, and a later job does not reuse the old one', () => {
  const { out, seen } = engine();
  out.handleEvent({
    id: 'evt_m1',
    type: 'session.compaction.started',
    data: { sessionID: 's1', reason: 'manual', inputID: 'msg_manual' },
  });
  out.handleEvent({
    id: 'evt_m2',
    type: 'session.compaction.ended',
    data: { sessionID: 's1', reason: 'manual', text: 'done' },
  });
  out.handleEvent({
    id: 'evt_m3',
    type: 'session.compaction.started',
    data: { sessionID: 's1', reason: 'auto' },
  });
  out.handleEvent({
    id: 'evt_m4',
    type: 'session.compaction.delta',
    data: { sessionID: 's1', text: 'next' },
  });
  assert.deepEqual(seen.map((ev) => ev.compactionId), ['msg_manual', 'msg_manual', 'msg_m3', 'msg_m3']);
});
