// A toast is for something the operator can act on, and they can only act on a card
// they can see.
//
// Reported 30 Nov: five stacked "No Model for This Role" toasts at once — inventor,
// designer, QC and both coders — in a Single chat, where the only role on screen is the
// Architect. The models are worked out per role in the config, so the loop that checks
// them ran over roles the view does not show.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { installPage } from './fake-page.mjs';

installPage();
const { state } = await import('../web/state.js');
const { roleInView } = await import('../web/role-models.js');

const REST = ['inventor', 'designer', 'qc', 'coder-1', 'coder-2'];

test('Single warns only about the Architect: it is the only card on screen', () => {
  state.mode = 'single';
  assert.equal(roleInView('architect'), true, 'the Architect is missing its warning');
  for (const role of REST) {
    assert.equal(roleInView(role), false, `${role} would raise a toast in a Single chat`);
  }
});

test('Multi has a card per role, so every role may speak', () => {
  state.mode = 'multi';
  for (const role of ['architect', ...REST]) {
    assert.equal(roleInView(role), true, `${role} has a card but no warning`);
  }
});

test('the mode is an argument, so the rule can be asked without a page state', () => {
  assert.equal(roleInView('qc', 'single'), false);
  assert.equal(roleInView('qc', 'multi'), true);
  assert.equal(roleInView('architect', 'single'), true);
  // An unknown role in Single is still not on screen.
  assert.equal(roleInView('coder-9', 'single'), false);
});

test('the missing-model toast asks the rule before it speaks, and does not mark it noted', () => {
  const src = fs.readFileSync(new URL('../web/role-models.js', import.meta.url), 'utf8');
  // Before the noted set: a skipped role must still speak up in a view that shows it.
  const guard = src.indexOf('if (!roleInView(role)) return;');
  const noted = src.indexOf('notedMissing.add(key)');
  assert.ok(guard > 0, 'nothing checks whether the role is on screen');
  assert.ok(guard < noted, 'a role that is not on screen is marked as already said');
});
