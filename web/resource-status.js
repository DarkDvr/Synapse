// The machine-wide Resource Arbiter, reduced to the sidebar's three scarce pools.
// The server owns the ledger; this module only labels what it reports. Free is quiet,
// a holder is named, and queued requests add one short count without expanding the rail.
import { api } from './api.js';
import { $ } from './dom.js';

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
    renderResourceLedger(await api('GET', '/api/resources'));
  } catch {
    // A status row is not worth breaking the page over; the next poll asks again.
  }
}
