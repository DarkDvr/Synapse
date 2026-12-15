// The download row's live numbers: bytes, total, percentage, speed and the redraw key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextDownloadLive, downloadDetail, downloadLiveKey, DOWNLOAD_SPEED_WINDOW_MS } from '../web/download-live.js';
import { fmtBytes } from '../web/format.js';

test('the UI formats gigabytes as well as megabytes', () => {
  assert.equal(fmtBytes(512), '512 B');
  assert.equal(fmtBytes(12 * 1024), '12 KB');
  assert.equal(fmtBytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(fmtBytes(1.5 * 1024 * 1024 * 1024), '1.5 GB');
});

test('download speed is measured from recent byte samples', () => {
  const first = nextDownloadLive(null, { id: 'd1', name: 'big.bin', received: 0, total: 10_000_000, state: 'inProgress' }, 1000);
  assert.equal(first.speed, null, 'no speed is claimed before two samples exist');
  const second = nextDownloadLive(first, { id: 'd1', name: 'big.bin', received: 1_048_576, total: 10_000_000, state: 'inProgress' }, 2000);
  assert.equal(second.speed, 1_048_576, 'one second and one MiB is one MiB/s');
  const third = nextDownloadLive(second, { id: 'd1', name: 'big.bin', received: 2_097_152, total: 10_000_000, state: 'inProgress' }, 3000);
  assert.equal(third.speed, 1_048_576, 'the two-second window averages the two reports');

  // A new download starts with no speed carried over from the last one.
  const next = nextDownloadLive(third, { id: 'd2', name: 'other.bin', received: 0, total: 5_000_000, state: 'starting' }, 3500);
  assert.equal(next.id, 'd2');
  assert.equal(next.speed, null, 'the previous download speed leaked into the new one');
  assert.equal(next.samples.length, 1);

  // An old sample outside the window is not lost completely: it anchors the next speed.
  const later = nextDownloadLive(
    { ...third, samples: [{ at: 0, received: 0 }, { at: 1000, received: 1_048_576 }], speed: 1_048_576 },
    { id: 'd1', name: 'big.bin', received: 2_097_152, total: 10_000_000, state: 'inProgress' },
    1000 + DOWNLOAD_SPEED_WINDOW_MS + 1000,
  );
  assert.ok(later.speed > 0, 'a slow download lost its speed once every sample aged out');
});

test('a download detail shows what exists and omits what does not', () => {
  assert.equal(
    downloadDetail({ id: 'd1', received: 300, total: 1000, state: 'inProgress', speed: 12 }),
    '300 B / 1000 B · 30% · 12 B/s',
  );
  assert.equal(
    downloadDetail({ id: 'd1', received: 512 * 1024, total: 0, state: 'inProgress', speed: 256 * 1024 }),
    '512 KB · 256 KB/s',
  );
  assert.equal(
    downloadDetail({ id: 'd1', received: 300, total: 1000, state: 'inProgress', speed: null }),
    '300 B / 1000 B · 30%',
  );
  assert.equal(downloadDetail({ id: 'd1', received: 0, total: 0, state: 'starting', speed: null }), '0 B');
  assert.equal(downloadDetail(null), '');
});

test('the redraw key moves when any visible download number moves', () => {
  const base = { id: 'd1', state: 'inProgress', received: 100, total: 1000, speed: 50 };
  assert.notEqual(
    downloadLiveKey(base),
    downloadLiveKey({ ...base, received: 101 }),
    'a byte change would not redraw the row',
  );
  assert.notEqual(
    downloadLiveKey(base),
    downloadLiveKey({ ...base, speed: 51 }),
    'a speed change would not redraw the row',
  );
  assert.notEqual(
    downloadLiveKey(base),
    downloadLiveKey({ ...base, state: 'saving' }),
    'a state change would not redraw the row',
  );
  assert.equal(downloadLiveKey(null), '');
});
