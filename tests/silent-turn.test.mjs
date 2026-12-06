// The turn that ended with nothing in it.
//
// On 2 Dec 2026 a Skyrim session stopped twice in one evening "as if finished". The
// engine had been truthful both times: the model streamed 17.7k and 9.2k characters of
// thinking, then returned `finish: "stop"` with no text and no tool call, and the
// engine closed the turn with `idle`/`succeeded`. What was wrong was Synapse reading
// a stopped turn as a finished one. These are the shapes it has to tell apart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { silentStop, proseStop, proseNudge, turnClosed, silentNudge, SILENT_RESCUES_MAX, createSilentRescue } from '../src/silent-turn.js';

const T0 = 1_796_205_000_000;

const reasoning = (text = 'bytes 39-43: 07 00 02 14 01 — hmm, maybe the header is bigger.') => ({
  type: 'reasoning',
  text,
});
const textPart = (text) => ({ type: 'text', text });
const toolPart = (name = 'shell') => ({ type: 'tool', name, status: 'completed' });

const step = (at, parts, finish = 'stop') => ({
  id: `msg_${at}`,
  type: 'assistant',
  created: at,
  completed: at + 2000,
  parts,
  raw: { finish, time: { created: at, completed: at + 2000 } },
});

const idleAt = (at, outcome = 'succeeded') => ({
  id: `idle_${at}`,
  type: 'idle',
  created: at,
  raw: { type: 'idle', time: { created: at }, outcome },
});

const user = (at) => ({ id: `u_${at}`, type: 'user', created: at, text: 'continue with the nif header' });

test('a turn that said nothing and did nothing is a silent stop', () => {
  const messages = [user(T0), step(T0 + 1000, [reasoning()]), idleAt(T0 + 60_000)];
  const verdict = silentStop(messages, { since: T0 });
  assert.ok(verdict, 'it is recognised');
  assert.equal(verdict.finish, 'stop');
  assert.ok(verdict.reasoningChars > 0, 'the thinking is measured, because it is the shape of the fault');
  assert.equal(verdict.work, false);
});

test('the incident itself: 7,441 output tokens of thought and not one word', () => {
  // Copied from the session's own transcript (ses_df81874a7ffe…, seq 33303 + 33308).
  const messages = [
    user(T0),
    step(T0 + 1000, [toolPart('write')], 'tool-calls'),
    { ...step(T0 + 60_000, [reasoning('x'.repeat(17_700))]), completed: T0 + 120_000 },
    idleAt(T0 + 120_000),
  ];
  const verdict = silentStop(messages, { since: T0 });
  assert.ok(verdict);
  assert.equal(verdict.finish, 'stop');
  assert.equal(verdict.reasoningChars, 17_700);
  assert.equal(verdict.work, true, 'it had been working; that is why the operator had to say "continue"');
});

test('a turn that said one word is not silent', () => {
  const messages = [user(T0), step(T0 + 1000, [reasoning(), textPart('The header layout is not the standard one.')]), idleAt(T0 + 60_000)];
  assert.equal(silentStop(messages, { since: T0 }), null);
});

test('a turn that called a tool is not silent, even when it said nothing', () => {
  const messages = [user(T0), step(T0 + 1000, [reasoning(), toolPart('edit')], 'tool-calls'), idleAt(T0 + 60_000)];
  assert.equal(silentStop(messages, { since: T0 }), null);
});

test('a whitespace-only text part is not words', () => {
  const messages = [user(T0), step(T0 + 1000, [reasoning(), textPart('   \n\t ')]), idleAt(T0 + 60_000)];
  assert.ok(silentStop(messages, { since: T0 }));
});

test('an error step is left to its own card, not rescued', () => {
  const messages = [user(T0), step(T0 + 1000, [reasoning()], 'error'), idleAt(T0 + 60_000)];
  assert.equal(silentStop(messages, { since: T0 }), null);
  // A provider that ran out of room mid-thought is the same fault as a stop, though.
  const cut = [user(T0), step(T0 + 1000, [reasoning()], 'length'), idleAt(T0 + 60_000)];
  assert.ok(silentStop(cut, { since: T0 }));
});

