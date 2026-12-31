// A model's own alarm: the call it leaves in the transcript, and the wake that has
// to arrive later.
//
// These run without an engine and without waiting: the scheduler takes the engine
// (two methods) and a file, so "the wake fires", "a restart keeps it" and "an old one
// is dropped" are ordinary assertions rather than a live run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTimers, wakeText, humanSpan, isTimerTool } from '../src/timers.js';

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-timers-'));
  return path.join(dir, 'timers.json');
}

function fakeEngine({ messages = [], gone = [] } = {}) {
  const sent = [];
  return {
    sent,
    synthetic: async (sessionId, text, opts) => {
      sent.push({ sessionId, text, opts });
    },
    getMessages: async (id) => {
      if (gone.includes(id)) throw new Error('no such session');
      return messages;
    },
  };
}

/** One finished turn that called the timer. `at` is when the call was made. */
function transcript(at, { minutes = 10, comment = 'check the download', id = 'p1', name = 'synapse-timer_timer' } = {}) {
  return [
    { id: 'm1', type: 'user', created: at - 5000, text: 'go' },
    { id: 'm2', type: 'assistant', created: at, parts: [{ id, type: 'tool', name, input: { minutes, comment } }] },
    { id: 'm3', type: 'idle', created: at + 1000 },
  ];
}

test('the call in the transcript is a wake at the time it asked for', () => {
  const file = tmpFile();
  const engine = fakeEngine();
  const timers = createTimers({ engine, file });
  try {
    const at = Date.now();
    const rec = timers.observe('s1', transcript(at), { dir: 'F:/p' });
    assert.ok(rec, 'the call did not become a timer');
    assert.equal(rec.due, at + 10 * 60_000, 'the wake is ten minutes after the call');
    assert.equal(rec.comment, 'check the download');
    // Kept on disk, because an overnight wait has to survive a restart.
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.timers.length, 1);
    assert.equal(saved.timers[0].sessionId, 's1');
    assert.equal(saved.timers[0].due, at + 10 * 60_000);
  } finally {
    timers.stop();
  }
});

test('the wake says whose words these are, and that nothing repeats', async () => {
  const file = tmpFile();
  const engine = fakeEngine();
  const timers = createTimers({ engine, file });
  try {
    timers.observe('s1', transcript(Date.now()), { dir: 'F:/p' });
    const ok = await timers.fire('s1');
    assert.equal(ok, true);
    assert.equal(engine.sent.length, 1, 'the wake was not sent');
    const { text, opts } = engine.sent[0];
    assert.equal(opts.description, 'timer');
    assert.match(text, /^\[harness\] Your timer is up: check the download\./);
    // The model must not read a wake as the operator asking for something new, nor as
    // an alarm that will repeat.
    assert.match(text, /The operator has not said anything/);
    assert.match(text, /Nothing repeats on its own/);
    assert.match(text, /call timer again/);
    // And it is spent: one wake per timer.
    assert.equal(timers.list().length, 0);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).timers.length, 0);
  } finally {
    timers.stop();
  }
});

test('a call that already has a wake after it is spent', () => {
  const timers = createTimers({ engine: fakeEngine(), file: tmpFile() });
  try {
    const at = Date.now() - 60_000;
    const messages = [
      ...transcript(at),
      { id: 'm4', type: 'synthetic', description: 'timer', created: at + 600_000, text: 'woken' },
      { id: 'm5', type: 'idle', created: at + 601_000 },
    ];
    assert.equal(timers.observe('s1', messages), null, 'a spent timer was armed again');
    assert.equal(timers.list().length, 0);
  } finally {
    timers.stop();
  }
});

test('the newest call in one turn is the timer, and the session has one wait at a time', () => {
  const timers = createTimers({ engine: fakeEngine(), file: tmpFile() });
  try {
    const at = Date.now();
    const messages = [
      { id: 'm1', type: 'assistant', created: at, parts: [{ id: 'a', type: 'tool', name: 'synapse-timer_timer', input: { minutes: 5, comment: 'first' } }] },
      { id: 'm2', type: 'assistant', created: at + 1000, parts: [{ id: 'b', type: 'tool', name: 'synapse-timer_timer', input: { minutes: 30, comment: 'second' } }] },
      { id: 'm3', type: 'idle', created: at + 2000 },
    ];
    timers.observe('s1', messages);
    const list = timers.list();
    assert.equal(list.length, 1, 'two waits armed at once');
    assert.equal(list[0].comment, 'second');
    assert.equal(list[0].due, at + 1000 + 30 * 60_000);
  } finally {
    timers.stop();
  }
});

