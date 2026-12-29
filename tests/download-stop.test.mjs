// The Stop chip on a running browser download (it opens the Stop With Reason dialog).
//
// The page's chip opens the same reason dialog as "Reject With Reason", refuses
// an empty sentence, and sends the request through the API. The API writes one
// project-scoped request file; the SynaBrowse server takes it while it waits for
// the bytes and cancels the download with that sentence, so the tool answers the
// model in the operator's words.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installPage } from './fake-page.mjs';
import { tmpdir } from './tmpdir.mjs';
import { writeDownloadStop, takeDownloadStop } from '../src/browser/stop-request.js';
import { createApi } from '../src/api.js';

installPage();
const { renderTool, renderBrowserGroup } = await import('../web/transcript.js');
const { state } = await import('../web/state.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('a stop request is one project-scoped reason and is taken once', () => {
  const dir = path.join(tmpdir('synapse-stop-'), 'project');
  assert.equal(writeDownloadStop(dir, { reason: '   ' }), null, 'an empty reason wrote a request');
  const written = writeDownloadStop(dir, { reason: '  wrong\nfile  ', downloadId: 'd1', callId: 'c1' });
  assert.equal(written.reason, 'wrong file');
  const taken = takeDownloadStop(dir);
  assert.equal(taken.reason, 'wrong file');
  assert.equal(taken.downloadId, 'd1');
  assert.equal(taken.callId, 'c1');
  assert.equal(takeDownloadStop(dir), null, 'the request was left behind to stop a later download');
});

function apiHarness(directory) {
  const logs = [];
  const api = createApi({
    getConfig: () => ({}),
    applyConfig: async () => {},
    engine: {
      status: () => ({ ready: true, kind: 'stub' }),
      getSession: async (id) => ({ id, directory }),
      listForms: async () => [],
      listPendingPermissions: async () => [],
      listActiveSessions: async () => [],
    },
    logger: {
      channel: (name) => ({
        info: (message) => { if (name === 'app') logs.push(String(message)); },
        debug() {},
        warn() {},
        error() {},
      }),
    },
    getBootError: () => null,
    projects: {},
    toolStats: null,
    probe: null,
    modelCache: null,
    inspectModel: null,
    probeDir: null,
    runs: null,
    engineUpdate: null,
    restart: null,
    notify: null,
    guard: null,
  });
  return { api, logs };
}

test('the API refuses a download stop without a reason, and records the operator\'s words', async () => {
  const dir = path.join(tmpdir('synapse-stop-api-'), 'project');
  const { api, logs } = apiHarness(dir);
  await assert.rejects(
    () => api.stopDownload('ses_1', { reason: '   ', downloadId: 'd1' }),
    /A reason is required/,
    'the API accepted a stop without a reason',
  );
  assert.equal(takeDownloadStop(dir), null, 'a refused request wrote a file');
  const out = await api.stopDownload('ses_1', { reason: '  wrong\nmodel file ', downloadId: 'd1', callId: 'c1' }, { name: 'ANDREWS' });
  assert.equal(out.ok, true);
  const taken = takeDownloadStop(dir);
  assert.equal(taken.reason, 'wrong model file');
  assert.equal(taken.downloadId, 'd1');
  assert.equal(taken.callId, 'c1');
  assert.ok(logs.some((line) => /download stop requested/.test(line) && /ANDREWS/.test(line)), JSON.stringify(logs));
});

