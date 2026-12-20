// The watcher's fourth job: stop a step that is only repeating itself.
//
// The loop guard could not see this one. Its tail check looks for one phrase held unchanged
// in the last 320 characters, and its tool check looks at calls; a step that copies a
// sentence across 80,000 characters of reasoning has neither. On 10 Dec that step ran for
// two and a half minutes until the operator pressed Stop.
//
// What is proved here is the response, not the detection (that is tests/reasoning-loop.test):
// the step is interrupted, the model gets one nudge to carry on, the operator is told once,
// and the turn is not also rescued by the silent-turn path on top of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createTurnGuard } from '../src/turn-guard.js';
import { EV } from '../web/events.js';

const T0 = 1_796_910_000_000;
const STUCK = 'Let me start by updating System_recovery.md.';
const filler = [
  'The wound system is tied to combat.',
  'Actually, I realize I should also think about whether to update System_utility.md.',
  'OK, I need to stop overthinking and just write.',
];

const delta = (text) => ({ type: EV.reasoningDelta, sessionId: 's1', raw: { data: { delta: text } } });
const idle = (at) => ({ id: `idle_${at}`, type: 'idle', created: at, raw: { outcome: 'succeeded' } });

/** The same loop the Adamant chat produced, in pieces small enough to be deltas. */
function loopDeltas(times = 12) {
  const out = [];
  for (let i = 0; i < times; i += 1) {
    out.push(delta(`${filler[i % filler.length]} ${STUCK} `));
  }
  return out;
}

function guardFor({ messages = [], active = ['s1'], notify = () => {}, onTurnEnd = null, local = true } = {}) {
  const calls = { interrupt: 0, synthetic: [], prompt: [] };
  const guard = createTurnGuard({
    engine: {
      listActiveSessions: async () => active,
      getMessages: async () => messages,
      interrupt: async () => {
        calls.interrupt += 1;
      },
      synthetic: async (_id, text) => {
        calls.synthetic.push(text);
      },
      prompt: async (_id, text) => {
        calls.prompt.push(text);
      },
    },
    sessionId: 's1',
    dir: 'F:/dev/Synapse.Projects/adamant-v2.0-remake',
    since: T0,
    loops: true,
    local,
    // The detector's own rhythm, so the test does not have to stream 4,000 characters.
    reasoningLoop: { scanEvery: 100 },
    notify,
    onTurnEnd,
    log: { warn() {}, info() {} },
    setInterval: () => 0,
    clearInterval: () => {},
  });
  return { guard, calls };
}

