// The watcher's third job: say when a turn ended with nothing in it.
//
// The guard used to ask the engine "is this session active?" first and stop there, so
// the last step of the turn was never read. That is how a model that stopped mid-work
// looked exactly like one that had finished: the transcript ended on a reasoning row,
// the composer came back, and the operator had to type "continue" (2 Dec). The poll
// order is the fix — the transcript's `idle` is the end of a turn, and it is a message,
// not a status.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTurnGuard } from '../src/turn-guard.js';

const T0 = 1_796_205_000_000;

const reasoning = () => ({ type: 'reasoning', text: 'the header layout assumption is wrong' });
const step = (at, parts, finish = 'stop') => ({
  id: `msg_${at}`,
  type: 'assistant',
  created: at,
  completed: at + 1000,
  parts,
  raw: { finish },
});
const idle = (at, outcome = 'succeeded') => ({ id: `idle_${at}`, type: 'idle', created: at, raw: { outcome } });
const said = (at) => step(at, [{ type: 'reasoning', text: 'ok' }, { type: 'text', text: 'Done: the header is 45 bytes.' }], 'stop');

const guardFor = ({ messages, onTurnEnd, active = [] }) =>
  createTurnGuard({
    engine: {
      listActiveSessions: async () => active,
      getMessages: async () => messages,
      prompt: async () => {},
    },
    sessionId: 's1',
    dir: 'F:/dev/Synapse.Projects/Skyrim_modlist',
    since: T0,
    loops: false,
    onTurnEnd,
    log: { warn() {}, info() {} },
    setInterval: () => 0,
    clearInterval: () => {},
  });

test('a turn that closes with no words and no tool call is reported as silent', async () => {
  const calls = [];
  const guard = guardFor({
    messages: [{ id: 'u1', type: 'user', created: T0 + 10, text: 'go on' }, step(T0 + 1000, [reasoning()]), idle(T0 + 60_000)],
    onTurnEnd: (info) => calls.push(info),
  });
  await guard.poll();
  assert.equal(calls.length, 1, 'reported once');
  assert.equal(calls[0].sessionId, 's1');
  assert.ok(calls[0].silent, 'and called what it is');
  assert.equal(calls[0].silent.finish, 'stop');
  assert.equal(guard.state().stopped, true, 'a closed turn is the end of the watcher');
});

test('a turn that ends with words is reported as ended, and not as silent', async () => {
  const calls = [];
  const guard = guardFor({
    messages: [{ id: 'u1', type: 'user', created: T0 + 10, text: 'go on' }, said(T0 + 1000), idle(T0 + 60_000)],
    onTurnEnd: (info) => calls.push(info),
  });
  await guard.poll();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].silent, null);
});

test('the engine may stop listing a session before the idle is written: wait, then give up', async () => {
  const calls = [];
  let polls = 0;
  const guard = createTurnGuard({
    engine: {
      listActiveSessions: async () => [],
      getMessages: async () => {
        polls += 1;
        // The first two polls race the engine writing its own end marker.
        return polls <= 2 ? [step(T0 + 1000, [reasoning()])] : [step(T0 + 1000, [reasoning()]), idle(T0 + 60_000)];
      },
      prompt: async () => {},
    },
    sessionId: 's1',
    dir: '',
    since: T0,
    loops: false,
    onTurnEnd: (info) => calls.push(info),
    log: { warn() {}, info() {} },
    setInterval: () => 0,
    clearInterval: () => {},
  });
  await guard.poll();
  assert.equal(guard.state().stopped, false, 'a session that has just gone quiet is not judged');
  await guard.poll();
  assert.equal(guard.state().stopped, false);
  await guard.poll();
  assert.equal(guard.state().stopped, true);
  assert.equal(calls.length, 1, 'and the idle that arrived late is still read');
  assert.ok(calls[0].silent);
});

test('Stop discards the watcher: a turn the operator cut is not rescued', async () => {
  const calls = [];
  const guard = guardFor({
    messages: [{ id: 'u1', type: 'user', created: T0 + 10, text: 'go on' }, step(T0 + 1000, [reasoning()]), idle(T0 + 60_000)],
    onTurnEnd: (info) => calls.push(info),
  });
  guard.discard();
  await guard.poll();
  assert.equal(calls.length, 0, 'not reported');
  assert.equal(guard.state().discarded, true);
});

test('a chat with no turn boundary is watched for its loop, never judged for its end', async () => {
  const calls = [];
  const guard = createTurnGuard({
    engine: {
      listActiveSessions: async () => [],
      getMessages: async () => [step(T0 + 1000, [reasoning()]), idle(T0 + 60_000)],
      prompt: async () => {},
    },
    sessionId: 's1',
    dir: '',
    since: 0,
    loops: false,
    onTurnEnd: (info) => calls.push(info),
    log: { warn() {}, info() {} },
    setInterval: () => 0,
    clearInterval: () => {},
  });
  await guard.poll();
  assert.equal(calls.length, 0);
  assert.equal(guard.state().stopped, true, 'the turn is over either way');
});
