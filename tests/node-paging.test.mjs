// A post shows its newest twenty nodes and keeps the rest behind one chip.
//
// "Node" is the operator's word for a reasoning block or a tool call: the work a turn
// did, in the order it did it. Twenty is one screenful; the chip is their decision about
// the rest, and each press of it adds another twenty (1 Dec). Before this, the page kept
// ten reasoning folds and rolled everything older into a second fold called "N earlier
// reasoning" — the page's own arithmetic about what was worth reading.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPage } from './fake-page.mjs';

installPage();
const { state } = await import('../web/state.js');
const { renderMessage, renderTranscript, transcriptWiring, showMoreNodes, NODE_PAGE } = await import(
  '../web/transcript.js'
);
const { chatScrollWiring } = await import('../web/chat-scroll.js');

chatScrollWiring({ renderTranscript, traceOf: () => null, currentRun: () => null, askHost: () => null });
transcriptWiring({ renderRoleActivity() {}, mountAskPost() {}, renderPermissions: () => '', compactPostOf: () => null });

/** A post of `count` nodes, alternating reasoning and tool calls, in the order given. */
function post(count, { id = 'm1', text = [] } = {}) {
  const parts = [];
  for (let i = 0; i < count; i += 1) {
    parts.push(
      i % 2 === 0
        ? { type: 'reasoning', text: `Thinking block ${i + 1}.` }
        : { type: 'tool', name: 'read', id: `call-${i}`, status: 'completed', input: { path: `F:/p/file-${i}.txt` } },
    );
  }
  for (const at of text) parts.splice(at, 0, { type: 'text', text: `Narration at ${at}.` });
  return {
    id,
    type: 'assistant',
    completed: true,
    created: 1,
    parts: parts.map((p, i) => ({ ...p, _k: `${id}:${i}`, _at: 1 })),
  };
}

const reset = (messages = []) => {
  const page = installPage();
  state.nodeShown = new Map();
  state.open = new Set();
  state.messages = messages;
  state.sessionId = 'ses_1';
  state.timers = [];
  state.timerRecent = [];
  state.traces = new Map();
  state.alarms = [];
  state.errors = [];
  state.leases = new Map();
  state.permissions = [];
  state.forms = [];
  state.renderSig = '';
  renderTranscript();
  return page.el('transcript');
};

