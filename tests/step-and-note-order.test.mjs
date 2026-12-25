// Where the stepped things land in a post: the interrupted step where it happened, and a
// trailing background note above the thinking pane rather than under it.
//
// Both were reported together (4 Dec): a red "Step interrupted" sat at the bottom of a
// whole turn, under work it never saw, and a "Background task" row — which arrives *after*
// the last step — was drawn below the pane, which nothing may be.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPage } from './fake-page.mjs';

const page = installPage();
const { state } = await import('../web/state.js');
const { renderTranscript, transcriptWiring } = await import('../web/transcript.js');
const { chatScrollWiring } = await import('../web/chat-scroll.js');

chatScrollWiring({ renderTranscript, traceOf: () => null, currentRun: () => null, askHost: () => null });
transcriptWiring({ renderRoleActivity() {}, mountAskPost() {}, renderPermissions: () => '', compactPostOf: () => null });

const backgroundNote = (id, created) => ({
  id,
  type: 'user',
  created,
  text:
    '[harness] The engine moved that command to the background. Its output is being copied to ' +
    `.project/logs/shell-${id}.out — read that file, and read it again while the command runs; ` +
    'do not end the turn waiting.',
});

function reset(messages, { live = false, alarms = [] } = {}) {
  state.messages = messages;
  state.sessionId = 'ses_test';
  state.busy = live;
  state.sessionTrace = live
    ? { key: 'sess:ses_test', stream: { kind: 'think', text: 'thinking about the next step', ended: false } }
    : { key: '', stream: null };
  state.traces = new Map();
  state.turnNotes = [];
  state.forms = [];
  state.permissions = [];
  state.runs = new Map();
  state.open = new Set();
  state.errors = [];
  state.alarms = alarms;
  state.timers = [];
  state.leases = new Map();
  state.compactPost = null;
  state.renderSig = '';
  page.el('transcript').innerHTML = '';
  renderTranscript();
  return page.el('transcript').innerHTML;
}

test('an aborted step wears the compaction row in red, where it happened', () => {
  const html = reset([
    { id: 'u1', type: 'user', created: 10, text: 'go on' },
    {
      id: 'a1',
      type: 'assistant',
      created: 20,
      completed: 21,
      error: 'Step interrupted',
      raw: { error: { type: 'aborted', message: 'Step interrupted' } },
      parts: [{ type: 'tool', id: 'call_1', name: 'shell', status: 'error', output: 'refused' }],
    },
    {
      id: 'a2',
      type: 'assistant',
      created: 30,
      completed: 31,
      parts: [{ type: 'text', text: 'Carried on after it.' }],
    },
  ]);
  assert.match(html, /Step interrupted/, 'the record is kept');
  assert.doesNotMatch(html, /msg-error/, 'an aborted step is not a failure of the turn');
  // The same row the compaction wears, in red: it is a thing that happened at a step,
  // not a note about the turn (6 Dec).
  assert.match(html, /class="tool-card is-interrupt-card"/, 'not a bare line');
  assert.match(html, /status-dot err/, 'the dot is red');
  assert.match(html, /class="tool-name">Step interrupted</);
  const step = html.indexOf('Step interrupted');
  const later = html.indexOf('Carried on after it.');
  assert.ok(step >= 0 && later > step, 'it sits before the work that came after it');
});

test('the interrupted row says what the record holds: a reason, and how long it ran', () => {
  // The engine sometimes states the reason in its own message ("aborted by user"); when
  // it does, the row prints it. The step's running time is always there.
  const html = reset([
    { id: 'u1', type: 'user', created: 10, text: 'go on' },
    {
      id: 'a1',
      type: 'assistant',
      created: 20,
      completed: 20 + 71_000,
      error: 'Interrupted by user',
      raw: {
        error: { type: 'aborted', message: 'Interrupted by user' },
        time: { created: 20, completed: 20 + 71_000 },
      },
      parts: [],
    },
  ]);
  assert.match(html, /class="tool-name">Step interrupted</, 'the row keeps its name');
  assert.match(html, /class="tool-target">Interrupted by user · 1m 11s</, 'the reason and how long it ran');
});

test('a step a refusal cut has no "Step interrupted" row: the refusal is the explanation', () => {
  // The refusal row names the call and says why; a second red row saying "Step interrupted"
  // read as two faults for one call (7 Dec). The refusal's own row stays.
  const html = reset(
    [
      { id: 'u1', type: 'user', created: 10, text: 'go on' },
      {
        id: 'a1',
        type: 'assistant',
        created: 20,
        completed: 21,
        error: 'Step interrupted',
        raw: { error: { type: 'aborted', message: 'Step interrupted' } },
        parts: [{ type: 'tool', id: 'call_1', name: 'shell', status: 'error', output: '' }],
      },
    ],
    {
      alarms: [
        {
          at: 25,
          sessionId: 'ses_test',
          prohibited: true,
          action: 'shell',
          paths: ['[IO.File]::OpenRead($path)'],
          note: '',
        },
      ],
    },
  );
  assert.doesNotMatch(html, /Step interrupted/, 'the row is not drawn for a refused call');
  assert.match(html, /PROHIBITED/, 'the refusal itself is still said');
});

