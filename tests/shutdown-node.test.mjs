// The shutdown countdown, as a node in the chat.
//
// It is the timer's card with one thing missing: a wake can carry a sentence from the
// operator, a machine turning itself off has nothing to say. So the node has one control —
// Cancel — and it exists because the record of "the PC was about to go off" outlives the
// dialog that shouts about it (1 Dec).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPage } from './fake-page.mjs';

installPage();
const { state } = await import('../web/state.js');
const { renderTranscript, transcriptWiring, showPowerNode, hidePowerNode } = await import('../web/transcript.js');
const { chatScrollWiring } = await import('../web/chat-scroll.js');

chatScrollWiring({ renderTranscript, traceOf: () => null, currentRun: () => null, askHost: () => null });
transcriptWiring({ renderRoleActivity() {}, mountAskPost() {}, renderPermissions: () => '', compactPostOf: () => null });

const reset = () => {
  const page = installPage();
  state.messages = [{ id: 'm1', type: 'user', text: 'go', created: 1 }];
  state.sessionId = 'ses_1';
  state.shutdownNode = null;
  state.nodeShown = new Map();
  state.open = new Set();
  state.timers = [];
  state.timerRecent = [];
  state.traces = new Map();
  state.alarms = [];
  state.errors = [];
  state.leases = new Map();
  state.permissions = [];
  state.forms = [];
  state.renderSig = '';
  return page.el('transcript');
};

test('a shutdown countdown is a node with a Cancel and nothing else', () => {
  const page = reset();
  renderTranscript();
  assert.doesNotMatch(page.innerHTML, /Auto-Shutdown/, 'a node appeared with no countdown');

  showPowerNode(20, true);
  const html = page.innerHTML;
  assert.match(html, /<span class="tool-name">Auto-Shutdown<\/span>/);
  assert.match(html, /data-power-at="\d+"/, 'the node has no countdown');
  assert.match(html, /data-power-cancel/, 'the node cannot be cancelled');
  assert.match(html, /class="timer-chip is-cancel"/, 'the Cancel is not the red chip');
  assert.match(html, />Cancel</);
  assert.doesNotMatch(html, /Add Note/, 'a shutdown node offers a note, which has nowhere to go');
  assert.doesNotMatch(html, /data-tool-toggle="power"/, 'a shutdown node is a fold');
  assert.match(html, /the harness is idle and Auto-Shutdown is on/, 'the node does not say why');
  assert.match(html, /data-line="msg:power"/, 'the node is not a line that arrives');
});

test('a countdown the operator armed is a Shutdown, not an Auto-Shutdown', () => {
  const page = reset();
  showPowerNode(20, false);
  assert.match(page.innerHTML, /<span class="tool-name">Shutdown<\/span>/);
  assert.match(page.innerHTML, /the timer you set has run out/);
});

test('a tick moves the number, not the deadline', () => {
  const page = reset();
  showPowerNode(20, true);
  const first = page.innerHTML;
  showPowerNode(19, true);
  // The same node: the ticker rewrites the seconds from one deadline, so twenty ticks do
  // not rebuild the transcript twenty times.
  assert.equal(page.innerHTML, first, 'a tick redrew the node');
});

test('the node goes when the countdown is cancelled', () => {
  const page = reset();
  showPowerNode(20, true);
  assert.match(page.innerHTML, /Auto-Shutdown/);
  hidePowerNode();
  assert.doesNotMatch(page.innerHTML, /Auto-Shutdown/, 'the cancelled countdown is still drawn');
});

test('the node is never drawn under the thinking pane', () => {
  const page = reset();
  // A live turn with its pane open: the shutdown node belongs above it, inside the post.
  state.messages = [
    { id: 'm1', type: 'user', text: 'go', created: 1 },
    {
      id: 'm2',
      type: 'assistant',
      completed: false,
      live: true,
      created: 2,
      parts: [{ type: 'reasoning', text: 'Working on it.', _k: 'm2:0' }],
    },
  ];
  state.sessionTrace = { key: 'ses_1', stream: { text: 'thinking hard', kind: 'think', ended: false } };
  renderTranscript();
  showPowerNode(20, true);
  const html = page.innerHTML;
  const pane = html.indexOf('class="trace-flow');
  const node = html.indexOf('data-tool-card="power"');
  assert.ok(pane > 0, 'the pane is not open in this fixture');
  assert.ok(node > 0, 'the shutdown node is not drawn');
  assert.ok(node < pane, 'the shutdown node spawned under the thinking pane');
});

test('a countdown whose deadline is long past is not drawn', () => {
  const page = reset();
  showPowerNode(20, true);
  state.shutdownNode = { at: Date.now() - 5000, automated: true };
  state.renderSig = '';
  renderTranscript();
  assert.doesNotMatch(page.innerHTML, /Auto-Shutdown/, 'a dead countdown is still on screen');
});
