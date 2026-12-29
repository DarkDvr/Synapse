// A page-triggered download, a dropped transfer, and the sentence the model is left with.
// These drive the flow with a fake browser: no network, no WebView2, no waiting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createDownloadWatch,
  downloadControl,
  downloadWithRetries,
  isRetryableDownload,
} from '../src/browser/download-flow.js';

const DONE = {
  id: 'done',
  name: 'mod.zip',
  state: 'completed',
  received: 338012,
  total: 338012,
  startedAt: 1,
  endedAt: 2,
};

const FAILED = {
  id: 'failed',
  name: 'mod.zip',
  state: 'interrupted',
  received: 15734,
  total: 338012,
  error: 'NetworkFailed',
  startedAt: 1,
  endedAt: 2,
};

test('a page gives one clear download control, or says it is ambiguous', () => {
  assert.deepEqual(
    downloadControl('- button "Download" [ref=e10]'),
    { label: 'Download', ref: 'e10' },
  );
  assert.deepEqual(
    downloadControl('- link "Download history" [ref=e1]\n- button "Open downloads folder" [ref=e2]\n- link "Slow download" [ref=e3]'),
    { label: 'Slow download', ref: 'e3' },
  );
  assert.deepEqual(
    downloadControl('- link "Slow download" [level=1, ref=e4]'),
    { label: 'Slow download', ref: 'e4' },
  );
  const twice = downloadControl('- button "Download" [ref=e1]\n- button "Download" [ref=e2]');
  assert.equal(twice?.ambiguous, true);
  assert.equal(twice.choices.length, 2);
  assert.equal(downloadControl('- link "Fast download" [ref=e1]'), null, 'a paid/fast control is not the free one');
  assert.equal(downloadControl('- link "Download with Vortex" [ref=e1]'), null, 'a manager hand-off is not the file');
});

test('only a transient interruption is retried', () => {
  assert.equal(isRetryableDownload(FAILED), true);
  assert.equal(isRetryableDownload({ ...FAILED, error: 'stalled: no new bytes arrived for 60 s' }), true);
  assert.equal(isRetryableDownload({ ...FAILED, error: 'DownloadProcessCrashed' }), true);
  assert.equal(isRetryableDownload({ ...FAILED, state: 'canceled', error: 'stalled: no new bytes arrived for 60 s' }), true);
  assert.equal(isRetryableDownload({ ...FAILED, error: 'FileFailed' }), false);
  assert.equal(isRetryableDownload({ ...FAILED, error: 'AccessDenied' }), false);
  assert.equal(isRetryableDownload({ ...FAILED, canceledBy: 'operator' }), false);
  assert.equal(isRetryableDownload({ ...FAILED, state: 'completed' }), false);
});

test('a download with no new bytes for the stall window is stalled, and progress resets it', () => {
  let now = 0;
  const watch = createDownloadWatch({ stallMs: 1000, now: () => now });
  const active = { id: 'd1', state: 'inProgress', received: 15734 };
  assert.equal(watch.stalled(active), false);
  now = 999;
  assert.equal(watch.stalled(active), false);
  now = 1000;
  assert.equal(watch.stalled(active), true);
  assert.equal(watch.stalled({ ...active, received: 15800 }), false, 'a progress report did not reset the watch');
  now = 1999;
  assert.equal(watch.stalled({ ...active, received: 15800 }), false);
  now = 2000;
  assert.equal(watch.stalled({ ...active, received: 15800 }), true);
  assert.equal(watch.stalled({ ...active, state: 'completed' }), false, 'a terminal record is not stalled');
});

test('a dropped transfer is restarted once and then completes', async () => {
  let starts = 0;
  const slept = [];
  const browser = {
    async downloadFrom() {
      starts += 1;
      return starts === 1 ? { ...FAILED } : { ...DONE, id: 'ail' };
    },
    async read() { return { url: 'https://example.test/download/1', refused: false }; },
    async abortDownload() { return { ok: true }; },
  };
  const result = await downloadWithRetries({
    browser,
    url: 'https://example.test/download/1',
    timeoutMs: 60_000,
    sleep: async (ms) => { slept.push(ms); },
  });
  assert.equal(result.outcome, 'completed');
  assert.equal(starts, 2, 'the failed transfer was not restarted exactly once');
  assert.deepEqual(slept, [1500], 'the retry waited before starting again');
});

test('download with a page URL clicks the page’s own Download control', async () => {
  let clicked = 0;
  let snapshots = 0;
  const browser = {
    async downloadFrom() { return null; },
    async waitForDownload() { return null; },
    async read() { return { url: 'https://example.test/download/1', refused: false }; },
    async snapshot() {
      snapshots += 1;
      return '- button "Download" [ref=e7]';
    },
    async click({ ref }) {
      clicked += 1;
      assert.equal(ref, 'e7');
      return { download: { ...DONE } };
    },
    async abortDownload() { return { ok: true }; },
  };
  const result = await downloadWithRetries({
    browser,
    url: 'https://example.test/download/1',
    timeoutMs: 60_000,
    sleep: async () => {},
  });
  assert.equal(result.outcome, 'completed');
  assert.equal(clicked, 1);
  assert.equal(snapshots, 1);
});

