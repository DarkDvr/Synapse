// Every turn on a local server takes the server's one-turn lease first.
//
// The harness starts turns from more than one place: the operator's message, a worker's
// prompt, a timer's wake, a failure nudge. The lease is what keeps two of them off the
// same local model at once, and it only works if the turn that starts *asks*. On 14 Dec
// a woken chat in a private project ran beside another project's turn, because the wake
// sent its prompt with no lease at all — `engine-notes` had promised "runs and wakes wait
// in the queue" since 20 Nov, and only runs did.
//
// These are the wiring facts, read from the source: the behaviour of a wake that waits
// is a real test in `timers.test.mjs`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('a wake takes the local server before it sends', () => {
  const timers = read('src/timers.js');
  // The send comes after the wait, in that order: a prompt that ran before the lease
  // was the whole bug.
  const fire = timers.slice(timers.indexOf('async function fire('));
  const wait = fire.indexOf('await waitForServer(');
  const send = fire.indexOf('engine.synthetic(');
  assert.ok(wait > 0, 'the wake never asks for the local server');
  assert.ok(send > wait, 'the wake sends before it has the server');
  assert.match(fire, /releaseServer\?\.\(rec\.sessionId\)/, 'a wake that never became a turn keeps the server');
});

test('the server hands the wake\'s lease back on its own idle', () => {
  const index = read('src/index.js');
  assert.match(index, /waitForServer:[\s\S]{0,240}?localLease\.acquire/, 'index does not wire the wake to the queue');
  assert.match(index, /releaseServer: \(sessionId\) => \{ localLease\.releaseSession\(sessionId\); \}/, 'a failed wake cannot give the server back');
  // The one release point for every turn, wake included.
  assert.match(index, /if \(turnEnded\(type\)\) \{[\s\S]{0,400}?localLease\.releaseSession\(ev\.sessionId\)/);
  // A wake is a new turn even for the session that still holds the lease: without
  // this it inherited the running turn's lease and reset that turn's watcher (15 Dec).
  assert.match(index, /kind: 'timer', quiet: true, newTurn: true/, 'the wake can share the running turn\'s lease');
});

test('a failure nudge takes the server too', () => {
  const runs = read('src/runs.js');
  const nudge = runs.slice(runs.indexOf('async function nudge('));
  const body = nudge.slice(0, nudge.indexOf('\n  }'));
  assert.match(body, /localLease\.acquire\(/, 'a nudge starts a turn without the server');
  assert.match(body, /localLease\?\.releaseSession\(sessionId\)/, 'a nudge that failed keeps the server');
});
