// What a page says when its stream drops.
//
// Measured 6 Dec: restarting the server put "Disconnected — nothing on it is live any
// more" over a page that came back by itself seconds later. A dropped stream is not a
// dead server; only a server that stays away should be called gone.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { installPage } from './fake-page.mjs';

const page = installPage();
// The real document ships the restart curtain hidden; the fake element starts shown.
page.el('restartCurtain').hidden = true;

const { showReconnecting, showDisconnected, clearDisconnected } = await import(
  '../web/remote-access.js'
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Every test starts from a page with no card and no Settings curtain. */
function reset() {
  clearDisconnected();
  page.el('restartCurtain').hidden = true;
}

const overlay = () => page.el('disconnect');
const title = () => page.el('disconnectTitleText').textContent;
const body = () => page.el('disconnectBody').textContent;

test('a dropped stream says it is restarting, not that the page is dead', async () => {
  reset();
  showReconnecting(0, 10_000);
  await sleep(10);

  assert.equal(overlay().hidden, false, 'the page is covered');
  assert.equal(overlay().dataset.face, 'waiting', 'the restart face');
  assert.equal(title(), 'Restarting Synapse');
  assert.match(body(), /reconnects by itself/, 'and it says the page comes back');
  assert.equal(overlay().getAttribute('role'), 'status', 'a restart is not an alarm');
  assert.equal(document.body.classList.contains('is-disconnected'), true);
  clearDisconnected();
});

test('a server that never comes back earns the last word and its Close', async () => {
  reset();
  showReconnecting(0, 20);
  await sleep(10);
  assert.equal(title(), 'Restarting Synapse');
  await sleep(80);

  assert.equal(overlay().dataset.face, 'final');
  assert.equal(title(), 'Disconnected');
  assert.match(body(), /tray icon/, 'it names the way back');
  assert.match(body(), /Nothing on it is live/, 'and is still honest about the page');
  assert.equal(overlay().getAttribute('role'), 'alertdialog');
  clearDisconnected();
});

test('a reconnect clears the card and cancels the last word', async () => {
  reset();
  showReconnecting(0, 20);
  await sleep(10);
  clearDisconnected();
  await sleep(60);

  assert.equal(overlay().hidden, true, 'the card stayed away');
  assert.equal(document.body.classList.contains('is-disconnected'), false);
});

test('a Settings restart owns the screen: no second card on top of its curtain', async () => {
  reset();
  page.el('restartCurtain').hidden = false; // Settings > Restart Now
  showReconnecting(0, 10);
  await sleep(30);

  assert.equal(overlay().hidden, true, 'the curtain says what is happening');
  reset();
});

test('a cut we made ourselves is the last word at once, and stays it', async () => {
  reset();
  showDisconnected(); // Remote Access switched off under a remote page
  assert.equal(overlay().hidden, false);
  assert.equal(overlay().dataset.face, 'final');
  assert.equal(title(), 'Disconnected');

  // A retry that reports the same drop must not soften the verdict.
  showReconnecting(0, 10);
  await sleep(30);
  assert.equal(overlay().dataset.face, 'final');
  clearDisconnected();
});

test('a cut that lands on the waiting face replaces it instead of leaving a spinner', async () => {
  reset();
  showReconnecting(0, 10_000);
  await sleep(10);
  assert.equal(overlay().dataset.face, 'waiting');

  // The switch's event can arrive after the stream dropped. The waiting face must
  // not survive it: its clock was just cancelled, so nothing would ever end it.
  showDisconnected();
  assert.equal(overlay().dataset.face, 'final');
  assert.equal(title(), 'Disconnected');
  clearDisconnected();
});
