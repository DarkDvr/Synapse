// What the page actually renders, asked of the page's own code.
//
// These replace the "search the source for a phrase" style for the chat: the module is
// imported against a fake window and asked for the markup. A test that fails here means
// the page stopped doing something, not that a sentence moved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { installPage } from './fake-page.mjs';
import { mirrorSteer } from '../src/shell-mirror.js';

installPage();
const { state } = await import('../web/state.js');
const { renderTranscript, transcriptWiring, renderMessage, renderTool } = await import('../web/transcript.js');
const {
  resetCompactions,
  noteCompactionLifecycle,
  reconcileCompactionMessages,
  beginManualCompaction,
  endManualCompaction,
  pendingManualCompaction,
  beginCompactionStandIn,
  endCompactionStandIn,
  pendingCompactionStandIn,
  syncQuietCompaction,
} = await import('../web/compaction-lifecycle.js');
const { EV } = await import('../web/events.js');
const { steerStore } = await import('../web/steer.js');
const { chatScrollWiring } = await import('../web/chat-scroll.js');
const { traceKeyOf, renderTrace } = await import('../web/traces.js');

// The five things app.js hands these modules at boot. A renderer that is missing one
// throws by design, so the test names them out loud rather than mocking them away.
chatScrollWiring({
  renderTranscript,
  traceOf: () => null,
  currentRun: () => null,
  askHost: () => null,
});
transcriptWiring({
  renderRoleActivity() {},
  mountAskPost() {},
  renderPermissions: () => '',
  compactPostOf: () => null,
});

/** A clean page: fresh elements, empty state, nothing left from the last case. */
const reset = (messages = []) => {
  const page = installPage();
  state.messages = messages;
  resetCompactions();
  state.steerStores = new Map();
  state.earlierCursor = null;
  state.loadedEarlier = false;
  state.sessionId = 'ses_test';
  state.sessionTrace = { key: '', stream: null };
  state.downloadLive = null;
  state.traces = new Map();
  state.alarms = [];
  state.errors = [];
  state.leases = new Map();
  state.open = new Set();
  state.permissions = [];
  state.forms = [];
  state.renderSig = '';
  return page.el('transcript');
};

test('an empty chat says so, and a message is drawn', () => {
  const empty = reset([]);
  renderTranscript();
  assert.equal(empty.classList.contains('is-empty'), true, 'an empty chat is not marked empty');

  const page = reset([
    { id: 'm1', type: 'user', text: 'Build the settings gear', created: Date.now() },
    { id: 'm2', type: 'assistant', completed: true, created: Date.now(), parts: [{ type: 'text', text: 'It is done.' }] },
  ]);
  renderTranscript();
  const html = page.innerHTML;
  assert.match(html, /Build the settings gear/, 'the operator sentence is missing');
  assert.match(html, /It is done\./, 'the answer is missing');
  assert.match(html, /msg user/, 'the message has no speaker');
});

test('a kept chat error can be dismissed, and the next render removes it', async () => {
  const store = new Map();
  const page = reset([{ id: 'u1', type: 'user', text: 'This one was sent.', created: Date.now() }]);
  const old = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  try {
    renderTranscript();
    const { addChatError, removeChatError, chatErrorsHere } = await import('../web/chat-notes.js');
    const entry = addChatError({
      title: 'Message not sent',
      detail: 'Skyrim_modlist is busy — a session is working (started from ANDREWS).',
    });
    renderTranscript();
    assert.match(page.innerHTML, /Message not sent/);
    assert.match(page.innerHTML, /data-dismiss-error=/, 'the kept error cannot be dismissed');
    assert.equal(removeChatError(entry.at), true, 'the error was not in this chat');
    renderTranscript();
    assert.doesNotMatch(page.innerHTML, /Message not sent/, 'the dismissed error stayed on screen');
    assert.equal(chatErrorsHere().length, 0, 'the dismissed error was left in storage');
  } finally {
    globalThis.localStorage = old;
  }
});

test('an idle marker never becomes a speaker, and the error is said once', () => {
  const at = Date.now();
  const error = 'This model is not available in your country';
  // The engine appends an `idle` at the end of every turn, and this one carries the
  // turn's error too — the chat used to draw an "IDLE" row with the same sentence
  // under the Architect's own (6 Dec).
  const page = reset([
    { id: 'u1', type: 'user', text: 'go', created: at },
    { id: 'a1', type: 'assistant', completed: at, created: at, parts: [], error },
    { id: 'i1', type: 'idle', created: at + 10, parts: [], error },
  ]);
  renderTranscript();
  const html = page.innerHTML;
  assert.doesNotMatch(html, /\bIDLE\b/i, 'the idle marker was drawn as a speaker');
  assert.equal((html.match(/<div class="msg-error"/g) || []).length, 1, 'the same failure was drawn twice');
});