test('the Stop chip is on the running download before its link, and only while it runs', () => {
  state.sessionId = 'ses_test';
  state.downloadLive = { id: 'd1', name: 'file.zip', received: 10, total: 100, state: 'inProgress', speed: 5, at: Date.now() };
  state.busy = true;
  const running = {
    type: 'tool', id: 'call-dl', name: 'synapse-browser_download', status: 'running',
    input: { url: 'https://example.com/file.zip' },
  };
  const html = renderTool(running);
  assert.match(html, /class="tool-stop"/, 'the running download has no Stop chip');
  assert.match(html, />Stop</, 'the chip is not labelled Stop');
  assert.ok(
    html.indexOf('class="tool-stop"') < html.indexOf('class="tool-target"'),
    'the Stop chip is not before the link address',
  );
  assert.match(html, /data-download-stop="ses_test"/);
  assert.match(html, /data-download-call="call-dl"/);
  assert.match(html, /data-download-id="d1"/);

  // A stale streaming call from a cut turn is history, not something to stop.
  state.busy = false;
  assert.doesNotMatch(renderTool(running), /class="tool-stop"/, 'a stale call still offers to stop');
  state.busy = true;
  assert.doesNotMatch(renderTool({ ...running, status: 'completed' }), /class="tool-stop"/, 'a finished download offers to stop');
  assert.doesNotMatch(
    renderTool({ ...running, name: 'synapse-browser_click' }),
    /class="tool-stop"/,
    'a click that is not the download call wears the download stop chip',
  );

  // A grouped browser card keeps the chip on its running download row.
  const group = renderBrowserGroup([
    { type: 'tool', id: 'call-open', name: 'synapse-browser_open', status: 'completed', input: { url: 'https://example.com' } },
    running,
  ], 'm1:call-open');
  assert.match(group, /tool-group-row has-stop/);
  assert.match(group, /class="tool-stop" data-download-stop="ses_test"/);
  assert.match(
    group,
    /class="tool-stop"[^>]*>Stop<\/button><span class="tool-group-target"/,
    'the grouped Stop chip is not before the link address',
  );
  state.busy = false;
  state.downloadLive = null;
});

test('the dialog is the existing Reject With Reason modal, refusing an empty sentence', () => {
  const app = read('web/app.js');
  const index = read('web/index.html');
  assert.equal((index.match(/id="permReasonModal"/g) || []).length, 1, 'a second reason dialog was invented');
  assert.match(index, /id="permReasonTitle"/);
  assert.match(index, /id="permReasonSub"/);
  assert.match(index, /id="permReasonInput"/);
  // Both modes use the one dialog with their own words.
  assert.match(app, /title: 'Stop With Reason'/);
  assert.match(app, /placeholder: 'Why are you stopping the download\?'/);
  assert.match(app, /function openDownloadStopReason\(/);
  // Submit refuses empty after trimming and posts the stop with the reason.
  const submit = app.slice(app.indexOf('async function submitPermReason'), app.indexOf('/** Stop a running download'));
  assert.match(submit, /const reason = String\(\$\('permReasonInput'\)\?\.value \|\| ''\)\.replace\(\/\\s\+\/g, ' '\)\.trim\(\)\.slice\(0, 300\)/);
  assert.match(submit, /if \(!reason\) return;/);
  assert.match(submit, /stopDownloadWithReason\(target, reason\)/);
  assert.match(app, /\/api\/sessions\/\$\{encodeURIComponent\(target\.sessionId\)\}\/download\/stop/);
  assert.match(app, /reason,\s*\n\s*callId: target\.callId/);
  // The chip is handled before the tool-card fold, and Enter on it does not fold.
  const clickHandler = app.slice(app.indexOf("$('transcript').addEventListener('click'"));
  assert.ok(
    clickHandler.indexOf("closest('[data-download-stop]')") < clickHandler.indexOf("closest('[data-tool-toggle]')"),
    'the download stop chip falls through to the tool-card fold',
  );
  assert.match(app, /\[data-open-file\], \[data-get-file\], \[data-timer-cancel\], \[data-timer-note\], \[data-download-stop\]/);
});

test('the browser tool takes the stop request while it waits, and tells the model the reason', () => {
  const server = read('src/mcp/browser-server.js');
  const flow = read('src/browser/download-flow.js');
  assert.match(flow, /await onTick\(latest\);/, 'the download wait never polled for a stop');
  assert.match(server, /await stopRunningDownload\(callStartedAt\);/, 'the stop request is not taken while a download waits');
  assert.match(server, /downloadWithRetries\(\{\s*\n\s*browser,\s*\n\s*url,\s*\n\s*timeoutMs,\s*\n\s*onTick,/, 'the URL download route does not hand the stop poll to the flow');
  assert.match(server, /browser\.waitForDownload\(\{ since: active\.startedAt, graceMs: 1000, timeoutMs, onTick \}\)/, 'the existing-download wait never polled for a stop');
  assert.match(server, /browser\.cancelDownload\(target\.id, req\.reason\)/, 'the request never cancels the download');
  assert.match(server, /rec\.state === 'canceled' && rec\.canceledBy === 'operator'/, 'the model is not told the operator stopped it');
  assert.match(server, /They said: "\$\{rec\.reason/, 'the operator\'s sentence does not reach the model');
});
