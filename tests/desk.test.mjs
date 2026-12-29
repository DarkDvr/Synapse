// The screen lease: one project at a time, given by the operator, taken back by
// the operator.
//
// Measured 5 Nov: a worker launched an app and brought its window to the front
// while the operator was using the machine. The window grab is the only thing the
// harness does that is not about files — it is the operator's mouse, keyboard and
// focus — so it asks, and "yes" is a lease they can end at any moment.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createDesk, screenCallOver } from '../src/desk.js';
import { createResourceArbiter } from '../src/resource-arbiter.js';

const A = 'F:\\dev\\Synapse.Projects\\a';
const B = 'F:\\dev\\Synapse.Projects\\b';

test('the first project to be allowed takes the screen', () => {
  const desk = createDesk();
  const out = desk.take({ dir: A, role: 'coder-1', task: 't5' });
  assert.equal(out.ok, true);
  assert.equal(out.already, false);
  assert.equal(desk.holds(A), true);
  assert.equal(desk.holds(B), false);
});

test('a screen grant owns the Screen and keyboard/mouse resources in the machine ledger', () => {
  const resources = createResourceArbiter({ defaultHoldMs: 60_000 });
  const desk = createDesk({ resourceArbiter: resources });
  const out = desk.take({ dir: A, role: 'coder-1', task: 't5' });
  assert.equal(out.ok, true);
  const held = resources.snapshot().resources.filter((row) => row.held).map((row) => row.id).sort();
  assert.deepEqual(held, ['input', 'screen']);
  assert.equal(JSON.stringify(desk.state()).includes(out.token), false, 'the desk never exposes the opaque grant');
  desk.release('the run ended');
  assert.equal(resources.snapshot().resources.some((row) => row.held), false);
});

test('the desk will not take the screen if another consumer owns its resources', () => {
  const resources = createResourceArbiter({ defaultHoldMs: 60_000 });
  const other = resources.claim({ resources: ['input'], owner: { label: 'external input test' }, holdMs: 60_000 });
  const desk = createDesk({ resourceArbiter: resources });
  const refused = desk.take({ dir: A, role: 'coder-1', task: 't5' });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /in use/);
  assert.equal(desk.busy(), false);
  resources.release(other.token);
  assert.equal(desk.take({ dir: A, role: 'coder-1', task: 't5' }).ok, true);
});

test('an allowed timed screen ask queues behind the current holder and starts on its release', async () => {
  const resources = createResourceArbiter({ defaultHoldMs: 60_000 });
  const desk = createDesk({ resourceArbiter: resources });
  const first = desk.ask({ seconds: 20, reason: 'clicking A', dir: A });
  const firstCard = desk.asks()[0];
  await desk.answer(firstCard.requestId, true);
  const firstLease = await first;
  assert.equal(firstLease.ok, true);

  const second = desk.ask({ seconds: 10, reason: 'clicking B', dir: B });
  const secondCard = desk.asks()[0];
  let decided = false;
  const deciding = desk.answer(secondCard.requestId, true).then((out) => { decided = true; return out; });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(decided, false, 'the operator allowed it, but the screen resources are still held');
  assert.equal(resources.snapshot().queue[0].owner.dir, B);
  assert.equal(resources.snapshot().queue.length, 1);
  let secondLease = null;
  second.then((out) => { secondLease = out; });
  desk.release('first tool finished');
  await deciding;
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(secondLease?.ok, true, 'the queued ask runs once the first holder lets go');
  assert.equal(desk.holder().dir, B);
  desk.release('second tool finished');
});

test('withdrawing a screen ask clears its card, and aborting a queued allowed ask leaves the line', async () => {
  const desk = createDesk();
  const firstAbort = new AbortController();
  const withdrawn = desk.ask({ seconds: 10, reason: 'never mind', signal: firstAbort.signal });
  assert.equal(desk.asks().length, 1);
  firstAbort.abort();
  assert.equal((await withdrawn).ok, false);
  assert.equal(desk.asks().length, 0, 'a withdrawn request has no card left');
  assert.equal(desk.busy(), false);

  const resources = createResourceArbiter({ defaultHoldMs: 60_000 });
  const queuedDesk = createDesk({ resourceArbiter: resources });
  queuedDesk.take({ dir: A, role: 'coder-1', task: 't5' });
  const secondAbort = new AbortController();
  const asked = queuedDesk.ask({ seconds: 10, reason: 'click later', dir: B, signal: secondAbort.signal });
  const card = queuedDesk.asks()[0];
  const deciding = queuedDesk.answer(card.requestId, true);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(resources.snapshot().queue.length, 1);
  secondAbort.abort();
  assert.equal((await deciding).ok, false);
  assert.equal((await asked).ok, false);
  assert.equal(resources.snapshot().queue.length, 0, 'the cancelled screen request no longer blocks other work');
  assert.equal(queuedDesk.holder().dir, A, 'the existing holder is untouched');
  queuedDesk.release('test finished');
});