test('the calls that lose a turn’s wait say "replaced" instead of counting down', () => {
  const timers = createTimers({ engine: fakeEngine(), file: tmpFile() });
  try {
    const at = Date.now();
    // Nine calls in one turn, minutes 3 to 10 — the shape on 13 Dec. Only the newest
    // is armed, so the other eight must not sit at "due" for ever.
    const parts = [];
    for (let i = 0; i < 9; i++) {
      parts.push({
        id: `c${i}`,
        type: 'tool',
        name: 'synapse-timer_timer',
        input: { minutes: 3 + i, comment: `check ${i}` },
      });
    }
    const messages = [
      { id: 'm1', type: 'assistant', created: at, parts },
      { id: 'm2', type: 'idle', created: at + 5000 },
    ];
    timers.observe('s1', messages, { dir: 'F:/p' });
    assert.deepEqual(timers.list().map((t) => t.callId), ['c8'], 'the newest call is the one wake');
    const recent = new Map(timers.state().recent.map((r) => [r.callId, r.state]));
    assert.equal(recent.size, 8, 'the eight calls that cannot fire were left counting');
    for (let i = 0; i < 8; i++) assert.equal(recent.get(`c${i}`), 'replaced');
    assert.equal(recent.has('c8'), false, 'the armed call was marked as replaced');
  } finally {
    timers.stop();
  }
});

test('a call from an earlier turn is not relabelled by this turn’s winner', () => {
  const timers = createTimers({ engine: fakeEngine(), file: tmpFile() });
  try {
    const at = Date.now();
    const messages = [
      // An older turn: its call already fired, and its record has aged out of `recent`.
      { id: 'a1', type: 'assistant', created: at - 3600_000, parts: [{ id: 'ancient', type: 'tool', name: 'synapse-timer_timer', input: { minutes: 5, comment: 'old' } }] },
      { id: 'a2', type: 'idle', created: at - 3599_000 },
      // This turn: two calls, and the later wins.
      { id: 'b1', type: 'assistant', created: at, parts: [
        { id: 'now-a', type: 'tool', name: 'synapse-timer_timer', input: { minutes: 5, comment: 'first' } },
        { id: 'now-b', type: 'tool', name: 'synapse-timer_timer', input: { minutes: 8, comment: 'second' } },
      ] },
      { id: 'b2', type: 'idle', created: at + 1000 },
    ];
    timers.observe('s1', messages);
    const recent = new Map(timers.state().recent.map((r) => [r.callId, r.state]));
    assert.equal(recent.get('now-a'), 'replaced');
    assert.equal(recent.has('ancient'), false, 'a call from an hour ago was relabelled as replaced');
  } finally {
    timers.stop();
  }
});

test('a call that already ended keeps its own ending when another one wins', () => {
  const timers = createTimers({ engine: fakeEngine(), file: tmpFile() });
  try {
    const at = Date.now();
    const messages = [
      { id: 'm1', type: 'assistant', created: at, parts: [{ id: 'old', type: 'tool', name: 'synapse-timer_timer', input: { minutes: 5, comment: 'first' } }] },
      { id: 'm2', type: 'idle', created: at + 1000 },
    ];
    timers.observe('s1', messages);
    assert.equal(timers.cancel('s1', 'old').ok, true, 'the first timer could not be cancelled');
    // A later turn finds a newer call and arms it; the cancelled one must keep the
    // word the page draws it with, not become "replaced".
    const later = [
      ...messages,
      { id: 'm3', type: 'assistant', created: at + 60_000, parts: [{ id: 'new', type: 'tool', name: 'synapse-timer_timer', input: { minutes: 9, comment: 'second' } }] },
      { id: 'm4', type: 'idle', created: at + 61_000 },
    ];
    timers.observe('s1', later);
    const recent = new Map(timers.state().recent.map((r) => [r.callId, r.state]));
    assert.equal(recent.get('old'), 'cancelled', 'a cancelled call was relabelled `replaced`');
    assert.equal(timers.list().map((t) => t.callId).join(''), 'new');
  } finally {
    timers.stop();
  }
});