test('a two-step page dialog is followed, but a repeated control is not clicked twice', async () => {
  let snapshots = 0;
  const clicked = [];
  const browser = {
    async downloadFrom() { return null; },
    async waitForDownload() { return null; },
    async read() { return { url: 'https://example.test/mods/1?tab=files', refused: false }; },
    async snapshot() {
      snapshots += 1;
      return snapshots === 1
        ? '- button "Manual download" [ref=e1]'
        : '- link "Slow download" [ref=e2]';
    },
    async click({ ref }) {
      clicked.push(ref);
      if (ref === 'e1') return {};
      return { download: { ...DONE } };
    },
    async abortDownload() { return { ok: true }; },
  };
  const result = await downloadWithRetries({
    browser,
    url: 'https://example.test/mods/1?tab=files',
    timeoutMs: 60_000,
    sleep: async () => {},
  });
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(clicked, ['e1', 'e2']);

  let same = 0;
  const repeated = {
    ...browser,
    async snapshot() { return '- button "Download" [ref=e9]'; },
    async click() { same += 1; return {}; },
  };
  const stuck = await downloadWithRetries({
    browser: repeated,
    url: 'https://example.test/download/1',
    timeoutMs: 60_000,
    sleep: async () => {},
  });
  assert.equal(stuck.outcome, 'no-download');
  assert.equal(same, 1, 'a page that stayed on the same Download control was clicked twice');
});

test('several download controls are not guessed between', async () => {
  let clicked = 0;
  const browser = {
    async downloadFrom() { return null; },
    async waitForDownload() { return null; },
    async read() { return { url: 'https://example.test/mods/1', refused: false }; },
    async snapshot() { return '- button "Download" [ref=e1]\n- button "Download" [ref=e2]'; },
    async click() { clicked += 1; return {}; },
    async abortDownload() { return { ok: true }; },
  };
  const result = await downloadWithRetries({
    browser,
    url: 'https://example.test/mods/1',
    timeoutMs: 60_000,
    sleep: async () => {},
  });
  assert.equal(result.outcome, 'ambiguous');
  assert.equal(result.ambiguous.choices.length, 2);
  assert.equal(clicked, 0);
});

test('an operator stop is final; it is not retried', async () => {
  let starts = 0;
  const browser = {
    async downloadFrom() {
      starts += 1;
      return {
        ...FAILED, id: 'stopped', state: 'canceled', canceledBy: 'operator', reason: 'wrong file',
      };
    },
    async read() { throw new Error('must not read the page after an operator stop'); },
    async abortDownload() { throw new Error('must not abort an operator stop'); },
  };
  const result = await downloadWithRetries({
    browser,
    url: 'https://example.test/download/1',
    timeoutMs: 60_000,
    sleep: async () => { throw new Error('must not sleep before retrying an operator stop'); },
  });
  assert.equal(result.outcome, 'canceled');
  assert.equal(starts, 1);
  assert.equal(result.rec.reason, 'wrong file');
});

test('a silent transfer is aborted and restarted', async () => {
  let now = 0;
  let starts = 0;
  const aborted = [];
  const browser = {
    async downloadFrom(url, { onTick }) {
      starts += 1;
      if (starts > 1) return { ...DONE, id: 'second' };
      const active = { id: 'silent', name: 'mod.zip', state: 'inProgress', received: 15734, total: 338012 };
      for (let i = 0; i < 4; i += 1) {
        now += 400;
        await onTick({ ...active });
      }
      return { ...active, state: 'interrupted', error: 'no new bytes arrived for 1 s' };
    },
    async abortDownload(id, why) {
      aborted.push({ id, why });
      return { ok: true };
    },
    async read() { return { refused: false }; },
    async abort() { return { ok: true }; },
  };
  const result = await downloadWithRetries({
    browser,
    url: 'https://example.test/download/1',
    timeoutMs: 60_000,
    stallMs: 1000,
    retryMs: 1,
    now: () => now,
    sleep: async () => {},
  });
  assert.equal(result.outcome, 'completed');
  assert.equal(starts, 2);
  assert.equal(aborted.length, 1);
  assert.equal(aborted[0].id, 'silent');
  assert.match(aborted[0].why, /no new bytes/);
});

test('a site refusal after an interruption is not retried', async () => {
  let starts = 0;
  const browser = {
    async downloadFrom() {
      starts += 1;
      return { ...FAILED };
    },
    async read() {
      return {
        url: 'https://example.test/download/1',
        refused: true,
        text: 'Something went wrong. The download link for the file could not be retrieved.',
      };
    },
    async abortDownload() { return { ok: true }; },
  };
  const result = await downloadWithRetries({
    browser,
    url: 'https://example.test/download/1',
    timeoutMs: 60_000,
    sleep: async () => { throw new Error('must not retry a site refusal'); },
  });
  assert.equal(result.outcome, 'refused');
  assert.equal(starts, 1);
});

test('a transfer still running when the wait ends is a timeout, not a saved file', async () => {
  const browser = {
    async downloadFrom() {
      return {
        id: 'slow', name: 'big.zip', state: 'inProgress', received: 1000, total: 10_000, startedAt: 1,
      };
    },
    async read() { throw new Error('must not read the page after a completed wait'); },
    async abortDownload() { throw new Error('must not abort a transfer that is still moving'); },
  };
  const result = await downloadWithRetries({
    browser,
    url: 'https://example.test/big.zip',
    timeoutMs: 1000,
    sleep: async () => {},
  });
  assert.equal(result.outcome, 'timeout');
  assert.equal(result.rec.state, 'inProgress');
  assert.equal(result.attempts, 1);
});
