// Watching for a sign-in, and taking the window away when it lands.
//
// Nothing waits for the operator to close anything: the page is polled, and the moment it
// stops asking to be signed into, the window goes (11 Nov). These tests use a fake browser
// with a scripted sequence of page states, so the timing rule is proved without a browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signedInNow, watchForSignIn } from '../src/browser/session-watch.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait for a state instead of for a number of milliseconds.
 *
 * `await wait(120)` assumed the machine got through six 5ms polls inside 120ms, which a
 * suite running beside a browser does not always do: the test then read zero sign-ins and
 * failed with no bug behind it (10 Dec, twice in one afternoon). The deadline is the
 * point; how long it took to get there is not what the test is about.
 */
async function until(check, timeoutMs = 2000) {
  const started = Date.now();
  while (!check() && Date.now() - started < timeoutMs) await wait(5);
  return check();
}

/** A browser whose page state follows a script, and which records what it was asked. */
function fakeBrowser(states) {
  let i = 0;
  const calls = { stopped: 0, hidden: 0 };
  return {
    calls,
    async pageState() {
      const next = states[Math.min(i, states.length - 1)];
      i += 1;
      if (next === 'gone') throw new Error('the window is gone');
      return next;
    },
    async stop() { calls.stopped += 1; },
    async hideWindow() { calls.hidden += 1; return true; },
  };
}

const LOGIN = { url: 'https://example.test/login', passwords: 1, ready: 'complete' };
const SIGNED = { url: 'https://example.test/home', passwords: 0, ready: 'complete' };

test('a page is signed in when it asks for no password and is not on a sign-in route', () => {
  assert.equal(signedInNow(SIGNED), true);
  assert.equal(signedInNow(LOGIN), false);
  assert.equal(signedInNow({ url: 'https://example.test/account', passwords: 0, ready: 'loading' }), false, 'a page still loading is not proof');
  assert.equal(signedInNow(null), false);
});

test('a guest page with a visible Log in link is not signed in', () => {
  // Nexus's homepage: no password box, not a login route, still a guest (22 Nov).
  assert.equal(signedInNow({ url: 'https://www.nexusmods.com/', passwords: 0, ready: 'complete', signInLink: true }), false);
});

test('a bot check is not a session', () => {
  assert.equal(signedInNow({ url: 'https://www.nexusmods.com/', passwords: 0, ready: 'complete', wall: true }), false);
});

test('the window is closed once the sign-in lands, and the caller is told once', async () => {
  const browser = fakeBrowser([LOGIN, LOGIN, SIGNED, SIGNED, SIGNED]);
  let signedIn = 0;
  let gone = 0;
  watchForSignIn(browser, {
    intervalMs: 5,
    timeoutMs: 2000,
    onSignedIn: () => { signedIn += 1; },
    onGone: () => { gone += 1; },
  });
  await until(() => signedIn >= 1);
  await wait(40);
  assert.equal(signedIn, 1, 'exactly one sign-in');
  assert.equal(gone, 0, 'a sign-in is not a disappearance');
  assert.equal(browser.calls.hidden, 1, 'the window is taken away without closing the browser');
  assert.equal(browser.calls.stopped, 0, 'the page must survive: closing it left the model reading about:blank');
});

test('a two-step sign-in is not cut short between its steps', async () => {
  // Password box disappears, then comes back for the second step.
  const twoStep = { url: 'https://example.test/step2', passwords: 0, ready: 'complete' };
  const browser = fakeBrowser([LOGIN, twoStep, LOGIN, twoStep, SIGNED, SIGNED]);
  let signedIn = 0;
  watchForSignIn(browser, { intervalMs: 5, timeoutMs: 2000, onSignedIn: () => { signedIn += 1; } });
  await until(() => signedIn >= 1);
  await wait(40);
  assert.equal(signedIn, 1);
});

test('a window that goes away is an ending, not a sign-in', async () => {
  const browser = fakeBrowser([LOGIN, 'gone']);
  let signedIn = 0;
  let why = null;
  watchForSignIn(browser, { intervalMs: 5, timeoutMs: 500, onSignedIn: () => { signedIn += 1; }, onGone: (reason) => { why = reason; } });
  await until(() => why !== null);
  assert.equal(signedIn, 0);
  assert.equal(why, 'closed');
  assert.equal(browser.calls.hidden, 0, 'nothing to hide');
});

test('closing after the login page has gone still records the session', async () => {
  // The operator can close faster than the second confirming poll. The last loaded page
  // was already signed in, so the close is the confirmation, not a failure (24 Nov).
  const browser = fakeBrowser([LOGIN, SIGNED, 'gone']);
  let signedUrl = '';
  let why = null;
  watchForSignIn(browser, {
    intervalMs: 5,
    timeoutMs: 500,
    autoHide: false,
    onSignedIn: (url) => { signedUrl = url; },
    onGone: (reason) => { why = reason; },
  });
  await until(() => signedUrl !== '');
  assert.equal(signedUrl, 'https://example.test/home');
  assert.equal(why, null, 'a quick close was reported as a failure');
});

test('a hand-off leaves the window for the operator and still notices the close', async () => {
  // A bot check has no password box: an auto-hide would take the window away mid-challenge.
  // The operator closes it, and that close is the ending the model waits for.
  const browser = fakeBrowser([LOGIN, SIGNED, SIGNED, SIGNED, 'gone']);
  let signedUrl = '';
  let why = null;
  watchForSignIn(browser, {
    intervalMs: 5,
    timeoutMs: 1000,
    autoHide: false,
    onSignedIn: (url) => { signedUrl = url; },
    onGone: (reason) => { why = reason; },
  });
  await until(() => why !== null);
  assert.equal(signedUrl, 'https://example.test/home', 'the page that looks signed in is recorded');
  assert.equal(browser.calls.hidden, 0, 'the watcher must not hide the operator’s window');
  assert.equal(why, 'closed', 'closing the window ends the wait');
});

test('a wait that runs out ends quietly', async () => {
  const browser = fakeBrowser([LOGIN]);
  let why = null;
  watchForSignIn(browser, { intervalMs: 5, timeoutMs: 40, onGone: (reason) => { why = reason; } });
  await until(() => why !== null, 1000);
  assert.equal(why, 'timeout');
});

test('Settings reports the confirmed session, not a late waiting toast', () => {
  const page = read('web/settings-window.js');
  assert.doesNotMatch(page, /SynaBrowse Is Waiting/, 'the stale toast is gone');
  assert.match(page, /closes itself when the session is confirmed/);
  assert.match(page, /Signed in to .*the session is kept/);
  assert.match(page, /Nothing was recorded/, 'a close without a session is reported');
});

test('the Settings sign-in closes itself and polls promptly', () => {
  const api = read('src/api.js');
  assert.match(api, /watchIntervalMs: 1000/, 'two polls should not take four seconds');
  assert.match(api, /settle\('signed-in'\)/, 'the request ends when the session is confirmed');
});
