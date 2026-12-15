// The WebView2 host's small contract: where its files live, and how one JSONL line
// becomes the record the chat and the click tool see. No browser is started here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { hostFiles, downloadRecord, readHostState, hostBinary } from '../src/browser/webview2.js';
import { createBrowser } from '../src/browser/browser.js';
import { tmpdir } from './tmpdir.mjs';

test('the host state and download log sit beside the profile, not inside it', () => {
  const profile = path.join('F:', 'dev', 'Synapse', 'data', 'browser', 'webview2');
  const files = hostFiles({ profile });
  assert.equal(files.profile, profile);
  assert.equal(files.stateFile, path.join('F:', 'dev', 'Synapse', 'data', 'browser', 'webview2-state.json'));
  assert.equal(files.downloadsFile, path.join('F:', 'dev', 'Synapse', 'data', 'browser', 'webview2-downloads.jsonl'));
});

test('a host download event becomes the record the page draws', () => {
  const started = downloadRecord({ event: 'starting', id: 'a1', name: 'mod.zip', path: 'C:\\p\\mod.zip', total: 10, startedAt: 5 });
  assert.deepEqual(
    { state: started.state, name: started.name, received: started.received, total: started.total, path: started.path, startedAt: started.startedAt },
    { state: 'inProgress', name: 'mod.zip', received: 0, total: 10, path: 'C:\\p\\mod.zip', startedAt: 5 },
  );
  const progress = downloadRecord({ event: 'progress', id: 'a1', received: 4, total: 10 }, started);
  assert.equal(progress.state, 'inProgress');
  assert.equal(progress.received, 4);
  // A progress line carries only bytes and state: it must not forget the name, path or
  // start time the starting line gave.
  assert.equal(progress.name, 'mod.zip');
  assert.equal(progress.path, 'C:\\p\\mod.zip');
  assert.equal(progress.startedAt, 5);
  const done = downloadRecord({ event: 'completed', id: 'a1', name: 'mod.zip', path: 'C:\\p\\mod.zip', received: 10, total: 10, startedAt: 5, endedAt: 9 });
  assert.equal(done.state, 'completed');
  assert.equal(done.endedAt, 9);
  assert.equal(done.received, 10);
  const failed = downloadRecord({ event: 'interrupted', id: 'a2', error: 'FileFailed', startedAt: 5, endedAt: 6 });
  assert.equal(failed.state, 'interrupted');
  assert.equal(failed.error, 'FileFailed');
  assert.equal(downloadRecord(null), null);
  assert.equal(downloadRecord({ event: 'starting' }), null, 'an event with no id is not a download');
});

test('the state file is read without a BOM', () => {
  const dir = tmpdir('synabrowse-host-state-');
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, '\uFEFF{"state":"ready","port":1234}', 'utf8');
  assert.deepEqual(readHostState(file), { state: 'ready', port: 1234 });
  assert.equal(readHostState(path.join(dir, 'missing.json')), null);
});

test('the host binary is the one the build publishes', () => {
  const exe = hostBinary();
  assert.ok(exe, 'run shell\\build.ps1: bin\\browser-host\\SynaBrowseHost.exe is missing');
  assert.ok(exe.endsWith('SynaBrowseHost.exe'), exe);
});

test('stopping a host download ends the bytes and says the operator stopped it', async (t) => {
  const exe = hostBinary();
  if (!exe) {
    t.skip('the browser host is not built');
    return;
  }
  const dir = tmpdir('synabrowse-host-cancel-');
  const profile = path.join(dir, 'profile');
  const downloads = path.join(dir, 'downloads');
  const files = hostFiles({ profile });
  fs.mkdirSync(profile, { recursive: true });
  let sent = 0;
  const server = http.createServer((req, res) => {
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="slow.bin"',
      'content-length': String(80 * 1024 * 1024),
    });
    const buf = Buffer.alloc(64 * 1024, 3);
    const iv = setInterval(() => {
      if (res.destroyed) return clearInterval(iv);
      res.write(buf);
      sent += buf.length;
      if (sent >= 80 * 1024 * 1024) { clearInterval(iv); res.end(); }
    }, 40);
    res.on('close', () => clearInterval(iv));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/file`;
  const events = [];
  const browser = createBrowser({
    profile,
    hiddenDesktop: false,
    downloadDir: downloads,
    onDownload: (rec) => events.push({ ...rec }),
    host: { exe, stateFile: files.stateFile, downloadsFile: files.downloadsFile, visible: false },
    log: { info() {}, warn() {}, debug() {} },
  });
  let canceled = false;
  try {
    const rec = await browser.downloadFrom(url, {
      timeoutMs: 60_000,
      onTick: async (latest) => {
        if (canceled || !latest || latest.received < 100_000) return;
        canceled = true;
        const empty = await browser.cancelDownload(latest.id, '   ');
        assert.equal(empty.ok, false, 'a download was stopped without a reason');
        const out = await browser.cancelDownload(latest.id, 'Wrong file for this test');
        assert.equal(out.ok, true);
      },
    });
    assert.equal(rec.state, 'canceled', 'the waiting download call was not settled as canceled');
    assert.equal(rec.canceledBy, 'operator');
    assert.equal(rec.reason, 'Wrong file for this test');
    assert.equal(rec.error, 'Wrong file for this test');
    assert.ok(events.some((e) => e.state === 'canceled' && e.canceledBy === 'operator'), 'the page was never told the download stopped');
    const partial = path.join(downloads, 'slow.bin');
    assert.equal(fs.existsSync(partial), false, 'the partial file was left behind');
    const before = sent;
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(sent - before, 0, 'the host kept downloading after the stop');
  } finally {
    try { await browser.stop(); } catch { /* already stopped */ }
    await new Promise((resolve) => server.close(resolve));
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* swept at exit */ }
  }
});
