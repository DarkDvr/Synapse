// A tool card that names a file can open it, wherever the card is drawn.
//
// The right-click menu offers Open File and Open Folder only when the card carries the
// path (`data-file`). A worker's card is polled as a name and a target, so the path was
// never there and the menu fell back to "Select All" on a read that had just opened a
// picture (reported 29 Nov, a `read` of `.project/shots/t6c-capture-attempt.png`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPage } from './fake-page.mjs';

installPage();
const { state } = await import('../web/state.js');
const { toolFile, toolGeneratedImage } = await import('../web/format.js');
const { tracesWiring, renderTrace } = await import('../web/traces.js');
const { fileTargetAt } = await import('../web/context-menu.js');

tracesWiring({ renderTranscript() {} });

const PNG = 'F:\\dev\\Synapse.Projects\\glia\\.project\\shots\\t6c-capture-attempt.png';

test('a read call names its file, from the arguments and not the label', () => {
  assert.equal(toolFile({ name: 'read', input: { path: PNG } }), PNG);
  assert.equal(toolFile({ name: 'write', input: { filePath: 'src/app.js' } }), 'src/app.js');
  // A shell command is not a file, however file-shaped its words look.
  assert.equal(toolFile({ name: 'shell', input: { command: 'type README.md' } }), '');
  // A ticket title is not a file either.
  assert.equal(toolFile({ name: 'read', title: 'read the settings page' }), '');
});

test('an imagegen card names the picture it saved, and only when it made one', () => {
  const made = {
    name: 'synapse-imagegen_imagegen_create',
    status: 'completed',
    output: 'Rendered in 67.8s at 1216x2160 and saved to .project/art/pic.png (seed 9).\nOpen that file and look at it now.',
  };
  assert.equal(toolGeneratedImage(made), '.project/art/pic.png');
  assert.equal(
    toolGeneratedImage({
      name: 'synapse-imagegen_imagegen_edit',
      status: 'completed',
      output: 'Edited in 118.6s at 1440x2160 and saved to .project/art/x.png (seed 9).',
    }),
    '.project/art/x.png',
  );
  // Still running, failed, denied, or not an image tool: no chip.
  assert.equal(toolGeneratedImage({ ...made, status: 'running', output: '' }), '');
  assert.equal(toolGeneratedImage({ ...made, failed: true }), '');
  assert.equal(toolGeneratedImage({ ...made, ok: false }), '');
  assert.equal(toolGeneratedImage({ ...made, output: 'The operator did not allow an image render. Carry on without the picture.' }), '');
  assert.equal(toolGeneratedImage({ name: 'read', output: 'saved to .project/art/x.png (seed 1).' }), '');
});

test('a worker\'s card carries the path, so its menu can open it', () => {
  state.config = { ui: { workerCards: true } };
  const trace = {
    key: 'k1',
    dir: 'F:\\dev\\Synapse.Projects\\glia',
    role: 'coder-1',
    task: 't3',
    startedAt: 1,
    notes: [{ at: 10, text: 'read', tool: { name: 'read', target: PNG, file: PNG } }],
  };
  const html = renderTrace(trace);
  assert.match(html, /data-file="/, 'the card does not carry the file it read');
  const chip = { dataset: { file: PNG } };
  assert.equal(fileTargetAt({ closest: (sel) => (sel === '[data-file]' ? chip : null) }), PNG);
});

test('a call with no file gets no file menu, and the card says nothing it cannot back', () => {
  const trace = {
    key: 'k2',
    dir: 'F:\\dev\\Synapse.Projects\\glia',
    role: 'coder-1',
    task: 't3',
    startedAt: 1,
    notes: [{ at: 10, text: 'npm test', tool: { name: 'shell', target: 'npm test' } }],
  };
  assert.doesNotMatch(renderTrace(trace), /data-file="/, 'a shell command was given a file menu');
});
