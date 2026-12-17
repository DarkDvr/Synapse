// The sidebar names the scarce pools from the server's ledger. It never owns a
// lease and never invents a holder; this pins the small read-only projection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { resourceLedgerView, resourceLedgerDetail, resourceLedgerBodyHtml } from '../web/resource-status.js';

const row = (rows, id) => rows.find((item) => item.id === id);

test('four resource chips show free green, occupied yellow and unknown grey states', () => {
  const snapshot = {
    resources: [
      { id: 'ram', label: 'RAM', held: { owner: { label: 'Alpha Architect' }, resources: ['ram', 'vram'] } },
      { id: 'vram', label: 'VRAM', held: { owner: { label: 'Alpha Architect' }, resources: ['ram', 'vram'] } },
      { id: 'screen', label: 'Screen', held: null },
      { id: 'input', label: 'keyboard and mouse', held: null },
    ],
    queue: [
      { resources: ['ram', 'vram'], owner: { label: 'Beta image tool' } },
      { resources: ['ram'], owner: { label: 'Gamma' } },
    ],
  };
  const rows = resourceLedgerView(snapshot);
  assert.deepEqual(rows.map((r) => [r.id, r.label, r.text, r.state]), [
    ['ramChip', 'RAM', 'RAM', 'in-use'],
    ['vramChip', 'VRAM', 'VRAM', 'in-use'],
    ['screenChip', 'SCREEN', 'SCREEN', 'free'],
    ['inputChip', 'INPUT', 'INPUT', 'free'],
  ]);
  assert.equal(row(rows, 'ramChip').title, 'RAM — in use by Alpha Architect · 2 waiting: Beta image tool, Gamma');
  assert.equal(row(rows, 'vramChip').title, 'VRAM — in use by Alpha Architect · 1 waiting: Beta image tool');
  assert.equal(row(rows, 'screenChip').title, 'Screen — free');
  assert.equal(row(rows, 'inputChip').title, 'Keyboard and mouse — free');
});

test('screen and input are separate chips, and an unreadable or incomplete snapshot is unknown', () => {
  const rows = resourceLedgerView({
    resources: [
      { id: 'ram', held: null },
      { id: 'screen', held: { owner: { label: 'Alpha coder-1' }, resources: ['screen', 'input'] } },
    ],
    queue: [{ resources: ['input'], owner: { label: 'screen tool waiting' } }],
  });
  assert.equal(row(rows, 'ramChip').state, 'free');
  assert.equal(row(rows, 'screenChip').state, 'in-use');
  assert.equal(row(rows, 'inputChip').state, 'unknown');
  for (const empty of [null, {}, { error: 'down' }]) {
    const unknown = resourceLedgerView(empty);
    assert.equal(unknown.length, 4);
    assert.equal(unknown.every((chip) => chip.state === 'unknown'), true);
    assert.match(unknown[2].title, /status unavailable/);
  }
});

