// DISCONNECTED: what the page does when it cannot reach Synapse.
//
// Measured 6 Dec: a Wi-Fi blip covered the whole page with a card, mid-sentence, and
// called a restart a disconnection. The card is gone. The state lives in the STATUS
// block — the version line turns into a red DISCONNECTED — and the controls that
// would make a request wait until the server answers again.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { installPage } from './fake-page.mjs';

const page = installPage();
const { state } = await import('../web/state.js');
const { composerWiring } = await import('../web/composer.js');
const { noteConnected, noteDisconnected, OFFLINE_GRACE_MS } = await import(
  '../web/connection.js'
);

composerWiring({
  loadMessages() {},
  refreshPending() {},
  renderCompactChip() {},
  renderTree() {},
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One role card, so the inert rule has something to act on.
const card = page.el('roleCardArchitect');
document.querySelectorAll = (sel) =>
  String(sel).includes('.role-card') ? [card] : [];

const version = () => page.el('statusVersion');
const box = () => page.el('promptInput');
const isOffline = () => document.body.classList.contains('is-offline');

function reset() {
  state.link = 'connecting'; // so noteConnected() really paints
  state.status = { version: '1.100.7' };
  state.sessionId = 'ses-1';
  state.busy = false;
  state.canStop = false;
  state.compacting = false;
  state.busyInfo = null;
  state.messages = [];
  state.attachments = [];
  document.activeElement = null;
  noteConnected(); // clears any timer and paints the live page
}

test('the version line turns into DISCONNECTED, and the page says nothing more', async () => {
  reset();
  noteDisconnected(0);
  await sleep(10);

  assert.equal(state.link, 'offline');
  assert.equal(isOffline(), true);
  assert.equal(version().textContent, 'DISCONNECTED', 'all caps, in the status block');
  assert.equal(version().classList.contains('is-offline'), true, 'and it is the red, breathing one');
});

test('the controls that would call the server are closed, and the box is not', async () => {
  reset();
  noteDisconnected(0);
  await sleep(10);

  assert.equal(page.el('sendBtn').disabled, true, 'Send');
  assert.equal(page.el('stopBtn').disabled, true, 'Stop');
  assert.equal(page.el('attachBtn').disabled, true, 'Attach');
  assert.equal(page.el('modeToggle').disabled, true, 'Single/Multi');
  assert.equal(page.el('runBtn').disabled, true, 'the cog');
  assert.equal(page.el('settingsBtn').disabled, true, 'Settings');
  assert.equal(card.getAttribute('inert'), '', 'the role cards');

  // The message box is the exception: a minute without a server is a minute the
  // operator may want to write in, or copy out of (6 Dec).
  assert.equal(box().disabled, false, 'the box stays open');
  assert.equal(box().placeholder, 'CTRL+Enter to send', 'and says nothing about the link');
});

test('the words typed offline are still there when the link returns', async () => {
  reset();
  box().value = 'my post, half written';
  noteDisconnected(0);
  await sleep(10);
  assert.equal(box().value, 'my post, half written', 'the drop does not eat the draft');

  noteConnected();
  assert.equal(box().value, 'my post, half written');
  assert.equal(box().disabled, false);
});

test('a file cannot be added to a message that cannot be sent', async () => {
  reset();
  const { composerAcceptsFiles } = await import('../web/composer.js');
  assert.equal(composerAcceptsFiles(), true);
  noteDisconnected(0);
  await sleep(10);
  assert.equal(composerAcceptsFiles(), false, 'the paperclip and the drop target are closed');
});

test('the page does not blink into DISCONNECTED for a blip', async () => {
  reset();
  noteDisconnected(OFFLINE_GRACE_MS); // the real wait
  await sleep(30);
  assert.equal(state.link, 'connecting', 'still waiting out the reconnect');
  assert.equal(isOffline(), false, 'nothing on screen changed');
  assert.equal(version().textContent, 'v1.100.7', 'the version is still the version');
  noteConnected();
  assert.equal(version().textContent, 'v1.100.7');
  assert.equal(isOffline(), false);
});

test('a reconnect puts everything back', async () => {
  reset();
  noteDisconnected(0);
  await sleep(10);
  noteConnected();

  assert.equal(state.link, 'live');
  assert.equal(isOffline(), false);
  assert.equal(version().textContent, 'v1.100.7', 'the version comes back');
  assert.equal(version().classList.contains('is-offline'), false);
  assert.equal(page.el('sendBtn').disabled, false);
  assert.equal(box().disabled, false);
  assert.equal(page.el('attachBtn').disabled, false);
  assert.equal(page.el('modeToggle').disabled, false);
  assert.equal(page.el('settingsBtn').disabled, false);
  assert.equal(card.hasAttribute('inert'), false);
});

test('a status refresh during the outage cannot put the version back', async () => {
  reset();
  noteDisconnected(0);
  await sleep(10);
  // refreshStatus() fails offline and still renders; the block must keep the word.
  state.status = { engine: { ready: false, kind: 'engine' }, bootError: 'fetch failed' };
  const { renderStatus } = await import('../web/status-line.js');
  renderStatus();
  assert.equal(version().textContent, 'DISCONNECTED');
  assert.equal(version().classList.contains('is-offline'), true);
});

test('a repeated drop does not restart the clock or double the shutdown', async () => {
  reset();
  noteDisconnected(50);
  noteDisconnected(50); // EventSource retries fire onerror again
  await sleep(70);
  assert.equal(state.link, 'offline');
});
