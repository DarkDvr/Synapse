// The transcript curtain: one shared wait, never restarted by rapid clicks, and one
// controlled paint under it. These tests use the page's fake DOM and real short timers.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { installPage } from './fake-page.mjs';

const page = installPage();
const { state } = await import('../web/state.js');
const curtain = await import('../web/chat-switch.js');

const read = (rel) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  curtain.finishChatSwitch();
  state.switching = false;
  page.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
});

test('the curtain and its clock survive a second click while loading', async () => {
  const dock = page.el('chatDock');
  const transcript = page.el('transcript');
  const tools = page.el('chatTools');
  curtain.beginChatSwitch();
  assert.equal(state.switching, true);
  assert.ok(dock.classList.contains('is-switching'));
  assert.equal(dock.getAttribute('aria-busy'), 'true');
  assert.equal(transcript.inert, true);
  assert.equal(tools.inert, true);
  assert.equal(dock.classList.contains('is-waiting'), false);

  await sleep(60);
  curtain.beginChatSwitch();
  await sleep(100);
  assert.equal(dock.classList.contains('is-waiting'), true, 'the second click restarted the loader delay');

  curtain.chatSwitchReady();
  const started = Date.now();
  await curtain.waitForChatSwitch();
  assert.ok(Date.now() - started >= 80, 'a loader that appeared vanished without its minimum stay');

  curtain.finishChatSwitch();
  assert.equal(state.switching, false);
  assert.equal(dock.classList.contains('is-switching'), false);
  assert.equal(dock.classList.contains('is-waiting'), false);
  assert.equal(transcript.inert, false);
  assert.equal(tools.inert, false);
});

test('a quick load lifts the curtain without ever showing the loader', async () => {
  const dock = page.el('chatDock');
  curtain.beginChatSwitch();
  await sleep(25);
  curtain.chatSwitchReady();
  const started = Date.now();
  await curtain.waitForChatSwitch();
  assert.ok(Date.now() - started >= 70, 'the new chat painted before the old one had faded');
  assert.equal(dock.classList.contains('is-waiting'), false);
  curtain.finishChatSwitch();
});

test('a later target still gets the loader after the earlier target was ready', async () => {
  const dock = page.el('chatDock');
  curtain.beginChatSwitch();
  await sleep(70);
  // The first target answered before the loader delay. A second click now needs its
  // own wait, but the shared cover clock must not start over from zero.
  curtain.chatSwitchReady();
  await sleep(20);
  curtain.beginChatSwitch();
  assert.equal(dock.classList.contains('is-waiting'), false);
  await sleep(90);
  assert.equal(dock.classList.contains('is-waiting'), true, 'the second target was left without the loading status');
  curtain.finishChatSwitch();
});

test('the OS reduced-motion setting does not skip the switch curtain or its loader', async () => {
  page.window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  const dock = page.el('chatDock');
  curtain.beginChatSwitch();
  assert.equal(dock.classList.contains('is-waiting'), false, 'the loader appeared before its delay');
  await sleep(170);
  assert.equal(dock.classList.contains('is-waiting'), true);
  curtain.chatSwitchReady();
  const started = Date.now();
  await curtain.waitForChatSwitch();
  assert.ok(Date.now() - started >= 80, 'the loader vanished before its minimum stay');
  curtain.finishChatSwitch();
});

test('the loader reports received bytes, then the messages being prepared and laid out', () => {
  const detail = page.el('chatLoaderDetail');
  const meter = page.el('chatLoaderMeter');
  const fill = page.el('chatLoaderMeterFill');
  curtain.beginChatSwitch();
  assert.equal(detail.textContent, 'Fetching the latest messages…');
  assert.equal(meter.classList.contains('is-measured'), false);
  assert.equal(meter.getAttribute('aria-valuenow'), null);

  curtain.noteChatTransfer(0, 4000);
  assert.equal(detail.textContent, 'Receiving the latest messages · 0%');
  curtain.noteChatTransfer(1234, 4000);
  assert.equal(detail.textContent, 'Receiving the latest messages · 31%');
  assert.equal(meter.classList.contains('is-measured'), true);
  assert.equal(meter.getAttribute('aria-valuenow'), '31');
  assert.equal(fill.style.transform, 'scaleX(0.308)');

  curtain.noteChatLoadStage('preparing', { count: 1 });
  assert.equal(detail.textContent, 'Preparing 1 message…');
  assert.equal(meter.getAttribute('aria-valuenow'), '100');
  curtain.noteChatLoadStage('drawing', { count: 80 });
  assert.equal(detail.textContent, 'Laying out 80 messages…');
  assert.equal(fill.style.transform, 'scaleX(1.000)');

  // A new target under the same shared curtain starts with the first sentence again.
  curtain.beginChatSwitch();
  assert.equal(detail.textContent, 'Fetching the latest messages…');
  assert.equal(meter.classList.contains('is-measured'), false);
  curtain.finishChatSwitch();
});

test('a reload asked for during the curtain is remembered once for the winning switch', () => {
  curtain.clearChatReload();
  curtain.deferChatReload();
  assert.equal(curtain.takeChatReload(), false, 'a reload is deferred only while a switch owns the chat');
  curtain.beginChatSwitch();
  curtain.deferChatReload();
  curtain.deferChatReload();
  assert.equal(curtain.takeChatReload(), true, 'the reload was dropped behind the curtain');
  assert.equal(curtain.takeChatReload(), false, 'one deferred reload ran more than once');
  curtain.finishChatSwitch();
});

test('the winning session open paints once below the curtain and only its own ticket may lift it', () => {
  const app = read('web/app.js');
  assert.match(app, /const asked = \+\+sessionAsked;[\s\S]{0,160}const mine = \(\) => asked === sessionAsked && state\.sessionId === id;/, 'openSession has no per-click ticket');
  assert.match(app, /await loadMessages\(animate\);[\s\S]*?if \(!mine\(\)\) return;[\s\S]*?chatSwitchReady\(\);[\s\S]*?await waitForChatSwitch\(\);[\s\S]*?if \(!mine\(\)\) return;[\s\S]*?renderTranscript\(true\);/, 'the new chat is not painted under the winning ticket');
  assert.match(app, /if \(animate && mine\(\)\) \{[\s\S]{0,300}?finishChatSwitch\(\);[\s\S]{0,300}?renderComposer\(\);/, 'a stale open can lift the curtain');
  assert.match(app, /if \(takeChatReload\(\)\) loadMessages\(\)\.catch\(\(\) => \{\}\);/, 'the winning switch never runs the reload that arrived behind its curtain');
  assert.match(app, /async function loadMessages\(forSwitch = false\)/, 'background message loads are not told apart from the switch load');
  assert.match(app, /if \(state\.switching && !switchingLoad\) \{\s*deferChatReload\(\);\s*return;\s*\}/, 'a poll can race the winning switch load or be dropped');
  assert.match(app, /state\.busy = false;\s*state\.busyInfo = null;/, 'the old chat busy flag can revive a stopped chat pane');
  const transcript = read('web/transcript.js');
  assert.match(transcript, /if \(state\.switching && !forced\) return;/, 'polls can replace the transcript mid-fade');
  assert.match(transcript, /arrive\(el, seenRows, firstDraw && !settleArrivals\);/, 'a switch adds row arrivals on top of the fade');
});
