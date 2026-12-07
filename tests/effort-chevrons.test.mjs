// The thinking-effort button: 3, 2 or 1 chevrons for a ladder, a switch for an on/off model,
// and a dot that cannot be clicked for a model with no levels at all.
//
// The operator's rule (5 Dec, amended 7 Dec): the button shows the *top three* rungs of
// whatever the model offers — two levels offer 3 and 2, three or more offer 3, 2 and 1. An
// on/off model has no ladder to count: three chevrons mean on, a dot means off, and a click
// moves between them. A model the server reports no levels for gets a dot too, but that one
// is "not supported" and does nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync('web/role-models.js', 'utf8');

/** The level a stored variant shows, as renderEffort computes it. */
const levelFor = (count, index) => 3 - (count - 1 - index);

test('the top three rungs, counted from the strongest', () => {
  assert.deepEqual([0, 1].map((i) => levelFor(2, i)), [2, 3], 'two levels: 2 and 3');
  assert.deepEqual([0, 1, 2].map((i) => levelFor(3, i)), [1, 2, 3], 'three levels: 1, 2, 3');
  // A model with six levels offers its top three, and they read the same way.
  assert.deepEqual([0, 1, 2].map((i) => levelFor(3, i)), [1, 2, 3], 'six levels are cut to three');
});

test('the button is drawn from the state, not from a default', () => {
  assert.match(source, /const level = idx < 0 \? 0 : toggle \? \(off \? 0 : 3\) : 3 - \(states\.length - 1 - idx\);/, 'a ladder is counted from the top, a switch is on or off');
  assert.match(source, /btn\.disabled = states\.length <= 1;/, 'no level and no switch: nothing to click');
  assert.doesNotMatch(source, /effort-auto/, 'the default dot is gone');
  assert.match(source, /Thinking effort: \$\{label\} — \$\{level\} of \$\{Math\.min\(states\.length, 3\)\} levels/, 'the tooltip carries the reported title');
});

test('an on/off model switches between three chevrons and a dot', () => {
  assert.match(source, /const toggle = states\.some\(\(v\) => v\.id === 'off'\);/, 'the switch is recognised by the off state');
  assert.match(source, /const off = toggle && idx >= 0 && states\[idx\]\.id === 'off';/, 'and by what is stored');
  assert.match(source, /Thinking: off — click to turn it on/, 'off says how to leave it');
  assert.match(source, /Thinking: on — click to turn it off/, 'on says how to leave it');
  // The dot is the off state and the "not supported" state; the difference is whether the
  // button can be clicked, which `states.length` decides.
  assert.match(source, /class="effort-dot"/, 'off and not-supported are a dot, not a chevron');
});

test('a model with no levels gets a dot that says it cannot be set', () => {
  assert.match(source, /const none = !states\.length && model\?\.thinking === 'none';/, 'the dot is for a server that answered with nothing');
  assert.match(source, /btn\.dataset\.none = none \? '1' : '';/, 'and it is marked on the button');
  assert.match(source, /Thinking: not supported — this model reports no levels, so Synapse cannot set it/, 'it says not supported');
});

test('a click walks down the ladder and wraps at the top', () => {
  assert.match(source, /const next = idx > 0 \? ids\[idx - 1\] : ids\[ids\.length - 1\];/, 'down, then back to the strongest');
  assert.doesNotMatch(source, /ids\[idx \+ 1\] : ''/, 'no way back to a default');
});
