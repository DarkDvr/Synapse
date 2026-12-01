// The three nodes a window never hides, and the second they get before they go.
//
// A window is a count of history, and some nodes are not history while they run: a timer
// that will wake the chat, a lease on the operator's screen, a download with bytes still
// arriving. When one of those ends — cancelled, expired, finished — it is history like
// everything else, but it holds for a second first and then fades, so the operator sees
// what happened instead of a row blinking out (1 Dec).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPage } from './fake-page.mjs';

installPage();
const { state } = await import('../web/state.js');
const { renderMessage, renderTranscript, transcriptWiring } = await import('../web/transcript.js');
const { chatScrollWiring } = await import('../web/chat-scroll.js');
const { settleWindow, LEAVE_HOLD_MS, LEAVE_FADE_MS } = await import('../web/node-window.js');

// The renderer asks its five things of the app at boot. A fade schedules one draw of its
// own, and that draw must land on a wired page rather than throwing after a test ends.
chatScrollWiring({ renderTranscript, traceOf: () => null, currentRun: () => null, askHost: () => null });
transcriptWiring({ renderRoleActivity() {}, mountAskPost() {}, renderPermissions: () => '', compactPostOf: () => null });

const keys = (n) => Array.from({ length: n }, (_, i) => `k${i}`);

test('a node outside the window is behind the chip, unless it is still happening', () => {
  const all = keys(25);
  const plain = settleWindow({ keys: all, budget: 20, pinned: new Set(), leaving: new Map(), pinnedBefore: new Set(), now: 0 });
  assert.equal(plain.visible.size, 20, 'the window is not twenty');
  assert.ok(!plain.visible.has('k2'), 'an old idle node is still drawn');

  const live = settleWindow({ keys: all, budget: 20, pinned: new Set(['k2']), leaving: new Map(), pinnedBefore: new Set(['k2']), now: 0 });
  assert.equal(live.visible.size, 21, 'a pinned node did not join the window');
  assert.ok(live.visible.has('k2'), 'a running node was hidden');
});

test('a node that stops being live holds for a second, fades, then goes', () => {
  const all = keys(25);
  const pinned = new Set(['k2']);
  // The moment it stops: the frame after, the node is still drawn, nothing leaving yet.
  const at0 = settleWindow({ keys: all, budget: 20, pinned: new Set(), leaving: new Map(), pinnedBefore: pinned, now: 0 });
  assert.ok(at0.visible.has('k2'), 'the node vanished the instant it stopped');
  assert.ok(at0.leaving.has('k2'), 'the node is not being held');

  const during = settleWindow({ keys: all, budget: 20, pinned: new Set(), leaving: at0.leaving, pinnedBefore: new Set(), now: LEAVE_HOLD_MS - 1 });
  assert.ok(during.visible.has('k2'), 'the node left before its second was up');
  assert.equal(during.leaving.size, 1);

  const fading = settleWindow({ keys: all, budget: 20, pinned: new Set(), leaving: during.leaving, pinnedBefore: new Set(), now: LEAVE_HOLD_MS + 1 });
  assert.ok(fading.visible.has('k2'), 'the fade needs the node drawn');
  assert.ok(fading.leaving.has('k2'));

  const gone = settleWindow({ keys: all, budget: 20, pinned: new Set(), leaving: fading.leaving, pinnedBefore: new Set(), now: LEAVE_HOLD_MS + LEAVE_FADE_MS + 1 });
  assert.ok(!gone.visible.has('k2'), 'the faded node is still drawn');
  assert.equal(gone.leaving.size, 0, 'the node is still in the leaving list');
});

test('a node that is live again is drawn, not left over', () => {
  const all = keys(25);
  const held = new Map([['k2', 0]]);
  const back = settleWindow({ keys: all, budget: 20, pinned: new Set(['k2']), leaving: held, pinnedBefore: new Set(['k2']), now: 200 });
  assert.ok(back.visible.has('k2'));
  assert.equal(back.leaving.size, 0, 'a live node is still marked as leaving');
});

// ── the chat itself: the pins come from the page's own state ──────

const MINUTE = 60_000;

