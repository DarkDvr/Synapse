// A refusal is not the end of the work.
//
// The engine ends the model's step when a call is refused, and a model that reads that as
// a wall stops talking — the run is over with the work half done (5 Dec: a `Stop-Process`
// refused by the kill guard, mid-plan). Two things now stand in the way of that: the
// refusal note says the operator is at the keyboard and how to ask for the one step, and a
// turn that stops right after a refusal is asked to carry on.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { refusalNote } from '../src/permissions.js';
import { refusedStop, refusedNudge } from '../src/silent-turn.js';

const T0 = 1_796_600_000_000;
const step = (over = {}) => ({
  id: 'm1',
  type: 'assistant',
  created: T0 + 1000,
  completed: T0 + 2000,
  parts: [{ type: 'tool', name: 'shell', status: 'error', output: 'The user declined this tool call' }],
  raw: { finish: 'stop' },
  ...over,
});
const note = (over = {}) => ({
  id: 'n1',
  type: 'synthetic',
  created: T0 + 3000,
  description: 'permission refused',
  text: 'The harness refused that command, not the work.',
  ...over,
});
const idle = () => ({ id: 'i1', type: 'idle', created: T0 + 4000, raw: { outcome: 'succeeded' } });

test('the refusal note points at a better way, and at the operator if he is there', () => {
  const note = refusalNote({
    scope: 'processes',
    reason:
      'This stops every process the list holds. Stop the one process you started, by its id: Stop-Process -Id <pid>.',
    policy: true,
  });
  assert.match(note, /not the work/, 'the policy made the decision, not the operator');
  assert.match(note, /Stop-Process -Id <pid>/, 'the policy’s own way on is passed through whole');
  assert.match(note, /Find a better way/, 'a better way is named first');
  assert.match(note, /ask the operator for help/, 'and the person who can help');
  assert.match(note, /if he is at the keyboard, he will help/, 'without claiming he is there');
  assert.match(note, /Carry on with the rest/, 'and permission to keep working meanwhile');
  assert.match(note, /do not stop the turn waiting/, 'no stalling for an answer');
  assert.doesNotMatch(note, /The operator is at the keyboard/, 'nobody claims he is sitting there');
});

test('an absolute refusal still does not invite asking', () => {
  const note = refusalNote({ scope: 'prohibited' });
  assert.match(note, /PROHIBITED/);
  assert.doesNotMatch(note, /at the keyboard/, 'the protected list cannot be talked round');
});

test('a turn that stopped on a refusal is recognised', () => {
  const found = refusedStop([step(), note(), idle()], { since: T0 });
  assert.ok(found, 'the shape is recognised');
  assert.equal(found.stepId, 'm1');
  assert.equal(found.note, 'permission refused');
});

test('a turn that carried on after the refusal is left alone', () => {
  const later = { id: 'm2', type: 'assistant', created: T0 + 3500, completed: T0 + 3600, parts: [{ type: 'text', text: 'Carrying on.' }] };
  assert.equal(refusedStop([step(), note(), later, idle()], { since: T0 }), null, 'the model heard it and worked');
});

test('an ordinary turn with a failed tool is not a refusal', () => {
  assert.equal(refusedStop([step(), idle()], { since: T0 }), null, 'no refusal note, no rescue');
  assert.equal(
    refusedStop([step({ parts: [{ type: 'tool', name: 'shell', status: 'completed' }] }), note(), idle()], { since: T0 }),
    null,
    'a call that succeeded is not a refusal',
  );
});

test('the nudge says whose decision it was and what to do now', () => {
  const text = refusedNudge();
  assert.match(text, /refused by Synapse's own policy, not by the operator/);
  assert.match(text, /Find a better way/);
  assert.match(text, /ask the operator for help/);
  assert.match(text, /if he is at the keyboard, he will help/);
  assert.match(text, /do not end the turn waiting/);
});

test('the guard reports it and the API rescues it', async () => {
  const fs = await import('node:fs');
  const guard = fs.readFileSync('src/turn-guard.js', 'utf8');
  assert.match(guard, /refusedStop\(list, \{ since \}\)/, 'the guard asks the detector');
  // `looped` joined the payload on 10 Dec: a turn the reasoning guard already stopped must
  // not also be rescued here, or the harness answers one loop twice.
  assert.match(
    guard,
    /onTurnEnd\(\{ sessionId, dir, silent, refused, looped, messages: list \}\)/,
    'and hands it on',
  );
  const api = fs.readFileSync('src/api.js', 'utf8');
  assert.match(api, /onTurnEnd: \(\{ silent, refused, looped \}\) =>/, 'the API reads every verdict');
  assert.match(api, /carryOn\(\{ sessionId, dir, refused \}\)/, 'and rescues a refused turn');
  const silent = fs.readFileSync('src/silent-turn.js', 'utf8');
  assert.match(silent, /const text = refused \? refusedNudge\(\) : silentNudge\(\)/, 'with the right words');
});

test('a refusal the gate reports is enough — the note is not required', () => {
  // The note is one `synthetic` away from being lost (it was, twice). The refusal itself is
  // the harness's own record, so the detector can believe it without the note.
  const found = refusedStop([step(), idle()], { since: T0, requireNote: false });
  assert.ok(found, 'a closed turn whose last step failed is a refused stop');
  assert.equal(found.note, '', 'with no note to quote');
  // With the note required — the turn guard's road — the same transcript is not enough.
  assert.equal(refusedStop([step(), idle()], { since: T0 }), null);
});

test('the gate reports a refusal and the API watches the turn', async () => {
  const fs = await import('node:fs');
  const { setRefusalHandler, reportRefusal } = await import('../src/refusal-watch.js');
  const seen = [];
  setRefusalHandler((info) => seen.push(info));
  reportRefusal({ sessionId: 's1', scope: 'processes', at: 5 });
  assert.deepEqual(seen, [{ sessionId: 's1', scope: 'processes', at: 5 }], 'the handler hears it once');
  setRefusalHandler(() => { throw new Error('boom'); });
  assert.equal(reportRefusal({ sessionId: 's2' }), false, 'a broken watcher does not throw');
  setRefusalHandler(null);

  const gate = fs.readFileSync('src/permission-gate.js', 'utf8');
  assert.match(gate, /onRefused\?\.\(\{/, 'the gate reports the refusal');
  const boot = fs.readFileSync('src/index.js', 'utf8');
  assert.match(boot, /onRefused: \(info\) => reportRefusal\(info\)/, 'the server passes it on');
  const api = fs.readFileSync('src/api.js', 'utf8');
  assert.match(api, /setRefusalHandler\(\(/, 'the API installs a watcher');
  assert.match(api, /requireNote: false/, 'and does not need the note to believe it');
});