test('a timer can be cancelled before it is armed, and never arms after', () => {
  const timers = createTimers({ engine: fakeEngine(), file: tmpFile() });
  try {
    const at = Date.now();
    const messages = [
      { id: 'm1', type: 'assistant', created: at, parts: [{ id: 'pend', type: 'tool', name: 'synapse-timer_timer', input: { minutes: 5, comment: 'check the build' } }] },
      { id: 'm2', type: 'idle', created: at + 1000 },
    ];
    // The operator says no while the turn is still running: nothing is armed yet.
    const out = timers.cancel('s1', 'pend');
    assert.equal(out.ok, true, 'a not-yet-armed call could not be cancelled');
    assert.equal(timers.list().length, 0);
    // The turn then ends and the call is read: the refusal has to outlive the turn,
    // or the next turn arms exactly the wake the operator refused (30 Nov).
    assert.equal(timers.observe('s1', messages), null, 'a cancelled call was armed by the next turn');
    assert.equal(timers.list().length, 0);
    assert.deepEqual(timers.state().recent.map((r) => [r.callId, r.state]), [['pend', 'cancelled']]);
    // And a call that already woke cannot be relabelled as cancelled afterwards.
    assert.equal(timers.cancel('s1', 'pend').ok, false);
    assert.equal(timers.state().recent[0].state, 'cancelled');
  } finally {
    timers.stop();
  }
});

test('a compaction does not resurrect a timer call it kept in the tail', () => {
  const engine = fakeEngine();
  const timers = createTimers({ engine, file: tmpFile() });
  try {
    const at = Date.now() - 45 * 60_000;
    // The turn that set the timer ended without its call being read (the operator
    // pressed Stop). A compaction then kept the tail, so the call is still in the
    // transcript, and the compaction's own turn ends with an `idle` — which used to
    // be read as "this turn set a timer" and armed the 45-minute-old call.
    const messages = [
      { id: 'm1', type: 'assistant', created: at, parts: [{ id: 'old', type: 'tool', name: 'synapse-timer_timer', input: { minutes: 5, comment: 'pandora verify' } }] },
      { id: 'm2', type: 'idle', created: at + 60_000 },
      { id: 'm3', type: 'compaction', created: Date.now() - 60_000, raw: { status: 'completed' } },
      { id: 'm4', type: 'idle', created: Date.now() - 55_000 },
    ];
    assert.equal(timers.observe('s1', messages), null, 'the compaction turn armed an old call');
    assert.equal(timers.list().length, 0);
    assert.deepEqual(timers.state().recent, [], 'an old call was given an ending it did not have');
  } finally {
    timers.stop();
  }
});

test('only the turn that just ended can arm a timer', () => {
  const timers = createTimers({ engine: fakeEngine(), file: tmpFile() });
  try {
    const at = Date.now() - 30 * 60_000;
    const messages = [
      { id: 'm1', type: 'assistant', created: at, parts: [{ id: 'old', type: 'tool', name: 'synapse-timer_timer', input: { minutes: 5, comment: 'from an earlier turn' } }] },
      { id: 'm2', type: 'idle', created: at + 1000 },
      { id: 'm3', type: 'user', created: Date.now() - 2000, text: 'carry on' },
      { id: 'm4', type: 'assistant', created: Date.now() - 1000, parts: [{ id: 'new', type: 'tool', name: 'synapse-timer_timer', input: { minutes: 5, comment: 'this turn' } }] },
      { id: 'm5', type: 'idle', created: Date.now() },
    ];
    timers.observe('s1', messages);
    assert.deepEqual(timers.list().map((t) => t.comment), ['this turn'], 'a call from an older turn was armed');
  } finally {
    timers.stop();
  }
});

test('a wake that is late for another reason does not blame the shutdown', async () => {
  // A turn can outlast the wait it set. The wake is late, and the old sentence said
  // "Synapse was not running then" — which was false, and read as fact by the model.
  const engine = fakeEngine();
  const timers = createTimers({ engine, file: tmpFile() });
  try {
    const at = Date.now() - 20 * 60_000;
    const messages = [
      { id: 'm1', type: 'assistant', created: at, parts: [{ id: 'slow', type: 'tool', name: 'synapse-timer_timer', input: { minutes: 2, comment: 'check the build' } }] },
      { id: 'm2', type: 'idle', created: Date.now() },
    ];
    timers.observe('s1', messages);
    await timers.fire('s1');
    assert.equal(engine.sent.length, 1);
    const text = engine.sent[0].text;
    assert.match(text, /this is late/, 'a late wake does not say it is late');
    assert.doesNotMatch(text, /Synapse was not running/, 'a late wake invents a reason');
  } finally {
    timers.stop();
  }
});

