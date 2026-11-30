// The harness's notes about background commands: one row each, and one row for a pile.
//
// A model that starts five commands in one step used to put five three-line paragraphs in
// the chat, then five finish reports after them (30 Nov). The steer text itself is the
// model's — it is pinned here against `src/shell-mirror.js`, the one place that writes it —
// and the page's job is to read the path out of it and draw a row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPage } from './fake-page.mjs';
import { mirrorSteer } from '../src/shell-mirror.js';

installPage();
const { state } = await import('../web/state.js');
const { renderTranscript, transcriptWiring, renderMessage, backgroundNoteOf } = await import('../web/transcript.js');
const { chatScrollWiring } = await import('../web/chat-scroll.js');

chatScrollWiring({ renderTranscript, traceOf: () => null, currentRun: () => null, askHost: () => null });
transcriptWiring({ renderRoleActivity() {}, mountAskPost() {}, renderPermissions: () => '', compactPostOf: () => null });

const ids = ['sh_22d627d980022zRSwBwjUaOHFU9', 'sh_22d655fa1002r90qmccXBhjLlm', 'sh_22d6451b5002PjgVN2uNcbvekp'];

/** The message the turn guard sends, exactly as it sends it. */
const steer = (id) => ({ id: `msg_${id}`, type: 'user', created: 1000, text: `[harness] ${mirrorSteer(id)}`, description: 'background' });

const shell = (id, { command, output, exit = 0 }) => ({
  id: `msg_end_${id}`,
  type: 'synthetic',
  created: 2000,
  text: `<shell id="${id}" state="completed" command="${command}">\n${output}\n\nExited with code ${exit}\n</shell>`,
  description: command,
  raw: { metadata: { source: 'shell', shellID: id, state: 'completed', truncated: false, exit } },
});

const reset = (messages) => {
  const page = installPage();
  state.messages = messages;
  state.sessionId = 'ses_test';
  state.earlierCursor = null;
  state.sessionTrace = { key: '', stream: null };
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

const draw = (messages) => {
  const page = reset(messages);
  renderTranscript();
  return page.innerHTML;
};

const cards = (html) => (html.match(/data-tool-card="(background|shell):/g) || []).length;

test('the steer says a command went to the background, and the page reads the path out of it', () => {
  const note = backgroundNoteOf(steer(ids[0]));
  assert.deepEqual(note, { file: `.project/logs/shell-${ids[0]}.out`, name: `shell-${ids[0]}.out` });
  assert.equal(backgroundNoteOf({ type: 'user', text: '[harness] PROHIBITED: not that path' }), null);
  assert.equal(backgroundNoteOf({ type: 'user', text: mirrorSteer(ids[0]) }), null, 'a note without the marker is the operator speaking, not the harness');
});

test('a backgrounded command is one row, not a paragraph', () => {
  const html = renderMessage(steer(ids[0]));
  assert.match(html, /Background task/);
  assert.match(html, /data-tool-toggle="background:msg_sh_22d627d980022zRSwBwjUaOHFU9"/);
  assert.match(html, new RegExp(`<pre>\\.project/logs/shell-${ids[0]}\\.out</pre>`), 'the path is the fold, not the head');
  assert.doesNotMatch(html, /msg-answer/, 'the steer is still drawn as prose');
  assert.doesNotMatch(html, /read it again while the command runs/, 'the model\'s instruction reached the operator');
  assert.doesNotMatch(html, /×1/, 'a single command is not a group');
});

test('five commands started in one step are one row that says five', () => {
  const html = draw([
    { id: 'm0', type: 'user', text: 'go', created: 500 },
    ...ids.map((id, i) => ({ ...steer(id), created: 1000 + i })),
    { id: 'm9', type: 'assistant', created: 3000, completed: true, parts: [{ type: 'text', text: 'Started them.' }] },
  ]);
  assert.equal(cards(html), 1, 'five notes were drawn as five cards');
  assert.match(html, /Background task/);
  assert.match(html, /×3/, 'the count is missing');
  assert.equal((html.match(/data-msg="synapse"/g) || []).length, 1, 'the merged rows were still drawn');
  for (const id of ids) assert.match(html, new RegExp(`shell-${id}\\.out`), `${id} is not in the fold`);
});

test('a note with something else between is its own row', () => {
  const html = draw([
    steer(ids[0]),
    { id: 'm5', type: 'assistant', created: 1500, completed: true, parts: [{ type: 'text', text: 'Working.' }] },
    steer(ids[1]),
  ]);
  assert.equal(cards(html), 2, 'notes that are not one after another were merged');
  assert.doesNotMatch(html, /×2/);
});

test('finished commands pile the same way, and say how many failed', () => {
  const command = (name) => `powershell -NoProfile -ExecutionPolicy Bypass -File "C:\\p\\${name}"`;
  const html = draw([
    shell(ids[0], { command: command('a.ps1'), output: 'ok' }),
    shell(ids[1], { command: command('b.ps1'), output: 'boom', exit: 1 }),
    shell(ids[2], { command: command('c.ps1'), output: '', exit: 1 }),
  ]);
  assert.equal(cards(html), 1);
  assert.match(html, /Shell finished/);
  assert.match(html, /×3/);
  assert.match(html, /2 failed/, 'the pill does not say what went wrong');
  assert.match(html, /a\.ps1 — Finished/);
  assert.match(html, /b\.ps1 — Exit 1/);
  assert.match(html, /c\.ps1 — Exit 1/);
});

test('every other harness note is still a paragraph', () => {
  const html = draw([
    { id: 'm1', type: 'user', created: 1000, text: '[harness] The lease is over. Call lease to keep the screen.' },
  ]);
  assert.match(html, /Synapse · harness/);
  assert.match(html, /The lease is over/);
  assert.equal(cards(html), 0);
});
