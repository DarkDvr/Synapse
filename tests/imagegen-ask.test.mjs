// Asking to render, and the two answers that do not involve a click.
//
// The registry is the whole permission for the image tool: the card is drawn from
// `list()`, the answer arrives on another request, and the calling tool holds the line
// between them. Three things here decide whether that works: a refusal has to resolve,
// "Always Allow" has to stop the second card, and Auto-Permissions has to arm a card on
// the same terms as the engine's own.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createImagegenAsks } from '../src/imagegen/ask.js';

const DIR = 'F:\\dev\\Synapse.Projects\\test';

test('a render is asked for, and the answer comes back', async () => {
  const asks = createImagegenAsks({});
  const waiting = asks.ask({ why: 'a lantern', directory: DIR, running: true });
  const open = asks.list();
  assert.equal(open.length, 1);
  assert.equal(open[0].scope, 'imagegen');
  assert.equal(open[0].action, 'launch');
  assert.equal(open[0].directory, DIR, 'the card belongs to its chat');
  assert.equal(open[0].imagegenLaunch, false, 'nothing opens: the renderer is already running');
  assert.match(open[0].reason, /GPU/, 'the cost is named');
  assert.equal(asks.holding(), true, 'the stall clock must not call this a stall');

  asks.answer(open[0].requestId, { allow: true });
  assert.deepEqual(await waiting, { allow: true, message: '' });
  assert.equal(asks.list().length, 0);
  assert.equal(asks.holding(), false);
});

test('the renderer being down changes the sentence, and one window is promised', () => {
  const asks = createImagegenAsks({});
  asks.ask({ why: 'a lantern', directory: DIR, running: false, launch: 'C:\\Comfy\\run.bat' });
  const card = asks.list()[0];
  assert.equal(card.imagegenLaunch, true);
  assert.deepEqual(card.resources, ['C:\\Comfy\\run.bat'], 'the script is shown, not guessed at');
  assert.match(card.reason, /console window/);
});

test('a refusal carries the operator"s words back', async () => {
  const asks = createImagegenAsks({});
  const waiting = asks.ask({ why: 'x', directory: DIR, running: true });
  asks.answer(asks.list()[0].requestId, { allow: false, message: 'not now' });
  assert.deepEqual(await waiting, { allow: false, message: 'not now' });
});

test('Always Allow means this project, without a second card', async () => {
  const asks = createImagegenAsks({});
  const first = asks.ask({ why: 'one', directory: DIR, running: true });
  asks.answer(asks.list()[0].requestId, { allow: true, always: true });
  await first;

  const second = await asks.ask({ why: 'two', directory: DIR, running: true });
  assert.equal(second.allow, true);
  assert.equal(second.granted, true);
  assert.equal(asks.list().length, 0, 'no card the second time');

  // Another project is another question: a grant is not a machine-wide permission.
  const other = asks.ask({ why: 'three', directory: 'F:\\dev\\Synapse.Projects\\elsewhere', running: true });
  assert.equal(asks.list().length, 1);
  asks.answer(asks.list()[0].requestId, { allow: false });
  assert.equal((await other).allow, false);
});

test('Auto-Permissions arms the card instead of answering at once', () => {
  const asks = createImagegenAsks({ autoTerms: () => 5000 });
  asks.ask({ why: 'x', directory: DIR, running: true });
  const card = asks.list()[0];
  assert.ok(card.autoPermissionsAt > Date.now(), 'the card counts down');
});

test('a zero wait is an answer already made, not an armed card', async () => {
  const asks = createImagegenAsks({ autoTerms: () => 0 });
  const waiting = asks.ask({ why: 'x', directory: DIR, running: true });
  // It is answered on the next microtask, as the engine's own gate does it — so the card
  // exists for one tick and is gone before any poll could paint it.
  assert.equal((await waiting).allow, true);
  assert.equal(asks.list().length, 0);
});

test('with Auto-Permissions off, the card waits for the operator', () => {
  const asks = createImagegenAsks({ autoTerms: () => null });
  asks.ask({ why: 'x', directory: DIR, running: true });
  assert.equal(asks.list()[0].autoPermissionsAt, null, 'nothing counts down');
});
