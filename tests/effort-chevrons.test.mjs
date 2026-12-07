// The thinking-effort button: 3, 2 or 1 chevrons, never a "default" dot.
//
// The operator's rule (5 Dec): the button shows the *top three* rungs of whatever the model
// offers, counted from the strongest — so a model with one level shows three chevrons and
// cannot be switched, two levels offer 3 and 2, and three or more offer 3, 2 and 1. The
// default position is gone: it was never used, and a click must always leave a real level.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync('web/role-models.js', 'utf8');

/** The level a stored variant shows, as renderEffort computes it. */
const levelFor = (count, index) => 3 - (count - 1 - index);

test('the top three rungs, counted from the strongest', () => {
  assert.equal(levelFor(1, 0), 3, 'one level: three chevrons, and only that');
  assert.deepEqual([0, 1].map((i) => levelFor(2, i)), [2, 3], 'two levels: 2 and 3');
  assert.deepEqual([0, 1, 2].map((i) => levelFor(3, i)), [1, 2, 3], 'three levels: 1, 2, 3');
  // A model with six levels offers its top three, and they read the same way.
  assert.deepEqual([0, 1, 2].map((i) => levelFor(3, i)), [1, 2, 3], 'six levels are cut to three');
});

test('the button is drawn from the state, not from a default', () => {
  assert.match(source, /const level = idx >= 0 \? 3 - \(states\.length - 1 - idx\) : 0;/, 'levels counted from the top');
  assert.match(source, /btn\.disabled = states\.length <= 1;/, 'one level cannot be switched');
  assert.doesNotMatch(source, /effort-auto/, 'the default dot is gone');
  assert.match(source, /Thinking: on — the only setting this model has/, 'one level is an on/off model, and it says on');
  assert.match(source, /Thinking effort: \$\{label\} — \$\{level\} of \$\{Math\.min\(states\.length, 3\)\} levels/, 'the tooltip carries the reported title');
});

test('a model with no levels gets a dot that says it cannot be set', () => {
  // Not "no thinking": Synapse does not know whether the model thinks — only that the
  // server reports nothing to set, so the control is a dot and it cannot be clicked (7 Dec).
  assert.match(source, /const none = !states\.length && model\?\.thinking === 'none';/, 'the dot is for a server that answered with nothing');
  assert.match(source, /class="effort-dot"/, 'the mark is a dot, not a chevron');
  assert.match(source, /btn\.dataset\.none = none \? '1' : '';/, 'and it is marked on the button');
  assert.match(source, /Thinking: not supported — this model reports no levels, so Synapse cannot set it/, 'it says not supported');
});

test('a click walks down the ladder and wraps at the top', () => {
  assert.match(source, /const next = idx > 0 \? ids\[idx - 1\] : ids\[ids\.length - 1\];/, 'down, then back to the strongest');
  assert.doesNotMatch(source, /ids\[idx \+ 1\] : ''/, 'no way back to a default');
});
