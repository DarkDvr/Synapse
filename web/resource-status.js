// The machine-wide Resource Arbiter, reduced to four small sidebar chips.
// The server owns the ledger; this module only colours what it reports. Grey means
// the snapshot could not be read for that pool, green means free, yellow means in use.
// The full holder and queue words live in the tooltip and the ledger dialog.
import { api } from './api.js';
import { $ } from './dom.js';
import { esc } from './format.js';

let snapshotWired = () => {};
/** The app paints the project's queue position from this same public snapshot. */
export function resourceStatusWiring(fn) {
  if (typeof fn === 'function') snapshotWired = fn;
}

const ROWS = [
  { id: 'ram', dom: 'ramChip', label: 'RAM' },
  { id: 'vram', dom: 'vramChip', label: 'VRAM' },
  { id: 'screen', dom: 'screenChip', label: 'SCREEN' },
  { id: 'input', dom: 'inputChip', label: 'INPUT' },
];

/**
 * Pure chip view of one GET /api/resources snapshot.
 * `snapshot` must be null when the read failed: previous data is not presented as
 * current. A catalogued resource missing from a successful answer is also unknown.
 */
export function resourceLedgerView(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.resources)) {
    return ROWS.map((row) => ({
      id: row.dom, label: row.label, state: 'unknown', text: row.label,
      title: `${row.id === 'screen' ? 'Screen' : row.id === 'input' ? 'Keyboard and mouse' : row.id.toUpperCase()} — status unavailable`,
    }));
  }
  return ROWS.map((row) => {
    const entry = snapshot.resources.find((item) => item.id === row.id);
    const held = entry?.held?.owner;
    const holders = held ? [held.label || held.kind || 'in use'] : [];
    const queued = (snapshot.queue || []).filter((wait) => (wait.resources || []).includes(row.id));
    const ahead = queued.length ? queued.map((wait) => wait.owner?.label || wait.owner?.kind || 'a request') : [];
    const localWaiting = ['ram', 'vram'].includes(row.id) ? (snapshot.localQueue || []) : [];
    const localAhead = localWaiting.map((wait) => wait.waiter || 'a message');
    const state = !entry ? 'unknown' : holders.length ? 'in-use' : 'free';
    const label = row.id === 'screen' ? 'Screen' : row.id === 'input' ? 'Keyboard and mouse' : row.id.toUpperCase();
    const status = state === 'unknown' ? 'status unavailable' : state === 'free' ? 'free' : `in use by ${holders[0]}`;
    return {
      id: row.dom,
      label: row.label,
      state,
      text: row.label,
      title: `${label} — ${status}` +
        (queued.length ? ` · ${queued.length} waiting` : '') +
        (localWaiting.length ? ` · ${localWaiting.length} waiting for the local model` : '') +
        (ahead.length || localAhead.length ? `: ${[...ahead, ...localAhead].join(', ')}` : ''),
    };
  });
}

let last = '';
let latest = { resources: [], leases: [], queue: [] };

/** Read-only detail dialog: current holder of each pool, then FIFO waiters. */
export function resourceLedgerDetail(snapshot = {}) {
  snapshot = snapshot || {};
  const name = (owner) => owner?.label || owner?.kind || 'another request';
  const resources = (snapshot.resources || []).map((row) => ({
    label: row.label || String(row.id || '').toUpperCase(),
    inUse: Boolean(row.held),
    holder: row.held ? name(row.held.owner) : '',
    held: row.held ? `${name(row.held.owner)} — ${(row.held.resources || []).join(' + ').toUpperCase()}` : 'Free',
  }));
  const queue = (snapshot.queue || []).map((wait, index) => ({
    position: index + 1,
    label: name(wait.owner),
    resources: wait.resourcesLabel || (wait.resources || []).map((id) => id.toUpperCase()).join(' + '),
    reason: wait.owner?.reason || '',
  }));
  const localQueue = (snapshot.localQueue || []).map((wait, index) => ({
    position: index + 1,
    label: wait.waiter || wait.dir || 'a message',
    server: wait.server || 'local model',
  }));
  return { resources, queue, localQueue };
}

