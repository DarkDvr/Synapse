// Projects waiting for machine resources wear the work animation and a ringed
// queue number. Both are read from the live arbiter snapshot at rail paint time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { installPage } from './fake-page.mjs';

let page = installPage();
const { state } = await import('../web/state.js');
const { queuedProjectPositions, queuedProjectFor } = await import('../web/resource-wait.js');
const { renderTree, STALL_MS } = await import('../web/projects.js');
const css = fs.readFileSync('web/synapse.css', 'utf8');
const app = fs.readFileSync('web/app.js', 'utf8');

const snapshot = (queue, leases = []) => ({
  revision: 1,
  queue,
  leases,
  resources: [],
});
const waitRow = (id, name, dir, extra = {}) => ({
  id,
  resources: ['ram', 'vram'],
  resourcesLabel: 'RAM + VRAM',
  owner: { kind: 'local-model', dir, label: `${name} - your message` },
  ...extra,
});

function rail() {
  page = installPage();
  state.projects = [
    { id: 'a', name: 'Alpha', directory: 'C:/alpha', sessions: [{ id: 'a-chat', created: 3 }] },
    { id: 'b', name: 'Beta', directory: 'C:/Beta', sessions: [{ id: 'b-chat', created: 2 }] },
    { id: 'c', name: 'Gamma', directory: 'C:/gamma', sessions: [{ id: 'c-chat', created: 1 }] },
  ];
  state.view = 'session';
  state.sessionId = 'a-chat';
  state.traces = new Map();
  state.runs = new Map();
  state.alarms = [];
  state.busySessions = new Set(['a-chat']);
  state.busySince = new Map([['a-chat', Date.now()]]);
  state.toolsInFlight = new Set();
  state.busyInfo = null;
}

const row = (id) => {
  const html = page.el('projectTree').innerHTML;
  const start = html.indexOf(`data-project-row="${id}"`);
  if (start < 0) return '';
  const next = html.indexOf('data-project-row="', start + 20);
  return html.slice(Math.max(0, start - 220), next < 0 ? undefined : next);
};

test('queue numbers count waiting projects, never duplicate requests or active holders', () => {
  const live = snapshot(
    [
      waitRow('rq_1', 'Gamma', 'C:/gamma'),
      waitRow('rq_2', 'Beta', 'C:/beta/'),
      { ...waitRow('rq_3', 'Gamma renderer', 'C:/gamma'), owner: { kind: 'imagegen', dir: 'C:\\GAMMA', label: 'Gamma image tool' } },
    ],
    [{ id: 'res_a', resources: ['ram', 'vram'], owner: { kind: 'local-model', dir: 'C:/alpha' } }],
  );
  const positions = queuedProjectPositions(live);
  assert.equal(positions.size, 2, 'Gamma has two queued requests but one turn');
  assert.equal(queuedProjectFor(live, 'c:/gamma').number, 1);
  assert.equal(queuedProjectFor(live, 'C:/BETA').number, 2, 'Gamma\'s second request does not push Beta back');
  assert.equal(queuedProjectFor(live, 'C:/alpha'), null, 'the holder is working, not waiting in the queue');
  assert.equal(queuedProjectFor(live, 'C:/delta'), null);
  assert.equal(queuedProjectFor(null, 'C:/beta'), null);
  assert.equal(queuedProjectFor(snapshot([]), 'C:/beta'), null);
});

test('queued rail rows get the yellow work state and ringed number; active holders get no number', () => {
  rail();
  state.resourceSnapshot = snapshot(
    [waitRow('rq_1', 'Gamma', 'C:/gamma/'), waitRow('rq_2', 'Beta', 'C:/beta')],
    [{ id: 'res_a', resources: ['ram', 'vram'], owner: { kind: 'local-model', dir: 'C:/alpha' } }],
  );
  renderTree();
  const gamma = row('c');
  const beta = row('b');
  const alpha = row('a');
  assert.match(gamma, /class="tree-project has-work"/);
  assert.match(gamma, /class="tree-row project has-work"/);
  assert.match(gamma, /class="tree-queue"[^>]*>1<\/span>/);
  assert.match(gamma, /Queue number 1 for RAM \+ VRAM/);
  assert.match(gamma, /waiting in queue: number 1 for RAM \+ VRAM/);
  assert.match(beta, /class="tree-row project has-work"/);
  assert.match(beta, /class="tree-queue"[^>]*>2<\/span>/);
  assert.match(alpha, /has-work/, 'the active holder still works');
  assert.doesNotMatch(alpha, /tree-queue/, 'only queued projects wear a queue number');
});

test('a queued project replaces its stalled dot with the queue number, and regains it only after leaving the queue', () => {
  rail();
  state.busySessions.add('b-chat');
  state.busySince.set('b-chat', Date.now() - STALL_MS - 1000);
  state.resourceSnapshot = snapshot([waitRow('rq_b', 'Beta', 'C:/beta')], []);
  renderTree();
  assert.match(row('b'), /class="tree-queue"[^>]*>1<\/span>/);
  assert.doesNotMatch(row('b'), /tree-live|stalled/, 'queue and stalled never appear together');

  state.resourceSnapshot = { ...state.resourceSnapshot, revision: 2, queue: [], leases: [] };
  renderTree();
  assert.doesNotMatch(row('b'), /tree-queue/, 'granting the project removes its queue number');
  assert.match(row('b'), /class="tree-live on stalled"/, 'the stall mark is back when it is still the current state');
});

test('the ring spins around a stationary tabular number, and stops turning under reduced motion', () => {
  const base = /\.tree-queue \{([\s\S]*?)\}/.exec(css);
  assert.ok(base, 'there is a queue ring rule');
  assert.match(base[1], /width: 18px; height: 18px/, 'a small circle in the old stall slot');
  assert.match(base[1], /color: var\(--yellow\)/);
  assert.match(base[1], /font-variant-numeric: tabular-nums/);
  assert.doesNotMatch(base[1], /animation:/, 'the number itself never turns');
  const ring = /\.tree-queue::before \{([\s\S]*?)\}/.exec(css);
  assert.ok(ring, 'the circle is the ring layer');
  assert.match(ring[1], /border-radius: 50%/);
  assert.match(ring[1], /animation: queue-turn 1\.15s linear infinite/);
  assert.match(css, /@keyframes queue-turn \{[\s\S]*?transform: rotate\(360deg\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.tree-queue::before \{ animation: none; \}/);
});

test('resource snapshots repaint the rail both live and from the periodic refresh', () => {
  assert.match(app, /if \(snapshotChanged \|\| localStarted\) \{\s*renderTree\(\);\s*renderTranscript\(\);/);
  const wiring = /resourceStatusWiring\(\(snapshot\) => \{([\s\S]*?)\n  \}\);/.exec(app);
  assert.ok(wiring, 'the periodic resource refresh is wired');
  assert.ok(
    wiring[1].includes('renderTree()') && wiring[1].includes('renderTranscript()'),
    'periodic snapshots repaint the rail and transcript',
  );
});