test('a second project cannot take it while the first holds it', () => {
  const desk = createDesk();
  desk.take({ dir: A, role: 'coder-1', task: 't5' });
  const out = desk.take({ dir: B, role: 'coder-2', task: 't6' });
  assert.equal(out.ok, false);
  assert.equal(out.held.dir, A);
  assert.equal(desk.holds(B), false);
});

test('asking again for the same project keeps the lease, and the clock', () => {
  const desk = createDesk();
  desk.take({ dir: A, role: 'coder-1', task: 't5' });
  const at = desk.state().desk.at;
  const again = desk.take({ dir: A, role: 'coder-1', task: 't5' });
  assert.equal(again.already, true);
  assert.equal(desk.state().desk.at, at);
});

test('a run ending releases only its own project', () => {
  const desk = createDesk();
  desk.take({ dir: A });
  assert.equal(desk.release('the run ended', B).released, false, 'B never had it');
  assert.equal(desk.holds(A), true);
  assert.equal(desk.release('the run ended', A).released, true);
  assert.equal(desk.holds(A), false);
});

test('Take Back releases whatever is held and says why', () => {
  const events = [];
  const desk = createDesk({ notify: (ev) => events.push(ev) });
  desk.take({ dir: A, role: 'coder-1', task: 't5' });
  const out = desk.release('the operator took it back');
  assert.equal(out.released, true);
  assert.equal(out.held.dir, A);
  const said = events.filter((e) => e.type === 'desk.released');
  assert.equal(said.length, 1);
  assert.equal(said[0].why, 'the operator took it back');
});

test('nothing held is nothing to release', () => {
  const desk = createDesk();
  assert.equal(desk.release('x').released, false);
  assert.equal(desk.state().desk, null);
});

test('the lease is about the call, not the run: it ends when that call does', () => {
  const messages = [
    { type: 'assistant', parts: [{ type: 'tool', id: 'call_a', name: 'shell', status: 'running' }] },
  ];
  assert.equal(screenCallOver(messages, 'call_a'), false, 'still running');
  messages[0].parts[0].status = 'completed';
  assert.equal(screenCallOver(messages, 'call_a'), true);
  // A call the poll has not seen yet is not over.
  assert.equal(screenCallOver(messages, 'call_b'), false);
  assert.equal(screenCallOver(messages, ''), false);
});

test('the call id travels with the lease', () => {
  const desk = createDesk();
  desk.take({ dir: A, callId: 'call_a' });
  assert.equal(desk.holder().callId, 'call_a');
});
test('the lease ends when the call does, whoever asked for it', async () => {
  // Measured 6 Nov: a launch in a Single-mode chat held the badge for two and a
  // half minutes. The per-call release lived only in the run loop, and that turn
  // had no run — so the lease watches the transcript itself.
  const parts = [{ type: 'tool', id: 'call_a', name: 'shell', status: 'running' }];
  const desk = createDesk({ getMessages: async () => [{ type: 'assistant', parts }] });
  desk.take({ dir: A, sessionId: 'ses_x', callId: 'call_a' });
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(desk.holds(A), true, 'the call is still running');
  parts[0].status = 'completed';
  await new Promise((r) => setTimeout(r, 1400));
  assert.equal(desk.holds(A), false, 'the call finished, so the screen is back');
});
// ── a tool asking for the screen for a few seconds (7 Dec) ──────
// The tools click and type, so the operator has to be warned and the loan has to end.
// The ask is a permission card, the answer is the lease, and the deadline is the
// answer's own seconds — never "for the rest of the run".
test('a tool asks for the screen, and the answer is a timed lease', async () => {
  const events = [];
  const desk = createDesk({ notify: (ev) => events.push(ev), now: () => 1_000_000 });
  const asked = desk.ask({ seconds: 20, reason: 'clicking Install', window: 'Glia (42)' });
  const card = desk.asks()[0];
  assert.equal(card.scope, 'desk', 'the card is the screen card');
  assert.equal(card.screenAsk, true, 'and it says it is a request, not a command');
  assert.match(card.reason, /20 seconds/, 'the card names the time');
  assert.match(card.reason, /clicking Install/, 'and what for');
  const said = events.find((e) => e.type === 'screen.asked');
  assert.ok(said, 'no ask was announced');
  assert.equal(said.ask.seconds, 20);

  const answer = await desk.answer(card.requestId, true);
  assert.equal(answer.ok, true);
  const out = await asked;
  assert.equal(out.ok, true);
  assert.equal(out.until, 1_000_000 + 20_000, 'the deadline is the seconds it asked for');
  assert.equal(desk.holds('<screen>'), true, 'the tool holds the screen');
  assert.equal(desk.lease().remaining, 20_000);
  assert.equal(desk.asks().length, 0, 'the card is gone once answered');
});