test('a wake on a local server waits for the server before it is sent', async () => {
  const engine = { ...fakeEngine(), getSession: async () => ({ model: 'glia/Qwen4', directory: 'F:/p' }) };
  let asked = null;
  let letGo = null;
  const waited = new Promise((resolve) => { letGo = resolve; });
  const timers = createTimers({
    engine,
    file: tmpFile(),
    localServerFor: () => ({ key: 'http://127.0.0.1:1234', id: 'glia', label: 'Glia' }),
    waitForServer: (req) => { asked = req; return waited; },
  });
  try {
    timers.observe('s1', transcript(Date.now()), { dir: 'F:/p' });
    const firing = timers.fire('s1');
    // The turn is not sent while the server is somebody else's.
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(engine.sent.length, 0, 'the wake was sent while the server was busy');
    assert.ok(asked, 'the wake did not ask for the local server');
    assert.equal(asked.serverKey, 'http://127.0.0.1:1234');
    assert.equal(asked.dir, 'F:/p');
    assert.match(asked.holder, /timer/, 'the queue entry does not say what is waiting');
    // Still owed, not spent: a restart while it waits must not lose it.
    assert.equal(timers.list().length, 1, 'the timer left the armed set while it waited');
    letGo({});
    assert.equal(await firing, true);
    assert.equal(engine.sent.length, 1, 'the wake never landed after the server freed');
  } finally {
    timers.stop();
  }
});

test('a wake cancelled while it waits for the server is not sent', async () => {
  const engine = { ...fakeEngine(), getSession: async () => ({ model: 'glia/Qwen4', directory: 'F:/p' }) };
  let letGo = null;
  const waited = new Promise((resolve) => { letGo = resolve; });
  let released = 0;
  const timers = createTimers({
    engine,
    file: tmpFile(),
    localServerFor: () => ({ key: 'k', id: 'glia', label: 'Glia' }),
    waitForServer: () => waited,
    releaseServer: () => { released += 1; },
  });
  try {
    const rec = timers.observe('s1', transcript(Date.now()), { dir: 'F:/p' });
    const firing = timers.fire('s1');
    await new Promise((r) => setTimeout(r, 20));
    // Stop on a queued turn answers the lease with null.
    letGo(null);
    assert.equal(await firing, false);
    assert.equal(engine.sent.length, 0, 'a cancelled wake was still sent');
    assert.equal(timers.list().length, 0, 'the cancelled wake stayed armed');
    assert.deepEqual(timers.state().recent.map((r) => [r.callId, r.state]), [[rec.callId, 'cancelled']]);
  } finally {
    timers.stop();
  }
});

test('a wake on a cloud model does not wait for anything', async () => {
  const engine = { ...fakeEngine(), getSession: async () => ({ model: 'deepseek/flash', directory: 'F:/p' }) };
  let asked = 0;
  const timers = createTimers({
    engine,
    file: tmpFile(),
    localServerFor: () => null,
    waitForServer: () => { asked += 1; return Promise.resolve({}); },
  });
  try {
    timers.observe('s1', transcript(Date.now()), { dir: 'F:/p' });
    assert.equal(await timers.fire('s1'), true);
    assert.equal(asked, 0, 'a cloud wake asked for a local server');
    assert.equal(engine.sent.length, 1);
  } finally {
    timers.stop();
  }
});

test('a restart keeps the timers that are still owed and drops the rest', async () => {
  const file = tmpFile();
  const at = Date.now();
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    timers: [
      { sessionId: 'alive', dir: 'F:/p', callId: 'c1', comment: 'still owed', due: at + 600_000, at: at + 600_000 },
      { sessionId: 'gone', dir: 'F:/p', callId: 'c2', comment: 'no session', due: at + 600_000, at: at + 600_000 },
      { sessionId: 'stale', dir: 'F:/p', callId: 'c3', comment: 'a week old', due: at - 7 * 24 * 60 * 60_000, at: at },
    ],
  }), 'utf8');
  const engine = fakeEngine({ gone: ['gone'] });
  const timers = createTimers({ engine, file });
  try {
    const kept = await timers.boot();
    assert.equal(kept, 1, 'the boot kept the wrong timers');
    assert.deepEqual(timers.list().map((t) => t.sessionId), ['alive']);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(saved.timers.map((t) => t.sessionId), ['alive'], 'the file still carries the dropped ones');
  } finally {
    timers.stop();
  }
});

test('a timer that came due while Synapse was off arrives late, and says so', async () => {
  const file = tmpFile();
  const at = Date.now();
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    timers: [{ sessionId: 's1', dir: 'F:/p', callId: 'c1', comment: 'the download', due: at - 2 * 60 * 60_000, at: at - 2 * 60 * 60_000 }],
  }), 'utf8');
  const engine = fakeEngine();
  const timers = createTimers({ engine, file });
  try {
    await timers.boot();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(engine.sent.length, 1, 'the late wake was not sent');
    assert.match(engine.sent[0].text, /the download/);
    assert.match(engine.sent[0].text, /this is late/, 'a late wake does not say it is late');
    // The one path that knows why: the boot found it already due.
    assert.match(
      engine.sent[0].text,
      /while Synapse was not running/,
      'a wake re-armed at boot does not say why it is late',
    );
  } finally {
    timers.stop();
  }
});

