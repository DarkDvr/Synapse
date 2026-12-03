// A command that took minutes teaches the model to declare the next one.
//
// The harness has the number (`ms`, the engine's own start and end), and the model cannot
// see a clock from inside a tool call — so one short sentence, while the turn is still
// live, is what turns "call lease" from a line in the brief into something it does. A run
// of long commands gets one sentence, not a lecture (3 Dec, a scan over a modlist that
// took longer than the stall window).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTurnGuard } from '../src/turn-guard.js';

const T0 = 1_796_400_000_000;

const step = (at, parts) => ({ id: `m_${at}`, type: 'assistant', created: at, completed: at + 1000, parts });
const shell = (ms, id = 'call_1') => ({ type: 'tool', id, name: 'shell', status: 'completed', ms });
const lease = (id = 'call_l') => ({ type: 'tool', id, name: 'lease', status: 'completed', ms: 5 });

const guardFor = ({ messages, active = ['s1'] }) =>
  createTurnGuard({
    engine: {
      listActiveSessions: async () => active,
      getMessages: async () => messages,
      prompt: async (sessionId, text, opts) => { guardFor.sent.push({ sessionId, text, opts }); },
    },
    sessionId: 's1',
    dir: 'F:/dev/Synapse.Projects/demo',
    since: T0,
    loops: false,
    log: { warn() {}, info() {} },
    setInterval: () => 0,
    clearInterval: () => {},
  });
guardFor.sent = [];

test('a command over a minute, without a lease, gets one short sentence', async () => {
  guardFor.sent = [];
  const guard = guardFor({ messages: [step(T0 + 1000, [shell(124_000)])] });
  await guard.poll();
  assert.equal(guardFor.sent.length, 1, 'one note');
  assert.match(guardFor.sent[0].text, /ran for 2 minutes/, 'it says how long it took');
  assert.match(guardFor.sent[0].text, /call lease/, 'and what to do next time');
  assert.equal(guardFor.sent[0].opts.delivery, 'steer', 'it joins the turn rather than starting one');
  // A second poll of the same turn says nothing more.
  await guard.poll();
  assert.equal(guardFor.sent.length, 1, 'once per turn');
});

test('a short command, or one that already leased, is left alone', async () => {
  guardFor.sent = [];
  const short = guardFor({ messages: [step(T0 + 1000, [shell(2_000)])] });
  await short.poll();
  assert.equal(guardFor.sent.length, 0, 'a two-second command is not worth a sentence');

  const leased = guardFor({ messages: [step(T0 + 1000, [lease(), shell(124_000, 'call_2')])] });
  await leased.poll();
  assert.equal(guardFor.sent.length, 0, 'it already declared the wait');
});

test('a command that is still running is not judged yet', async () => {
  guardFor.sent = [];
  const running = { type: 'tool', id: 'call_3', name: 'shell', status: 'running', ms: null };
  const guard = guardFor({ messages: [step(T0 + 1000, [running])] });
  await guard.poll();
  assert.equal(guardFor.sent.length, 0, 'no duration, no note');
});
