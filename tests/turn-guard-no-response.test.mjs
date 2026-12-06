// A turn that never gets an answer says so, then stops.
//
// The operator's rule (6 Dec): send the request, and see what is going on. If nothing at all
// comes back for three minutes, say it once in the chat and give up — a model that is still
// loading, or a server that never answers, is the operator's to look at, not Synapse's to
// repair. Nothing here names a provider or assumes which app is behind the model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTurnGuard } from '../src/turn-guard.js';

const T0 = 1_796_400_000_000;

/** A guard on a fake clock, with the engine calls it makes recorded. */
function guardAt(clockRef, { messages = [], active = ['s1'], synthetic = null } = {}) {
  const seen = { synthetic: [], interrupted: [], warned: [] };
  const guard = createTurnGuard({
    engine: {
      listActiveSessions: async () => active,
      getMessages: async () => messages,
      prompt: async () => {},
      synthetic: synthetic || (async (sessionId, text, opts) => seen.synthetic.push({ sessionId, text, opts })),
      interrupt: async (sessionId) => seen.interrupted.push(sessionId),
    },
    sessionId: 's1',
    dir: 'F:/dev/Synapse.Projects/demo',
    since: T0,
    loops: false,
    log: { warn: (line) => seen.warned.push(line), info() {} },
    now: () => clockRef.at,
    setInterval: () => 0,
    clearInterval: () => {},
  });
  return { guard, seen };
}

test('three minutes of silence is reported in the chat, then the turn stops', async () => {
  const clock = { at: T0 };
  const { guard, seen } = guardAt(clock);

  // Nothing yet: a turn is allowed to take its first minute in peace.
  clock.at = T0 + 60_000;
  await guard.poll();
  assert.equal(seen.synthetic.length, 0, 'a minute of silence is not an error');

  clock.at = T0 + 181_000;
  await guard.poll();
  assert.equal(seen.synthetic.length, 1, 'it says so once');
  const note = seen.synthetic[0];
  assert.match(note.text, /No response from the model within 181 seconds/);
  assert.match(note.text, /may still be loading/, 'it offers the likely reason without naming an app');
  assert.equal(note.opts.description, 'no response', 'and the chat draws it as a harness note');
  assert.deepEqual(seen.interrupted, ['s1'], 'the turn is stopped, not left spinning');
  assert.match(seen.warned.join('\n'), /No response from the model within 181 seconds/);

  // And it is over: no second note, no second interrupt.
  clock.at = T0 + 400_000;
  await guard.poll();
  assert.equal(seen.synthetic.length, 1);
  assert.deepEqual(seen.interrupted, ['s1']);
});

test('a turn that answered, however late, is never blamed', async () => {
  const clock = { at: T0 };
  const messages = [{ id: 'm1', type: 'assistant', created: T0 + 90_000, parts: [{ type: 'text', text: 'working' }] }];
  const { guard, seen } = guardAt(clock, { messages });
  clock.at = T0 + 200_000;
  await guard.poll();
  assert.equal(seen.synthetic.length, 0, 'a model that answered is not silent');
  assert.equal(seen.interrupted.length, 0);
});

test('the note is posted without a provider name in it', async () => {
  // What if tomorrow the app is called something else entirely? The sentence has no name in
  // it: it is about the model and its server, which is all Synapse can honestly say.
  const clock = { at: T0 };
  const { guard, seen } = guardAt(clock);
  clock.at = T0 + 200_000;
  await guard.poll();
  assert.equal(seen.synthetic.length, 1);
  assert.doesNotMatch(seen.synthetic[0].text, /Glia|Basalt|Strata|PolyStrata|opencode/i);
});

test('an error is an answer, not silence', async () => {
  // The engine's own refusal or failure is drawn in the chat the moment it arrives (a red
  // block, or a quiet line for an aborted step). A turn that already said what went wrong
  // must not be told "no response" three minutes later — that is waiting for a timeout the
  // operator never asked for.
  const clock = { at: T0 };
  const messages = [{ id: 'e1', type: 'assistant', created: T0 + 2_000, parts: [], error: 'Unexpected reasoning effort medium. Supported efforts are xhigh, high, low and off.' }];
  const { guard, seen } = guardAt(clock, { messages });
  clock.at = T0 + 200_000;
  await guard.poll();
  assert.equal(seen.synthetic.length, 0, 'the error is the message; no second one is invented');
  assert.equal(seen.interrupted.length, 0, 'and nothing is interrupted — the turn already ended');
});