/** Pure dialog markup. Escaped text only: labels came from clients/projects. */
export function resourceLedgerBodyHtml(snapshot) {
  const view = resourceLedgerDetail(snapshot);
  const holders = view.resources.map((row) => `<div class="ledger-pool ${row.inUse ? 'is-busy' : 'is-free'}">
          <div class="ledger-pool-head"><span class="ledger-pool-dot"></span><span class="ledger-pool-name">${esc(row.label)}</span><span class="ledger-pool-state">${row.inUse ? 'In use' : 'Free'}</span></div>
          <div class="ledger-pool-holder">${row.inUse ? esc(row.holder) : 'Nothing is using it'}</div>
        </div>`).join('');
  const memoryWaiters = view.queue.map((row) =>
      `<div class="ledger-wait is-memory">
          <span class="ledger-pos">${row.position}</span>
          <div class="ledger-wait-copy"><span class="ledger-wait-name">${esc(row.label)}</span>${row.reason ? `<span class="ledger-wait-reason">${esc(row.reason)}</span>` : ''}</div>
          <span class="ledger-need">${esc(row.resources)}</span>
        </div>`).join('');
  const localWaiters = view.localQueue.length
    ? `<div class="ledger-subhead"><span>Waiting for the local model</span><span class="ledger-count">${view.localQueue.length}</span></div>
        <p class="ledger-help">These projects take turns with the local model. RAM and VRAM are requested when each turn starts.</p>` +
      view.localQueue.map((row) =>
        `<div class="ledger-wait is-local">
          <span class="ledger-pos">${row.position}</span>
          <div class="ledger-wait-copy"><span class="ledger-wait-name">${esc(row.label)}</span></div>
          <span class="ledger-stage">Next up on ${esc(row.server)}</span>
        </div>`).join('')
    : '';
  const memoryCount = view.queue.length ? `<span class="ledger-count">${view.queue.length}</span>` : '';
  const memoryGroup = memoryWaiters ? `<div class="ledger-subhead"><span>Waiting for memory or screen</span>${memoryCount}</div>${memoryWaiters}` : '';
  const total = view.queue.length + view.localQueue.length;
  const waiting = total
    ? memoryGroup + localWaiters
    : '<div class="ledger-empty"><span class="ledger-empty-dot"></span><span>Nothing is waiting in line.</span></div>';
  return `<div class="ledger-label">In use now</div>
      <div class="ledger-pools">${holders || '<div class="ledger-empty"><span>Nothing has reported yet.</span></div>'}</div>
      <div class="ledger-heading"><span>Waiting in line</span>${total ? `<span class="ledger-count">${total}</span>` : ''}</div>
      <div class="ledger-waiting">${waiting}</div>`;
}

/** Paint the dialog body from a read-only server snapshot. */
export function renderLedgerDetail(snapshot) {
  const body = $('ledgerBody');
  if (!body) return;
  body.innerHTML = resourceLedgerBodyHtml(snapshot);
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
  for (const row of ROWS) {
    const chip = $(row.dom);
    if (!chip) continue;
    chip.addEventListener('click', () => setLedger(true));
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
    const chip = $(row.id);
    if (!chip) continue;
    chip.className = `resource-chip is-${row.state}`;
    chip.dataset.state = row.state;
    chip.textContent = row.text;
    chip.title = row.title;
    chip.setAttribute('aria-label', row.title);
  }
}

export async function refreshResources() {
  try {
    latest = await api('GET', '/api/resources');
    snapshotWired(latest);
    renderResourceLedger(latest);
    if ($('ledgerModal') && !$('ledgerModal').hidden) renderLedgerDetail(latest);
  } catch {
    // Unknown is a real answer for the chips: never keep an old green/yellow state
    // alive when this poll could not read the ledger. The next poll asks again.
    latest = null;
    renderResourceLedger(null);
    if ($('ledgerModal') && !$('ledgerModal').hidden) renderLedgerDetail({});
  }
}
