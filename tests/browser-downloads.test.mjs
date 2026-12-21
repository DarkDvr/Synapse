// A download's name, its bytes, and the tool call that shows it.
//
// There is no download card any more: the browser calls that fetch a file stay open until
// it is saved, so the call itself is the progress (30 Nov). These tests keep the file
// naming and the API's record, and pin the words the call uses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { installPage } from './fake-page.mjs';
import { safeDownloadName, uniqueDownloadPath, formatBytes, recentDownload, newestFileIn, waitForSettledDownload } from '../src/browser/downloads.js';
import { createApi } from '../src/api.js';
import { PROJECTS_ROOT } from '../src/paths.js';
import { tmpdir } from './tmpdir.mjs';

installPage();
const { renderMessage } = await import('../web/transcript.js');
const { state } = await import('../web/state.js');

test('a suggested filename becomes one safe leaf', () => {
  assert.equal(safeDownloadName('report.pdf'), 'report.pdf');
  assert.equal(safeDownloadName('..\\..\\Windows\\evil.exe'), 'Windows evil.exe');
  assert.equal(safeDownloadName('a/b:c*?.txt'), 'a b c .txt');
  assert.equal(safeDownloadName('CON.txt'), '_CON.txt');
  assert.equal(safeDownloadName('  .  '), 'download');
  assert.equal(safeDownloadName('x'.repeat(300)).length, 120);
});

test('an existing file is never overwritten', () => {
  const dir = tmpdir('synapse-downloads-');
  fs.writeFileSync(path.join(dir, 'report.pdf'), 'old');
  const next = uniqueDownloadPath(dir, 'report.pdf');
  assert.equal(path.basename(next), 'report (1).pdf');
  fs.writeFileSync(next, 'new');
  assert.equal(path.basename(uniqueDownloadPath(dir, 'report.pdf')), 'report (2).pdf');
});

test('bytes are one number the operator can read', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(formatBytes(1.5 * 1024 * 1024 * 1024), '1.5 GB');
});

// 15 Dec: the host replaced a download's map entry on every progress line, and the
// waiting call kept polling the stale first object - the file finished, the call timed
// out at its full five minutes, and the model got "Downloading ... 0 B" instead of the
// saved path. The wait must follow the id to whatever record the map holds now.
test('waiting for a download follows the latest map record, not the first object', async () => {
  const records = new Map();
  const first = {
    id: 'd1',
    name: 'snofs_krea_v1_6.safetensors',
    received: 0,
    total: 1562410216,
    state: 'starting',
    startedAt: 100,
  };
  records.set(first.id, first);
  let now = 0;
  let ticks = 0;
  const sleep = async (ms) => {
    now += ms;
    ticks += 1;
    if (ticks === 1) {
      // A fresh object, as the host's next JSONL line used to produce.
      records.set('d1', {
        ...first,
        received: 1562410216,
        total: 1562410216,
        state: 'completed',
        path: 'F:\\dev\\Synapse.Projects\\image-model\\.project\\downloads\\snofs_krea_v1_6.safetensors',
        startedAt: 100,
        endedAt: 165100,
      });
    }
  };
  const settled = await waitForSettledDownload(records, first, {
    timeoutMs: 300000,
    pollMs: 100,
    now: () => now,
    sleep,
  });
  assert.equal(ticks, 1, 'the wait did not stop as soon as the new record settled');
  assert.equal(settled.state, 'completed', 'the wait answered from the stale starting record');
  assert.equal(settled.received, 1562410216);
  assert.match(settled.path, /snofs_krea_v1_6\.safetensors$/);
});

test('a timed-out download answers with its newest bytes, not the starting object', async () => {
  const records = new Map();
  const first = { id: 'd2', name: 'big.bin', received: 0, total: 10_000, state: 'inProgress', startedAt: 1 };
  records.set(first.id, first);
  let now = 0;
  const sleep = async (ms) => {
    now += ms;
    records.set('d2', { ...first, received: 9000, state: 'inProgress' });
  };
  const latest = await waitForSettledDownload(records, first, {
    timeoutMs: 250,
    pollMs: 100,
    now: () => now,
    sleep,
  });
  assert.equal(latest.received, 9000, 'the timeout returned the stale first record');
  assert.equal(latest.state, 'inProgress');
});

