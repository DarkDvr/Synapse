// The row you have open steps out of the rail.
//
// The rail is rebuilt whenever its markup changes, and opening a project changes it —
// so a plain CSS transition would never run: both rows would be brand-new elements,
// the new one already stepped out and the old one already back. The marker alone is
// therefore applied to the rows that are already there, which is what lets 350ms show
// as one row sliding out and the other sliding back (2 Dec).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { installPage } from './fake-page.mjs';

const page = installPage();
const { state } = await import('../web/state.js');
const { renderTree } = await import('../web/projects.js');

const read = (rel) => fs.readFileSync(rel, 'utf8');
const css = read('web/synapse.css');

const row = (id) => {
  const classes = new Set();
  const wrapper = new Set();
  return {
    dataset: { projectRow: id },
    // The arrow that points at the open row lives on the wrapper.
    parentElement: {
      classList: {
        toggle(name, force) {
          const on = force === undefined ? !wrapper.has(name) : Boolean(force);
          if (on) wrapper.add(name);
          else wrapper.delete(name);
          return on;
        },
      },
    },
    wrapper,
    classList: {
      set: classes,
      toggle(name, force) {
        const on = force === undefined ? !classes.has(name) : Boolean(force);
        if (on) classes.add(name);
        else classes.delete(name);
        return on;
      },
    },
  };
};

test('the open row steps out of the rail, marked by an arrow, in 150ms', () => {
  const rule = /\.tree-row\.project\.is-current \{([\s\S]*?)\}/.exec(css);
  assert.ok(rule, 'the chosen row has a rule');
  assert.match(rule[1], /transform: translateX\(10px\)/, 'it steps out by ten');
  assert.match(css, /\.tree-row\.project \{[\s\S]*?transition: transform 150ms/);
  // Movement is a transform, so the rail does not reflow and the tape and ring travel
  // with the row.
  assert.doesNotMatch(rule[1], /margin-left/, 'not a margin: that would reflow');
  assert.doesNotMatch(css, /prefers-reduced-motion/, 'the OS motion setting must not skip the step or the arrow');

  // The arrow: a green triangle in the gutter the step left behind, on the wrapper
  // (a working row clips its own edges to keep its tape in).
  const arrow = /\.tree-project::after \{([\s\S]*?)\}/.exec(css);
  assert.ok(arrow, 'the arrow has a rule');
  assert.match(arrow[1], /border-left: 7px solid var\(--green\)/, 'green, and a triangle');
  assert.match(arrow[1], /opacity: 0/, 'hidden until the row is open');
  assert.match(css, /\.tree-project\.is-current::after \{ opacity: 1;/, 'shown for the open project');
  assert.match(arrow[1], /transition: transform 150ms/, 'it arrives rather than blinking on');
  assert.match(arrow[1], /transform: translate\(-6px, -50%\)/, 'it slides in from the left');
  assert.match(css, /\.tree-project\.is-current\.has-work::after \{ border-left-color: var\(--yellow\); \}/, 'yellow while the project is working');
});

test('the rail reserves the open row step and a gap before the scrollbar', () => {
  const sidebar = Number(/--sidebar-w:\s*(\d+)px/.exec(css)?.[1]);
  const tree = /\.sidebar \.project-tree \{([\s\S]*?)\}/.exec(css)?.[1] || '';
  const pad = Number(/padding-right:\s*(\d+)px/.exec(tree)?.[1]);
  const step = Number(/\.tree-row\.project\.is-current \{[\s\S]*?transform: translateX\((\d+)px\)/.exec(css)?.[1]);
  assert.ok(sidebar > 256, 'the rail was widened for the step');
  assert.ok(pad >= step + 4, 'the tree reserves the step plus a visible gap before the scrollbar');
  assert.ok(sidebar - pad >= 256, 'widening the rail did not narrow the project rows');
  assert.equal(/body \{ min-width: (\d+)px; \}/.exec(css)?.[1], String(1310 + sidebar - 256), 'the stage floor moved with the rail');
});

test('opening another project moves the marker without rebuilding the rail', () => {
  state.projects = [
    { id: 'p1', name: 'One', directory: 'F:/p1', sessions: [{ id: 'c1', created: 1 }] },
    { id: 'p2', name: 'Two', directory: 'F:/p2', sessions: [{ id: 'c2', created: 2 }] },
  ];
  state.view = 'session';
  state.sessionId = 'c1';

  const el = page.el('projectTree');
  const rows = [row('p1'), row('p2')];
  el.querySelectorAll = () => rows;

  renderTree();
  const painted = el.innerHTML;
  assert.match(painted, /is-current[^>]*data-project-row="p1"/, 'the first paint marks the open project');

  // The operator opens the other project: the markup differs by the marker alone.
  state.sessionId = 'c2';
  renderTree();
  assert.equal(el.innerHTML, painted, 'the rail was rebuilt, so nothing could slide');
  assert.equal(rows[0].classList.set.has('is-current'), false, 'the old row comes back in line');
  assert.equal(rows[1].classList.set.has('is-current'), true, 'the new row steps out');
  assert.equal(rows[0].wrapper.has('is-current'), false, 'and its arrow goes with it');
  assert.equal(rows[1].wrapper.has('is-current'), true, 'the new one gets the arrow');

  // A real change still rebuilds: the rail is not frozen to save an animation.
  state.projects = [...state.projects, { id: 'p3', name: 'Three', directory: 'F:/p3', sessions: [] }];
  renderTree();
  assert.notEqual(el.innerHTML, painted, 'a new project must be drawn');
  assert.match(el.innerHTML, /Three/);
});

// A project row is a button, so a click leaves it focused. With no rule of its own the
// browser drew its default focus ring — a rectangle around a rounded row that outlived
// the click and read as a strange double border on the row just opened (4 Dec). Focus
// has a house style now, so the browser's can never appear.
test('a focused row draws the design ring, not the browser rectangle', () => {
  assert.match(css, /\.tree-open:focus \{ outline: none; \}/, 'no default ring, ever');
  const ring = /\.tree-open:focus-visible \{([\s\S]*?)\}/.exec(css);
  assert.ok(ring, 'the keyboard still gets a ring');
  assert.match(ring[1], /outline: none/, 'and it is ours, not the browser’s');
  assert.match(ring[1], /box-shadow: inset/, 'inset, so it follows the row');
  assert.match(ring[1], /border-radius/, 'and the row’s shape');
});