/** `act` is async and `observe` does not wait for it: give it a turn of the loop. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test('a step that copies one sentence is stopped, and told to carry on', async () => {
  const notes = [];
  const { guard, calls } = guardFor({ notify: (note) => notes.push(note) });
  for (const ev of loopDeltas()) guard.observe(ev);
  await settle();
  assert.equal(calls.interrupt, 1, 'the step was not interrupted');
  assert.equal(calls.synthetic.length, 1, 'the model was not told to carry on');
  assert.match(calls.synthetic[0], /repeating/, 'the nudge does not name the fault');
  assert.equal(notes.length, 1, 'the operator was told once');
  assert.equal(notes[0].kind, 'note');
  assert.match(notes[0].title, /Stopped A Reasoning Loop/);
  assert.match(notes[0].body, /Let me start by updating System_recovery\.md\./);
  assert.equal(guard.state().looped, true);
});

test('healthy thinking is left alone', async () => {
  const notes = [];
  const { guard, calls } = guardFor({ notify: (note) => notes.push(note) });
  const healthy = [
    'Let me look at the config first.',
    'Actually, the config is the source of truth here, so reading it is the right first move.',
    'Hmm, this needs the resolver, and the resolver needs the config.',
    'OK, let me check the file. The file is where the defaults live.',
    'Actually, let me reconsider: the resolver is loaded before the config.',
    'Let me do that now.',
  ];
  for (let round = 0; round < 40; round += 1) guard.observe(delta(`${healthy[round % healthy.length]} `));
  await settle();
  assert.equal(calls.interrupt, 0, 'a healthy turn was interrupted');
  assert.equal(calls.synthetic.length, 0);
  assert.equal(notes.length, 0, 'the operator was told about nothing');
  assert.equal(guard.state().looped, false);
});

test('a cloud model repeating the same reasoning is never stopped or buffered as a loop', async () => {
  const notes = [];
  const { guard, calls } = guardFor({ local: false, notify: (note) => notes.push(note) });
  for (const ev of loopDeltas()) guard.observe(ev);
  await settle();
  assert.equal(calls.interrupt, 0, 'a cloud model was interrupted for repeating its reasoning');
  assert.equal(calls.synthetic.length, 0, 'a cloud model was told it was looping');
  assert.equal(notes.length, 0, 'the operator was told a cloud model was looping');
  assert.equal(guard.state().looped, false);
});

test('a nudge that did not help is not repeated, and the second stop is said plainly', async () => {
  const notes = [];
  const { guard, calls } = guardFor({ notify: (note) => notes.push(note) });
  for (const ev of loopDeltas()) guard.observe(ev);
  await settle();
  // The model comes back and does it again. One nudge was the idea; a second is not.
  for (const ev of loopDeltas()) guard.observe(ev);
  await settle();
  assert.equal(calls.interrupt, 2, 'the second loop was not stopped');
  assert.equal(calls.synthetic.length, 1, 'the nudge was sent twice');
  assert.equal(notes.length, 2);
  assert.match(notes[1].title, /Would Not Stop/);
});

test('the turn after a stop is not rescued again as a silent one', async () => {
  const ends = [];
  const { guard } = guardFor({
    messages: [{ id: 'u1', type: 'user', created: T0 + 10, text: 'nail it down' }, idle(T0 + 90_000)],
    onTurnEnd: (info) => ends.push(info),
  });
  for (const ev of loopDeltas()) guard.observe(ev);
  await settle();
  await guard.poll();
  assert.equal(ends.length, 1, 'the end of the turn was not read');
  assert.equal(ends[0].looped, true, 'the caller cannot tell it was a loop, so it would rescue it again');
});

test('with the reasoning guard switched off, a loop is not stopped', async () => {
  const notes = [];
  const { guard, calls } = guardFor({ notify: (note) => notes.push(note) });
  // The reasoning half has its own switch: the tool-call shapes are a judgement call, this
  // one is not, so it is on by default and off only when the operator says so.
  const off = createTurnGuard({
    engine: { listActiveSessions: async () => ['s1'], getMessages: async () => [], interrupt: async () => { calls.interrupt += 1; } },
    sessionId: 's1',
    since: T0,
    loops: false,
    local: true,
    reasoningLoop: false,
    notify: (note) => notes.push(note),
    log: { warn() {}, info() {} },
    setInterval: () => 0,
    clearInterval: () => {},
  });
  for (const ev of loopDeltas()) off.observe(ev);
  await settle();
  assert.equal(calls.interrupt, 0);
  assert.equal(notes.length, 0);
  assert.equal(off.state().looped, false);
  // And the guard that is on still works, so the test is not passing because nothing runs.
  for (const ev of loopDeltas()) guard.observe(ev);
  await settle();
  assert.equal(calls.interrupt, 1);
});

test('the engine events reach the guard, or the whole guard never runs', () => {
  // The one line that makes any of this happen. It is asserted as source because the
  // alternative is a live engine and a two-minute step, and a deleted line here is a
  // feature that silently does nothing — the quietest failure in this codebase.
  const api = fs.readFileSync(new URL('../src/api.js', import.meta.url), 'utf8');
  assert.match(api, /turnGuards\.get\(ev\.sessionId\)\?\.observe\?\.\(ev\)/, 'api.js does not feed the guard');
  assert.match(api, /if \(looped\) \{/, 'the silent-turn rescue does not know about a loop');
});
