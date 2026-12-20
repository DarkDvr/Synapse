// The loop guard: one phrase unchanged for ten seconds, or one command run three
// times in five calls.
//
// The rule is deliberately loose. A worker that is thinking produces new text
// every second; a worker that is stuck writes the same line again and again, and
// the existing stall clock cannot see it because tokens keep arriving. These are
// the cheap halves — the pure detector and its defaults — so the shape is asserted
// without a model, a network or a ten-second wait.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { repeatedTailUnit, createLoopDetector } from '../src/runs.js';
import { stepRate, rateStrike, rateNudge } from '../src/loop-detect.js';
import { DEFAULTS, normalize } from '../src/config.js';

const UNIT = 'Building the gauge layout... ';

test('a repeated phrase is recognised at the end of the thinking', () => {
  assert.equal(repeatedTailUnit(''), '');
  assert.equal(repeatedTailUnit('Short.'), '');
  assert.equal(
    repeatedTailUnit('I should check the colours, the spacing and the fonts before writing anything.'),
    '',
  );
  // The shape the operator saw: one line, over and over.
  assert.equal(repeatedTailUnit(`Planning the mock.\n${UNIT.repeat(20)}`), 'Building the gauge layout...');
});

test('new reasoning beside the phrase is not a loop', () => {
  const prose =
    'First I will lay out the four cards. Then I will pick the accent colour. ' +
    'The gauge needs a ring and a number. Each card gets the same padding. ' +
    'The background should stay dark so the cyan reads. The heading is one line. ' +
    'The footer says the time. Nothing repeats here, which is the whole point.';
  assert.equal(repeatedTailUnit(prose), '');
});

test('the detector only trips after the phrase has held for the whole window', () => {
  const detector = createLoopDetector({ afterMs: 1000 });
  const at = (n) => `Planning the mock.\n${UNIT.repeat(n)}`;
  assert.equal(detector.push(at(15), 0), null, 'first sighting only starts the clock');
  assert.equal(detector.push(at(16), 400), null, 'too soon');
  assert.equal(detector.push(at(17), 1200), 'Building the gauge layout...', 'held for a second');
});

test('a different phrase restarts the clock, and normal thinking cancels it', () => {
  const detector = createLoopDetector({ afterMs: 1000 });
  const other = 'Checking the contrast ratio... ';
  assert.equal(detector.push(`${UNIT.repeat(20)}`, 0), null);
  assert.equal(detector.push(`${other.repeat(20)}`, 1200), null, 'a different phrase is a new clock');
  assert.equal(detector.push(`${other.repeat(21)}`, 1500), null);
  assert.equal(detector.push(`${other.repeat(22)}`, 2400), 'Checking the contrast ratio...');
  // And a thought that moves on clears it completely.
  assert.equal(detector.push('Now I will write the file with the four cards.', 2500), null);
  assert.equal(detector.push(`${other.repeat(24)}`, 2600), null);
});

test('the guard is off by default, with three loops to a work order', () => {
  assert.equal(DEFAULTS.worker.loopGuard, false, 'off until it earns trust (13 Nov)');
  assert.equal(DEFAULTS.worker.loopLimit, 3);
});

// The reasoning half is a different rule with a different risk, so it has its own switch
// and its own default: eight verbatim copies of a sentence is not a judgement call, and the
// failure it stops has no upside (10 Dec).
test('the reasoning guard is on by default, and its own switch turns it off', () => {
  assert.equal(DEFAULTS.worker.reasoningGuard, true);
  assert.equal(normalize({ worker: {} }).worker.reasoningGuard, true, 'a file without the key gets the guard');
  assert.equal(normalize({ worker: { reasoningGuard: false } }).worker.reasoningGuard, false);
  assert.equal(normalize({ worker: { reasoningGuard: 'no' } }).worker.reasoningGuard, true, 'only false turns it off');
});

test('the loop limit is clamped to 1–20', () => {
  assert.equal(normalize({ worker: { loopLimit: 99 } }).worker.loopLimit, 20);
  assert.equal(normalize({ worker: { loopLimit: 0 } }).worker.loopLimit, 1);
  assert.equal(normalize({ worker: { loopLimit: 'x' } }).worker.loopLimit, 3);
});

// 8 Nov: the operator saw no tool calls in a worker's chat at all. `onTool` — which
// feeds the trace's tool line — sat inside the `loopGuard` branch, so with the guard
// off (the operator's setting) the page was told about no call, ever. The call must
// happen before the guard decides whether to count it.
test('every tool call is reported, whether or not the loop guard is on', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src', 'runs.js'), 'utf8');
  assert.doesNotMatch(src, /if \(loopGuard\) for \(const message of afterMark/, 'no longer gated');
  assert.match(
    src,
    /toolSeen\.add\(tool\.id\);\r?\n\s+onTool\?\.\(tool\);\r?\n\s+if \(!localLoops \|\| !tool\.target\) continue;/,
    'onTool fires before the guard checks the target',
  );
});

// ── the pace of a step ──────────────────────────────────────────
// Measured 8 Dec: Qwen4 starts at 60–70 tokens a second, climbs to 120–140 as its
// experts settle, and passes 300 when it loops. A ratio against its own recent pace
// would strike the climb, which is real work; the line is absolute and the operator's.

test('a step rate is what the engine timed, in tokens a second', () => {
  const step = (output, firstToken, streamed, reasoning = 0) => ({
    type: 'assistant',
    raw: { tokens: { output, reasoning }, time: { firstToken, streamed } },
  });
  assert.equal(stepRate(step(1000, 0, 10_000, 200)), 120);
  assert.equal(stepRate(step(3000, 1000, 11_000)), 300);
  // A step still streaming has no end, a short one proves nothing, and a burst is a
  // spike rather than a pace.
  assert.equal(stepRate({ raw: { tokens: { output: 4000 }, time: { firstToken: 0 } } }), 0);
  assert.equal(stepRate(step(100, 0, 1000)), 0);
  assert.equal(stepRate(step(1000, 0, 500)), 0, 'half a second is a burst');
  assert.equal(stepRate(null), 0);
});

test('the pace line is absolute: over 200 strikes, a climb does not', () => {
  assert.equal(rateStrike(210).kind, 'rate');
  assert.equal(rateStrike(300).rate, 300);
  assert.equal(rateStrike(200), null, 'the line itself is not over it');
  assert.equal(rateStrike(140), null, 'a model settling its experts is not a loop');
  assert.equal(rateStrike(120), null);
  assert.equal(rateStrike(0), null);
  // The line is a setting, so a different machine can move it.
  assert.equal(rateStrike(350, { max: 400 }), null);
  assert.equal(rateStrike(350, { max: 300 }).kind, 'rate');
});

test('the nudge names the pace and the line, so the model sees the evidence', () => {
  const said = rateNudge(312, 200);
  assert.match(said, /312 tokens a second/);
  assert.match(said, /200/);
  assert.match(said, /repetition/);
});
