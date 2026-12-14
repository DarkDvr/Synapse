// A turn that never gets an answer says so, then stops.
//
// The operator's rule (6 Dec): send the request, and see what is going on. A local
// model gets six minutes to load; a cloud provider gets ten minutes of silence,
// counted from the last thing the engine did — a retry or a step is work even when
// the transcript has nothing yet. Then the chat gets one line and the turn stops.
// Nothing here names a provider or assumes which app is behind the model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTurnGuard } from '../src/turn-guard.js';
import { LOCAL_LOAD_MS } from '../src/model-wait.js';

const T0 = 1_796_400_000_000;
/** One second past a local model's window — where the note fires. */
const LOCAL_PAST = T0 + LOCAL_LOAD_MS + 1_000;
const LOCAL_PAST_SECONDS = (LOCAL_LOAD_MS + 1_000) / 1000;

/** A guard on a fake clock, with the engine calls it makes recorded. */
function guardAt(clockRef, { messages = [], active = ['s1'], local = true, activityAt = null, interruptFails = false, syntheticFails = false, modelName = '' } = {}) {
  const seen = { synthetic: [], interrupted: [], warned: [], noted: [] };
  const guard = createTurnGuard({
    engine: {
      listActiveSessions: async () => active,
      getMessages: async () => messages,
      prompt: async () => {},
      synthetic: syntheticFails
        ? async () => { throw new Error('engine is not answering'); }
        : async (sessionId, text, opts) => seen.synthetic.push({ sessionId, text, opts }),
      interrupt: async (sessionId) => {
        if (interruptFails) throw new Error('engine is not answering');
        seen.interrupted.push(sessionId);
      },
    },
    sessionId: 's1',
    dir: 'F:/dev/Synapse.Projects/demo',
    since: T0,
    loops: false,
    local,
    modelName,
    activityAt,
    log: { warn: (line) => seen.warned.push(line), info() {} },
    notify: (ev) => seen.noted.push(ev),
    now: () => clockRef.at,
    setInterval: () => 0,
    clearInterval: () => {},
  });
  return { guard, seen };
}