/** How many nodes the post actually draws: folds of their own, plus tool cards. */
const drawn = (html) => (html.match(/class="reasoning"/g) || []).length + (html.match(/data-tool-card="/g) || []).length;

test('twenty nodes are shown and the rest go behind one chip', () => {
  const html = renderMessage(post(26));
  assert.equal(drawn(html), NODE_PAGE, `twenty nodes should be drawn, ${drawn(html)} were`);
  assert.match(html, /class="load-nodes" data-load-nodes="nodes:m1"/, 'no Load Earlier chip');
  assert.match(html, /Load Earlier<span class="load-nodes-count">×6<\/span>/, 'the chip does not say how many it holds');
  assert.match(html, /6 earlier line\(s\) of thinking, speech and tool calls/, 'the chip has no explanation on hover');
});

test('a post of exactly twenty nodes has no chip', () => {
  const html = renderMessage(post(20));
  assert.equal(drawn(html), 20);
  assert.doesNotMatch(html, /data-load-nodes/, 'a chip appeared with nothing behind it');
});

test('the newest node is always the last one drawn', () => {
  const html = renderMessage(post(25));
  const lastFold = html.lastIndexOf('class="reasoning"');
  const lastCard = html.lastIndexOf('data-tool-card="');
  assert.match(html.slice(Math.max(lastFold, lastCard)), /Thinking block 25\./, 'the newest block is not at the bottom');
  assert.doesNotMatch(html, /Thinking block 1\./, 'the oldest block is still drawn');
});

test('each press of the chip adds twenty, and the window stays open', () => {
  const page = reset([post(60)]);
  assert.match(page.innerHTML, /×40/, 'sixty nodes minus twenty shown is forty hidden');

  showMoreNodes('nodes:m1');
  assert.equal(drawn(page.innerHTML), 40, 'the first press did not add twenty');
  assert.match(page.innerHTML, /×20/, 'the chip did not count down');

  showMoreNodes('nodes:m1');
  assert.equal(drawn(page.innerHTML), 60);
  assert.doesNotMatch(page.innerHTML, /data-load-nodes/, 'a chip is left with nothing behind it');

  // And it stays open: the next poll does not fold the post back to twenty.
  state.renderSig = '';
  renderTranscript();
  assert.doesNotMatch(page.innerHTML, /data-load-nodes/, 'the post folded back to twenty on the next draw');
});

test('one post opening does not open another', () => {
  // A post is what one turn drew: the operator's prompt starts the next one.
  const page = reset([
    post(30, { id: 'm1' }),
    { id: 'u1', type: 'user', text: 'again', created: 2 },
    { ...post(30, { id: 'm2' }), created: 3 },
  ]);
  assert.match(page.innerHTML, /nodes:m1/);
  assert.match(page.innerHTML, /nodes:m2/);

  showMoreNodes('nodes:m1');
  const html = page.innerHTML;
  const first = html.slice(html.indexOf('data-load-nodes="nodes:m1"'));
  assert.doesNotMatch(first.slice(0, first.indexOf('data-load-nodes="nodes:m2"')), /×10/, 'the first post did not open');
  assert.match(html.slice(html.indexOf('data-load-nodes="nodes:m2"')), /×10/, 'the second post opened with the first');
});

test('the model’s words are a node too: they land where they were said, and go with the work', () => {
  // Reported 2 Dec: every sentence the model said to the operator piled up at the top of
  // a long post, because the window counted only thinking and tool calls — the words
  // stayed while the work between them went behind the chip.
  const fresh = () => {
    state.nodeShown = new Map();
    state.nodePinned = new Map();
    state.nodeLeaving = new Map();
    state.open = new Set();
  };
  fresh();
  const hidden = renderMessage(post(30, { text: [2] }));
  assert.doesNotMatch(hidden, /Narration at 2\./, 'a sentence older than the window is still drawn at the top');
  // And a sentence inside the window is drawn in its place, between its neighbours.
  fresh();
  const near = renderMessage(post(30, { text: [28] }));
  const at = near.indexOf('Narration at 28.');
  assert.ok(at > 0, 'a sentence in the window is missing');
  const before = near.lastIndexOf('Thinking block 27.', at);
  assert.ok(before > 0 && before < at, 'the sentence is not between the steps it was said between');
});

test('a block the operator has open drops into the chip like any other', () => {
  // The operator's rule (1 Dec): the window is a count, and an open fold is not an
  // exception to it. Opening it again is one press of the chip away.
  const message = post(30);
  state.nodeShown = new Map();
  state.open = new Set(['m1:0']);
  const html = renderMessage(message);
  assert.doesNotMatch(html, /Thinking block 1\./, 'the open block was kept out of the count');
  assert.match(html, /×10<\/span>/, 'the chip does not count the open block');
});

test('a post still being written obeys the same window', () => {
  // The live post is not a special case: as the 21st node arrives the oldest leaves.
  const message = { ...post(26), id: 'm-live', live: true, completed: false };
  state.nodeShown = new Map();
  state.open = new Set();
  const html = renderMessage(message);
  assert.equal(drawn(html), NODE_PAGE, 'the running post shows more than a finished one');
  assert.match(html, /×6<\/span>/, 'the running post counts its history wrong');
});

test('a browser group is drawn or hidden whole, never half', () => {
  const browserCall = (id, url) => ({ type: 'tool', name: 'synapse-browser_open', id, status: 'completed', input: { url }, _k: `m1:${id}` });
  // Nine browser calls at the start (one intention, one card), then twelve clock calls.
  const parts = [];
  for (let i = 0; i < 9; i += 1) parts.push(browserCall(`b${i}`, `https://example.test/${i}`));
  for (let i = 0; i < 12; i += 1) parts.push({ type: 'tool', name: 'read', id: `r${i}`, status: 'completed', input: { path: `F:/p/${i}` } });
  const message = { id: 'm1', type: 'assistant', completed: true, created: 1, parts: parts.map((p, i) => ({ ...p, _k: `m1:${i}` })) };
  state.nodeShown = new Map();
  state.open = new Set();
  const html = renderMessage(message);
  // Nine browser calls + twelve reads = 21 nodes; one is hidden, inside the group.
  assert.equal((html.match(/data-tool-card="m1:0"/g) || []).length, 0, 'the hidden group drew its first call');
  assert.equal((html.match(/tool-group/g) || []).length, 0, 'a half-hidden browser group drew itself');
});