test('an error only the idle marker carries is still said, as Synapse', () => {
  const at = Date.now();
  const page = reset([
    { id: 'u1', type: 'user', text: 'go', created: at },
    { id: 'a1', type: 'assistant', completed: at, created: at, parts: [{ type: 'text', text: 'Working.' }] },
    { id: 'i1', type: 'idle', created: at + 10, parts: [], error: 'The provider hung up.' },
  ]);
  renderTranscript();
  const html = page.innerHTML;
  assert.doesNotMatch(html, /\bIDLE\b/i);
  assert.match(html, /The provider hung up\./);
  assert.match(html, /msg-role">Synapse</, 'the harness should speak a failure the turn itself did not');
});

test('a provider failure carries one plain sentence, not one per retry', () => {
  state.config = {
    roles: { architect: { ref: 'glia/qwen' } },
    engine: { opencode: { providers: [{ id: 'glia', name: 'Glia', baseURL: 'http://127.0.0.1:8080/v1' }] } },
  };
  try {
    const at = Date.now();
    const refused = 'ECONNREFUSED: Unable to connect. Is the computer able to access the url?';
    const page = reset([
      { id: 'u1', type: 'user', text: 'draw a truck', created: at },
      {
        id: 'a1',
        type: 'assistant',
        completed: at,
        created: at,
        parts: [
          { type: 'error', text: refused },
          { type: 'reasoning', text: 'The user wants a truck.' },
          { type: 'error', text: refused },
        ],
      },
    ]);
    renderTranscript();
    const html = page.innerHTML;
    assert.match(html, /Glia at 127\.0\.0\.1:8080 is not answering/, 'the server was not named');
    assert.equal((html.match(/msg-error-note/g) || []).length, 1, 'the same advice was repeated');
  } finally {
    state.config = null;
  }
});

test('a compaction is hidden until its first delta, then settles on its own event', () => {
  // The engine admits the job before a local model has even loaded. That is not a
  // card yet. The first summary delta is the proof it is working; the clock starts
  // there, and the terminal event settles the same row by job id.
  const at = Date.now();
  const messages = [{ id: 'c1', type: 'compaction', created: at, raw: { status: 'running' } }];
  const page = reset(messages);
  noteCompactionLifecycle({ type: EV.compactionStarted, sessionId: 'ses_test', compactionId: 'c1' }, at - 10_000);
  renderTranscript();
  assert.doesNotMatch(page.innerHTML, /Compacting|Compacted/, 'an admitted compaction became a card before work began');

  noteCompactionLifecycle({ type: EV.compactionDelta, sessionId: 'ses_test', compactionId: 'c1' }, at - 7000);
  reconcileCompactionMessages(messages, at);
  renderTranscript();
  assert.match(page.innerHTML, /Compacting/);

  const ended = noteCompactionLifecycle(
    { type: EV.compactionEnded, sessionId: 'ses_test', compactionId: 'c1' },
    at + 3000,
  );
  assert.equal(ended.terminal, 'completed');
  assert.equal(state.compaction.terminal.get('c1').durationMs, 10_000, 'the clock did not run from the first delta to the end');
  renderTranscript();
  assert.match(page.innerHTML, /Compacted/, 'the row still says Compacting after its event');
  assert.doesNotMatch(page.innerHTML, /Compacting/);
});

test('a manual compact draws a Compacting row at the bottom immediately', () => {
  const at = Date.now();
  const page = reset([
    { id: 'u1', type: 'user', text: 'go', created: at - 3000 },
    { id: 'a1', type: 'assistant', completed: true, created: at - 2000, parts: [{ type: 'text', text: 'Final answer.' }] },
  ]);
  beginManualCompaction('ses_test', at - 1500);
  renderTranscript();
  const html = page.innerHTML;
  assert.equal((html.match(/tool-card is-compact-card/g) || []).length, 1, 'the manual compact has no row yet');
  assert.match(html, /data-tool-card="compact:pending"/);
  assert.match(html, /<span class="tool-name">Compacting<\/span>/);
  assert.match(html, /the conversation is being summarised/);
  assert.match(html, /data-compact-since="\d+"/, 'the running row has no clock');
  assert.ok(html.indexOf('compact:pending') > html.indexOf('Final answer.'), 'the row is not at the bottom of the chat');

  endManualCompaction('ses_test');
  state.renderSig = '';
  renderTranscript();
  assert.doesNotMatch(page.innerHTML, /is-compact-card|Compacting/, 'a failed or ended request left its stand-in behind');
});

test('the engine compaction row replaces the manual stand-in and keeps the click clock', () => {
  const at = Date.now();
  const first = [
    { id: 'u1', type: 'user', text: 'go', created: at - 3000 },
    { id: 'a1', type: 'assistant', completed: true, created: at - 2000, parts: [{ type: 'text', text: 'Final answer.' }] },
  ];
  const page = reset(first);
  beginManualCompaction('ses_test', at - 1500);
  renderTranscript();
  assert.match(page.innerHTML, /compact:pending/);

  noteCompactionLifecycle({ type: EV.compactionStarted, sessionId: 'ses_test', compactionId: 'c1' }, at - 1000);
  const engineRow = { id: 'c1', type: 'compaction', created: at - 1000, raw: { status: 'running' } };
  state.messages = [...first, engineRow];
  noteCompactionLifecycle({ type: EV.compactionDelta, sessionId: 'ses_test', compactionId: 'c1' }, at - 500);
  state.renderSig = '';
  renderTranscript();
  let html = page.innerHTML;
  assert.equal((html.match(/tool-card is-compact-card/g) || []).length, 1, 'the stand-in and the engine row both drew');
  assert.doesNotMatch(html, /compact:pending/);
  assert.match(html, /data-line="msg:c1"/);
  assert.match(html, new RegExp(`data-compact-since="${at - 1500}"`), 'the handoff reset the clock to the engine delta');

  noteCompactionLifecycle({ type: EV.compactionEnded, sessionId: 'ses_test', compactionId: 'c1' }, at + 2500);
  engineRow.raw = { status: 'completed' };
  reconcileCompactionMessages(state.messages, at + 2500);
  state.renderSig = '';
  renderTranscript();
  html = page.innerHTML;
  assert.match(html, /<span class="tool-name">Compacted<\/span>/);
  assert.doesNotMatch(html, /Compacting|compact:pending/);
  assert.equal(state.compaction.terminal.get('c1').durationMs, 4000, 'the finished row lost the time from the click');
});

test('the manual row holds its place until the finished message is loaded', () => {
  const at = Date.now();
  const page = reset([
    { id: 'u1', type: 'user', text: 'go', created: at - 3000 },
    { id: 'a1', type: 'assistant', completed: true, created: at - 2000, parts: [{ type: 'text', text: 'Final answer.' }] },
  ]);
  beginManualCompaction('ses_test', at - 1500);
  noteCompactionLifecycle({ type: EV.compactionStarted, sessionId: 'ses_test', compactionId: 'c1' }, at - 1000);
  noteCompactionLifecycle({ type: EV.compactionEnded, sessionId: 'ses_test', compactionId: 'c1' }, at + 2500);
  renderTranscript();
  assert.match(page.innerHTML, /compact:pending/, 'the row vanished before the engine message was in the chat');
  assert.match(page.innerHTML, /Compacting<\/span>/);
  assert.doesNotMatch(page.innerHTML, /Compacted<\/span>/);

  const done = [
    { id: 'u1', type: 'user', text: 'go', created: at - 3000 },
    { id: 'a1', type: 'assistant', completed: true, created: at - 2000, parts: [{ type: 'text', text: 'Final answer.' }] },
    { id: 'c1', type: 'compaction', created: at - 1000, raw: { status: 'completed' } },
  ];
  state.messages = done;
  reconcileCompactionMessages(done, at + 2500);
  state.renderSig = '';
  renderTranscript();
  assert.match(page.innerHTML, /<span class="tool-name">Compacted<\/span>/);
  assert.doesNotMatch(page.innerHTML, /Compacting|compact:pending/);
  assert.equal(pendingManualCompaction(), null, 'the stand-in outlived the finished engine row');
});

test('old completed compactions do not clear the new manual row', () => {
  const at = Date.now();
  const page = reset([
    { id: 'u1', type: 'user', text: 'go', created: at - 5000 },
    { id: 'c0', type: 'compaction', created: at - 4000, raw: { status: 'completed' } },
    { id: 'a1', type: 'assistant', completed: true, created: at - 3000, parts: [{ type: 'text', text: 'Final answer.' }] },
  ]);
  beginManualCompaction('ses_test', at - 1000);
  reconcileCompactionMessages(state.messages, at - 800);
  renderTranscript();
  assert.match(page.innerHTML, /compact:pending/, 'an earlier compaction cleared the pending manual row');
  assert.match(page.innerHTML, /<span class="tool-name">Compacting<\/span>/);
  assert.match(page.innerHTML, /<span class="tool-name">Compacted<\/span>/, 'the older compaction was lost');
});

test('a quiet compaction shows a Compacting row while the chip says it is working', () => {
  const at = Date.now();
  const page = reset([
    { id: 'u1', type: 'user', text: 'go', created: at - 3000 },
    { id: 'a1', type: 'assistant', completed: true, created: at - 2000, parts: [{ type: 'text', text: 'Final answer.' }] },
  ]);
  beginCompactionStandIn('ses_test', at - 1500, 'quiet');
  renderTranscript();
  const html = page.innerHTML;
  assert.equal((html.match(/tool-card is-compact-card/g) || []).length, 1, 'the quiet compaction has no row');
  assert.match(html, /data-tool-card="compact:pending"/);
  assert.match(html, /<span class="tool-name">Compacting<\/span>/);
  assert.match(html, /data-compact-since="\d+"/, 'the running row has no clock');
  assert.ok(html.indexOf('compact:pending') > html.indexOf('Final answer.'), 'the row is not at the bottom of the chat');
  assert.equal(pendingCompactionStandIn()?.kind, 'quiet');

  // The poll says the same thing: it neither duplicates the row nor resets its clock.
  assert.equal(syncQuietCompaction('ses_test', true, at - 500), false);
  assert.equal(pendingCompactionStandIn()?.since, at - 1500);
  renderTranscript();
  assert.equal((page.innerHTML.match(/tool-card is-compact-card/g) || []).length, 1);
});

test('a quiet compaction stand-in gives way to the finished engine row', () => {
  const at = Date.now();
  const first = [
    { id: 'u1', type: 'user', text: 'go', created: at - 3000 },
    { id: 'a1', type: 'assistant', completed: true, created: at - 2000, parts: [{ type: 'text', text: 'Final answer.' }] },
  ];
  const page = reset(first);
  beginCompactionStandIn('ses_test', at - 1500, 'quiet');
  renderTranscript();
  assert.match(page.innerHTML, /compact:pending/);

  const done = [
    ...first,
    { id: 'c1', type: 'compaction', created: at, raw: { status: 'completed' } },
  ];
  state.messages = done;
  reconcileCompactionMessages(done, at + 500);
  state.renderSig = '';
  renderTranscript();
  assert.match(page.innerHTML, /<span class="tool-name">Compacted<\/span>/);
  assert.doesNotMatch(page.innerHTML, /Compacting|compact:pending/);
  assert.equal(pendingCompactionStandIn(), null, 'the stand-in outlived the finished engine row');
});

test('a page opened mid-compaction gets the row from the busy poll, and a failure removes it', () => {
  const at = Date.now();
  const page = reset([
    { id: 'a1', type: 'assistant', completed: true, created: at - 2000, parts: [{ type: 'text', text: 'Final answer.' }] },
  ]);
  assert.equal(syncQuietCompaction('ses_test', true, at - 1500), true, 'the poll did not open the row');
  renderTranscript();
  assert.match(page.innerHTML, /<span class="tool-name">Compacting<\/span>/);
  assert.match(page.innerHTML, new RegExp(`data-compact-since="${at - 1500}"`), 'the row lost the server clock');

  assert.equal(syncQuietCompaction('ses_test', false, at + 200), true, 'the poll did not close the failed row');
  state.renderSig = '';
  renderTranscript();
  assert.doesNotMatch(page.innerHTML, /is-compact-card|Compacting/);
});

test('the quiet poll sync never removes a manual compaction row', () => {
  const at = Date.now();
  reset([
    { id: 'a1', type: 'assistant', completed: true, created: at - 2000, parts: [{ type: 'text', text: 'Final answer.' }] },
  ]);
  beginManualCompaction('ses_test', at - 1500);
  assert.equal(syncQuietCompaction('ses_test', false, at), false);
  assert.equal(pendingManualCompaction()?.since, at - 1500);
  endManualCompaction('ses_test');
});

test('a stale reload cannot put a settled compaction back to running', () => {
  const at = Date.now();
  const page = reset([{ id: 'c1', type: 'compaction', created: at, raw: { status: 'running' } }]);
  noteCompactionLifecycle({ type: EV.compactionDelta, sessionId: 'ses_test', compactionId: 'c1' }, at - 6000);
  noteCompactionLifecycle({ type: EV.compactionEnded, sessionId: 'ses_test', compactionId: 'c1' }, at);
  // A poll that was already in flight comes back with the old "running" status.
  state.messages = [{ id: 'c1', type: 'compaction', created: at, raw: { status: 'running' } }];
  reconcileCompactionMessages(state.messages, at + 2000);
  state.renderSig = '';
  renderTranscript();
  assert.match(page.innerHTML, /Compacted/, 'the settled row went back to Compacting');
  assert.doesNotMatch(page.innerHTML, /Compacting/);
});

test('a persona mode note is drawn as a harness line, with its Compact action', () => {
  const page = reset([{ id: 'm0', type: 'user', text: 'work', created: Date.now() }]);
  state.compacting = false;
  state.busyInfo = null;
  state.modeNote = { at: Date.now(), persona: 'Vekra' };
  renderTranscript();
  assert.match(page.innerHTML, /data-mode-note/);
  assert.match(page.innerHTML, /Vekra was the Single-mode persona/);
  assert.match(page.innerHTML, /data-mode-compact/);
  // A second switch replaces the one note in place; it never stacks.
  state.modeNote = { at: Date.now() + 1, persona: 'Vekra' };
  renderTranscript();
  assert.equal((page.innerHTML.match(/data-mode-note/g) || []).length, 1);
  assert.match(page.innerHTML, /Vekra was the Single-mode persona/);
  state.modeNote = null;
  renderTranscript();
  assert.doesNotMatch(page.innerHTML, /data-mode-note/);
});

test('a worker trace renders its steer, its permission and one window', async () => {
  const { renderTrace } = await import('../web/traces.js');
  const notes = [];
  for (let i = 0; i < 6; i += 1) notes.push({ at: i, text: `step ${i}` });
  notes.push({ at: 10, steer: true, text: 'watch the labels' });
  notes.push({ at: 11, pending: true, steer: true, text: 'and the margins' });
  notes.push({
    at: 12,
    perm: { effect: 'deny', asked: true, decidedBy: 'operator', action: 'shell', resolved: ['Stop-Process -Name python'], reason: 'outside the project' },
  });
  const html = renderTrace({ key: 'k', role: 'coder-1', task: 't6', startedAt: 1, notes });
  // Seven nodes are under the twenty-node window, so nothing is hidden: no chip, and no
  // second fold either. The steers keep their own line and the refusal its chip (1 Dec).
  assert.doesNotMatch(html, /data-load-nodes/, 'a chip appeared with nothing behind it');
  assert.doesNotMatch(html, /Older entries/, 'the old archive is back');
  assert.match(html, /step 0/, 'the oldest step is missing');
  assert.match(html, /watch the labels/, 'the steer is missing');
  assert.match(html, /is-steer is-pending/, 'the pending steer is not marked');
  assert.match(html, /class="tool-perm state-pill err"/, 'the refused permission has no chip');
  assert.match(html, /outside the project/, 'the refusal reason is not in the tooltip');
});

test('a compaction terminal event redraws the card as Compacted', () => {
  const at = Date.now();
  const page = reset([
    { id: 'a1', type: 'assistant', completed: true, created: 1, parts: [{ type: 'text', text: 'Before.' }] },
    { id: 'c1', type: 'compaction', created: at, raw: { status: 'running' } },
  ]);
  noteCompactionLifecycle({ type: EV.compactionDelta, sessionId: 'ses_test', compactionId: 'c1' }, at);
  renderTranscript();
  assert.match(page.innerHTML, /<span class="tool-name">Compacting<\/span>/);
  noteCompactionLifecycle({ type: EV.compactionEnded, sessionId: 'ses_test', compactionId: 'c1' }, at + 1200);
  renderTranscript();
  assert.match(page.innerHTML, /<span class="tool-name">Compacted<\/span>/);
  assert.doesNotMatch(page.innerHTML, /Compacting<\/span>/);
  assert.doesNotMatch(page.innerHTML, /×/, 'a compaction count is back');
});

test('Load Earlier appears only when the engine has an older page', () => {
  const page = reset([
    { id: 'm1', type: 'user', text: 'Build it', created: 1 },
    { id: 'm2', type: 'assistant', completed: true, created: 2, parts: [{ type: 'text', text: 'Done.' }] },
  ]);
  renderTranscript();
  assert.doesNotMatch(page.innerHTML, /data-load-earlier/);
  state.earlierCursor = 'page-before';
  renderTranscript();
  assert.match(page.innerHTML, /data-load-earlier/);
  assert.match(page.innerHTML, />Load Earlier</);
  state.earlierCursor = null;
  renderTranscript();
  assert.doesNotMatch(page.innerHTML, /data-load-earlier/);
});

test('a message renders its own text even when a picture is attached', () => {
  const html = renderMessage(
    { id: 'm3', type: 'user', text: 'look at this', created: Date.now(), files: [{ name: 'shot.png', mime: 'image/png' }] },
    '',
  );
  assert.match(html, /look at this/);
  assert.match(html, /shot\.png/, 'the attachment chip is missing');
  assert.ok(traceKeyOf({ dir: 'F:\\x', task: 't1' }), 'the trace key helper is usable from a test');
});

test('a report that grows inside a part is redrawn, not left at its first words', () => {
  // The report is text inside a part that already exists, so the "nothing changed"
  // signature must not be a part count: the count stayed the same while the report
  // grew, and on 18 Nov it was never redrawn under a question that had just opened.
  const messages = [
    { id: 'm1', type: 'assistant', created: Date.now(), parts: [{ type: 'reasoning', text: 'thinking' }, { type: 'text', text: 'Done — and it ' }] },
  ];
  const page = reset(messages);
  renderTranscript();
  assert.match(page.innerHTML, /Done — and it/, 'the first words are missing');
  messages[0] = {
    ...messages[0],
    parts: [{ type: 'reasoning', text: 'thinking' }, { type: 'text', text: 'Done — and it works. Both halves verified.' }],
  };
  renderTranscript();
  assert.match(page.innerHTML, /Both halves verified/, 'the grown text was not redrawn');
});

test('a turn is one post, and an alarm in it is a row at the step it happened', () => {
  // A PROHIBITED refusal that lands between two steps used to cut the turn in two: the
  // divider appeared and, when the alarm list changed, vanished again, taking the model's
  // words with it (1 Dec). One turn is one post; the refusal is a row inside it.
  const page = reset([
    { id: 'm1', type: 'assistant', completed: true, created: 100, parts: [{ type: 'reasoning', text: 'Before the refusal.', _k: 'm1:0' }] },
    { id: 'm2', type: 'assistant', completed: true, created: 200, parts: [{ type: 'text', text: 'After the refusal.', _k: 'm2:0' }] },
  ]);
  state.alarms = [{ prohibited: true, action: 'shell', paths: ['node engine.test.js'], note: '', at: 150, sessionId: 'ses_test' }];
  state.renderSig = '';
  renderTranscript();
  const html = page.innerHTML;
  assert.equal((html.match(/data-msg="assistant"/g) || []).length, 1, 'the turn was split into two posts');
  assert.match(html, /chat-alarm/, 'the alarm is not in the post at all');
  const alarm = html.indexOf('chat-alarm');
  const before = html.indexOf('Before the refusal');
  const after = html.indexOf('After the refusal');
  assert.ok(before > 0 && after > 0, 'the steps are missing');
  assert.ok(alarm > before && alarm < after, 'the alarm is not between the steps it happened between');
});

test('a turn is one post, and the engine’s own notes about the work are rows in it', () => {
  // "Shell finished" and "Background task" arrive *between* two steps of the same turn.
  // As messages of their own they ended the post and opened another one, which the
  // operator saw as a vertical line break inside one job (1 Dec).
  const shell = {
    id: 'm2',
    type: 'synthetic',
    created: 150,
    text: '<shell id="sh_a" state="completed" command="powershell -File x.ps1">out</shell>',
    description: 'powershell -File x.ps1',
    raw: { metadata: { source: 'shell', shellID: 'sh_a', state: 'completed', truncated: false, exit: 0 } },
  };
  const background = { id: 'm3', type: 'user', created: 160, text: `[harness] ${mirrorSteer('sh_b')}` };
  const page = reset([
    { id: 'm1', type: 'assistant', completed: true, created: 100, parts: [{ type: 'reasoning', text: 'First step.', _k: 'm1:0' }] },
    shell,
    background,
    { id: 'm4', type: 'assistant', completed: true, created: 200, parts: [{ type: 'text', text: 'Second step.', _k: 'm4:0' }] },
  ]);
  state.renderSig = '';
  renderTranscript();
  const html = page.innerHTML;
  assert.equal((html.match(/data-msg="assistant"/g) || []).length, 1, 'the notes split the turn into two posts');
  assert.match(html, /Shell finished/, 'the finished note is missing');
  assert.match(html, /Background task/, 'the background note is missing');
  const first = html.indexOf('First step');
  const done = html.indexOf('Shell finished');
  const task = html.indexOf('Background task');
  const second = html.indexOf('Second step');
  assert.ok(first < done && done < task && task < second, 'the notes are not in the order they happened');
});

test('a post with no parts says "…" only when there is nothing to show yet', () => {
  // The page opens an assistant post on the turn's first token, before the engine has
  // written any part of it. The ellipsis tells the operator "this is coming"; once the
  // live thinking panel is in the post, the ellipsis would sit above the words it is
  // waiting for. This was a phrase test ("the source must contain `!(m.live && tail)`");
  // it is a render now (10 Nov).
  const waiting = renderMessage({ id: 'live', type: 'assistant', live: true, parts: [], created: Date.now() }, '');
  assert.match(waiting, /…/, 'an empty post with nothing below it lost its ellipsis');
  const streaming = renderMessage(
    { id: 'live', type: 'assistant', live: true, parts: [], created: Date.now() },
    '<div class="trace is-live is-own">thinking…</div>',
  );
  assert.match(streaming, /thinking…/, 'the live panel is missing from the post');
  assert.doesNotMatch(streaming, /class="msg-text">…</, 'the ellipsis is still above the live panel');
});

test('a cancelled timer stops counting, drops its chips, and the chat redraws itself', () => {
  // Reported 29 Nov: cancelling a timer showed the toast, and the card kept counting
  // down with Cancel and Add Note still on it — because only `state.timers` changed,
  // and the transcript's "nothing changed" signature did not include it.
  const at = Date.now();
  const call = { id: 'call-1', type: 'tool', name: 'synapse-timer_timer', input: { minutes: 1, comment: 'check it' } };
  const page = reset([
    { id: 'm1', type: 'assistant', completed: true, created: at, parts: [{ type: 'text', text: 'Timer set.' }, call] },
  ]);
  state.timers = [{ sessionId: 'ses_test', dir: '', callId: 'call-1', comment: 'check it', due: at + 60_000, note: '' }];
  state.timerRecent = [];
  renderTranscript();
  const armed = page.innerHTML;
  assert.match(armed, /data-timer-at=/, 'the armed timer has no countdown');
  assert.match(armed, />Cancel</, 'the armed timer has no Cancel chip');
  assert.match(armed, />Add Note</, 'the armed timer has no Add Note chip');

  // The operator cancels: the call stays, the timer does not.
  state.timers = [];
  state.timerRecent = [{ callId: 'call-1', state: 'cancelled', at: Date.now() }];
  renderTranscript();
  const after = page.innerHTML;
  assert.notEqual(after, armed, 'the chat did not redraw when the timer changed');
  assert.match(after, />cancelled</, 'the card does not say the timer was cancelled');
  assert.doesNotMatch(after, /data-timer-at=/, 'a cancelled timer is still counting down');
  assert.doesNotMatch(after, />Cancel</, 'a cancelled timer still offers Cancel');
  assert.doesNotMatch(after, />Add Note</, 'a cancelled timer still offers Add Note');

  // And a timer that fired says so, instead of sitting at "due".
  state.timerRecent = [{ callId: 'call-1', state: 'woke', at: Date.now() }];
  renderTranscript();
  assert.match(page.innerHTML, />woke</);
  assert.doesNotMatch(page.innerHTML, /data-timer-at=/);
});

test('a waiting steer sits above the thinking pane inside the live post, and the live post keeps its line', () => {
  // The turn has just started and is prefilling its prompt: nothing has been written.
  const page = reset([
    { id: 'local-live-1', type: 'assistant', live: true, created: 1, parts: [] },
  ]);
  state.wait = { phase: 'prefill', at: Date.now() - 10_000, read: 8192, total: 108553, elapsed: 10 };
  steerStore('ses_test').pending = [
    { id: 'local-steer-1', type: 'user', created: Date.now(), pending: true, text: '[steer 10:00:00] stop the wetness' },
  ];
  renderTranscript();
  const html = page.innerHTML;
  const status = html.indexOf('Reading the prompt');
  const waiting = html.indexOf('stop the wetness');
  assert.ok(waiting > -1, 'the steer is missing');
  assert.match(html, /is-steer is-pending/, 'the waiting steer does not breathe');
  // It is kept separate from the post's tail, so a steer sent during prefill does not
  // replace the waiting line with itself (operator, 14 Dec).
  assert.ok(status > -1, 'the prefill status was destroyed by the steer');
  assert.ok(status < waiting, 'the status is not above the steer that interrupted it');

  // When the thinking pane is on screen the steer is above it, never below it.
  state.sessionTrace = { key: 'sess:ses_test', stream: { kind: 'think', text: 'model thinking now' } };
  state.busy = true;
  renderTranscript();
  const withPane = page.innerHTML;
  assert.ok(withPane.indexOf('model thinking now') > -1, 'the live thinking pane is missing');
  assert.ok(
    withPane.indexOf('stop the wetness') < withPane.indexOf('model thinking now'),
    'the waiting steer fell below the thinking pane',
  );
  assert.match(
    withPane,
    /<div class="msg assistant[\s\S]*<div class="msg user is-steer is-pending[\s\S]*model thinking now/,
    'the steer is not inside the live post above its pane',
  );

  // Read: the engine's copy is a message in its own place, and the overlay is gone in the
  // same draw - never a steer drawn above and breathing at once (9 Dec).
  steerStore('ses_test').pending = [];
  state.wait = null;
  state.busy = false;
  state.sessionTrace = { key: '', stream: null };
  state.messages = [
    { id: 's1', type: 'user', created: 2, text: '[steer 10:00:00] stop the wetness' },
    { id: 'a2', type: 'assistant', completed: true, created: 3, parts: [{ type: 'text', text: 'Wetness is off.' }] },
  ];
  renderTranscript();
  const after = page.innerHTML;
  assert.ok(after.indexOf('stop the wetness') < after.indexOf('Wetness is off.'), 'the read steer sits above the answer');
  assert.doesNotMatch(after, /is-steer is-pending/, 'a read steer still breathes');
  assert.doesNotMatch(after, /steer-dot/, 'a read steer still shows its dot');
});

test('the imagegen card says the renderer’s step while it draws', () => {
  const page = reset([
    { id: 'a1', type: 'assistant', completed: false, created: 1, parts: [{ type: 'tool', id: 't1', name: 'imagegen', status: 'running', input: { prompt: 'a cat' } }] },
  ]);
  state.busy = true;
  state.comfyProgress = null;
  renderTranscript();
  assert.match(page.innerHTML, /Drawing<\/span>/, 'a running render with no step does not say its state');
  assert.doesNotMatch(page.innerHTML, /\[#/, 'a bar was drawn with no counter');

  state.comfyProgress = { step: 3, steps: 9, node: '58' };
  renderTranscript();
  assert.match(page.innerHTML, /Generating \[###-------\]/, 'the bar is not the sampler step');
  assert.doesNotMatch(page.innerHTML, /state-pill warn/, 'a bar and a pill were drawn together');
});

test('a finished imagegen call wears the green chip, with its time beside the name', () => {
  const page = reset([
    {
      id: 'a1',
      type: 'assistant',
      completed: true,
      created: 1,
      parts: [
        {
          type: 'tool',
          id: 't1',
          name: 'imagegen',
          status: 'completed',
          input: { prompt: 'a cat' },
          output: 'Rendered in 77.6s at 1440×1440 and saved to .project/art/x.png (seed 1).',
        },
      ],
    },
  ]);
  state.busy = false;
  state.comfyProgress = null;
  renderTranscript();
  // 10 Dec: the green chip the tool calls wear, and the time in the same yellow slot the
  // working word uses — "imagegen (78 sec) a cat".
  assert.match(page.innerHTML, /state-pill ok/, 'a finished call has no green chip');
  const html = page.innerHTML;
  assert.ok(html.indexOf('(78 sec)') < html.indexOf('a cat'), 'the time is not beside the name');
});

test('both image tools wear the yellow words, under their new names', () => {
  // 11 Dec: the tools were renamed and the row's name test was still `imagegen$`, so an
  // edit (and a create) drew no step, no Queued and no time — the operator spotted it the
  // first time an edit ran. The name is the contract: any of the three spellings.
  for (const name of ['imagegen', 'imagegen_create', 'imagegen_edit']) {
    const page = reset([
      { id: 'a1', type: 'assistant', completed: false, created: 1, parts: [{ type: 'tool', id: 't1', name, status: 'running', input: { prompt: 'a cat' } }] },
    ]);
    state.busy = true;
    state.comfyProgress = { step: 3, steps: 9, node: '58' };
    renderTranscript();
    assert.match(page.innerHTML, /Generating \[###-------\]/, `${name} lost the renderer's step`);
  }

  const page = reset([
    {
      id: 'a1',
      type: 'assistant',
      completed: true,
      created: 1,
      parts: [
        {
          type: 'tool',
          id: 't1',
          name: 'imagegen_edit',
          status: 'completed',
          input: { images: ['.project/art/base.png', '.project/art/ref.png'], prompt: 'keep <image1> as it is' },
          output: 'Edited in 194.2s at 2160×1216 and saved to .project/art/edit.png (seed 7).',
        },
      ],
    },
  ]);
  state.busy = false;
  state.comfyProgress = null;
  renderTranscript();
  const html = page.innerHTML;
  assert.match(html, /state-pill ok/, 'a finished edit has no green chip');
  assert.match(html, /\(194 sec\)/, 'a finished edit does not say how long it took');
  assert.match(html, /class="tool-target"[^>]*>keep &lt;image1&gt; as it is</, 'the row does not show the edit prompt');
  assert.doesNotMatch(html, />base\.png \+ 1 reference</, 'the row still names the source picture');
  assert.match(html, /class="tool-open state-pill ok"[^>]*data-open-file="\.project\/art\/edit\.png"/);
  assert.match(html, />open<\/button>/, 'the finished edit has no Open chip');
  assert.match(html, /class="tool-get state-pill ok"[^>]*data-get-file="\.project\/art\/edit\.png"/, 'the finished edit has no Get chip');
  assert.match(html, />get<\/button>/, 'the Get chip is not a button');
  assert.ok(
    html.indexOf('class="tool-open') < html.indexOf('class="tool-target"'),
    'the Open chip is not before the prompt',
  );
  assert.ok(
    html.indexOf('class="tool-open') < html.indexOf('class="tool-get') &&
      html.indexOf('class="tool-get') < html.indexOf('class="tool-target"'),
    'the Get chip is not between Open and the prompt',
  );
});

test('a finished imagegen card without a saved file gets no Open or Get chip', () => {
  const page = reset([
    {
      id: 'a1',
      type: 'assistant',
      completed: true,
      created: 1,
      parts: [
        {
          type: 'tool',
          id: 't1',
          name: 'imagegen_create',
          status: 'failed',
          failed: true,
          input: { prompt: 'a cat' },
          output: 'The render failed. (2.0s)',
        },
      ],
    },
  ]);
  state.busy = false;
  renderTranscript();
  assert.doesNotMatch(page.innerHTML, /data-open-file=/, 'a failed render offered an Open chip');
  assert.doesNotMatch(page.innerHTML, /data-get-file=/, 'a failed render offered a Get chip');
  const app = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  assert.match(app, /data-open-file/, 'the Open chip has no click handler');
  assert.match(app, /data-get-file/, 'the Get chip has no click handler');
  const menu = fs.readFileSync(new URL('../web/context-menu.js', import.meta.url), 'utf8');
  assert.match(menu, /export async function openProjectFile/, 'the chip cannot reuse the file opener');
});

test('a download draws the bytes, percentage and speed it has', () => {
  const page = reset([
    { id: 'a1', type: 'assistant', completed: false, created: 1, parts: [{ type: 'tool', id: 't1', name: 'synabrowse_download', status: 'running', input: { url: 'https://example.com/file.zip' } }] },
  ]);
  state.busy = true;
  // 4.5 GB of 13.2 GB at 5 MB/s: one cell of the ten-cell bar still has every number beside it.
  state.downloadLive = {
    id: 'd1',
    name: 'file.zip',
    received: 4.5 * 1024 * 1024 * 1024,
    total: 14132270197,
    state: 'inProgress',
    speed: 5 * 1024 * 1024,
    at: Date.now(),
  };
  renderTranscript();
  assert.match(
    page.innerHTML,
    /Downloading \[###-------\] 4\.5 GB \/ 13\.2 GB · 34% · 5\.0 MB\/s/,
    'the row is missing one of its bytes, percentage or speed',
  );

  // Total unknown, speed still measured: show what exists and omit the rest.
  state.downloadLive = {
    id: 'd1',
    name: 'file.zip',
    received: 512 * 1024,
    total: 0,
    state: 'inProgress',
    speed: 256 * 1024,
    at: Date.now(),
  };
  renderTranscript();
  assert.match(page.innerHTML, /Downloading 512 KB · 256 KB\/s/, 'unknown total hid the current size or speed');
  assert.doesNotMatch(page.innerHTML, /512 KB \/ · /, 'an unknown total was drawn as a value');

  // Speed unknown, total known: sizes and percentage still show, without a made-up rate.
  state.downloadLive = { id: 'd1', name: 'file.zip', received: 300, total: 1000, state: 'inProgress', speed: null, at: Date.now() };
  renderTranscript();
  assert.match(page.innerHTML, /Downloading \[###-------\] 300 B \/ 1000 B · 30%</, 'missing speed hid the sizes');
  assert.doesNotMatch(page.innerHTML, /\d+(?:\.\d+)? (?:B|KB|MB|GB)\/s/, 'a missing speed was drawn as a rate');

  state.downloadLive = null;
  renderTranscript();
  assert.match(page.innerHTML, /Downloading<\/span>/, 'a download with no bytes does not say its state');
});

test('an echoed steer stays above the pane until a step follows it', () => {
  // The engine's echo arrives while the model is reading the steer. Its message trails
  // the live assistant step, so the transcript puts it before the pane — never under it.
  const page = reset([
    { id: 'a1', type: 'assistant', completed: false, created: 1, parts: [{ type: 'text', text: 'Working on it.' }] },
    { id: 's1', type: 'user', created: 2, text: '[steer 10:00:00] stop the wetness' },
  ]);
  state.busy = true;
  state.sessionTrace = { key: 'sess:ses_test', stream: { kind: 'think', text: 'model thinking now' } };
  steerStore('ses_test').pending = [];
  renderTranscript();
  const html = page.innerHTML;
  assert.equal((html.match(/stop the wetness/g) || []).length, 1, 'the sentence is drawn twice');
  assert.doesNotMatch(html, /is-steer is-pending/, 'an echoed steer still breathes');
  assert.doesNotMatch(html, /steer-dot/, 'an echoed steer still shows its dot');
  assert.ok(html.indexOf('Working on it.') < html.indexOf('stop the wetness'), 'the work it interrupted is not above it');
  assert.ok(
    html.indexOf('stop the wetness') < html.indexOf('model thinking now'),
    'the echoed steer fell below the thinking pane',
  );

  // The step after it lands: the steer is ordinary history before that step.
  steerStore('ses_test').pending = [];
  state.busy = false;
  state.sessionTrace = { key: '', stream: null };
  state.messages = [
    { id: 'a1', type: 'assistant', completed: true, created: 1, parts: [{ type: 'text', text: 'Working on it.' }] },
    { id: 's1', type: 'user', created: 2, text: '[steer 10:00:00] stop the wetness' },
    { id: 'a2', type: 'assistant', completed: false, created: 3, parts: [{ type: 'text', text: 'Then the config is the author\'s.' }] },
  ];
  renderTranscript();
  const after = page.innerHTML;
  assert.equal((after.match(/stop the wetness/g) || []).length, 1, 'the sentence is drawn twice after the handover');
  assert.ok(after.indexOf('stop the wetness') < after.indexOf('Then the config'), 'the read steer is not above the next step');
});

test('two steers being read both stay above the thinking pane, echoed or still waiting', () => {
  // The engine may record the first steer while the second is still queued. Neither may
  // drop below the pane in the gap before the model's next step (reported 16 Dec).
  const page = reset([
    { id: 'a1', type: 'assistant', completed: false, created: 1, parts: [{ type: 'text', text: 'Working on it.' }] },
    { id: 's1', type: 'user', created: 2, text: '[steer 10:00:00] stop the wetness' },
  ]);
  state.busy = true;
  state.sessionTrace = { key: 'sess:ses_test', stream: { kind: 'think', text: 'model thinking now' } };
  steerStore('ses_test').pending = [
    { id: 'local-steer-2', type: 'user', created: 3, pending: true, text: '[steer 10:00:01] also the taps' },
  ];
  renderTranscript();
  const html = page.innerHTML;
  assert.equal((html.match(/stop the wetness/g) || []).length, 1, 'the echoed steer is drawn twice');
  assert.equal((html.match(/also the taps/g) || []).length, 1, 'the waiting steer is drawn twice');
  assert.ok(
    html.indexOf('stop the wetness') < html.indexOf('also the taps'),
    'the echoed steer is below the waiting one',
  );
  assert.ok(
    html.indexOf('also the taps') < html.indexOf('model thinking now'),
    'a steer fell below the thinking pane',
  );
  assert.equal((html.match(/is-steer is-pending/g) || []).length, 1, 'the wrong steer is breathing');

  // The second echo lands: both steers keep their place, neither one breathing.
  steerStore('ses_test').pending = [];
  state.messages = [
    ...state.messages,
    { id: 's2', type: 'user', created: 4, text: '[steer 10:00:01] also the taps' },
  ];
  renderTranscript();
  const both = page.innerHTML;
  assert.equal((both.match(/stop the wetness/g) || []).length, 1, 'the first echo is drawn twice');
  assert.equal((both.match(/also the taps/g) || []).length, 1, 'the second echo is drawn twice');
  assert.ok(
    both.indexOf('stop the wetness') < both.indexOf('also the taps') &&
      both.indexOf('also the taps') < both.indexOf('model thinking now'),
    'the echoed steers are not both above the pane in order',
  );
  assert.doesNotMatch(both, /is-steer is-pending/, 'an echoed steer is breathing');
});

test('a waiting steer belongs to its chat and is still above the pane after switching away and back', () => {
  const page = reset([
    { id: 'a1', type: 'assistant', completed: false, created: 1, parts: [{ type: 'text', text: 'Working on it.' }] },
  ]);
  state.busy = true;
  state.sessionTrace = { key: 'sess:ses_test', stream: { kind: 'think', text: 'model thinking now' } };
  steerStore('ses_test').pending = [
    { id: 'local-steer-1', type: 'user', created: Date.now(), pending: true, text: '[steer 10:00:00] stop the wetness' },
  ];
  renderTranscript();
  assert.ok(page.innerHTML.indexOf('stop the wetness') < page.innerHTML.indexOf('model thinking now'), 'the steer is not above its pane');

  // Switch away: the other chat must not inherit the steer.
  state.sessionId = 'ses_other';
  state.messages = [{ id: 'u2', type: 'user', created: 1, text: 'another project' }];
  state.busy = false;
  state.sessionTrace = { key: '', stream: null };
  state.renderSig = '';
  renderTranscript();
  assert.match(page.innerHTML, /another project/);
  assert.doesNotMatch(page.innerHTML, /stop the wetness/, 'the steer followed the operator to another chat');

  // Return before the engine has read it: the note is still on the chat that owns it.
  state.sessionId = 'ses_test';
  state.messages = [
    { id: 'a1', type: 'assistant', completed: false, created: 1, parts: [{ type: 'text', text: 'Working on it.' }] },
  ];
  state.busy = true;
  state.sessionTrace = { key: 'sess:ses_test', stream: { kind: 'think', text: 'model thinking now' } };
  state.renderSig = '';
  renderTranscript();
  const back = page.innerHTML;
  assert.match(back, /stop the wetness/, 'the waiting steer disappeared after switching back');
  assert.match(back, /is-steer is-pending/, 'the returned steer lost its waiting state');
  assert.ok(back.indexOf('stop the wetness') < back.indexOf('model thinking now'), 'the returned steer fell below the pane');
});

test('every renderer state is one yellow word, and only a step earns a bar', () => {
  const card = (phase, progress) => {
    const page = reset([
      { id: 'a1', type: 'assistant', completed: false, created: 1, parts: [{ type: 'tool', id: 't1', name: 'imagegen', status: 'running', input: { prompt: 'a cat' } }] },
    ]);
    state.busy = true;
    state.comfyPhase = phase;
    state.comfyProgress = progress;
    renderTranscript();
    const html = page.innerHTML;
    const word = (/class="tool-live"[^>]*>([^<]*)</.exec(html) || [])[1] || '';
    return { html, word };
  };
  assert.equal(card('starting', null).word, 'Starting', 'a renderer coming up does not say Starting');
  assert.equal(card('queued', null).word, 'Queued', 'a queued render does not say Queued');
  assert.equal(card('generating', null).word, 'Rendering', 'a render with no step count does not say Rendering');
  assert.equal(card('idle', null).word, 'Drawing', 'a running call on an idle renderer does not say Drawing');
  // The bar appears only with a number, and it is the same element.
  const bar = card('generating', { step: 3, steps: 9, node: '58' });
  assert.match(bar.word, /Generating \[###-------\]/, 'the sampler step is not the bar');
  assert.equal((bar.html.match(/tool-live/g) || []).length, 1, 'a second live element was drawn');
});

test('a download names the browser’s own states', () => {
  const card = (download) => {
    const page = reset([
      { id: 'a1', type: 'assistant', completed: false, created: 1, parts: [{ type: 'tool', id: 't1', name: 'synabrowse_download', status: 'running', input: { url: 'https://example.com/f.zip' } }] },
    ]);
    state.busy = true;
    state.downloadLive = download;
    renderTranscript();
    const html = page.innerHTML;
    return (/class="tool-live"[^>]*>([^<]*)</.exec(html) || [])[1] || '';
  };
  assert.equal(card({ name: 'f.zip', received: 0, total: 0, state: 'starting' }), 'Starting 0 B');
  assert.equal(card({ name: 'f.zip', received: 300, total: 1000, state: 'inProgress' }), 'Downloading [###-------] 300 B / 1000 B · 30%');
  // The bytes are all in and the file is being written: a full bar beside Saving is the
  // truth, not an accident.
  assert.equal(card({ name: 'f.zip', received: 1000, total: 1000, state: 'saving' }), 'Saving [##########] 1000 B / 1000 B · 100%');
});

test('a second render at the same time says Queued, not the first one’s progress', () => {
  // 10 Dec: a model sent two renders; both cards wore the first one's bar. The renderer runs
  // one at a time, so only the first card may hold the number.
  const page = reset([
    {
      id: 'a1',
      type: 'assistant',
      completed: false,
      created: Date.now(),
      parts: [
        { type: 'tool', id: 't1', name: 'imagegen', status: 'running', input: { prompt: 'the first' } },
        { type: 'tool', id: 't2', name: 'imagegen', status: 'running', input: { prompt: 'the second' } },
      ],
    },
  ]);
  state.busy = true;
  state.comfyPhase = 'generating';
  state.comfyProgress = { step: 3, steps: 9, kind: 'generating' };
  renderTranscript();
  const html = page.innerHTML;
  assert.equal((html.match(/Generating \[/g) || []).length, 1, 'two cards carry a bar');
  assert.equal((html.match(/Queued/g) || []).length, 1, 'the second card does not say Queued');
});

test('a finished render says how long it took, in whole seconds', () => {
  const page = reset([
    {
      id: 'a1',
      type: 'assistant',
      completed: true,
      created: Date.now(),
      parts: [
        {
          type: 'tool',
          id: 't1',
          name: 'imagegen',
          status: 'completed',
          input: { prompt: 'a bunny' },
          output: 'Rendered in 77.6s at 1440×1440 and saved to .project/art/test_00-09-05.png (seed 1).',
        },
      ],
    },
  ]);
  state.busy = false;
  renderTranscript();
  assert.match(page.innerHTML, /\(78 sec\)/, 'the render has no duration on it');
  assert.match(page.innerHTML, /class="tool-took"/, 'the duration is not in its own element');

  // A running render has no number yet, and no invented one.
  state.messages[0].parts[0].status = 'running';
  state.busy = true;
  state.comfyPhase = 'generating';
  renderTranscript();
  assert.doesNotMatch(page.innerHTML, /tool-took/, 'a running render claims a duration');
});

// 21 Dec: the finished download puts plain white totals after the bold call name —
// "(2.0MB, 4s)" — then the file name, with the green Done chip on the right.
test('a finished download says its total size and duration before the file name', () => {
  const page = reset([
    {
      id: 'a1',
      type: 'assistant',
      completed: true,
      created: Date.now(),
      parts: [
        {
          type: 'tool',
          id: 't1',
          name: 'synapse-browser_download',
          status: 'completed',
          input: { url: 'https://example.com/f.zip' },
          output: 'Downloaded f.zip (2.0 MB) to .project/downloads/f.zip in 4.2s. In the chat, cite it as [f.zip](x).',
        },
      ],
    },
  ]);
  state.busy = false;
  renderTranscript();
  assert.match(
    page.innerHTML,
    /<span class="tool-name">SynaBrowse · Download<\/span>\s*<span class="tool-live download-summary" data-live="download"[^>]*>\(2\.0MB, 4s\)<\/span>\s*<span class="tool-target"[^>]*>f\.zip<\/span>\s*<span class="tool-state state-pill ok tool-download-done">Done<\/span>/,
    'the finished download does not read Download, (size, time), filename and Done after its name',
  );
  assert.doesNotMatch(page.innerHTML, />Downloaded<|tool-took/, 'the old label or a second duration is still drawn');
  assert.doesNotMatch(
    page.innerHTML,
    /class="tool-target"[^>]*>https:\/\/example\.com\/f\.zip/,
    'the finished row still leads its target with the request URL',
  );
});
test('a worker’s image call opens like the chat card, and shows the prompt it edits', async () => {
  const { renderTrace } = await import('../web/traces.js');
  const note = {
    at: 10,
    text: 'synapse-imagegen_imagegen_edit',
    tool: {
      id: 'c1',
      name: 'synapse-imagegen_imagegen_edit',
      target: 'synapse-imagegen_imagegen_edit',
      file: '',
      input: JSON.stringify({ images: ['.project/art/base.png', '.project/art/ref.png'], prompt: 'keep <image1> as it is' }),
      output: 'Edited in 118.6s at 1440×2160 and saved to .project/art/x.png (seed 9).',
    },
  };
  const html = renderTrace({ key: 'k-img', role: 'designer', task: 't1', startedAt: 1, finishedAt: 2, notes: [note] });
  // 11 Dec: the worker's row repeated the raw tool id as the target and had no body. Now the
  // target is what the call is about, the time rides the head, and the card opens.
  assert.match(html, /class="tool-target"[^>]*>keep &lt;image1&gt; as it is</, 'the row does not show the edit prompt');
  assert.doesNotMatch(html, />base\.png \+ 1 reference</, 'the row still names the source picture');
  assert.match(html, />imagegen_edit</, 'the head still shows the wire name with its server prefix');
  assert.match(html, /\(119 sec\)/, 'the render time is missing from a worker card');
  assert.match(html, /data-tool-card="[^"]+"/, 'the card cannot be opened');
  assert.match(html, /keep &lt;image1&gt; as it is/, 'the prompt is not in the body');
  assert.match(html, /saved to \.project\/art\/x\.png/, 'the result is not in the body');
  assert.match(html, /data-file="\.project\/art\/x\.png"/, 'the worker card does not name the saved picture');
  assert.match(html, /data-open-file="\.project\/art\/x\.png"/, 'the worker card has no Open chip');
  assert.match(html, />open<\/button>/, 'the worker card Open chip is not a button');
  assert.match(html, /data-get-file="\.project\/art\/x\.png"/, 'the worker card has no Get chip');
  assert.match(html, />get<\/button>/, 'the worker card Get chip is not a button');
  assert.ok(
    html.indexOf('class="tool-open') < html.indexOf('class="tool-target"'),
    'the worker card Open chip is not before the prompt',
  );
  assert.ok(
    html.indexOf('class="tool-open') < html.indexOf('class="tool-get') &&
      html.indexOf('class="tool-get') < html.indexOf('class="tool-target"'),
    'the worker card Get chip is not between Open and the prompt',
  );

  // A finished trace has no live word: nothing is waiting on the renderer any more.
  assert.doesNotMatch(html, /data-live="imagegen"/, 'a finished trace still claims to be drawing');
});

test('a worker’s running image call wears the renderer’s step', async () => {
  const { renderTrace } = await import('../web/traces.js');
  const { state } = await import('../web/state.js');
  const before = state.comfyProgress;
  state.comfyProgress = { step: 3, steps: 9, node: '58' };
  try {
    const html = renderTrace({
      key: 'k-live',
      role: 'designer',
      task: 't1',
      startedAt: 1,
      notes: [{ at: 10, text: 'rendering', tool: { id: 'c2', name: 'synapse-imagegen_imagegen_create', target: 'a cat', file: '' } }],
    });
    assert.match(html, /Generating \[###-------\]/, 'the worker card has no step');
    assert.match(html, /data-live="imagegen"/, 'the step is not in the yellow slot');
  } finally {
    state.comfyProgress = before;
  }
});

test('a read-before-edit refusal wears amber on that edit card, not a red failure or a separate alarm', () => {
  const at = Date.now();
  const message = 'Edit refused: app/ui/index.html changed on disk since you last read it. Read the updated version before editing it again. Nothing was written.';
  const part = {
    id: 'edit-call-1',
    type: 'tool',
    name: 'edit',
    status: 'error',
    input: { path: 'app/ui/index.html', oldString: '<main>', newString: '<main class="new">' },
    error: message,
    failed: false,
    warning: true,
    _k: 'part:edit-call-1',
  };
  const html = renderTool(part);
  assert.match(html, /class="tool-card is-warning"/, 'the refused edit is not tinted as a warning');
  assert.match(html, /class="status-dot warn"/, 'the edit dot is not amber');
  assert.match(html, /class="tool-state state-pill warn"[^>]*title="Edit refused: app\/ui\/index\.html/, 'the warning chip does not explain itself');
  assert.match(html, />Edit refused<\/span>/, 'the node does not say what happened');
  assert.match(html, /<pre class="is-warning">Edit refused: app\/ui\/index\.html changed on disk/, 'the wording is not inside the card');
  assert.doesNotMatch(html, /is-error|status-dot err|state-pill err/, 'a refusal to act on a stale copy was painted as a failed tool');

  // Even from an older server that did not normalize warning, the deliberate prefix does not become red.
  const inferred = renderTool({ ...part, warning: undefined, failed: true });
  assert.match(inferred, /is-warning/);
  assert.doesNotMatch(inferred, /is-error|status-dot err|state-pill err/);

  // A genuine broken edit keeps the existing red failure design.
  const broken = renderTool({
    ...part,
    error: 'Could not find oldString in app/ui/index.html. It must match exactly.',
    failed: true,
    warning: false,
  });
  assert.match(broken, /class="status-dot err"/);
  assert.match(broken, /state-pill err/);
  assert.match(broken, /<pre class="is-error">Could not find oldString/);
  assert.doesNotMatch(broken, /is-warning/);

  const page = reset([
    { id: 'u1', type: 'user', text: 'Add the next page.', created: at - 5000 },
    { id: 'a1', type: 'assistant', created: at - 2000, completed: at, parts: [part] },
  ]);
  renderTranscript();
  const chat = page.innerHTML;
  assert.match(chat, /class="tool-card is-warning"/);
  assert.equal((chat.match(/Edit refused:/g) || []).length, 2, 'the wording appears as chip tooltip and detail, not as an extra chat post');
  assert.doesNotMatch(chat, /msg[^"]*is-warning|toast/, 'the refusal became a chat-wide alert');
});

test('a policy-refused tool card names Synapse, not the operator', () => {
  const part = {
    id: 'shell-call-1',
    type: 'tool',
    name: 'shell',
    status: 'error',
    input: { command: "Get-ChildItem 'F:\\dev\\Synapse\\data\\temp\\x'" },
    error: 'The user declined this tool call',
    failed: true,
    _k: 'part:shell-call-1',
  };
  const before = state.permissionDecisions;
  const beforeMessages = state.messages;
  try {
    state.permissionDecisions = new Map([[
      'shell-call-1',
      {
        toolCallId: 'shell-call-1',
        effect: 'deny',
        asked: false,
        decidedBy: 'harness',
        outside: true,
        scope: 'temp',
        reason: "That is Synapse's own temp folder; models may not read or write there.",
      },
    ]]);
    const html = renderTool(part);
    assert.doesNotMatch(html, /user declined this tool call/i, 'the engine’s generic line is still shown');
    assert.match(html, /Synapse refused this tool call: That is Synapse&#39;s own temp folder; models may not read or write there\./);
    assert.match(html, /title="Synapse refused this tool call: That is Synapse&#39;s own temp folder/,
      'the Refused pill still hides the reason');
    assert.match(html, /<pre class="is-error">Synapse refused this tool call:/, 'the red detail is not corrected');
    assert.match(html, />Refused<\/span>/, 'the state pill still calls a denial a failure');
    assert.doesNotMatch(html, />Failed<\/span>/);

    // The operator's own refusal keeps a true sentence, with the reason they typed.
    state.permissionDecisions = new Map([[
      'shell-call-1',
      { ...state.permissionDecisions.get('shell-call-1'), effect: 'deny', asked: true, decidedBy: 'operator', note: 'Use the project scratch folder.' },
    ]]);
    const mine = renderTool(part);
    assert.match(mine, /You declined this tool call\. Use the project scratch folder\./);
    assert.doesNotMatch(mine, /Synapse refused/);
    assert.match(mine, />Refused<\/span>/, 'the operator’s denial is not a refusal either');

    // With the decision gone (after a server restart) the engine's sentence is the
    // fallback only when the transcript has no harness note for the call either.
    state.permissionDecisions = new Map();
    assert.match(renderTool(part), /The user declined this tool call/);

    // The harness note stored right after the call still says who refused and why.
    const at = 1_700_000_000_000;
    state.messages = [
      { id: 'a1', type: 'assistant', parts: [{ ...part, endedAt: at }] },
      {
        id: 's1', type: 'synthetic', description: 'permission refused', created: at + 14,
        text: "That is Synapse's own temp folder, not yours — nothing of a model's belongs there and nothing in it is kept. A command that needs a temp directory writes into your project.",
      },
    ];
    const recovered = renderTool({ ...part, endedAt: at });
    assert.match(recovered, /Synapse refused this tool call: That is Synapse&#39;s own temp folder, not yours/);
    assert.match(recovered, />Refused<\/span>/, 'the recovered refusal is not marked Refused');
  } finally {
    state.permissionDecisions = before;
    state.messages = beforeMessages;
  }
});

test('a worker’s refused edit is an amber tool card with the wording inside', () => {
  const message = 'Edit refused: app/ui/index.html changed on disk since you last read it. Read the updated version before editing it again. Nothing was written.';
  const html = renderTrace({
    key: 'k-guard',
    role: 'coder-1',
    task: 't1',
    startedAt: 1,
    finishedAt: 2,
    notes: [{
      at: 2,
      text: 'editing app/ui/index.html',
      tool: {
        id: 'c-guard',
        name: 'edit',
        target: 'app/ui/index.html',
        input: JSON.stringify({ path: 'app/ui/index.html', oldString: '<main>', newString: '<main class="new">' }),
        output: '',
        error: message,
        warning: true,
      },
    }],
  });
  assert.match(html, /class="tool-card trace-card is-warning"/);
  assert.match(html, /class="status-dot warn"[^>]*aria-label="edit refused"/);
  assert.match(html, /<pre class="is-warning">Edit refused: app\/ui\/index\.html changed on disk/);
  assert.doesNotMatch(html, /is-error|status-dot err|state-pill err/);
});

test('a compaction appears on its first delta without resetting the render guard', () => {
  const at = Date.now();
  const page = reset([
    { id: 'u1', type: 'user', text: 'go', created: at },
    { id: 'c1', type: 'compaction', created: at + 1, raw: { status: 'running' } },
  ]);
  renderTranscript();
  assert.doesNotMatch(page.innerHTML, /Compacting|Compacted/, 'the admitted job was drawn before work began');
  noteCompactionLifecycle({ type: EV.compactionStarted, sessionId: 'ses_test', compactionId: 'c1' }, at + 2);
  renderTranscript();
  assert.doesNotMatch(page.innerHTML, /Compacting|Compacted/, 'the start event itself drew a card');
  noteCompactionLifecycle({ type: EV.compactionDelta, sessionId: 'ses_test', compactionId: 'c1' }, at + 5000);
  renderTranscript();
  assert.match(page.innerHTML, /<span class="tool-name">Compacting<\/span>/, 'the first delta did not draw the card');
  assert.match(page.innerHTML, /data-compact-since="\d+"/, 'the running card has no clock');
});

test('a server that predates compactionId still settles the newest running row', () => {
  const at = Date.now();
  const messages = [{ id: 'c1', type: 'compaction', created: at, raw: { status: 'running' } }];
  const page = reset(messages);
  noteCompactionLifecycle({ type: EV.compactionDelta, sessionId: 'ses_test' }, at + 1000);
  renderTranscript();
  assert.match(page.innerHTML, /Compacting<\/span>/);
  noteCompactionLifecycle({ type: EV.compactionFailed, sessionId: 'ses_test', raw: { data: { error: { message: 'Compaction was interrupted' } } } }, at + 2000);
  renderTranscript();
  assert.match(page.innerHTML, /Compaction failed:<\/span>/);
  assert.match(page.innerHTML, /Compaction was interrupted/);
});

test('a failed compaction says so, shows the engine error in the row, and never says Compacted', () => {
  const at = Date.now();
  const page = reset([{ id: 'c1', type: 'compaction', created: at, raw: { status: 'running' } }]);
  noteCompactionLifecycle({ type: EV.compactionStarted, sessionId: 'ses_test', compactionId: 'c1' }, at);
  noteCompactionLifecycle({ type: EV.compactionDelta, sessionId: 'ses_test', compactionId: 'c1' }, at + 1000);
  const ended = noteCompactionLifecycle(
    { type: EV.compactionFailed, sessionId: 'ses_test', compactionId: 'c1', raw: { data: { error: { message: 'Compaction was interrupted' } } } },
    at + 4000,
  );
  assert.equal(ended.terminal, 'failed');
  renderTranscript();
  const html = page.innerHTML;
  assert.match(html, /class="tool-card is-compact-card is-failed"/, 'the failed card has no failure state');
  assert.match(html, /<span class="tool-name">Compaction failed:<\/span>/, 'the failed card still claimed to have compacted');
  assert.match(html, /tool-name">Compaction failed:<\/span>[\s\S]*tool-target"[^>]*>Compaction was interrupted/, 'the failure name runs into the error without punctuation');
  assert.match(html, /class="tool-target"[^>]*>Compaction was interrupted</, 'the engine error is not visible in the row');
  assert.match(html, /title="Compaction was interrupted"/, 'the full error is not in the tooltip');
  assert.match(html, /class="tool-state state-pill err">failed</);
  assert.doesNotMatch(html, /<span class="tool-name">Compacted<\/span>/);
  assert.equal(state.compaction.terminal.get('c1').durationMs, 3000, 'the clock counts admission instead of work');
});

test('a terminal event settles a compaction before its message has been loaded', () => {
  const page = reset([]);
  const at = Date.now();
  noteCompactionLifecycle({ type: EV.compactionStarted, sessionId: 'ses_test', compactionId: 'c2' }, at);
  noteCompactionLifecycle({ type: EV.compactionDelta, sessionId: 'ses_test', compactionId: 'c2' }, at + 2000);
  noteCompactionLifecycle({ type: EV.compactionEnded, sessionId: 'ses_test', compactionId: 'c2' }, at + 5000);
  const late = [{ id: 'c2', type: 'compaction', created: at, raw: { status: 'running' } }];
  reconcileCompactionMessages(late, at + 5000);
  state.messages = late;
  renderTranscript();
  const html = page.innerHTML;
  assert.match(html, /<span class="tool-name">Compacted<\/span>/, 'a late-loaded running message hid the known ending');
  assert.doesNotMatch(html, /Compacting/);
  assert.match(html, />3s<\/span>/, 'the card lost the duration it watched');
});

test('a sent message waiting for the local server is drawn as the operator’s queued post', () => {
  const at = Date.now();
  const page = reset([
    { id: 'u0', type: 'user', text: 'Earlier request', created: at - 60_000 },
    { id: 'a0', type: 'assistant', created: at - 50_000, completed: at - 49_000, parts: [{ type: 'text', text: 'Earlier answer.' }] },
  ]);
  state.lease = {
    waiting: { server: 'Glia', holder: 'imagegen-ns - your message', kind: 'send', since: at },
    queued: { text: 'Make the toolbar icons consistent\nand close popups on outside clicks', files: [], at },
  };
  state.resourceWait = null;
  state.queuedSend = null;
  renderTranscript();
  let html = page.innerHTML;
  assert.match(html, /class="msg user is-queued" data-msg="user" data-queued-post="1"/);
  assert.match(html, /<span class="msg-queue-state"[^>]*>queued<\/span>/);
  assert.match(html, /Make the toolbar icons consistent\nand close popups on outside clicks/);
  assert.match(html, /data-wait-post="1"/, 'the harness notice is still there');
  assert.ok(html.indexOf('is-queued') > html.indexOf('Earlier answer.'), 'queued post is not at the end');
  assert.ok(html.indexOf('is-queued') < html.indexOf('data-wait-post="1"'), 'queued post comes before the wait notice');

  // Immediate echo while the next pending poll is in flight (and on the old server).
  state.lease = null;
  state.queuedSend = {
    sessionId: 'ses_test',
    text: 'Fresh queued words',
    files: [{ name: 'shot.png', mime: 'image/png' }],
    at: Date.now(),
    confirmed: false,
  };
  state.renderSig = '';
  renderTranscript();
  html = page.innerHTML;
  assert.match(html, /Fresh queued words/);
  assert.match(html, /shot\.png/);
  assert.match(html, /is-queued/);
  assert.doesNotMatch(html, /data-wait-post="1"/, 'no server wait notice has arrived yet');

  // Once the server queue has gone, the local provisional post leaves too.
  state.lease = null;
  state.queuedSend = { ...state.queuedSend, at: Date.now() - 10_000, confirmed: true };
  state.renderSig = '';
  renderTranscript();
  html = page.innerHTML;
  assert.doesNotMatch(html, /Fresh queued words|is-queued/);
  state.lease = null;
  state.queuedSend = null;
});