test('a session whose run is over is not woken', async () => {
  const engine = fakeEngine();
  const timers = createTimers({ engine, file: tmpFile(), retired: (id) => id === 'worker' });
  try {
    timers.observe('worker', transcript(Date.now()));
    const ok = await timers.fire('worker');
    assert.equal(ok, false);
    assert.equal(engine.sent.length, 0, 'a retired worker was woken');
    // Not left armed either: nothing would ever fire it.
    assert.equal(timers.list().length, 0);
    // And the card says what happened: nothing was sent, so it did not "wake".
    assert.deepEqual(timers.state().recent.map((r) => r.state), ['expired']);
  } finally {
    timers.stop();
  }
});

test('a worker timer is spent as soon as its run ends', async () => {
  const file = tmpFile();
  const engine = fakeEngine();
  const timers = createTimers({ engine, file });
  try {
    const rec = timers.observe('worker', transcript(Date.now()), { dir: 'F:/p', internal: true });
    assert.ok(rec, 'the worker timer was not armed');
    assert.equal(timers.list().length, 1);
    assert.equal(timers.expire('worker', 'the run it belonged to is over'), true);
    assert.equal(timers.list().length, 0, 'the timer outlived the run');
    assert.deepEqual(timers.state().recent.map((r) => [r.callId, r.state]), [[rec.callId, 'expired']]);
    assert.equal(await timers.fire('worker'), false, 'a spent worker timer still fired');
    assert.equal(engine.sent.length, 0, 'the retired worker was woken');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).timers.length, 0, 'the file kept the timer');
    // The same call read again by a later turn must not arm itself once more.
    assert.equal(timers.observe('worker', transcript(Date.now()), { dir: 'F:/p', internal: true }), null);
    assert.equal(timers.list().length, 0);
  } finally {
    timers.stop();
  }
});

test('a worker timer is not armed once its session is retired', () => {
  const timers = createTimers({ engine: fakeEngine(), file: tmpFile(), retired: (id) => id === 'worker' });
  try {
    assert.equal(timers.observe('worker', transcript(Date.now()), { dir: 'F:/p', internal: true }), null);
    assert.equal(timers.list().length, 0);
    assert.deepEqual(timers.state().recent.map((r) => r.state), ['expired']);
  } finally {
    timers.stop();
  }
});

test('a worker run starting clears the project chat timer, not another project’s', () => {
  const timers = createTimers({ engine: fakeEngine(), file: tmpFile() });
  try {
    timers.observe('chat', transcript(Date.now(), { id: 'chat-call' }), { dir: 'F:/p' });
    timers.observe('other', transcript(Date.now(), { id: 'other-call' }), { dir: 'F:/q' });
    assert.equal(timers.expireDir('F:/p', 'a worker run started in the project'), 1);
    assert.deepEqual(timers.list().map((t) => t.sessionId), ['other']);
    assert.deepEqual(timers.state().recent.map((r) => [r.callId, r.state]), [['chat-call', 'expired']]);
  } finally {
    timers.stop();
  }
});

test('a chat timer is not armed while a worker run is active', () => {
  const timers = createTimers({
    engine: fakeEngine(),
    file: tmpFile(),
    workerBusy: (dir) => dir === 'F:/p',
  });
  try {
    assert.equal(timers.observe('chat', transcript(Date.now()), { dir: 'F:/p' }), null);
    assert.equal(timers.list().length, 0);
    assert.deepEqual(timers.state().recent.map((r) => r.state), ['expired']);
  } finally {
    timers.stop();
  }
});

