// A Send that is still waiting for the server is still one message.
//
// Measured 28 Dec: the composer emptied its text on the first click but kept the
// attachments until the server accepted them, so a second click posted the same
// screenshot again, raced the first turn, and was refused as busy. The page then
// stored a "Message not sent" card above the message that HAD been sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { installPage } from './fake-page.mjs';

installPage();
const { state } = await import('../web/state.js');
const { chatScrollWiring } = await import('../web/chat-scroll.js');
const { transcriptWiring, renderTranscript } = await import('../web/transcript.js');
const { resetCompactions } = await import('../web/compaction-lifecycle.js');
const { composerWiring, send } = await import('../web/composer.js');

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
composerWiring({
  loadMessages: async () => {},
  refreshPending: async () => {},
  renderCompactChip() {},
  renderTree() {},
  holdWait() {},
});

const response = (obj) => ({
  ok: true,
  status: 200,
  headers: { get: () => null },
  text: async () => JSON.stringify(obj),
});

function resetPage() {
  const p = installPage();
  state.sessionId = 'ses_test';
  state.view = 'session';
  state.link = 'live';
  state.mode = 'single';
  state.messages = [];
  state.projects = [{ id: 'p1', directory: 'F:/p1', sessions: [{ id: 'ses_test' }] }];
  state.runs = new Map();
  state.attachments = [];
  state.busy = false;
  state.streaming = false;
  state.busyInfo = null;
  state.wait = null;
  state.compacting = false;
  state.compactUntil = 0;
  state.switching = false;
  state.removeInfo = null;
  state.queuedSend = null;
  state.permissions = [];
  state.forms = [];
  resetCompactions();
  state.renderSig = '';
  p.el('promptInput').value = '';
  return p;
}

test('a second Send while the first request is in flight is ignored', async () => {
  const page = resetPage();
  page.el('promptInput').value = 'install the cursor mod';
  state.attachments = [{ id: 'f1', name: 'shot.png', mime: 'image/png', size: 42, data: 'QUJD' }];
  let posts = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  globalThis.fetch = async (url, options = {}) => {
    if (options.method === 'POST' && String(url).endsWith('/api/sessions/ses_test/messages')) {
      posts += 1;
      await gate;
      return response({ ok: true });
    }
    throw new Error(`unexpected request ${options.method || 'GET'} ${url}`);
  };

  const first = send();
  assert.equal(page.el('sendBtn').disabled, true, 'Send stayed clickable while the first request was in flight');

  // The text box is empty now, but the attachment is still waiting for the first
  // response; a second click must not send it again.
  const second = send();
  await second;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(posts, 1, 'the second Send posted the attachment again');

  release();
  await first;
  assert.equal(posts, 1);
  assert.equal(state.attachments.length, 0, 'the accepted attachments were kept');
  assert.equal(state.streaming, false);
  assert.equal(page.el('sendBtn').disabled, false, 'Send stayed disabled after the request finished');
});
