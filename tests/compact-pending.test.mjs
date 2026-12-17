// The Compact chip draws its running row from the click, not from the engine's
// answer. The operator sees a "Compacting" node at the bottom immediately, while
// the summary may take a minute; the engine's finished row replaces it.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { installPage } from './fake-page.mjs';

installPage();
const { state } = await import('../web/state.js');
const { chatScrollWiring } = await import('../web/chat-scroll.js');
const { transcriptWiring, renderTranscript } = await import('../web/transcript.js');
const { resetCompactions, pendingManualCompaction } = await import('../web/compaction-lifecycle.js');
const { composerWiring } = await import('../web/composer.js');
const compact = await import('../web/compact.js');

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
  renderCompactChip: compact.renderCompactChip,
  renderTree() {},
  holdWait() {},
});

const response = (code, obj) => ({
  ok: code >= 200 && code < 300,
  status: code,
  headers: { get: () => null },
  text: async () => JSON.stringify(obj),
});

function page(first) {
  installPage();
  state.sessionId = 'ses_test';
  state.view = 'session';
  state.link = 'live';
  state.mode = 'single';
  state.messages = [...first];
  resetCompactions();
  state.steerStores = new Map();
  state.sessionTrace = { key: '', stream: null };
  state.earlierCursor = null;
  state.loadedEarlier = false;
  state.downloadLive = null;
  state.traces = new Map();
  state.alarms = [];
  state.errors = [];
  state.leases = new Map();
  state.open = new Set();
  state.permissions = [];
  state.forms = [];
  state.timers = [];
  state.timerRecent = [];
  state.renderSig = '';
  state.removeInfo = null;
  state.compacting = false;
  state.compactUntil = 0;
  state.busy = false;
  state.streaming = false;
  state.busyInfo = null;
  state.wait = null;
  state.projects = [{ id: 'p1', directory: 'F:/p1', sessions: [{ id: 'ses_test' }] }];
}

const first = [
  { id: 'u1', type: 'user', text: 'Build the thing', created: 1 },
  { id: 'a1', type: 'assistant', completed: true, created: 2, parts: [{ type: 'text', text: 'Done.' }] },
];

test('the Compact request draws its Compacting row before the server answers', async () => {
  page(first);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let url = '';
  let loads = 0;
  globalThis.fetch = async (target) => {
    url = String(target);
    await gate;
    return response(200, { ok: true });
  };
  compact.compactWiring({
    loadMessages: async () => {
      loads += 1;
      state.messages = [
        ...first,
        { id: 'c1', type: 'compaction', created: Date.now(), raw: { status: 'completed', summary: 'summary' } },
      ];
      renderTranscript();
    },
  });

  const pending = compact.runCompact();
  assert.equal(url, '/api/sessions/ses_test/compact');
  assert.equal(state.compacting, true);
  const transcript = globalThis.document.getElementById('transcript');
  const waiting = transcript.innerHTML;
  assert.equal((waiting.match(/tool-card is-compact-card/g) || []).length, 1, 'the click drew no Compacting row');
  assert.match(waiting, /<span class="tool-name">Compacting<\/span>/);
  assert.match(waiting, /data-tool-card="compact:pending"/);
  assert.ok(waiting.indexOf('compact:pending') > waiting.indexOf('Done.'), 'the row was not at the bottom');

  release();
  await pending;
  assert.equal(loads, 1, 'the completed transcript was not fetched');
  assert.equal(state.compacting, false);
  assert.equal(pendingManualCompaction(), null, 'the stand-in outlived the request');
  const done = document.getElementById('transcript').innerHTML;
  assert.equal((done.match(/tool-card is-compact-card/g) || []).length, 1, 'the finished row was duplicated');
  assert.match(done, /<span class="tool-name">Compacted<\/span>/);
  assert.doesNotMatch(done, /Compacting|compact:pending/);
});

test('a failed Compact request takes its stand-in row back', async () => {
  page(first);
  globalThis.fetch = async () => response(502, { error: 'the engine could not compact: provider error' });
  compact.compactWiring({ loadMessages: async () => { throw new Error('must not load'); } });
  const realGet = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === 'toastRegion' ? null : realGet(id));
  try {
    const pending = compact.runCompact();
    assert.match(document.getElementById('transcript').innerHTML, /Compacting<\/span>/);
    await pending;
  } finally {
    globalThis.document.getElementById = realGet;
  }
  assert.equal(state.compacting, false);
  assert.equal(pendingManualCompaction(), null);
  const html = document.getElementById('transcript').innerHTML;
  assert.doesNotMatch(html, /is-compact-card|Compacting|compact:pending/);
});