test('the refusal note alone is enough: no alarm needed to explain the cut step', () => {
  // A page reloaded after the refusal has the note in the transcript and no alarm of its
  // own; the step is still explained, and still not called an interruption.
  const html = reset([
    { id: 'u1', type: 'user', created: 10, text: 'go on' },
    {
      id: 'a1',
      type: 'assistant',
      created: 20,
      completed: 21,
      error: 'Step interrupted',
      raw: { error: { type: 'aborted', message: 'Step interrupted' } },
      parts: [],
    },
    { id: 'i1', type: 'idle', created: 30 },
    { id: 's1', type: 'synthetic', created: 35, description: 'PROHIBITED', text: 'PROHIBITED: this path is not yours.' },
  ]);
  assert.doesNotMatch(html, /Step interrupted/, 'the note explains it as well as the alarm does');
  assert.match(html, /PROHIBITED/);
});

test('a refused step in a longer turn does not leave Step interrupted at the end of its post', () => {
  // The refusal interrupted one step, not the job: the model tried another path and
  // finished. The failed step merged into the same post as the healthy step before it,
  // which must not turn its explained error back into a red verdict on the whole post.
  const html = reset(
    [
      { id: 'u1', type: 'user', created: 10, text: 'make the PDF' },
      {
        id: 'a1',
        type: 'assistant',
        created: 15,
        completed: 19,
        parts: [
          { type: 'reasoning', text: 'checking the script' },
          { type: 'tool', id: 'call_1', name: 'shell', status: 'completed', output: 'ok' },
        ],
      },
      {
        id: 'a2',
        type: 'assistant',
        created: 20,
        completed: 21,
        error: 'Step interrupted',
        raw: { error: { type: 'aborted', message: 'Step interrupted' } },
        parts: [
          { type: 'reasoning', text: 'fixing the path' },
          {
            type: 'tool',
            id: 'call_2',
            name: 'shell',
            status: 'error',
            error: 'The user declined this tool call',
            output: '',
          },
        ],
      },
      {
        id: 'a3',
        type: 'assistant',
        created: 30,
        completed: 40,
        parts: [{ type: 'text', text: 'Finished the job another way.' }],
      },
    ],
    {
      alarms: [
        {
          at: 22,
          sessionId: 'ses_test',
          prohibited: true,
          action: 'shell',
          paths: ['[Text.UTF8Encoding]::new($false) | Set-Content ...'],
          note: '',
        },
      ],
    },
  );
  assert.doesNotMatch(html, /Step interrupted/, 'the refusal is not relabelled as an interruption');
  assert.doesNotMatch(html, /class="msg-error"/, 'the explained error is not drawn at the end of the turn');
  assert.match(html, /PROHIBITED/, 'the refusal itself is still shown');
  assert.match(html, /Finished the job another way\./, 'the work that followed is still shown');
});

test('a step that really failed keeps the red block, still in its place', () => {
  const html = reset([
    { id: 'u1', type: 'user', created: 10, text: 'go on' },
    {
      id: 'a1',
      type: 'assistant',
      created: 20,
      completed: 21,
      error: 'The provider returned 500',
      parts: [],
    },
    { id: 'a2', type: 'assistant', created: 30, completed: 31, parts: [{ type: 'text', text: 'After it.' }] },
  ]);
  assert.match(html, /msg-error/, 'a real failure is red');
  assert.match(html, /The provider returned 500/);
  // One copy only: the message-level block is not drawn again at the end of the turn.
  assert.equal((html.match(/The provider returned 500/g) || []).length, 1);
});

test('a trailing background note is drawn above the pane, never under it', () => {
  const html = reset(
    [
      { id: 'u1', type: 'user', created: 10, text: 'start it' },
      { id: 'a1', type: 'assistant', created: 20, completed: null, parts: [{ type: 'text', text: 'Starting.' }] },
      backgroundNote('n1', 30),
    ],
    { live: true },
  );
  const pane = html.indexOf('trace-flow-body');
  assert.ok(pane > 0, 'the pane is drawn');
  const note = html.indexOf('Background task');
  assert.ok(note > 0, 'the note is drawn');
  assert.ok(note < pane, 'the note is above the pane, not below it');
  // And it is inside the post, not a post of its own after it.
  const post = html.lastIndexOf('data-msg="assistant"', note);
  assert.ok(post >= 0, 'the note belongs to the assistant post');
});

// The one break in the green rule: before the statement a finished turn stopped on.
// Everything above it is work; the closing words get their own segment, and a live turn
// has none, so nothing breaks while it works (5 Dec).
test('a finished turn breaks the rule before its closing statement', () => {
  const html = reset([
    { id: 'u1', type: 'user', created: 10, text: 'do it' },
    {
      id: 'a1',
      type: 'assistant',
      created: 20,
      completed: 40,
      parts: [
        { type: 'reasoning', text: 'thinking it through' },
        { type: 'tool', id: 'call_1', name: 'shell', status: 'completed', output: 'ok' },
        { type: 'text', text: 'Done — the file is written.' },
      ],
    },
  ]);
  assert.match(html, /class="msg-work"/, 'the work is its own segment');
  assert.match(html, /msg-answer is-answer is-closing/, 'and the closing statement is marked');
  const work = html.indexOf('class="msg-work"');
  const closing = html.indexOf('is-closing');
  assert.ok(work >= 0 && closing > work, 'the closing statement comes after the work');

  // A live turn is still working: its text is not a closing statement.
  const live = reset(
    [
      { id: 'u1', type: 'user', created: 10, text: 'do it' },
      {
        id: 'a1',
        type: 'assistant',
        created: 20,
        completed: null,
        parts: [{ type: 'tool', id: 'call_2', name: 'shell', status: 'completed', output: 'ok' }, { type: 'text', text: 'Trying.' }],
      },
    ],
    { live: true },
  );
  assert.doesNotMatch(live, /is-closing/, 'nothing closes while the turn runs');
  assert.doesNotMatch(live, /class="msg-work"/, 'and the rule is not broken for it');
});