test('the download call says Downloading, then Downloaded', () => {
  // The pill used to say "running" and then "completed", with a second card under it
  // carrying a bar and a percentage for the same file. One call, one word.
  // `state.busy` is what makes a running part live rather than history (a cut turn's
  // cards say Stopped), so a live download needs a busy chat — as it always has.
  state.busy = true;
  const running = renderMessage({
    id: 'a1',
    type: 'assistant',
    parts: [
      {
        type: 'tool',
        id: 'call-dl',
        name: 'synapse-browser_download',
        status: 'running',
        input: { url: 'https://example.com/big.zip' },
      },
    ],
  });
  assert.match(running, /class="tool-name">SynaBrowse · Download</, 'the call does not name the browser');
  // 9 Dec: the word moved between the name and the link, where the state is read — the
  // pill on the right is gone while the call is live.
  assert.match(running, /tool-live" data-live="download">Downloading</, 'a live download does not say it is downloading');
  assert.doesNotMatch(running, /state-pill/, 'a live download still wears a pill beside its word');
  state.busy = false;

  const done = renderMessage({
    id: 'a2',
    type: 'assistant',
    parts: [
      {
        type: 'tool',
        id: 'call-dl',
        name: 'synapse-browser_download',
        status: 'completed',
        input: { url: 'https://example.com/big.zip' },
        output: 'Downloaded big.zip (12 MB) to .project/downloads/big.zip in 11.0s.',
      },
    ],
  });
  // 21 Dec: the finished row puts plain white totals after the bold call name, then
  // the saved filename, and brings back the green chip on the right as bold "Done".
  assert.match(
    done,
    /<span class="tool-name">SynaBrowse · Download<\/span>\s*<span class="tool-live download-summary" data-live="download"[^>]*>\(12MB, 11s\)<\/span>\s*<span class="tool-target"[^>]*>big\.zip<\/span>\s*<span class="tool-state state-pill ok tool-download-done">Done<\/span>/,
    'the completed row does not read Download, then (size, time), filename and the Done chip',
  );
  assert.doesNotMatch(done, />Downloaded</, 'the old Downloaded label is still drawn');
  assert.doesNotMatch(done, /tool-took/, 'the saved download has a second duration');
  // The size and the path are in the answer behind the card, not in a second row.
  assert.doesNotMatch(done, /download-bar|download-body|data-download-card/, 'the old card is back');
});

test('a click that saved a file is still a click', () => {
  const html = renderMessage({
    id: 'a3',
    type: 'assistant',
    parts: [
      {
        type: 'tool',
        id: 'call-click',
        name: 'synapse-browser_click',
        status: 'completed',
        input: { ref: 'e4' },
        output: 'Downloaded report.pdf to .project/downloads/report.pdf.',
      },
    ],
  });
  assert.match(html, /class="tool-name">SynaBrowse · Click</);
  assert.match(html, /state-pill ok">completed</, 'the click was relabelled as a download');
});

// The API's memory: the browser process reports progress, and a path outside the projects
// folder is refused rather than becoming a chat filename. The page no longer draws these
// records; the endpoint stays the browser's own account of what it saved.
function apiHarness() {
  const events = [];
  const api = createApi({
    getConfig: () => ({}),
    applyConfig: async () => {},
    engine: { status: () => ({ ready: true, kind: 'stub' }) },
    logger: { channel: () => ({ info() {}, debug() {}, warn() {}, error() {} }) },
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
    notify: (ev) => events.push(ev),
    guard: null,
  });
  return { api, events };
}

test('the API keeps a download and refuses a folder outside the projects', async () => {
  const dir = path.join(PROJECTS_ROOT, 'download-api-test');
  const { api, events } = apiHarness();
  const good = await api.browserDownload({
    id: 'd1',
    dir,
    name: 'file.zip',
    state: 'inProgress',
    received: 4,
    total: 10,
    startedAt: 5,
  });
  assert.equal(good.ok, true);
  assert.equal(events[0].kind, 'browser-download');
  const listed = await api.browserDownloads(dir);
  assert.equal(listed.length, 1, 'the API lost the download it was told about');
  assert.equal(listed[0].name, 'file.zip');
  await api.browserDownload({
    id: 'd1', dir, name: 'file.zip', state: 'canceled',
    canceledBy: 'operator', reason: 'wrong file', error: 'wrong file', startedAt: 5,
  });
  const stopped = (await api.browserDownloads(dir)).find((d) => d.id === 'd1');
  assert.equal(stopped?.canceledBy, 'operator', 'the API lost who stopped the download');
  assert.equal(stopped?.reason, 'wrong file', 'the API lost the operator\'s reason');

  const outside = await api.browserDownload({ id: 'd2', dir: 'C:\\Windows\\System32', name: 'x.dll', state: 'completed' });
  assert.equal(outside.ok, false, 'a path outside the projects is accepted');
  assert.equal((await api.browserDownloads('C:\\Windows\\System32')).length, 0);
});

// "No download started" while the file sat in .project/downloads (30 Nov).
//
// A small file lands between the click and the model's download() call. Nothing is in
// flight, the old code answered a failure, and the model had to disprove it with a shell
// listing. The record first, the folder second, and the answer says which it found.
test('a download that has just finished is not a failure', () => {
  const now = 1_800_000_000_000;
  const records = [
    { name: 'old.zip', state: 'completed', startedAt: now - 900_000, endedAt: now - 890_000 },
    { name: 'just.zip', state: 'completed', startedAt: now - 20_000, endedAt: now - 8_000 },
    { name: 'half.zip', state: 'inProgress', startedAt: now - 5_000 },
  ];
  const found = recentDownload(records, { withinMs: 120_000, now });
  assert.equal(found?.name, 'just.zip', 'the download that just landed was not found');
  // An in-flight one has no end time and is not "just landed".
  assert.equal(recentDownload([records[2]], { withinMs: 120_000, now }), null);
  // Nothing recent: null, so the caller can go on to the folder.
  assert.equal(recentDownload([records[0]], { withinMs: 120_000, now }), null);
  assert.equal(recentDownload([], { now }), null);
  assert.equal(recentDownload(null, { now }), null);
});

test('the folder is the evidence when the browser recorded nothing', () => {
  const dir = tmpdir('synapse-landed-');
  const old = path.join(dir, 'old.zip');
  const fresh = path.join(dir, 'fresh.zip');
  fs.writeFileSync(old, 'old');
  fs.writeFileSync(fresh, 'newer file');
  const later = Date.now() + 1000;
  fs.utimesSync(old, new Date(later - 600_000), new Date(later - 600_000));
  fs.utimesSync(fresh, new Date(later - 5_000), new Date(later - 5_000));
  const landed = newestFileIn(dir, { sinceMs: later - 120_000 });
  assert.equal(landed?.name, 'fresh.zip', 'the file that just arrived was not seen');
  assert.equal(landed?.size, 'newer file'.length);
  assert.equal(newestFileIn(dir, { sinceMs: later - 1_000 }), null, 'an older file was reported as new');
  assert.equal(newestFileIn(path.join(dir, 'no-such-folder'), { sinceMs: 0 }), null);
  assert.equal(newestFileIn('', { sinceMs: 0 }), null);
});