test('a worker wake due during another role’s turn waits; a chat timer gives up', async () => {
  const engine = fakeEngine();
  let busy = true;
  const timers = createTimers({ engine, file: tmpFile(), otherRoleActive: async () => busy });
  try {
    timers.observe('worker', transcript(Date.now(), { id: 'worker-call' }), { dir: 'F:/p', internal: true });
    assert.equal(await timers.fire('worker'), false, 'the worker was woken during another role’s turn');
    assert.equal(engine.sent.length, 0);
    assert.equal(timers.list().length, 1, 'the worker timer was dropped instead of waiting');
    busy = false;
    assert.equal(await timers.fire('worker'), true, 'the worker wake did not run after the other turn');
    assert.equal(engine.sent.length, 1);
    assert.equal(timers.list().length, 0);

    busy = true;
    timers.observe('chat', transcript(Date.now(), { id: 'chat-call' }), { dir: 'F:/p' });
    assert.equal(await timers.fire('chat'), false, 'the chat timer woke the Architect during a worker turn');
    assert.equal(timers.list().length, 0, 'the chat timer persisted across the worker turn');
    assert.deepEqual(timers.state().recent.map((r) => [r.callId, r.state]), [['worker-call', 'woke'], ['chat-call', 'expired']]);
    assert.equal(engine.sent.length, 1, 'the chat timer sent a wake');
  } finally {
    timers.stop();
  }
});

test('a worker timer never survives a restart', async () => {
  const file = tmpFile();
  const at = Date.now();
  const due = at + 10 * 60_000;
  fs.writeFileSync(file, JSON.stringify({
    version: 2,
    timers: [
      { sessionId: 'worker', dir: 'F:/p', callId: 'worker-call', comment: 'worker', due, at, internal: true },
      { sessionId: 'legacy', dir: 'F:/p', callId: 'legacy-call', comment: 'legacy', due, at },
      { sessionId: 'chat', dir: 'F:/p', callId: 'chat-call', comment: 'chat', due, at },
    ],
    recent: [],
  }), 'utf8');
  const engine = {
    ...fakeEngine(),
    getSession: async (id) => ({ internal: id === 'legacy', directory: 'F:/p' }),
  };
  const timers = createTimers({ engine, file });
  try {
    const kept = await timers.boot();
    assert.equal(kept, 1, 'the boot kept a worker timer');
    assert.deepEqual(timers.list().map((t) => t.sessionId), ['chat']);
    assert.deepEqual(
      timers.state().recent.filter((r) => r.state === 'expired').map((r) => r.callId).sort(),
      ['legacy-call', 'worker-call'],
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).timers.map((t) => t.sessionId), ['chat']);
  } finally {
    timers.stop();
  }
});

