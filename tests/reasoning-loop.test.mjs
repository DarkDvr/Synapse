// The loop that never calls a tool.
//
// On 10 Dec a local model streamed 79,568 characters of reasoning over 152 seconds and made
// no tool call at all: "Let me start by updating System_recovery.md." 35 times, "OK, I'm
// going to write the docs now. Let me do that." over and over, until the operator pressed
// Stop. The tail guard in runs.js watches the last 320 characters for one phrase held
// unchanged, so this loop was invisible to it — the repetition was spread across the step.
//
// The rule that catches it has to be narrow, because healthy thinking does repeat itself in
// intent: "let me check the config", "ok, now the docs", "actually, let me look at that".
// What a loop does is copy one whole sentence, verbatim, many times. These tests are that
// difference, on both sides.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  LOOP_REPEATS,
  LOOP_SENTENCE_MIN,
  LOOP_WINDOW_CHARS,
  createReasoningLoop,
  loopNote,
  repeatedSentences,
  sentencesOf,
} from '../src/reasoning-loop.js';

/** The line the Adamant loop was stuck on, and the shape of the whole step. */
const STUCK = 'Let me start by updating System_recovery.md.';

/** A loop: the same sentence, with the model's own filler between the copies. */
function loopText(times = 10) {
  const filler = [
    'The wound system is tied to combat.',
    'Actually, I realize I should also think about whether to update System_utility.md.',
    'OK, I need to stop overthinking and just write.',
    'From the context, the kit rules are different from the old ones.',
  ];
  const out = [];
  for (let i = 0; i < times; i += 1) {
    out.push(filler[i % filler.length]);
    out.push(STUCK);
  }
  return out.join(' ');
}

/**
 * Healthy thinking at full effort: the same *intent* over and over, in different words.
 * This is what a cloud model's reasoning actually looks like, and it must never be stopped.
 */
const HEALTHY = [
  'Let me look at the config first.',
  'Actually, the config is the source of truth here, so reading it is the right first move.',
  'Hmm, this needs the resolver, and the resolver needs the config.',
  'Let me do it in the order the harness reads them.',
  'OK, let me check the file. The file is where the defaults live.',
  'Actually, let me reconsider: the resolver is loaded before the config.',
  'Let me look at that file again before I decide.',
  'Right, I think I have it now. Let me write this down.',
  'Let me be careful about the order here, because the order is the whole bug.',
  'OK. Let me start with the config, then the resolver.',
  'Actually, wait. The resolver reads the config, so the config comes first.',
  'Let me write that down as a decision.',
  'Let me do that now.',
  'Good. Now the second file. Let me look at it first.',
  'Actually, I should check whether the first file already says this.',
  'Let me read it once more, then write both.',
].join(' ');

test('one whole sentence, copied many times, is a loop', () => {
  const hit = repeatedSentences(loopText(10));
  assert.ok(hit, 'the loop was not seen');
  assert.equal(hit.sentence, STUCK);
  assert.equal(hit.count, 10);
});

test('healthy thinking repeats its intent, not its sentences', () => {
  // The operator's own warning (10 Dec): a good model says "let me do it" a lot. Fourteen
  // lines of self-persuasion and not one of them copied — nothing to stop.
  assert.equal(repeatedSentences(HEALTHY), null);
  // Even when the same short intent phrase is said over and over, it is not a loop.
  const persuading = Array.from({ length: 20 }, () => 'Let me do it.').join(' ');
  assert.equal(repeatedSentences(persuading), null, 'a short phrase is not a copied sentence');
});

test('a sentence has to be long enough, and come back enough times', () => {
  // Below the length line: a phrase, not a line. This is the protection for real thinking.
  const short = Array.from({ length: 20 }, () => 'OK, now the docs.').join(' ');
  assert.equal(repeatedSentences(short), null);
  assert.ok('OK, now the docs.'.length < LOOP_SENTENCE_MIN);
  // Below the count: a model may say the same thing a few times while it settles.
  assert.equal(repeatedSentences(loopText(LOOP_REPEATS - 1)), null);
  assert.ok(repeatedSentences(loopText(LOOP_REPEATS)), 'the eighth copy is the loop');
});

test('case and a full stop do not make it a different sentence', () => {
  const text = Array.from({ length: 9 }, (_, i) =>
    i % 2 ? 'the same line is written again here.' : 'The same line is written again here.',
  ).join(' ');
  const hit = repeatedSentences(text);
  assert.ok(hit, 'the folded copies were read as different sentences');
  assert.equal(hit.count, 9);
});

test('a loop that stopped is not a loop any more', () => {
  // The window is the newest reasoning only: eight copies, then a long stretch of new
  // thought. Whatever the model is doing now, it is not repeating that line.
  const after = Array.from({ length: 1200 }, (_, i) => `A different sentence number ${i} follows here.`).join(' ');
  const text = `${loopText(9)} ${after}`;
  assert.ok(text.length > LOOP_WINDOW_CHARS, 'the test text does not outrun the window');
  assert.equal(repeatedSentences(text.slice(-LOOP_WINDOW_CHARS)), null);
});

test('the buffer reads deltas, scans on a rhythm, and answers once', () => {
  const loop = createReasoningLoop({ scanEvery: 200 });
  const words = loopText(10).split(' ');
  let verdict = null;
  let pushes = 0;
  for (const word of words) {
    verdict = loop.push(`${word} `);
    pushes += 1;
    if (verdict) break;
  }
  assert.ok(verdict, 'the loop was not seen while it streamed');
  assert.ok(pushes < words.length, 'it waited for the whole step before deciding');
  // A verdict is an answer, not a stream: the caller acts once.
  assert.deepEqual(loop.push(STUCK), verdict);
});

test('the note quotes the model, and stays short enough to read', () => {
  const note = loopNote({ sentence: STUCK, count: 35 });
  assert.match(note, /repeated/);
  assert.match(note, /Let me start by updating System_recovery\.md\./);
  assert.match(note, /35 times/);
  const long = loopNote({ sentence: 'x'.repeat(400), count: 8 });
  assert.ok(long.length < 140, `the note is ${long.length} characters`);
});

test('a sentence is split on its own full stop and its own line break', () => {
  assert.deepEqual(sentencesOf('One. Two! Three?\nFour'), ['One.', 'Two!', 'Three?', 'Four']);
  assert.deepEqual(sentencesOf('  spaced   out  '), ['spaced out']);
});
