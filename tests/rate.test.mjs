// The tokens-per-second tally, without a browser.
//
// The rule the card depends on: only a step the model actually streamed is a
// sample, and a run's rate is the sum of its samples — not the newest step (a
// tool-call step is mostly overhead) and not the engine's turn window (which
// starts before the request is assembled, and so shrinks as the transcript grows).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { addSample, rateOf, stepRateOf, addRecentStep, recentRateOf, RECENT_STEPS } from '../web/rate.js';

test('a run averages its measured steps', () => {
  // Two steps, 500 tokens in 6.5 s and 1,500 in 19.5 s: 2,000 / 26 s = 77 tok/s.
  let tally = addSample(null, { written: 500, ms: 6_500 });
  tally = addSample(tally, { written: 1_500, ms: 19_500 });
  assert.equal(rateOf(tally), 77);
});

test('one huge step does not define the whole run', () => {
  // The first step is a burst (2,000 in 10 s), the next two are ordinary; the
  // answer must move toward the rest, not stay on the burst.
  let tally = addSample(null, { written: 2_000, ms: 10_000 });
  assert.equal(rateOf(tally), 200);
  tally = addSample(tally, { written: 700, ms: 10_000 });
  tally = addSample(tally, { written: 700, ms: 10_000 });
  assert.equal(rateOf(tally), 113);
});

test('a step with no streaming window is not a sample', () => {
  // No window at all, or a window too short to be writing: the step's tokens must
  // not be divided by a fixed round-trip cost.
  assert.equal(addSample(null, { written: 120, ms: 0 }), null);
  assert.equal(addSample(null, { written: 120, ms: 200 }), null);
  assert.equal(addSample(null, { written: 120, ms: Number.NaN }), null);
});

test('a step that wrote nothing is not a sample', () => {
  assert.equal(addSample(null, { written: 0, ms: 5_000 }), null);
  assert.equal(addSample(null, { written: -20, ms: 5_000 }), null);
});

test('a tally too small to mean anything reads as no number', () => {
  assert.equal(rateOf(null), 0);
  // A single 40-token step in 0.6 s would read 66 tok/s, which is noise: it needs
  // a second of streaming behind it.
  const flash = addSample(null, { written: 40, ms: 600 });
  assert.equal(rateOf(flash), 0);
  // And it needs enough tokens that one odd step cannot set the number.
  const tiny = addSample(null, { written: 20, ms: 2_000 });
  assert.equal(rateOf(tiny), 0);
});

test('a completed step is measured from its own tokens and token window', () => {
  // The real shape from a cloud turn (6 Dec): per-step tokens, firstToken and
  // streamed. 2,473 tokens over 19.315 s = 128 tok/s.
  const step = stepRateOf({ output: 861, reasoning: 1612 }, { firstToken: 1000, streamed: 20315 });
  assert.equal(step.written, 2473);
  assert.equal(step.ms, 19315);
  assert.equal(step.tps, 128);
});

test('a step without the engine’s own window is not a rate', () => {
  // The request-assembly window is not writing, and a step too short is noise.
  assert.equal(stepRateOf({ output: 100 }, { created: 1000, completed: 5000 }), null);
  assert.equal(stepRateOf({ output: 0, reasoning: 0 }, { firstToken: 1, streamed: 1000 }), null);
  assert.equal(stepRateOf({ output: 100 }, { firstToken: 1000, streamed: 1000 }), null);
  assert.equal(stepRateOf(null, { firstToken: 1, streamed: 1000 }), null);
  assert.equal(stepRateOf({ output: 100 }, { firstToken: 1000, streamed: 1200 }), null);
});

test('a cloud rate is the weighted average of its recent finished steps', () => {
  // Real shapes from a cloud turn: a step swings 128-330 tok/s, and a 950 ms
  // tool-call step reads 428 — the card must not follow the newest step.
  const steps = [
    { id: 's1', written: 2473, ms: 19315 },
    { id: 's2', written: 6622, ms: 21448 },
    { id: 's3', written: 407, ms: 950 }, // under a second: overhead, not a sample
    { id: 's4', written: 1066, ms: 3226 },
  ];
  let window = [];
  for (const s of steps) window = addRecentStep(window, s);
  assert.equal(window.length, 3, 'the sub-second step is skipped');
  assert.equal(recentRateOf(window), 231, '10,161 tokens over 43.989 s');
});

test('the same finished step is added once, and only the newest stay', () => {
  let window = [];
  for (let i = 1; i <= 12; i++) window = addRecentStep(window, { id: `s${i}`, written: 1000, ms: 5000 });
  assert.equal(window.length, RECENT_STEPS);
  assert.equal(window[0].id, 's3', 'the oldest two fell out of the window');
  assert.equal(addRecentStep(window, { id: 's12', written: 1000, ms: 5000 }), window, 'a replayed id is not added');
  assert.equal(addRecentStep(window, { id: 'tiny', written: 20, ms: 5000 }), window, 'under the token floor');
  assert.equal(addRecentStep(window, { id: 'short', written: 900, ms: 600 }), window, 'under the time floor');
});