test('worker timers are retired with the run and cleared when another role starts', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const runs = fs.readFileSync(path.join(root, 'src', 'runs.js'), 'utf8');
  const index = fs.readFileSync(path.join(root, 'src', 'index.js'), 'utf8');
  assert.match(runs, /emit\('run\.finished', \{[\s\S]{0,240}?sessionId: worker\?\.id/, 'the run-finished event does not name the worker session');
  assert.match(index, /timers\?\.expire\(ev\.sessionId, 'the run it belonged to is over'\)/);
  assert.match(index, /timers\?\.expireDir\(ev\.dir, 'a worker run started in the project'\)/);
  assert.match(index, /timers\.observe\(sessionId, messages, \{[\s\S]{0,120}?internal: session\?\.internal === true/);
  assert.match(index, /workerBusy:/);
  assert.match(index, /otherRoleActive:/);
});

test('a folder being cleared takes its timers with it', () => {
  const timers = createTimers({ engine: fakeEngine(), file: tmpFile() });
  try {
    timers.observe('a', transcript(Date.now()), { dir: 'F:/one' });
    timers.observe('b', transcript(Date.now()), { dir: 'F:/two' });
    assert.equal(timers.dropDir('F:/one/'), 1, 'the folder match is not normalised');
    assert.deepEqual(timers.list().map((t) => t.sessionId), ['b']);
  } finally {
    timers.stop();
  }
});

test('a call from another day is history, not a wake to spend a turn on', () => {
  const timers = createTimers({ engine: fakeEngine(), file: tmpFile() });
  try {
    // A compaction can keep the call and drop the wake that answered it. Re-arming
    // this would start a turn about a download from two days ago.
    assert.equal(timers.observe('s1', transcript(Date.now() - 2 * 24 * 60 * 60_000)), null);
    assert.equal(timers.list().length, 0);
  } finally {
    timers.stop();
  }
});

test('the operator can cancel a timer, and the page is told it was cancelled', async () => {
  const engine = fakeEngine();
  const file = tmpFile();
  const timers = createTimers({ engine, file });
  try {
    const rec = timers.observe('s1', transcript(Date.now()));
    // A chip drawn for an older call must not stop the timer that replaced it.
    assert.equal(timers.cancel('s1', 'some-other-call').ok, false);
    assert.equal(timers.list().length, 1, 'a stale chip cancelled a live timer');

    const out = timers.cancel('s1', rec.callId);
    assert.equal(out.ok, true);
    assert.equal(timers.list().length, 0);
    assert.equal(await timers.fire('s1'), false, 'a cancelled timer still woke the session');
    assert.equal(engine.sent.length, 0);
    // The card needs to know this was a cancellation and not a turn that has not
    // ended yet, or it keeps counting down (reported 29 Nov).
    assert.deepEqual(
      timers.state().recent.map((r) => [r.callId, r.state]),
      [[rec.callId, 'cancelled']],
    );
    // And it is gone from the file, so a restart cannot bring it back.
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).timers.length, 0);
  } finally {
    timers.stop();
  }
});

test('a timer that fires is remembered as one that woke, not as still waiting', async () => {
  const engine = fakeEngine();
  const timers = createTimers({ engine, file: tmpFile() });
  try {
    timers.observe('s1', transcript(Date.now()));
    await timers.fire('s1');
    assert.equal(engine.sent.length, 1);
    assert.deepEqual(timers.state().recent.map((r) => r.state), ['woke']);
    // The armed list is what the rail and the chips read; the recent one is history.
    assert.equal(timers.state().timers.length, 0);
  } finally {
    timers.stop();
  }
});

test('the operator can cancel a timer with no call id — the session has one wait', () => {
  const timers = createTimers({ engine: fakeEngine(), file: tmpFile() });
  try {
    timers.observe('s1', transcript(Date.now()));
    assert.equal(timers.cancel('s1').ok, true);
    assert.equal(timers.list().length, 0);
    assert.equal(timers.cancel('s1').ok, false, 'cancelling twice claims to have done something');
  } finally {
    timers.stop();
  }
});

test('an operator’s note travels with the wake, in their words', () => {
  const engine = fakeEngine();
  const timers = createTimers({ engine, file: tmpFile() });
  try {
    timers.observe('s1', transcript(Date.now()));
    assert.equal(timers.addNote('s1', '', 'if it is under 50%, stop it').ok, true);
    const rec = timers.list()[0];
    const text = wakeText(rec);
    assert.match(text, /the operator left this note for the wake/);
    assert.match(text, /if it is under 50%, stop it/);
    // The wake must not also claim the operator said nothing.
    assert.doesNotMatch(text, /The operator has not said anything/);
  } finally {
    timers.stop();
  }
});

test('the note survives a restart with its timer, and can be cleared', async () => {
  const file = tmpFile();
  const at = Date.now();
  const timers = createTimers({ engine: fakeEngine(), file });
  timers.observe('s1', transcript(at));
  timers.addNote('s1', '', 'the operator sentence');
  timers.stop();

  const again = createTimers({ engine: fakeEngine(), file });
  try {
    await again.boot();
    assert.equal(again.list()[0]?.note, 'the operator sentence', 'the note was lost with the restart');
    assert.equal(again.addNote('s1', '', '').ok, true);
    assert.equal(again.list()[0].note, '');
    assert.match(wakeText(again.list()[0]), /The operator has not said anything/);
  } finally {
    again.stop();
  }
});

test('every change to the armed set is sent to the page', () => {
  const events = [];
  const timers = createTimers({
    engine: fakeEngine(),
    file: tmpFile(),
    notify: (ev) => events.push(ev),
  });
  try {
    timers.observe('s1', transcript(Date.now()));
    timers.addNote('s1', '', 'a note');
    timers.cancel('s1');
    assert.deepEqual(events.map((e) => e.type), ['timer.armed', 'timer.noted', 'timer.dropped']);
    for (const ev of events) {
      assert.equal(ev.kind, 'timer');
      assert.ok(Array.isArray(ev.timers), 'the page is sent a list, not a diff');
      assert.ok(Array.isArray(ev.recent), 'the page is not told what became of a cancelled one');
    }
    assert.equal(events[0].timers[0].sessionId, 's1');
    assert.equal(events[1].timers[0].note, 'a note');
    assert.equal(events[2].timers.length, 0);
    assert.deepEqual(events[2].recent.map((r) => r.state), ['cancelled']);
  } finally {
    timers.stop();
  }
});

test('a cancelled timer is not armed again by the next finished turn', () => {
  // The reported bug (30 Nov): Cancel worked, the armed set was empty, and then the
  // next turn ended and read the same call out of the transcript — so the timer came
  // back and woke the chat at its due time, with the card still saying "cancelled".
  const timers = createTimers({ engine: fakeEngine(), file: tmpFile() });
  try {
    const at = Date.now();
    timers.observe('s1', transcript(at), { dir: 'F:/p' });
    assert.equal(timers.cancel('s1', 'p1').ok, true, 'the cancel did not take');
    assert.equal(timers.list().length, 0);

    assert.equal(timers.observe('s1', transcript(at), { dir: 'F:/p' }), null, 'the cancelled call was armed again');
    assert.equal(timers.list().length, 0, 'a cancelled timer is back in the armed set');
    assert.deepEqual(timers.state().recent.map((r) => r.state), ['cancelled']);
  } finally {
    timers.stop();
  }
});

test('a cancelled timer stays cancelled across a restart', async () => {
  // The armed set is written to a file, so the record of what ended has to be too:
  // otherwise cancelling, restarting Synapse and letting a turn finish re-arms it.
  const file = tmpFile();
  const at = Date.now();
  const first = createTimers({ engine: fakeEngine(), file });
  first.observe('s1', transcript(at), { dir: 'F:/p' });
  first.cancel('s1', 'p1');
  first.stop();

  const again = createTimers({ engine: fakeEngine(), file });
  try {
    await again.boot();
    assert.equal(again.observe('s1', transcript(at), { dir: 'F:/p' }), null, 'the restart forgot the cancel');
    assert.equal(again.list().length, 0);
  } finally {
    again.stop();
  }
});

test('a newer call replaces the old one, and the old card is told so', () => {
  const timers = createTimers({ engine: fakeEngine(), file: tmpFile() });
  try {
    const at = Date.now();
    timers.observe('s1', transcript(at, { id: 'p1' }), { dir: 'F:/p' });
    // A later turn sets another wait, as a model does after checking on the work.
    timers.observe('s1', transcript(at + 60_000, { id: 'p2', minutes: 5 }), { dir: 'F:/p' });
    assert.equal(timers.list()[0].callId, 'p2', 'the newer call did not take over');
    // The first call's card used to keep counting down to a wake that had moved on.
    assert.equal(timers.state().recent.find((r) => r.callId === 'p1')?.state, 'replaced');
    // And a transcript read that finds the spent call again does not arm it.
    assert.equal(timers.observe('s1', transcript(at, { id: 'p1' }), { dir: 'F:/p' }), null);
  } finally {
    timers.stop();
  }
});

test('the wake names a span in words a person reads', () => {
  assert.equal(humanSpan(6_000), '6 seconds');
  assert.equal(humanSpan(600_000), '10 minutes');
  assert.equal(humanSpan(7_200_000), '2 hours');
  assert.equal(humanSpan(2 * 24 * 60 * 60_000), '2 days');
  assert.match(wakeText({ comment: 'the build', due: Date.now() }), /the build/);
  // The engine prefixes an MCP tool with its server key; both spellings are the tool.
  assert.equal(isTimerTool('synapse-timer_timer'), true);
  assert.equal(isTimerTool('timer'), true);
  assert.equal(isTimerTool('synapse-lease_lease'), false);
});

test('a timer wake starts the turn watcher, with the window its model deserves', async () => {
  const file = tmpFile();
  const sent = [];
  const engine = {
    synthetic: async (sessionId, text, opts) => { sent.push({ sessionId, text, opts }); },
    getMessages: async () => [],
    getSession: async () => ({ id: 's1', model: 'local/qwen', internal: false }),
  };
  const watched = [];
  const timers = createTimers({
    engine,
    file,
    localServerFor: (ref) => (String(ref).startsWith('local/') ? { id: 'local' } : null),
    watch: (sessionId, dir, since, opts) => watched.push({ sessionId, dir, since, ...opts }),
  });
  try {
    timers.observe('s1', transcript(Date.now()), { dir: 'F:/p' });
    assert.equal(await timers.fire('s1'), true);
    assert.equal(sent.length, 1, 'the wake is sent');
    assert.equal(watched.length, 1, 'and the turn it starts is watched');
    assert.equal(watched[0].dir, 'F:/p');
    assert.equal(watched[0].local, true, 'a local model gets the short load window');
  } finally {
    timers.stop();
  }
});

test('a worker session’s wake is left to the run that owns it', async () => {
  const file = tmpFile();
  const engine = {
    synthetic: async () => {},
    getMessages: async () => [],
    getSession: async () => ({ id: 'w1', model: 'local/qwen', internal: true }),
  };
  const watched = [];
  const timers = createTimers({
    engine,
    file,
    localServerFor: () => ({ id: 'local' }),
    watch: (...args) => watched.push(args),
  });
  try {
    timers.observe('w1', transcript(Date.now()), { dir: 'F:/p' });
    assert.equal(await timers.fire('w1'), true);
    assert.equal(watched.length, 0, 'the runner is already watching that session');
  } finally {
    timers.stop();
  }
});