test('an interrupted turn is the operator speaking, not a silent stop', () => {
  const messages = [user(T0), step(T0 + 1000, [reasoning()]), idleAt(T0 + 60_000, 'interrupted')];
  assert.equal(silentStop(messages, { since: T0 }), null);
});

test('a turn that is still open is not judged', () => {
  const streaming = { ...step(T0 + 1000, [reasoning()]), completed: null };
  assert.equal(turnClosed([user(T0), streaming], T0), null);
  assert.equal(silentStop([user(T0), streaming], { since: T0 }), null);
  assert.equal(turnClosed([user(T0), streaming], 0), null, 'and neither is a chat with no boundary');
});

test("a previous turn's idle is not this turn's end", () => {
  const messages = [user(T0), idleAt(T0 - 5000), step(T0 + 1000, [reasoning()])];
  assert.equal(silentStop(messages, { since: T0 }), null);
});

test('the idle that closes the turn is found, and dated', () => {
  const closed = turnClosed([user(T0), step(T0 + 1000, [reasoning()]), idleAt(T0 + 60_000)], T0);
  assert.ok(closed);
  assert.equal(closed.created, T0 + 60_000);
  assert.equal(turnClosed([user(T0)], T0), null);
});

// ── a promise is not the next step ─────────────────────────────────────

test('a turn that ends with "Let me continue reading…" and no tool call is a prose stop', () => {
  // The incident (6 Dec, twice): the archive was read in slices, then the turn ended on
  // a sentence that promised the next read and made no call.
  const messages = [
    user(T0),
    step(T0 + 1000, [toolPart('read')], 'tool-calls'),
    step(T0 + 60_000, [
      textPart(
        "I've reviewed the archive and found release records and one erratum. " +
          'Let me continue reading the remaining lines to ensure I capture everything.',
      ),
    ]),
    idleAt(T0 + 120_000),
  ];
  const verdict = proseStop(messages, { since: T0 });
  assert.ok(verdict, 'the promise was not recognised');
  assert.equal(verdict.stepId, `msg_${T0 + 60_000}`);
  assert.match(verdict.promise, /Let me continue/i);
});

test('a finished answer that offers help is not a promise', () => {
  const messages = [
    user(T0),
    step(T0 + 1000, [textPart('The archive is processed. Let me know if you want the full table.')]),
    idleAt(T0 + 60_000),
  ];
  assert.equal(proseStop(messages, { since: T0 }), null);
});

test('a step that made a tool call is work, not a promise', () => {
  const messages = [
    user(T0),
    step(T0 + 1000, [textPart('Let me read the next slice.'), toolPart('read')]),
    idleAt(T0 + 60_000),
  ];
  assert.equal(proseStop(messages, { since: T0 }), null);
});

test('silence keeps its own rescue', () => {
  const messages = [user(T0), step(T0 + 1000, [reasoning()]), idleAt(T0 + 60_000)];
  assert.equal(proseStop(messages, { since: T0 }), null);
});

test('the nudge says whose words these are, and gives the model a way to finish properly', () => {
  const text = silentNudge();
  assert.match(text, /^\[harness\]/, 'the harness speaks in its own voice, not the operator\'s');
  assert.match(text, /without a word/);
  assert.match(text, /carry on/);
  assert.match(text, /one sentence/, 'a finished job is allowed to end with a sentence instead');
  assert.equal(SILENT_RESCUES_MAX, 2, 'two rescues, then the operator is told');
});

// ── the rescue itself ───────────────────────────────────────────────────

const rescueHarness = ({ lease = null, server = null, syntheticFails = false } = {}) => {
  const sent = [];
  const notes = [];
  const watched = [];
  const engine = {
    getSession: async () => ({ id: 'ses_1', model: 'glia/qwen3.8-flash' }),
    synthetic: async (sessionId, text, opts) => {
      if (syntheticFails) throw new Error('the engine said no');
      sent.push({ sessionId, text, opts });
    },
  };
  const rescue = createSilentRescue({
    engine,
    log: { info() {}, warn() {} },
    notify: (ev) => notes.push(ev),
    localServerFor: () => server,
    lease,
    watch: (sessionId, dir, since) => watched.push({ sessionId, dir, since }),
  });
  return { rescue, sent, notes, watched };
};

