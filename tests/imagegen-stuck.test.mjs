// A render that runs past its hard limit is declared stuck. ComfyUI is asked to
// cancel that prompt first; when the job refuses to leave the queue the batch
// terminates and restarts the renderer before starting the next call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { renderImage } from '../src/imagegen.js';
import { cancelComfyJob, restartComfy, waitForComfy } from '../src/imagegen/launch.js';

const editTemplate = () => ({
  '470': { class_type: 'LoadImage', inputs: { image: 'baseline.png' } },
  '1123': { class_type: 'ImageResizeKJv2', inputs: { image: ['470', 0], width: 1200, height: 1200 } },
  '1128': { class_type: 'SaveImageKJ', inputs: { filename_prefix: 'Synapse/edit', output_folder: '', images: ['459:458', 0] } },
  '1152': { class_type: 'PrimitiveStringMultiline', inputs: { value: '' } },
  '1161': { class_type: 'Int', inputs: { Number: '1440' } },
  '1162': { class_type: 'Int', inputs: { Number: '2160' } },
  '459:474': {
    class_type: 'TextEncodeQwenImage21',
    inputs: { prompt: ['1152', 0], negative_prompt: '', resolution: 0, clip: ['459:1158', 0], 'images.image_1': ['1123', 0], vae: ['459:454', 0] },
  },
  '459:458': {
    class_type: 'KSampler',
    inputs: { seed: 1, steps: 7, cfg: 1.1, model: ['459:469', 0], positive: ['459:474', 0], negative: ['459:474', 1], latent_image: ['459:456', 0] },
  },
  '459:456': { class_type: 'EmptyLatentImage', inputs: { width: ['1161', 0], height: ['1162', 0], batch_size: 1 } },
  '459:1158': { class_type: 'CLIPLoader', inputs: { clip_name: 'clip', type: 'qwen_image', device: 'default' } },
  '459:454': { class_type: 'VAELoader', inputs: { vae_name: 'vae' } },
  '459:469': { class_type: 'QwenImage21Cache', inputs: { device: 'auto', dtype: 'default', model: ['459:1153', 0] } },
  '459:1153': {
    class_type: 'UNETLoader',
    inputs: { unet_name: 'i2i\\qwen_image_2.1_int8_convrot.safetensors', weight_dtype: 'default' },
  },
  '459:457': { class_type: 'VAEDecode', inputs: { samples: ['459:458', 0], vae: ['459:454', 0] } },
});

const fakePng = () => {
  const head = Buffer.alloc(33);
  head.write('\x89PNG\r\n\x1a\n', 0, 'latin1');
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'latin1');
  head.writeUInt32BE(1440, 16);
  head.writeUInt32BE(1800, 20);
  return head;
};

/** A ComfyUI facade that accepts one prompt and never finishes it. */
async function fakeRenderer({ release = true, dieAfterPrompt = false } = {}) {
  const state = { running: [], pending: [], calls: [], printed: null, closed: false };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const url = new URL(req.url, 'http://comfy');
      const json = () => {
        try { return JSON.parse(body || '{}'); } catch { return {}; }
      };
      const reply = (status, value) => {
        res.statusCode = status;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(value));
      };
      if (url.pathname === '/queue' && req.method === 'GET') {
        return reply(200, { queue_running: state.running, queue_pending: state.pending });
      }
      if (url.pathname === '/queue' && req.method === 'POST') {
        const body = json();
        state.calls.push({ path: '/queue', body });
        if (release) {
          const remove = new Set(body.delete || []);
          state.pending = state.pending.filter((entry) => !remove.has(entry[1]));
        }
        return reply(200, {});
      }
      if (url.pathname === '/interrupt' && req.method === 'POST') {
        const body = json();
        state.calls.push({ path: '/interrupt', body });
        if (release && state.running.some((entry) => entry[1] === body.prompt_id)) state.running = [];
        return reply(200, {});
      }
      if (url.pathname === '/upload/image') {
        state.uploads = (state.uploads || 0) + 1;
        return reply(200, { name: '1-one.png', subfolder: 'synapse-job', type: 'input' });
      }
      if (url.pathname === '/prompt') {
        state.printed = json();
        state.running = [[1, 'p1', state.printed.prompt, {}, []]];
        if (dieAfterPrompt) {
          setTimeout(() => {
            state.closed = true;
            server.closeAllConnections?.();
            server.close();
          }, 30);
        }
        return reply(200, { prompt_id: 'p1', number: 1, node_errors: {} });
      }
      if (url.pathname === '/history/p1') return reply(200, {});
      return reply(404, { error: 'not found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => {
      if (state.closed || !server.listening) return resolve();
      server.close(() => { state.closed = true; resolve(); });
    }),
  };
}

