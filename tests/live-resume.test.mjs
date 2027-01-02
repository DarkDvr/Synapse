// Opening a project while its turn is already running must not look finished.
// The engine transcript carries the reasoning written so far; the page recovers
// the live pane from it, or opens a Working… Architect post before that record
// or any new delta exists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { state } from '../web/state.js';
import { mergeReasoning, recoveredReasoning, resumeLiveTurn, unfinishedAssistant } from '../web/live-resume.js';
import { waitingText } from '../web/waiting.js';
import { renderSessionStream } from '../web/traces.js';

function reset({ active = true } = {}) {
  state.sessionId = 'ses_mid';
  state.messages = [{ id: 'u1', type: 'user', text: 'make me another one' }];
  state.sessionTrace = { key: '', stream: null };
  state.wait = null;
  state.busy = active;
  state.busyInfo = null;
  state.busySessions = new Set(active ? ['ses_mid'] : []);
}

const partial = (parts, completed = null) => ({
  id: 'a1', type: 'assistant', completed, parts,
});

test('an active chat with no assistant message opens its post with a Working… line', () => {
  reset();
  assert.equal(resumeLiveTurn(), true);
  assert.equal(state.messages.length, 2);
  assert.match(state.messages[1].id, /^local-live-ses_mid-/);
  assert.deepEqual(state.messages[1].parts, []);
  assert.equal(state.wait.phase, 'working');
  assert.equal(waitingText(state.wait, state.wait.at + 2000), 'Working… 2s');
  assert.equal(resumeLiveTurn(), false, 'a second poll does not stack another placeholder');
  assert.equal(state.messages.length, 2);
});

test('switching back to a thinking turn restores the pane from its unfinished assistant message', () => {
  reset();
  state.messages.push(partial([{ type: 'reasoning', text: 'The user wants another duck. Let me check the style.' }]));
  assert.equal(resumeLiveTurn(), true);
  assert.equal(state.sessionTrace.key, 'sess:ses_mid');
  assert.equal(state.sessionTrace.stream.kind, 'think');
  assert.match(state.sessionTrace.stream.text, /another duck/);
  assert.equal(state.sessionTrace.stream.ended, false);
  assert.match(renderSessionStream(), /trace-flow is-think/, 'the thinking pane is drawn immediately');
  assert.match(renderSessionStream(), /another duck/, 'with the words already written');
  assert.equal(state.messages.length, 2, 'no placeholder is added beside the engine record');
});

test('recovered reasoning stays as a finished, dimmed pane while a tool runs', () => {
  reset();
  state.messages.push(partial([
    { type: 'reasoning', text: 'I should render a second picture.' },
    { type: 'tool', name: 'imagegen_create', status: 'running' },
  ]));
  const { text, ended } = recoveredReasoning(state.messages[1]);
  assert.equal(text, 'I should render a second picture.');
  assert.equal(ended, true);
  resumeLiveTurn();
  assert.equal(state.sessionTrace.stream.ended, true);
  assert.match(renderSessionStream(), /trace-flow is-think is-idle/);
});

test('live deltas that arrived first are reconciled without duplicating their text', () => {
  reset();
  state.messages.push(partial([{ type: 'reasoning', text: 'Let me check the file' }]));
  state.sessionTrace = { key: 'sess:ses_mid', stream: { kind: 'think', text: 'Let me check the file and' } };
  assert.equal(resumeLiveTurn(), false, 'the newer live text already contains the snapshot');
  assert.equal(state.sessionTrace.stream.text, 'Let me check the file and');

  // Only the newest token arrived before the transcript did: rebuild the prefix.
  state.sessionTrace = { key: 'sess:ses_mid', stream: { kind: 'think', text: ' file' } };
  assert.equal(resumeLiveTurn(), true);
  assert.equal(state.sessionTrace.stream.text, 'Let me check the file');
  assert.equal(mergeReasoning('Let me check the file and', 'Let me check the file'), 'Let me check the file and');
});

test('reconciling the pane from a poll keeps the reader\'s scroll position', () => {
  reset();
  state.messages.push(partial([{ type: 'reasoning', text: 'Let me check the file' }]));
  state.sessionTrace = {
    key: 'sess:ses_mid',
    reserved: true,
    thinkCollapsed: false,
    stream: {
      kind: 'think',
      text: ' file',
      ended: false,
      scrolled: true,
      offset: 420,
    },
  };
  assert.equal(resumeLiveTurn(), true, 'the snapshot fills the missing prefix');
  assert.equal(state.sessionTrace.stream.text, 'Let me check the file');
  assert.equal(state.sessionTrace.stream.scrolled, true, 'the reader still owns the pane');
  assert.equal(state.sessionTrace.stream.offset, 420, 'their scroll position is not reset to the top');
  assert.equal(state.sessionTrace.reserved, true, 'the pane keeps its full height');
  assert.match(renderSessionStream(), /think-wrap is-reading/);
});

test('an inactive chat gets neither a fabricated pane nor a Working… post', () => {
  reset({ active: false });
  assert.equal(resumeLiveTurn(), false);
  assert.equal(state.messages.length, 1);
  assert.equal(state.sessionTrace.stream, null);
  assert.equal(state.wait, null);
  state.messages.push(partial([{ type: 'reasoning', text: 'Finished words from an old crash.' }], true));
  assert.equal(unfinishedAssistant(state.messages), null);
  assert.equal(resumeLiveTurn(), false);
  assert.equal(state.sessionTrace.stream, null);
});

test('a worker run does not revive the finished Architect reasoning', () => {
  reset({ active: false });
  // The worker makes the project busy while the old event flag has not settled.
  state.busy = true;
  state.busyInfo = { busy: true, kind: 'run', sessionId: 'ses_mid', role: 'coder-1' };
  state.messages.push(partial([{ type: 'reasoning', text: 'Delegated t2.' }], true));
  state.projects = [{ directory: 'F:/p', sessions: [{ id: 'ses_mid' }] }];
  state.runs = new Map([['f:/p', {
    dir: 'F:/p', role: 'coder-1', task: 't2', startedAt: 1, workerId: 'worker-1',
  }]]);
  assert.equal(resumeLiveTurn(), false, 'the worker run is not the Architect’s turn');
  assert.deepEqual(state.sessionTrace, { key: '', stream: null }, 'the old pane was rebuilt above the worker');
  state.runs.clear();
  state.busy = false;
  state.busyInfo = null;
  state.messages = [];
  state.sessionTrace = null;
});

test('an active turn between completed steps keeps its pane without adding another Architect post', () => {
  reset();
  state.messages.push(partial([{ type: 'reasoning', text: 'The render is running; next I will check it.' }], 12345));
  assert.equal(resumeLiveTurn(), true);
  assert.equal(state.messages.length, 2);
  assert.equal(state.sessionTrace.stream.ended, true);
  assert.match(renderSessionStream(), /The render is running/);
});