function timerCall(id = 'call-t') {
  return { id, type: 'tool', name: 'synapse-timer_timer', status: 'completed', input: { minutes: 10 }, _at: 1 };
}

/** A post of 25 nodes whose second node is the given tool call. */
function postWith(call, id = 'm1') {
  const parts = [];
  for (let i = 0; i < 25; i += 1) {
    parts.push(i === 1 ? call : { type: 'reasoning', text: `Thinking block ${i + 1}.` });
  }
  return { id, type: 'assistant', completed: true, created: 1, parts: parts.map((p, i) => ({ ...p, _k: `${id}:${i}` })) };
}

const reset = () => {
  installPage();
  state.nodeShown = new Map();
  state.nodePinned = new Map();
  state.nodeLeaving = new Map();
  state.open = new Set();
  state.sessionId = 'ses_1';
  state.timers = [];
  state.timerRecent = [];
  state.leases = new Map();
};

const armed = () => [{ sessionId: 'ses_1', dir: 'F:/p', callId: 'call-t', comment: 'check it', due: Date.now() + 5 * MINUTE }];

test('a timer that is still armed stays out of the chip; a cancelled one goes behind it', () => {
  reset();
  state.timers = armed();
  const live = renderMessage(postWith(timerCall()));
  assert.match(live, /call-t", "?|data-tool-card="m1:1"/, 'the armed timer is not drawn');
  assert.equal((live.match(/class="reasoning"/g) || []).length, 20, 'the window is not twenty plus the pinned node');

  reset();
  state.timers = [];
  state.timerRecent = [{ callId: 'call-t', state: 'cancelled', at: Date.now() }];
  const cancelled = renderMessage(postWith(timerCall()));
  assert.doesNotMatch(cancelled, /data-tool-card="m1:1"/, 'a cancelled timer is still pinned');
  assert.equal((cancelled.match(/class="reasoning"/g) || []).length, 20);
});

test('the cancelled timer holds for a second and then fades', () => {
  const real = Date.now;
  let clock = real.call(Date);
  Date.now = () => clock;
  try {
    reset();
    state.timers = armed();
    const live = renderMessage(postWith(timerCall()));
    assert.match(live, /data-tool-card="m1:1"/, 'the armed timer is not drawn');

    // It is cancelled: the next draw still shows it, and it is held, not faded.
    state.timers = [];
    state.timerRecent = [{ callId: 'call-t', state: 'cancelled', at: clock }];
    const held = renderMessage(postWith(timerCall()));
    assert.match(held, /data-tool-card="m1:1"/, 'the row vanished the instant it was cancelled');
    assert.doesNotMatch(held, /is-leaving/, 'the row started fading before its second was up');

    clock += LEAVE_HOLD_MS + 1;
    const fading = renderMessage(postWith(timerCall()));
    assert.match(fading, /class="is-leaving/, 'the row did not fade after its second');

    clock += LEAVE_FADE_MS + 1;
    const gone = renderMessage(postWith(timerCall()));
    assert.doesNotMatch(gone, /data-tool-card="m1:1"/, 'the faded row is still drawn');
  } finally {
    Date.now = real;
  }
});

test('a download is pinned while it runs and not after', () => {
  reset();
  const downloading = { id: 'call-d', type: 'tool', name: 'synapse-browser_download', status: 'running', input: { url: 'https://example.test/a.zip' }, _at: 1 };
  assert.match(renderMessage(postWith(downloading)), /data-tool-card="m1:1"/, 'a running download is hidden');

  reset();
  const done = { ...downloading, status: 'completed' };
  assert.doesNotMatch(renderMessage(postWith(done)), /data-tool-card="m1:1"/, 'a finished download is pinned');
});

test('a lease is pinned only while it is the live one', () => {
  reset();
  const call = { id: 'call-l', type: 'tool', name: 'synapse-lease_lease', status: 'completed', input: { minutes: 30 }, _at: Date.now() };
  call.created = Date.now();
  state.messages = [postWith(call)];
  // The chat's lease, derived from that very call: live for thirty minutes.
  state.leases = new Map();
  const html = renderMessage(postWith(call));
  assert.match(html, /data-tool-card="m1:1"/, 'the live lease is hidden behind the chip');
});