const silent = { reasoningChars: 17_700, finish: 'stop' };

test('a silent stop is answered with one harness message, and the new turn is watched', async () => {
  const { rescue, sent, watched } = rescueHarness();
  const out = await rescue.carryOn({ sessionId: 'ses_1', dir: 'F:/dev/Synapse.Projects/Skyrim_modlist', silent });
  assert.equal(out.rescued, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].sessionId, 'ses_1');
  assert.match(sent[0].text, /^\[harness\]/);
  assert.equal(sent[0].opts.description, 'carrying on');
  assert.equal(watched.length, 1, 'the rescued turn is watched like any other');
  assert.equal(watched[0].dir, 'F:/dev/Synapse.Projects/Skyrim_modlist');
});

test('a promised step gets its own nudge, and shares the same two rescues', async () => {
  const { rescue, sent } = rescueHarness();
  const out = await rescue.carryOn({
    sessionId: 'ses_1',
    dir: 'p',
    prose: { stepId: 'step_promise', promise: 'Let me continue reading' },
  });
  assert.equal(out.rescued, true);
  assert.equal(sent[0].opts.description, 'carrying on after a promise');
  assert.match(sent[0].text, /no tool call followed/);
  assert.match(sent[0].text, /make the call the sentence described/);
  assert.equal(proseNudge(), sent[0].text, 'the nudge is the module\'s own words');
});

test('three silent stops in a row end with the operator being told, not a fourth ask', async () => {
  const { rescue, sent, notes } = rescueHarness();
  await rescue.carryOn({ sessionId: 'ses_1', dir: 'p', silent });
  await rescue.carryOn({ sessionId: 'ses_1', dir: 'p', silent });
  const third = await rescue.carryOn({ sessionId: 'ses_1', dir: 'p', silent });
  assert.equal(sent.length, 2, 'two asks, and no more');
  assert.equal(third.rescued, false);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].title, 'The Model Stopped Without A Word');
  assert.match(notes[0].body, /3 turns in a row/);
});

test('a turn that ends with words resets the count, because that turn was a turn', async () => {
  const { rescue, sent } = rescueHarness();
  await rescue.carryOn({ sessionId: 'ses_1', dir: 'p', silent });
  await rescue.carryOn({ sessionId: 'ses_1', dir: 'p', silent });
  rescue.reset('ses_1'); // what the watcher does when a turn closes with words
  await rescue.carryOn({ sessionId: 'ses_1', dir: 'p', silent });
  assert.equal(sent.length, 3, 'a fresh chain gets its own two');
});

test('a busy local server means no rescue and no noise', async () => {
  const lease = { acquire: async () => null, releaseSession: () => {} };
  const { rescue, sent, notes } = rescueHarness({ lease, server: { key: 'k', label: 'Glia' } });
  const out = await rescue.carryOn({ sessionId: 'ses_1', dir: 'p', silent });
  assert.equal(out.rescued, false);
  assert.equal(out.reason, 'the local server is busy');
  assert.equal(sent.length, 0);
  assert.equal(notes.length, 0);
});

test('a local server that is free is taken for the rescue, and a failure is reported', async () => {
  const taken = [];
  const lease = {
    acquire: async (ask) => {
      taken.push(ask);
      return { ok: true };
    },
    releaseSession: () => {},
  };
  const { rescue, sent, notes } = rescueHarness({ lease, server: { key: 'k', label: 'Glia' }, syntheticFails: true });
  await rescue.carryOn({ sessionId: 'ses_1', dir: 'p', silent });
  // The promise chain settles a tick after carryOn returns.
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(taken.length, 1, 'the turn waits its turn on a local server like every other sender');
  assert.equal(taken[0].sessionId, 'ses_1');
  assert.equal(sent.length, 0);
  assert.equal(notes.length, 1);
  assert.match(notes[0].body, /could not ask|failed/);
});