async function withProject(fn) {
  const dirs = [
    fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-stuck-project-')),
    fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-stuck-comfy-')),
  ];
  try {
    const [project, comfy] = dirs;
    fs.writeFileSync(path.join(project, 'one.png'), fakePng());
    const templateFile = path.join(comfy, 'edit.json');
    fs.writeFileSync(templateFile, JSON.stringify(editTemplate()));
    return await fn({ project, comfy, templateFile });
  } finally {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('timeout asks ComfyUI to cancel its own prompt and reports it stuck', async () => {
  const comfy = await fakeRenderer({ release: true });
  try {
    await withProject(async ({ project, templateFile }) => {
      const out = await renderImage(
        { url: comfy.url, output: path.join(project, 'output'), timeoutSec: 300 },
        { mode: 'edit', prompt: 'x', images: [path.join(project, 'one.png')] },
        { projectDir: project, templateFile, timeoutMs: 45, pollMs: 10, cancelGraceMs: 100, cancelPollMs: 10 },
      );
      assert.equal(out.ok, false);
      assert.equal(out.stuck, true);
      assert.equal(out.cancelled, true);
      assert.equal(out.needsRestart, true, 'a timed-out render still gets a clean renderer');
      assert.match(out.why, /ComfyUI produced no result in \d+s; declared the render stuck and cancelled the job\./);
      assert.deepEqual(comfy.state.calls.find((call) => call.path === '/interrupt').body, { prompt_id: 'p1' });
      assert.deepEqual(comfy.state.calls.find((call) => call.path === '/queue').body, { delete: ['p1'] });
    });
  } finally {
    await comfy.close();
  }
});

test('a job that refuses to leave ComfyUI is marked for renderer termination', async () => {
  const comfy = await fakeRenderer({ release: false });
  try {
    await withProject(async ({ project, templateFile }) => {
      const out = await renderImage(
        { url: comfy.url, output: path.join(project, 'output'), timeoutSec: 300 },
        { mode: 'edit', prompt: 'x', images: [path.join(project, 'one.png')] },
        { projectDir: project, templateFile, timeoutMs: 35, pollMs: 10, cancelGraceMs: 30, cancelPollMs: 10 },
      );
      assert.equal(out.ok, false);
      assert.equal(out.stuck, true);
      assert.equal(out.needsRestart, true);
      assert.equal(out.cancelled, false);
      assert.match(out.why, /declared the render stuck/);
      assert.match(out.why, /did not leave the queue/);
    });
  } finally {
    await comfy.close();
  }
});

test('cancelComfyJob reports a still-running prompt instead of claiming it stopped', async () => {
  const comfy = await fakeRenderer({ release: false });
  try {
    comfy.state.running = [[1, 'p1', {}, {}, []]];
    const out = await cancelComfyJob(comfy.url, 'p1', { graceMs: 35, intervalMs: 10, timeoutMs: 500 });
    assert.equal(out.ok, false);
    assert.equal(out.stillRunning, true);
    assert.match(out.why, /still in the queue/);
    assert.deepEqual(comfy.state.calls.map((call) => call.path), ['/interrupt', '/queue']);
  } finally {
    await comfy.close();
  }
});

test('a renderer that stops mid-render fails fast as down and asks the batch to restart it', async () => {
  const comfy = await fakeRenderer({ dieAfterPrompt: true });
  try {
    await withProject(async ({ project, templateFile }) => {
      const out = await renderImage(
        { url: comfy.url, output: path.join(project, 'output'), timeoutSec: 300 },
        { mode: 'edit', prompt: 'x', images: [path.join(project, 'one.png')] },
        { projectDir: project, templateFile, timeoutMs: 5000, pollMs: 40, cancelGraceMs: 100, cancelPollMs: 10 },
      );
      assert.equal(out.ok, false);
      assert.equal(out.rendererDown, true);
      assert.equal(out.stuck, undefined, 'a stopped renderer is not a stuck render');
      assert.equal(out.needsRestart, true, 'an unexpected loss is eligible for recovery');
      assert.match(out.why, /stopped answering while this render was running/);
      assert.ok(out.elapsedMs < 1500, `the dead renderer held the batch for ${out.elapsedMs}ms`);
    });
  } finally {
    await comfy.close();
  }
});

test('a renderer silenced by the operator is reported as stopped and never asks for a restart', async () => {
  const comfy = await fakeRenderer({ dieAfterPrompt: true });
  try {
    await withProject(async ({ project, templateFile }) => {
      const claim = { revoked: false, refreshLease: async () => ({ active: false, revoked: true }) };
      const out = await renderImage(
        { url: comfy.url, output: path.join(project, 'output'), timeoutSec: 300 },
        { mode: 'edit', prompt: 'x', images: [path.join(project, 'one.png')] },
        { projectDir: project, templateFile, timeoutMs: 5000, pollMs: 40, claim },
      );
      assert.equal(out.ok, false);
      assert.equal(out.rendererDown, true);
      assert.equal(out.needsRestart, undefined, 'operator Stop must never be auto-restarted');
      assert.equal(claim.revoked, true, 'the explicit lease refresh recorded the revocation');
      assert.match(out.why, /stopped and its RAM and VRAM reservation was released/);
    });
  } finally {
    await comfy.close();
  }
});

test('restartComfy refuses rather than guessing when no launcher is configured', async () => {
  const out = await restartComfy({ url: 'http://127.0.0.1:1', home: '', launch: '' });
  assert.equal(out.ok, false);
  assert.match(out.why, /No ComfyUI folder or launcher/);
});

test('waiting for a starting renderer ends immediately once the batch claim is revoked', async () => {
  const before = Date.now();
  const out = await waitForComfy('http://127.0.0.1:1', 30, { claim: { revoked: true } });
  assert.equal(out.ok, false);
  assert.equal(out.cancelled, true);
  assert.match(out.why, /stopped and its RAM and VRAM reservation was released/);
  assert.ok(Date.now() - before < 500, 'a revoked batch kept waiting for the renderer timeout');
});
