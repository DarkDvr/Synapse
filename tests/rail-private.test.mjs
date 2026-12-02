// The rail's dots and the Private toggle (15 Nov).
//
// The operator: the green circles on finished projects "have no reason to be there", and
// amber for working is redundant because the row is already animated. Red stays — a
// stalled upstream is the one thing nothing else shows. And the project menu gained a
// Private switch below Cmd, after a divider.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel) => fs.readFileSync(path.resolve(rel), 'utf8');

test('the rail draws one dot: the red one for a stalled session', () => {
  const js = read('web/projects.js');
  assert.match(js, /chat && isStalled\(chat\.id\) \? liveDot\(chat\.id, \{ clickable: false \}\) : ''/);
  assert.doesNotMatch(js, /ok: used/, 'no green state is asked for');
  assert.doesNotMatch(js, /idle: /, 'no grey state is asked for');
  assert.doesNotMatch(js, /on: working/, 'no amber state is asked for');
  const css = read('web/synapse.css');
  assert.doesNotMatch(css, /\.tree-live\.ok/, 'the green rule is gone');
  assert.doesNotMatch(css, /\.tree-live\.idle/, 'the grey rule is gone');
  const live = /\.tree-live \{([\s\S]*?)\}/.exec(css);
  assert.ok(live, 'the dot still has a rule');
  assert.match(live[1], /background: var\(--red\)/, 'and the one left is red');
});

test('the rail paints one background: violet for a private project, grey for the rest', () => {
  const css = read('web/synapse.css');
  const base = /\.tree-row\.project \{([\s\S]*?)\}/.exec(css);
  assert.ok(base, 'the project row has a base rule');
  assert.match(base[1], /background: rgba\(255, 255, 255, 0\.04\)/, 'a translucent panel, not an opaque card');
  assert.match(base[1], /border: 1px solid rgba\(255, 255, 255, 0\.07\)/, 'and a translucent edge');
  // 2 Dec: a working row keeps the regular grey. The yellow wash it used to carry is
  // gone, and "you are here" is a border and an inset ring, not a second wash.
  const current = /\.tree-row\.project\.is-current \{([\s\S]*?)\}/.exec(css);
  assert.ok(current, 'the chosen row has a rule');
  assert.doesNotMatch(current[1], /background:/, 'the chosen row paints no wash of its own');
  assert.match(current[1], /border-color: rgba\(53, 192, 138, 0\.7\)/, 'it says so with the edge');
  assert.match(current[1], /inset 0 0 0 1px/, 'and the ring');
  const working = /\.tree-row\.project\.is-current\.has-work \{([\s\S]*?)\}/.exec(css);
  assert.ok(working, 'the chosen working row has a rule');
  assert.doesNotMatch(working[1], /background:/, 'a working row is grey, whatever else it is');
  assert.match(working[1], /border-color: var\(--yellow\)/, 'and wears the tape yellow');
});

test('a private project wears the rail’s one violet tint, and keeps it while working', () => {
  const js = read('web/projects.js');
  assert.match(js, /\$\{p\.private \? ' is-private' : ''\}/, 'the row knows it is private');
  assert.match(js, /p\.private \? ' · private' : ''/, 'and the tooltip says so');
  const css = read('web/synapse.css');
  const rule = /\.tree-row\.project\.is-private \{([\s\S]*?)\}/.exec(css);
  assert.ok(rule, 'the private row has a rule');
  assert.match(rule[1], /background: rgba\(124, 108, 255, 0\.12\)/, 'a wash strong enough to see (2 Dec)');
  assert.match(rule[1], /border-color: rgba\(124, 108, 255, 0\.45\)/, 'and an edge to match');
  // The momentary states win the *edge*; the property keeps the background, or a
  // private project would stop looking private the moment it was working.
  const current = css.indexOf('.tree-row.project.is-current {');
  const priv = css.indexOf('.tree-row.project.is-private {');
  assert.ok(current > priv, 'the private rule comes before the current-project rules');
  const workingBg = /\.tree-row\.project\.is-current\.has-work \{([\s\S]*?)\}/.exec(css);
  assert.doesNotMatch(workingBg[1], /background:/, 'and nothing later repaints it');
});

test('the project menu has a Private toggle below Cmd', () => {
  const js = read('web/project-menu.js');
  const from = js.indexOf('el.innerHTML = `');
  const menu = js.slice(from, js.indexOf('el.querySelector', from));
  const order = [
    'data-menu-action="browse"',
    'data-menu-action="cmd"',
    'project-menu-sep',
    'data-menu-action="private"',
    'data-menu-action="up"',
  ];
  let at = -1;
  for (const needle of order) {
    const next = menu.indexOf(needle, at + 1);
    assert.ok(next > at, `${needle} comes in this order`);
    at = next;
  }
  assert.match(menu, /role="menuitemcheckbox"/, 'it is a toggle, not an ordinary action');
  assert.match(menu, /aria-checked="\$\{p\.private \? 'true' : 'false'\}"/, 'and it says whether it is on');
  assert.match(js, /async function toggleProjectPrivate/, 'the toggle saves');
  assert.match(js, /\/private`, \{ private: !p\.private \}/, 'through the project route');
  const css = read('web/synapse.css');
  assert.match(css, /\.project-menu-item\.is-toggle/, 'the row is laid out for a label and a mark');
  assert.match(css, /\.project-menu-mark/, 'and the mark has a style');
});
