// The sidebar names the scarce pools from the server's ledger. It never owns a
// lease and never invents a holder; this pins the small read-only projection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { resourceLedgerView, resourceLedgerDetail } from '../web/resource-status.js';

const row = (rows, id) => rows.find((item) => item.id === id);

test('free memory pools stay quiet while a held pool names its holder and queue count', () => {
  const snapshot = {
    leases: [{ resources: ['ram', 'vram'], owner: { label: 'Alpha Architect' } }],
    queue: [
      { resources: ['ram', 'vram'], owner: { label: 'Beta image tool' } },
      { resources: ['ram'], owner: { label: 'Gamma' } },
    ],
  };
  const rows = resourceLedgerView(snapshot);
  assert.deepEqual(rows.map((r) => r.id), ['ram', 'vram', 'screenResources']);
  assert.deepEqual(row(rows, 'ram'), {
    id: 'ram',
    text: 'Alpha Architect · 2 waiting',
    busy: true,
    title: 'RAM: Alpha Architect — waiting: Beta image tool, Gamma',
  });
  assert.equal(row(rows, 'vram').text, 'Alpha Architect · 1 waiting');
  assert.deepEqual([row(rows, 'screenResources').text, row(rows, 'screenResources').busy], ['free', false]);
});

test('one screen/input lease is one combined row, not the same holder twice', () => {
  const rows = resourceLedgerView({
    leases: [{ resources: ['screen', 'input'], owner: { label: 'Alpha coder-1' } }],
    queue: [{ resources: ['input'], owner: { label: 'screen tool waiting' } }],
  });
  assert.equal(row(rows, 'screenResources').text, 'Alpha coder-1 · 1 waiting');
  assert.equal(row(rows, 'screenResources').busy, true);
  assert.equal(row(rows, 'ram').text, 'free');
});

test('the page carries one RAM, VRAM and Screen/input row wired to the ledger poll', () => {
  const root = process.cwd();
  const html = fs.readFileSync(path.join(root, 'web/index.html'), 'utf8');
  for (const id of ['ram', 'vram', 'screenResources']) {
    assert.match(html, new RegExp(`id="${id}Row"`));
    assert.match(html, new RegExp(`id="${id}State"`));
    assert.match(html, new RegExp(`id="${id}Dot"`));
  }
  const app = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');
  assert.match(app, /setInterval\(refreshResources, 4000\)/);
  assert.match(app, /refreshResources\(\);\s+return;/);
  assert.ok(html.indexOf('id="llmRow"') < html.indexOf('id="comfyRow"'), 'ComfyUI follows Local LLM');
  assert.ok(html.indexOf('id="comfyRow"') < html.indexOf('id="ramRow"'), 'the resource rows follow ComfyUI');
  assert.match(html, /id="ledgerModal" hidden/);
  assert.match(html, /id="ledgerBody"/);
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
    { label: 'RAM', held: 'Alpha Architect — RAM + VRAM' },
    { label: 'VRAM', held: 'Free' },
  ]);
  assert.deepEqual(detail.queue, [
    { position: 1, label: 'Beta image tool', resources: 'RAM + VRAM', reason: 'render one picture' },
    { position: 2, label: 'Gamma', resources: 'RAM', reason: '' },
  ]);
});
