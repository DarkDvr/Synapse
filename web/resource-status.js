// The machine-wide Resource Arbiter, reduced to the sidebar's three scarce pools.
// The server owns the ledger; this module only labels what it reports. Free is quiet,
// a holder is named, and queued requests add one short count without expanding the rail.
import { api } from './api.js';
import { $ } from './dom.js';
import { esc } from './format.js';

const ROWS = [
  { id: 'ram', dom: 'ram' },
  { id: 'vram', dom: 'vram' },
  { id: 'screen', dom: 'screenResources', resources: ['screen', 'input'] },
];

/** Pure view of one GET /api/resources snapshot, for the sidebar and its tests. */
export function resourceLedgerView(snapshot = {}) {
  const heldBy = new Map();
  for (const lease of snapshot.leases || []) {
    for (const id of lease.resources || []) {
      if (!heldBy.has(id)) heldBy.set(id, []);
      heldBy.get(id).push(lease);
    }
  }
  return ROWS.map((row) => {
    const ids = row.resources || [row.id];
    const holders = [...new Set(ids.flatMap((id) => (heldBy.get(id) || []).map((lease) => lease.owner?.label || lease.owner?.kind || 'in use')))];
    const queued = (snapshot.queue || []).filter((wait) => (wait.resources || []).some((id) => ids.includes(id)));
    const ahead = queued.length ? queued.map((wait) => wait.owner?.label || wait.owner?.kind || 'a request') : [];
    const state = holders.length ? holders.join(' + ') : 'free';
    const suffix = queued.length ? ` · ${queued.length} waiting` : '';
    return {
      id: row.dom,
      text: state + suffix,
      busy: holders.length > 0,
      title: `${row.id === 'screen' ? 'Screen / input' : row.id.toUpperCase()}: ${state}` +
        (ahead.length ? ` — waiting: ${ahead.join(', ')}` : ''),
    };
  });
}

let last = '';
let latest = { resources: [], leases: [], queue: [] };

/** Read-only detail dialog: current holder of each pool, then FIFO waiters. */
export function resourceLedgerDetail(snapshot = {}) {
  const name = (owner) => owner?.label || owner?.kind || 'another request';
  const resources = (snapshot.resources || []).map((row) => ({
    label: row.label || String(row.id || '').toUpperCase(),
    held: row.held ? `${name(row.held.owner)} — ${(row.held.resources || []).join(' + ').toUpperCase()}` : 'Free',
  }));
  const queue = (snapshot.queue || []).map((wait, index) => ({
    position: index + 1,
    label: name(wait.owner),
    resources: wait.resourcesLabel || (wait.resources || []).map((id) => id.toUpperCase()).join(' + '),
    reason: wait.owner?.reason || '',
  }));
  return { resources, queue };
}

/** Paint the dialog body. Escaped text only: labels came from clients/projects. */
export function renderLedgerDetail(snapshot) {
  const body = $('ledgerBody');
  if (!body) return;
  const view = resourceLedgerDetail(snapshot);
  const holders = view.resources.map((row) =>
    `<div class="ledger-item"><span>${esc(row.label)}</span><span>${esc(row.held)}</span></div>`).join('');
  const waiting = view.queue.length
    ? view.queue.map((row) =>
      `<div class="ledger-item"><span>${row.position}. ${esc(row.label)}</span><span>${esc(row.resources)}${row.reason ? ` — ${esc(row.reason)}` : ''}</span></div>`).join('')
    : '<div class="ledger-empty">Nothing is waiting for RAM, VRAM or the screen.</div>';
  body.innerHTML = `<div class="ledger-section">Held now</div>${holders || '<div class="ledger-empty">The server has not reported resources yet.</div>'}` +
    `<div class="ledger-section">Waiting in line</div>${waiting}`;
}

function setLedger(open) {
  const modal = $('ledgerModal');
  if (!modal) return;
  modal.hidden = !open;
  if (open) {
    renderLedgerDetail(latest);
    $('ledgerClose')?.focus();
  }
}

if (typeof document !== 'undefined') {
  for (const id of ['ramRow', 'vramRow', 'screenResourcesRow']) {
    const row = $(id);
    if (!row) continue;
    row.classList.add('ledger-row');
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.setAttribute('aria-label', `${row.textContent.trim()} — show resource holders and queue`);
    row.addEventListener('click', () => setLedger(true));
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setLedger(true); }
    });
  }
  $('ledgerClose')?.addEventListener('click', () => setLedger(false));
  $('ledgerModal')?.addEventListener('click', (event) => { if (event.target === $('ledgerModal')) setLedger(false); });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && $('ledgerModal') && !$('ledgerModal').hidden) setLedger(false);
  });
}

/** Repaint only when the server's answer changed; polling is harmless. */
export function renderResourceLedger(snapshot) {
  const rows = resourceLedgerView(snapshot);
  const signature = JSON.stringify(rows);
  if (signature === last) return;
  last = signature;
  for (const row of rows) {
    const dot = $(`${row.id}Dot`);
    const text = $(`${row.id}State`);
    if (dot) dot.className = `status-dot ${row.busy ? 'warn' : 'idle'}`;
    if (text) text.textContent = row.text;
    const line = $(`${row.id}Row`);
    if (line && row.title) line.title = row.title;
  }
}

export async function refreshResources() {
  try {
    latest = await api('GET', '/api/resources');
    renderResourceLedger(latest);
    if ($('ledgerModal') && !$('ledgerModal').hidden) renderLedgerDetail(latest);
  } catch {
    // A status row is not worth breaking the page over; the next poll asks again.
  }
}