test('a second ask for the same project and app reuses the lease without a card or extra time', async () => {
  let now = 1_000_000;
  const desk = createDesk({ now: () => now });
  const firstAsked = desk.ask({ dir: A, seconds: 20, reason: 'first window', window: 'Quick Install', app: 'ModOrganizer' });
  const card = desk.asks()[0];
  assert.equal(card.directory, A, 'the screen card does not carry the asking project');
  await desk.answer(card.requestId, true);
  const first = await firstAsked;
  assert.equal(first.ok, true);
  assert.equal(desk.asks().length, 0);

  now += 5_000;
  const again = await desk.ask({
    dir: A, seconds: 120, reason: 'next dialog', window: 'Quick Install (new)', app: 'ModOrganizer',
  });
  assert.equal(again.ok, true);
  assert.equal(again.already, true, 'another operator card was raised for an active lease');
  assert.equal(desk.asks().length, 0, 'an operator card was left pending');
  assert.equal(again.until, first.until, 'reusing the lease moved its deadline');
  assert.equal(again.seconds, 15, 'the answer does not say how long is actually left');
  assert.equal(again.window, 'Quick Install (new)');
  assert.equal(desk.lease().window, 'Quick Install (new)');
  assert.equal(desk.lease().app, 'ModOrganizer');
  assert.equal(desk.lease().reason, 'next dialog');

  const other = await desk.ask({ dir: A, seconds: 30, reason: 'other app', window: 'Notepad', app: 'notepad' });
  assert.equal(other.ok, false, 'a different app was allowed under the active lease');
  assert.match(other.reason, /already leased to this project/);
  assert.match(other.reason, /ModOrganizer/);
  assert.match(other.reason, /15 s/);
  assert.equal(desk.asks().length, 0, 'a different app raised a card while the project still holds the screen');
  desk.release('test finished');
});

test('Auto-Permissions arms a timed screen ask and grants it after the wait', async () => {
  const events = [];
  const desk = createDesk({ notify: (ev) => events.push(ev), now: () => 1_000_000 });
  const asked = desk.ask({ seconds: 20, reason: 'clicking Install', window: 'Glia', autoWait: 25 });
  const card = desk.asks()[0];
  assert.equal(card.autoPermissionsAt, 1_000_025, 'the card counts down like any other');
  await new Promise((resolve) => setTimeout(resolve, 80));
  const out = await asked;
  assert.equal(out.ok, true, 'the request was allowed on its own');
  assert.equal(desk.holds('<screen>'), true, 'the screen is granted for the requested seconds');
  assert.equal(desk.asks().length, 0, 'the card is gone once the lease starts');
  assert.ok(events.some((e) => e.type === 'desk.taken'), 'the grant is announced like a click');
  desk.release('test finished');
});

test('a zero Auto-Permissions wait answers the screen request before a card is polled', async () => {
  const desk = createDesk();
  const asked = desk.ask({ seconds: 5, reason: 'one click', autoWait: 0 });
  await Promise.resolve();
  assert.equal(desk.asks().length, 0, 'no card is left waiting');
  const out = await asked;
  assert.equal(out.ok, true);
  desk.release('test finished');
});

test('turning Auto-Permissions on or off arms or clears an open screen request', async () => {
  const desk = createDesk({ now: () => 2_000_000 });
  const asked = desk.ask({ seconds: 10, reason: 'clicking OK', dir: A });
  assert.equal(desk.asks()[0].autoPermissionsAt, null, 'nothing counts down with the switch off');
  assert.equal(desk.setAutoForPending({ directory: A, enabled: true, wait: 30 }), true);
  assert.equal(desk.asks()[0].autoPermissionsAt, 2_000_030, 'the open card starts its countdown');
  assert.equal(desk.setAutoForPending({ directory: A, enabled: false }), true);
  assert.equal(desk.asks()[0].autoPermissionsAt, null, 'turning it off removes the countdown');
  assert.equal(desk.setAutoForPending({ directory: B, enabled: true, wait: 30 }), false, 'another project is left alone');
  const id = desk.asks()[0].requestId;
  await desk.answer(id, false);
  assert.equal((await asked).ok, false, 'the request is still the operator’s to refuse');
});

test('an ask is refused while the screen is held, and a no is a no', async () => {
  const desk = createDesk({ now: () => 2_000_000 });
  desk.take({ dir: A, role: 'coder-1', task: 't1' });
  const refused = await desk.ask({ seconds: 10, reason: 'x' });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /already has the screen/);

  const held = createDesk();
  const asked = held.ask({ seconds: 5, reason: 'y' });
  const id = held.asks()[0].requestId;
  assert.equal((await held.answer(id, false)).allowed, false);
  const out = await asked;
  assert.equal(out.ok, false, 'a no is not a lease');
  assert.match(out.reason, /said no/);
  assert.equal(held.busy(), false);
  assert.equal((await held.answer('scr_nope', true)).ok, false, 'an unknown id is not an answer');
});

test('the seconds are clamped, and the door is short', async () => {
  const desk = createDesk();
  const asked = desk.ask({ seconds: 500, reason: 'a long look' });
  const id = desk.asks()[0].requestId;
  desk.answer(id, true);
  const out = await asked;
  assert.equal(out.ok, true);
  assert.ok(out.until - Date.now() <= 121_000, 'a request for 500 seconds was not cut to two minutes');
});
