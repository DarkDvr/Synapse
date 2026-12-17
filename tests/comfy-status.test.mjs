// ComfyUI coming up is visible as work: a yellow dot and the word "starting"
// in the STATUS row until ComfyUI answers, including starts begun by a render.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPage } from './fake-page.mjs';

installPage();
const { state } = await import('../web/state.js');
const { renderComfyStatus } = await import('../web/status-line.js');

const health = (body) => async () => ({
  ok: true,
  status: 200,
  headers: { get: () => null },
  text: async () => JSON.stringify(body),
});

function wirePage() {
  const page = installPage();
  const row = page.el('comfyRow');
  const dot = { className: 'status-dot idle' };
  row.querySelector = (selector) => (selector === '.status-dot' ? dot : null);
  return { page, row, dot };
}

test('a render-triggered start stays yellow and says starting across polls', async () => {
  const real = globalThis.fetch;
  const { page, dot } = wirePage();
  globalThis.fetch = health({ enabled: true, up: false, starting: true, busy: false, queued: 0, progress: null });
  state.comfyStarting = false;
  state.comfyStartingAt = 0;
  try {
    await renderComfyStatus();
    assert.equal(dot.className, 'status-dot live', 'a starting renderer is not marked as working');
    assert.equal(page.el('comfyState').textContent, 'starting');
    assert.equal(page.el('comfyChip').disabled, true, 'a second click can start a second launcher');
    await renderComfyStatus();
    assert.equal(dot.className, 'status-dot live', 'the next poll lost the starting mark');
    assert.equal(page.el('comfyState').textContent, 'starting', 'the next poll lost the starting word');
  } finally {
    globalThis.fetch = real;
  }
});

test('a click shows starting before health hears about it, then answers green', async () => {
  const real = globalThis.fetch;
  const { page, dot } = wirePage();
  state.comfyStarting = true;
  state.comfyStartingAt = Date.now();
  try {
    globalThis.fetch = health({ enabled: true, up: false, starting: false, busy: false, queued: 0, progress: null });
    await renderComfyStatus();
    assert.equal(dot.className, 'status-dot live');
    assert.equal(page.el('comfyState').textContent, 'starting');

    globalThis.fetch = health({ enabled: true, up: true, starting: false, busy: false, queued: 0, progress: null });
    await renderComfyStatus();
    assert.equal(state.comfyStarting, false, 'the answered start stayed pending');
    assert.equal(dot.className, 'status-dot ok');
    assert.equal(page.el('comfyState').textContent, 'idle');
    assert.equal(page.el('comfyChip').disabled, false);
    assert.equal(page.el('comfyChip').textContent, 'STOP');
  } finally {
    globalThis.fetch = real;
  }
});

test('a start that never answers releases after its minute', async () => {
  const real = globalThis.fetch;
  const { page, dot } = wirePage();
  state.comfyStarting = true;
  state.comfyStartingAt = Date.now() - 61000;
  globalThis.fetch = health({ enabled: true, up: false, starting: false, busy: false, queued: 0, progress: null });
  try {
    await renderComfyStatus();
    assert.equal(state.comfyStarting, false);
    assert.equal(dot.className, 'status-dot idle');
    assert.equal(page.el('comfyState').textContent, 'not running');
    assert.equal(page.el('comfyChip').disabled, false);
  } finally {
    globalThis.fetch = real;
  }
});