test('a local model gets six minutes, then the chat is told and the turn stops', async () => {
  const clock = { at: T0 };
  const { guard, seen } = guardAt(clock);

  // Nothing yet: a turn is allowed to take its first minute in peace.
  clock.at = T0 + 60_000;
  await guard.poll();
  assert.equal(seen.synthetic.length, 0, 'a minute of silence is not an error');

  // A model still loading its weights is given its whole window: the note fired at
  // three minutes on a model that was still coming up, so the window is six (14 Dec).
  clock.at = T0 + LOCAL_LOAD_MS - 1_000;
  await guard.poll();
  assert.equal(seen.synthetic.length, 0, 'the window was cut short');

  clock.at = LOCAL_PAST;
  await guard.poll();
  assert.equal(seen.synthetic.length, 1, 'it says so once');
  const note = seen.synthetic[0];
  assert.match(note.text, new RegExp(`No response from the model within ${LOCAL_PAST_SECONDS} seconds`));
  assert.doesNotMatch(note.text, /undefined|null/, 'a missing name leaked into the note');
  assert.match(note.text, /may still be loading/, 'it offers the likely reason without naming an app');
  // What the note may and may not claim (operator, 14 Dec: the old line said "The turn has
  // been stopped" while the project went on working). It says what Synapse stopped waiting
  // on, and it says the rest of the work was not stopped with it.
  assert.match(note.text, /stopped waiting on this chat's turn/);
  assert.doesNotMatch(note.text, /The turn has been stopped/, 'the old claim is back');
  assert.match(note.text, /Only this chat's turn is affected: a run that is going carries on/);
  assert.equal(note.opts.description, 'no response', 'and the chat draws it as a harness note');
  assert.deepEqual(seen.interrupted, ['s1'], 'the turn is stopped, not left spinning');
  assert.match(seen.warned.join('\n'), /No response from the model within/);

  // And it is over: no second note, no second interrupt.
  clock.at = T0 + LOCAL_LOAD_MS + 200_000;
  await guard.poll();
  assert.equal(seen.synthetic.length, 1);
  assert.deepEqual(seen.interrupted, ['s1']);
});

test('a cloud provider gets ten minutes, and an engine retry resets its clock', async () => {
  const clock = { at: T0 };
  // The engine scheduled a retry at T0+5min: that is work, not silence.
  let lastEvent = 0;
  const { guard, seen } = guardAt(clock, { local: false, activityAt: () => lastEvent });

  clock.at = T0 + 181_000;
  await guard.poll();
  assert.equal(seen.synthetic.length, 0, 'three minutes is normal for a busy cloud provider');
  // Silence is counted from the send until the engine says something.
  clock.at = T0 + 601_000;
  await guard.poll();
  assert.equal(seen.synthetic.length, 1);
  assert.match(seen.synthetic[0].text, /No response from the provider within 601 seconds/);
  assert.match(seen.synthetic[0].text, /overloaded or unreachable/);
  assert.deepEqual(seen.interrupted, ['s1']);
});

test('a step or a retry is activity: the cloud clock starts again from it', async () => {
  const clock = { at: T0 };
  let lastEvent = T0 + 300_000;
  const { guard, seen } = guardAt(clock, { local: false, activityAt: () => lastEvent });

  clock.at = T0 + 700_000; // 400s since the event, 700s since the send
  await guard.poll();
  assert.equal(seen.synthetic.length, 0, 'the provider is working, not silent');

  clock.at = T0 + 901_000; // 601s since the event
  await guard.poll();
  assert.equal(seen.synthetic.length, 1, 'the long window is what runs out');
});

test('a turn that answered, however late, is never blamed', async () => {
  const clock = { at: T0 };
  const messages = [{ id: 'm1', type: 'assistant', created: T0 + 90_000, parts: [{ type: 'text', text: 'working' }] }];
  const { guard, seen } = guardAt(clock, { messages });
  clock.at = LOCAL_PAST;
  await guard.poll();
  assert.equal(seen.synthetic.length, 0, 'a model that answered is not silent');
  assert.equal(seen.interrupted.length, 0);
});

test('the note is posted without a provider name in it', async () => {
  // What if tomorrow the app is called something else entirely? The sentence has no name in
  // it: it is about the model and its server, which is all Synapse can honestly say.
  const clock = { at: T0 };
  const { guard, seen } = guardAt(clock);
  clock.at = LOCAL_PAST;
  await guard.poll();
  assert.equal(seen.synthetic.length, 1);
  assert.doesNotMatch(seen.synthetic[0].text, /Glia|Basalt|Strata|PolyStrata|opencode/i);
});

test('the note names the model when the caller knows it', async () => {
  // "No response from Qwen4 within 181 seconds" is a diagnosis; "from the model" is
  // a shrug. The name comes from the config, never invented here.
  const clock = { at: T0 };
  const { guard, seen } = guardAt(clock, { modelName: 'Qwen4-35B-A3B' });
  clock.at = LOCAL_PAST;
  await guard.poll();
  assert.match(
    seen.synthetic[0].text,
    new RegExp(`No response from Qwen4-35B-A3B within ${LOCAL_PAST_SECONDS} seconds`),
  );
  assert.doesNotMatch(seen.synthetic[0].text, /from the model/);
});

test('an error is an answer, not silence', async () => {
  // The engine's own refusal or failure is drawn in the chat the moment it arrives (a red
  // block, or a quiet line for an aborted step). A turn that already said what went wrong
  // must not be told "no response" a window later — that is waiting for a timeout the
  // operator never asked for.
  const clock = { at: T0 };
  const messages = [{ id: 'e1', type: 'assistant', created: T0 + 2_000, parts: [], error: 'Unexpected reasoning effort medium. Supported efforts are xhigh, high, low and off.' }];
  const { guard, seen } = guardAt(clock, { messages });
  clock.at = LOCAL_PAST;
  await guard.poll();
  assert.equal(seen.synthetic.length, 0, 'the error is the message; no second one is invented');
  assert.equal(seen.interrupted.length, 0, 'and nothing is interrupted — the turn already ended');
});

test('an engine that cannot take the interrupt, or the note, still tells the operator', async () => {
  const clock = { at: T0 };
  const { guard, seen } = guardAt(clock, { interruptFails: true, syntheticFails: true });
  clock.at = LOCAL_PAST;
  await guard.poll();
  assert.equal(seen.synthetic.length, 0, 'the note could not be posted into the chat');
  assert.equal(seen.noted.length, 1, 'so the page is told another way');
  assert.match(seen.noted[0].body, /could not reach the engine/);
  assert.match(seen.noted[0].body, /Only this chat's turn is affected/, 'and still says what was not stopped');
});