test('the page carries four chips in one stretch row directly above the tool chips', () => {
  const root = process.cwd();
  const html = fs.readFileSync(path.join(root, 'web/index.html'), 'utf8');
  for (const id of ['ram', 'vram', 'screen', 'input']) {
    assert.match(html, new RegExp(`id="${id}Chip"[^>]*>${id.toUpperCase()}<`));
  }
  assert.equal((html.match(/class="resource-chip /g) || []).length, 4);
  assert.doesNotMatch(html, /id="(ramRow|vramRow|screenResourcesRow)"/);
  assert.ok(html.indexOf('id="resourceChips"') > html.indexOf('id="comfyRow"'));
  assert.ok(html.indexOf('id="resourceChips"') < html.indexOf('id="toolsBtn"'));
  const css = fs.readFileSync(path.join(root, 'web/synapse.css'), 'utf8');
  assert.match(css, /\.resource-chips \{[^}]*display: flex/);
  assert.match(css, /\.resource-chip \{[^}]*flex: 1 1 0/);
  assert.match(css, /\.resource-chip\.is-unknown \{[^}]*#7d8189/);
  assert.match(css, /\.resource-chip\.is-free \{[^}]*var\(--green\)/);
  assert.match(css, /\.resource-chip\.is-in-use \{[^}]*var\(--yellow\)/);
  const app = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');
  assert.match(app, /setInterval\(refreshResources, 4000\)/);
  assert.match(app, /refreshResources\(\);\s+return;/);
  assert.ok(html.indexOf('id="llmRow"') < html.indexOf('id="comfyRow"'), 'ComfyUI follows Local LLM');
  assert.match(html, /id="ledgerModal" hidden/);
  assert.match(html, /id="ledgerBody"/);
});

test('the server entry point hands its one arbiter to createApi, not just the runner', () => {
  const index = fs.readFileSync(path.join(process.cwd(), 'src/index.js'), 'utf8');
  const call = index.slice(index.indexOf('const api = createApi({'));
  const end = call.indexOf('\n  });');
  assert.ok(end > 0);
  assert.match(call.slice(0, end), /\n    resourceArbiter,/);
});

test('the ledger dialog names every pool holder and numbered FIFO waiter', () => {
  const detail = resourceLedgerDetail({
    resources: [
      { id: 'ram', label: 'RAM', held: { owner: { label: 'Alpha Architect' }, resources: ['ram', 'vram'] } },
      { id: 'vram', label: 'VRAM', held: null },
    ],
    queue: [
      { owner: { label: 'Beta image tool', reason: 'render one picture' }, resourcesLabel: 'RAM + VRAM' },
      { owner: { label: 'Gamma' }, resourcesLabel: 'RAM' },
    ],
  });
  assert.deepEqual(detail.resources, [
    { label: 'RAM', inUse: true, holder: 'Alpha Architect', held: 'Alpha Architect — RAM + VRAM' },
    { label: 'VRAM', inUse: false, holder: '', held: 'Free' },
  ]);
  assert.deepEqual(detail.queue, [
    { position: 1, label: 'Beta image tool', resources: 'RAM + VRAM', reason: 'render one picture' },
    { position: 2, label: 'Gamma', resources: 'RAM', reason: '' },
  ]);
  assert.deepEqual(detail.localQueue, []);
});

test('projects queued for the local model are visible and readable in the same dialog', () => {
  const snapshot = {
    resources: [{ id: 'ram', label: 'RAM', held: { owner: { label: 'First project - Architect' }, resources: ['ram', 'vram'] } }, { id: 'vram', label: 'VRAM', held: { owner: { label: 'First project - Architect' }, resources: ['ram', 'vram'] } }],
    queue: [],
    localQueue: [
      { waiter: 'Fourth project - your message', server: 'Glia', dir: 'F:\\p\\fourth' },
      { waiter: '<img onerror=boo> - Architect', server: 'Glia', dir: 'F:\\p\\fifth' },
    ],
  };
  const detail = resourceLedgerDetail(snapshot);
  assert.deepEqual(detail.queue, [], 'they have not reached the memory reservation queue yet');
  assert.deepEqual(detail.localQueue, [
    { position: 1, label: 'Fourth project - your message', server: 'Glia' },
    { position: 2, label: '<img onerror=boo> - Architect', server: 'Glia' },
  ]);
  const html = resourceLedgerBodyHtml(snapshot);
  assert.match(html, /These projects take turns with the local model/);
  assert.match(html, /Fourth project - your message/);
  assert.match(html, /Next up on Glia/);
  assert.match(html, /&lt;img onerror=boo&gt;/, 'labels stay escaped');
  assert.doesNotMatch(html, /Nothing is waiting in line/);
  const chips = resourceLedgerView(snapshot);
  assert.match(row(chips, 'ramChip').title, /2 waiting for the local model/);
  assert.match(row(chips, 'ramChip').title, /Fourth project - your message/);
  assert.doesNotMatch(row(chips, 'screenChip').title, /waiting for the local model/);
});
