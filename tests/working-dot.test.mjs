// A busy answer belongs to the chat that asked for it (14 Nov).
//
// The chime's predicate read `state.busyInfo` without asking which chat the answer was
// for. Clicking into a finished project while another had a live run kept that run's
// `busy: true` in hand for up to a poll, so `sessionWorking` said the finished chat was
// working; when the poll caught up, the end of that "work" sounded the finished-work
// chime for a project finished hours earlier. The open chat's answer carries its id, and
// a late answer for a chat that is no longer open is dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { state } from '../web/state.js';
import { sessionWorking, toolRunning } from '../web/projects.js';

test('a busy answer belongs to the chat that asked for it', () => {
  state.sessionId = 'ses_finished';
  state.busySessions = new Set();
  state.busySince = new Map();
  state.projects = [];
  state.runs = [];
  state.busyInfo = { busy: true };
  state.busyInfoSession = 'ses_running';
  assert.equal(sessionWorking('ses_finished'), false, "another chat's lock is not this chat's work");
  state.busyInfoSession = 'ses_finished';
  assert.equal(sessionWorking('ses_finished'), true, 'its own lock still counts');
  state.busyInfo = null;
  state.busyInfoSession = null;
});

// A running tool anywhere in the transcript is progress, not silence. The poll that seeds
// "a tool is in flight" used to read the newest message only, and the engine can append a
// message of its own after the step that called the tool — then the seed found nothing,
// three quiet minutes went by, and the rail painted Stalled over a command that was
// working (3 Dec, a long scan over a modlist with a three-minute timeout).
test('a running tool is found wherever it is in the transcript', () => {
  const running = { id: 'call_1', type: 'tool', name: 'shell', status: 'running', ms: null };
  const done = { id: 'call_2', type: 'tool', name: 'shell', status: 'completed', ms: 120000 };
  const step = (parts) => ({ type: 'assistant', parts });
  assert.equal(toolRunning([step([running])]), true);
  // The tool call is one message back, with the engine's own note after it.
  assert.equal(toolRunning([step([done]), step([running]), { type: 'synthetic', parts: [] }]), true);
  assert.equal(toolRunning([step([done]), { type: 'idle', parts: [] }]), false, 'nothing running, nothing to excuse');
  assert.equal(toolRunning([]), false);
  assert.equal(toolRunning(null), false);
});
