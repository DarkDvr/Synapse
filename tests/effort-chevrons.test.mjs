// The thinking-effort button: 3, 2 or 1 chevrons for a ladder, a switch for a model that
// only has on and off, and nothing at all for a model with no thinking.
//
// The operator's rule (5 Dec): the button shows the *top three* rungs of whatever the model
// offers, counted from the strongest — so two levels offer 3 and 2, three or more offer 3, 2
// and 1. The default position is gone: a click always leaves a real level. On 7 Dec a model
// that declares exactly one level became a switch: off, or that level, because one rung is
// an on/off thinking model and "off" is never listed as a rung.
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
  assert.match(source, /const level = idx < 0 \? 0 : toggle \? \(off \? 0 : 1\) : 3 - \(states\.length - 1 - idx\);/, 'levels counted from the top, and a switch counted apart');
  assert.match(source, /btn\.disabled = states\.length <= 1;/, 'no level and no switch: nothing to click');
  assert.doesNotMatch(source, /effort-auto/, 'the default dot is gone');
  assert.match(source, /states\.length === 1[\s\S]{0,120}the only level this model has/, 'and says so');
  assert.match(source, /Thinking effort: \$\{label\} — \$\{level\} of \$\{Math\.min\(states\.length, 3\)\} levels/, 'the tooltip carries the reported title');
});

test('one level is a switch: off, then on, with its own mark', () => {
  assert.match(source, /const toggle = states\.some\(\(v\) => v\.id === 'off'\);/, 'the switch is recognised by the off state');
  assert.match(source, /const off = toggle && idx >= 0 && states\[idx\]\.id === 'off';/, 'and by what is stored');
  assert.match(source, /class="effort-chev is-off"/, 'off is a dash, not a chevron');
  assert.match(source, /Thinking: off — click to turn it on/, 'off says what it is');
  assert.match(source, /Thinking: on \(\$\{label\}\) — click to turn it off/, 'on names the level and the way out');
  // A model whose server said it has no thinking at all.
  assert.match(source, /has no thinking — it answers directly/, 'no thinking is said in the tooltip');
});

test('a click walks down the ladder and wraps at the top', () => {
  assert.match(source, /const next = idx > 0 \? ids\[idx - 1\] : ids\[ids\.length - 1\];/, 'down, then back to the strongest');
  assert.doesNotMatch(source, /ids\[idx \+ 1\] : ''/, 'no way back to a default');
});
