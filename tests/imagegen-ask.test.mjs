// Asking to render, and the two answers that do not involve a click.
//
// The registry is the whole permission for the image tool: the card is drawn from
// `list()`, the answer arrives on another request, and the calling tool holds the line
// between them. Three things here decide whether that works: a refusal has to resolve,
// "Always Allow" has to stop the second card, and Auto-Permissions has to arm a card on
// the same terms as the engine's own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createImagegenAsks, GRANT_FILE } from '../src/imagegen/ask.js';
import { DEFAULT_MIN_FREE_GB } from '../src/imagegen/vram.js';
import { vcsIgnore } from '../src/project-vcs.js';
import { tmpdir } from './tmpdir.mjs';

const DIR = 'F:\\dev\\Synapse.Projects\\test';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('a render is asked for, and the answer comes back', async () => {
  const asks = createImagegenAsks({});
  const waiting = asks.ask({ why: 'a lantern', directory: DIR, running: true });
  const open = asks.list();
  assert.equal(open.length, 1);
  assert.equal(open[0].scope, 'imagegen');
  assert.equal(open[0].action, 'image');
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

test('a batch card names how many pictures it is asking for', async () => {
  const asks = createImagegenAsks({});
  const waiting = asks.ask({ why: 'three beats', directory: DIR, running: true, count: 3 });
  assert.match(asks.list()[0].reason, /3 images/);
  asks.answer(asks.list()[0].requestId, { allow: false });
  await waiting;

  const cold = createImagegenAsks({});
  const coldWaiting = cold.ask({
    why: 'three beats',
    directory: DIR,
    running: false,
    launch: 'C:\\Comfy\\run.bat',
    count: 3,
  });
  assert.match(cold.list()[0].reason, /pictures/);
  cold.answer(cold.list()[0].requestId, { allow: false });
  await coldWaiting;
});

test('a refusal carries the operator"s words back', async () => {
  const asks = createImagegenAsks({});
  const waiting = asks.ask({ why: 'x', directory: DIR, running: true });
  asks.answer(asks.list()[0].requestId, { allow: false, message: 'not now' });
  assert.deepEqual(await waiting, { allow: false, message: 'not now' });
});

test('Always Allow means this project, without a second card, and survives a restart', async () => {
  const dir = tmpdir('synapse-imagegen-ask-');
  const asks = createImagegenAsks({});
  const first = asks.ask({ why: 'one', directory: dir, running: true });
  asks.answer(asks.list()[0].requestId, { allow: true, always: true });
  await first;
  assert.ok(fs.existsSync(path.join(dir, GRANT_FILE)), 'the grant is a marker inside the project');
  assert.match(vcsIgnore(), /imagegen-allow/, 'the records repository does not version it');

  const second = await asks.ask({ why: 'two', directory: dir, running: true });
  assert.equal(second.allow, true);
  assert.equal(second.granted, true);
  assert.equal(asks.list().length, 0, 'no card the second time');

  // A new process reads the marker from the project: a restart is not a new question.
  const restarted = createImagegenAsks({});
  const afterRestart = await restarted.ask({ why: 'two again', directory: dir, running: true });
  assert.equal(afterRestart.allow, true);
  assert.equal(afterRestart.granted, true);
  assert.equal(restarted.list().length, 0, 'no card after a restart');

  // Another project is another question: a grant is not a machine-wide permission.
  const other = asks.ask({ why: 'three', directory: 'F:\\dev\\Synapse.Projects\\elsewhere', running: true });
  assert.equal(asks.list().length, 1);
  asks.answer(asks.list()[0].requestId, { allow: false });
  assert.equal((await other).allow, false);
});

test('a standing grant still waits for the memory check, then answers itself', async () => {
  const dir = tmpdir('synapse-imagegen-ask-');
  let now = { freeGb: 2, enough: false };
  const asks = createImagegenAsks({ readVram: () => now, blockMs: 60_000, pollMs: 20 });
  const first = asks.ask({ why: 'one', directory: dir, running: true, freeGb: 9 });
  asks.answer(asks.list()[0].requestId, { allow: true, always: true });
  assert.equal((await first).allow, true);

  // Enough memory plus the project's Always Allow: no card is made at all.
  const roomy = await asks.ask({ why: 'two', directory: dir, running: true, freeGb: 9 });
  assert.equal(roomy.allow, true);
  assert.equal(roomy.granted, true);
  assert.equal(asks.list().length, 0, 'no card when there is room');

  // A new turn: a full card is still drawn, because the grant does not outrank the
  // memory check.
  asks.clearTurn(dir);
  const waiting = asks.ask({ why: 'three', directory: dir, running: true, freeGb: 2 });
  const card = asks.list()[0];
  assert.ok(card, 'the full card is produced');
  assert.equal(card.imagegenBlocked.freeGb, 2, 'it names the number the card is short of');
  let settled = false;
  waiting.then(() => { settled = true; });
  await sleep(30);
  assert.equal(settled, false, 'the grant does not allow a full card');

  // The memory check passes: the project grant answers it with no click.
  now = { freeGb: 9, enough: true };
  const result = await Promise.race([waiting, sleep(1000).then(() => ({ late: true }))]);
  assert.equal(result.allow, true, 'the grant answers once there is room');
  assert.equal(settled, true);
  assert.equal(asks.list().length, 0, 'the card went on its own');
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

// ── one card per turn ────────────────────────────────────────────
// Measured 8 Dec: a model asked for three pictures in one step and got three cards. One
// answer should cover the turn, and the next turn should ask again.

test('one card per turn: the next render rides on the answer already given', async () => {
  const asks = createImagegenAsks({});
  const first = asks.ask({ why: 'one', directory: DIR, running: true });
  asks.answer(asks.list()[0].requestId, { allow: true });
  await first;

  const second = await asks.ask({ why: 'two', directory: DIR, running: true });
  assert.equal(second.allow, true);
  assert.equal(second.turn, true);
  assert.equal(asks.list().length, 0, 'no second card in the same turn');

  // The turn ended: the next render is a new question.
  asks.clearTurn(DIR);
  const third = asks.ask({ why: 'three', directory: DIR, running: true });
  assert.equal(asks.list().length, 1, 'a new turn asks again');
  asks.answer(asks.list()[0].requestId, { allow: false });
  assert.equal((await third).allow, false);
});

test('the turn grant is one project, and it outranks a full card', async () => {
  const low = { freeGb: 1, enough: false };
  const asks = createImagegenAsks({ readVram: () => low, blockMs: 60_000, pollMs: 60_000 });
  const first = asks.ask({ why: 'a', directory: DIR, running: true });
  asks.answer(asks.list()[0].requestId, { allow: true });
  await first;

  // The first render loaded the model, so the free memory is the render's own — the
  // second picture in the same turn is not "a full card".
  const second = await asks.ask({ why: 'b', directory: DIR, running: true, freeGb: 1 });
  assert.equal(second.allow, true);
  assert.equal(second.turn, true);

  // Another project is another turn's question.
  const other = asks.ask({ why: 'c', directory: 'F:\\dev\\Synapse.Projects\\elsewhere', running: true });
  assert.equal(asks.list().length, 1, 'the other project still asks');
  asks.answer(asks.list()[0].requestId, { allow: false });
  await other;

  // An unplaced turn ends every grant: asking again is the safe half of that mistake.
  asks.clearTurn('');
  asks.ask({ why: 'd', directory: DIR, running: true });
  assert.equal(asks.list().length, 1, 'a cleared grant asks again');
  asks.answer(asks.list()[0].requestId, { allow: false });
});

// ── a full card ──────────────────────────────────────────────────
// A render needs ~7 GB free, and an allow that would fail inside ComfyUI is a permission
// the harness should not have offered.

test('a card with no free memory is held, and Auto-Permissions cannot answer it', () => {
  const asks = createImagegenAsks({
    autoTerms: () => 1000,
    readVram: () => ({ freeGb: 1, enough: false }),
    blockMs: 60_000,
    pollMs: 60_000,
  });
  asks.ask({ why: 'x', directory: DIR, running: true, freeGb: 2.4 });
  const card = asks.list()[0];
  assert.equal(card.imagegenBlocked.freeGb, 2.4, 'the page shows the number it is short of');
  assert.equal(card.imagegenBlocked.minGb, DEFAULT_MIN_FREE_GB);
  assert.ok(card.imagegenBlocked.denyAt > Date.now(), 'and when the wait ends');
  assert.equal(card.autoPermissionsAt, null, 'auto would have to answer the same no');
  asks.answer(card.requestId, { allow: false });
});

test('an allow on a full card is refused, and the card stays open', () => {
  const asks = createImagegenAsks({
    readVram: () => ({ freeGb: 1.2, enough: false }),
    blockMs: 60_000,
    pollMs: 60_000,
  });
  asks.ask({ why: 'x', directory: DIR, running: true, freeGb: 1.2 });
  const refused = asks.answer(asks.list()[0].requestId, { allow: true });
  assert.equal(refused.ok, false);
  assert.equal(refused.open, true, 'not an answer — the card is still there');
  assert.match(refused.error, /1\.2 GB free/);
  assert.match(refused.error, /needs 7 GB/);
  assert.equal(asks.list().length, 1);
  asks.answer(asks.list()[0].requestId, { allow: false });
});

test('the operator\'s own minimum decides whether the card is full', () => {
  // Settings can lower the requirement for a smaller card; the card then compares against
  // that number, not against the renderer's default.
  const asks = createImagegenAsks({ readVram: () => ({ freeGb: 5, enough: true }), blockMs: 60_000, pollMs: 60_000 });
  asks.ask({ why: 'x', directory: DIR, running: true, freeGb: 5, minFreeGb: 4 });
  assert.equal(asks.list()[0].imagegenBlocked, null, '5 GB is enough when the operator says 4');
  asks.answer(asks.list()[0].requestId, { allow: true });

  const strict = createImagegenAsks({ readVram: () => ({ freeGb: 5, enough: false }), blockMs: 60_000, pollMs: 60_000 });
  strict.ask({ why: 'x', directory: DIR, running: true, freeGb: 5, minFreeGb: 8 });
  assert.equal(strict.list()[0].imagegenBlocked.minGb, 8, 'and the card names their number');
  strict.answer(strict.list()[0].requestId, { allow: false });
});

test('a card that cannot be read is not a full card', () => {
  const asks = createImagegenAsks({ readVram: () => null });
  asks.ask({ why: 'x', directory: DIR, running: true, freeGb: null });
  assert.equal(asks.list()[0].imagegenBlocked, null, 'unknown memory is assumed to be enough');
  asks.answer(asks.list()[0].requestId, { allow: false });
});

test('the wait ends in a denial that says what it was', async () => {
  const asks = createImagegenAsks({
    readVram: () => ({ freeGb: 1, enough: false }),
    blockMs: 30,
    pollMs: 60_000,
  });
  const waiting = asks.ask({ why: 'x', directory: DIR, running: true, freeGb: 1 });
  // The timer is unref'd, so a ref'd one keeps the loop alive while it fires.
  const result = await Promise.race([waiting, sleep(2000).then(() => ({ late: true }))]);
  assert.equal(result.expired, true);
  assert.equal(result.blocked, true);
  assert.equal(result.allow, false);
  assert.equal(result.freeGb, 1, 'the number travels, so the model can be told');
  assert.equal(asks.list().length, 0);
});

test('freeing memory while the card waits makes it answerable again', async () => {
  let now = { freeGb: 2, enough: false };
  const asks = createImagegenAsks({ readVram: () => now, blockMs: 60_000, pollMs: 20 });
  const waiting = asks.ask({ why: 'x', directory: DIR, running: true, freeGb: 2 });
  now = { freeGb: 9, enough: true };
  await sleep(80);
  assert.equal(asks.list()[0].imagegenBlocked, null, 'the page stops saying it is full');
  assert.equal(asks.answer(asks.list()[0].requestId, { allow: true }).ok, true);
  assert.equal((await waiting).allow, true);
});
