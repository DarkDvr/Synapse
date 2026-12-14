// The rail's START: the renderer is started from the chip, and nothing else happens.
//
// The distinction this pins is the reason the operation exists at all. A render asks
// (imagegenUse) because it spends the card for half a minute; starting the renderer only
// opens a window on the desktop, so the operator's click is the whole permission. Getting
// that wrong in the other direction would be worse: a start that quietly queues a render
// nobody asked for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { createApi } from '../src/api.js';
import { freeComfy } from '../src/imagegen/launch.js';

const read = (rel) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

/** The smallest api the operation needs: a config, and a logger that goes nowhere. */
function apiWith(config) {
  return createApi({
    getConfig: () => config,
    applyConfig: async () => {},
    engine: { status: () => ({ ready: false, kind: 'stub' }) },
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
    notify: () => {},
    guard: null,
  });
}

/** A renderer that is up, as far as its own API is concerned. */
async function fakeComfy() {
  const server = http.createServer((req, res) => {
    if (String(req.url || '').startsWith('/system_stats')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ devices: [{ name: 'cuda:0', vram_total: 24 * 1024 ** 3 }] }));
      return;
    }
    if (String(req.url || '').startsWith('/queue')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('a renderer that is already up is not started a second time', async () => {
  const comfy = await fakeComfy();
  try {
    const api = apiWith({ imagegen: { enabled: true, url: comfy.url } });
    const out = await api.imagegenStart();
    assert.equal(out.ok, true);
    assert.equal(out.started, false, 'it answered, so there was nothing to start');
    assert.equal(out.up, true);
  } finally {
    await comfy.close();
  }
});

test('the batch safety free tells the renderer to drop its models and cache', async () => {
  let seen = null;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      seen = { method: req.method, url: req.url, body: JSON.parse(body || '{}') };
      res.statusCode = 200;
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const out = await freeComfy(`http://127.0.0.1:${server.address().port}`);
    assert.equal(out.ok, true);
    assert.deepEqual(seen, {
      method: 'POST',
      url: '/free',
      body: { unload_models: true, free_memory: true },
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a switched-off image tool has nothing to start', async () => {
  const api = apiWith({ imagegen: { enabled: false, url: 'http://127.0.0.1:1' } });
  const out = await api.imagegenStart();
  assert.equal(out.ok, false);
  assert.match(out.why, /switched off/);
});

test('no folder and no launcher is a sentence, not a silent nothing', async () => {
  const api = apiWith({ imagegen: { enabled: true, url: 'http://127.0.0.1:1' } });
  const out = await api.imagegenStart();
  assert.equal(out.ok, false);
  assert.match(out.why, /No ComfyUI folder is configured/);
  assert.match(out.why, /Settings/, 'and it says where the folder is set');
});

test('a launcher that is not there is refused, and the path is named', async () => {
  const api = apiWith({
    imagegen: { enabled: true, url: 'http://127.0.0.1:1', launch: 'C:\\NoSuchFolder\\run.bat' },
  });
  const out = await api.imagegenStart();
  assert.equal(out.ok, false);
  assert.match(out.why, /could not be started/);
  assert.match(out.why, /NoSuchFolder/, 'the operator is told which file was missing');
});

test('the rail has one chip, and every file calls it by the same name', () => {
  const html = read('web/index.html');
  assert.equal((html.match(/stop-chip/g) || []).length, 1, 'one chip in the rail');
  assert.match(html, /id="comfyChip"/);
  assert.match(html, />START</, 'it reads START before the first health answer, because it is down');
  const page = ['web/index.html', 'web/app.js', 'web/status-line.js'].map(read).join('\n');
  assert.doesNotMatch(page, /comfyStop['"]/, 'the old id is gone from the page');
});

test('the start route exists, as a POST, beside stop', () => {
  const src = read('src/server.js');
  assert.match(src, /seg\[1\] === 'start' && method === 'POST'/);
  assert.match(src, /await api\.imagegenStart\(\)/);
});
