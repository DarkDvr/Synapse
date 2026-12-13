// Compaction: the context is condensed and a handover is kept; the chat stays.
// The rules that matter are about what must NOT happen when a compact fails —
// no handover means no document change and no session replacement.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createApi } from '../src/api.js';
import { tmpdir } from './tmpdir.mjs';

const project = () => tmpdir('synapse-compact-');

function harness({
  dir,
  before = [{ id: 'm1', type: 'user', created: 1 }, { id: 'm2', type: 'assistant', created: 2 }],
  summary = '## Objective\n- Finish the thing',
  compactFails = null,
  compactionFails = false,
  neverSummaries = false,
  active = [],
  single = false,
  auto = true,
  runningCompaction = false,
} = {}) {
  const calls = [];
  const notes = [];
  let compactRequested = false;
  const compaction = {
    id: 'cmp_1',
    type: 'compaction',
    created: Date.now(),
    raw: { status: runningCompaction ? 'running' : 'completed', summary, time: { created: Date.now() } },
  };
  const failedCompaction = {
    id: 'cmp_failed',
    type: 'compaction',
    created: Date.now(),
    error: 'Compaction cancelled',
    raw: { status: 'failed', error: { type: 'aborted', message: 'Compaction cancelled' } },
  };
  const engine = {
    status: () => ({ ready: true, kind: 'stub' }),
    getSession: async (id) => ({
      id,
      directory: dir,
      single,
      auto,
      model: 'deepseek/deepseek-flash',
      variant: 'high',
      metadata: { synapse: { auto, role: 'architect' } },
    }),
    getMessages: async () =>
      runningCompaction || (compactRequested && !neverSummaries)
        ? [...before, compactionFails ? failedCompaction : compaction]
        : before,
    listActiveSessions: async () => active,
    listSessions: async () => [{ id: 'ses_old', directory: dir, title: 'Old', single, auto }],
    listPendingPermissions: async () => [],
    listForms: async () => [],
    interrupt: async () => {},
    compact: async (sessionId) => {
      calls.push({ at: 'compact', sessionId });
      if (compactFails) throw new Error(compactFails);
      compactRequested = true;
    },
    createSession: async (body) => {
      calls.push({ at: 'create', body });
      return { id: 'ses_new', directory: dir, metadata: body.metadata };
    },
    deleteSession: async (sessionId) => { calls.push({ at: 'delete', sessionId }); },
    setInstruction: async () => true,
    updateSessionPermissions: async () => {},
    prompt: async () => ({}),
  };
  const permissionMemory = { carry: (from, to) => calls.push({ at: 'carry', from, to }) };
  const api = createApi({
    getConfig: () => ({}),
    applyConfig: async () => {},
    engine,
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
    notify: (ev) => notes.push(ev),
    guard: null,
    permissionMemory,
  });
  return { api, calls, notes, compaction };
}

test('only the chat being compacted is told it is compacting', () => {
  // The flag was a count across every active session, so a compaction in one project
  // put "Compacting…" on whichever chat asked about itself (13 Dec).
  const api = fs.readFileSync(path.join(process.cwd(), 'src', 'api.js'), 'utf8');
  assert.doesNotMatch(api, /live\.length !== \(active \|\| \[\]\)\.length/, 'the compacting flag is still a count');
  assert.match(api, /quietly\.has\(sessionId\)/, 'the flag is not asked about this session');
});

test('a compaction message the engine never closed stops saying "Compacting"', async () => {
  const dir = project();
  // The engine writes the message when a compaction starts and never closes it, and a
  // quiet compaction's end event is not broadcast — so a page meeting that message
  // later had a row that said "Compacting" with a clock that never stopped (13 Dec).
  const stale = harness({ dir, runningCompaction: true });
  const page = await stale.api.messages('ses_old');
  const row = page.messages.find((m) => m.type === 'compaction');
  assert.equal(row.raw.status, 'completed', 'a finished compaction is still served as running');

  // The same message while the chat really is compacting stays running.
  const live = harness({ dir, runningCompaction: true, active: ['ses_old'] });
  const during = await live.api.messages('ses_old');
  const still = during.messages.find((m) => m.type === 'compaction');
  assert.equal(still.raw.status, 'running', 'a compaction in flight was called finished');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a compact writes the handover and keeps the same chat', async () => {
  const dir = project();
  const h = harness({ dir });
  const out = await h.api.compactSession('ses_old', { timeoutMs: 3000 });

  assert.equal(out.ok, true);
  assert.equal(out.inPlace, true);
  assert.equal(out.sessionId, 'ses_old');
  assert.equal(out.oldSessionId, 'ses_old');
  assert.equal(out.summary.includes('Finish the thing'), true);

  // The handover is in the project document, and the marker says in place.
  const doc = fs.readFileSync(path.join(dir, '.project', 'project.md'), 'utf8');
  assert.match(doc, /## Handover[\s\S]*Finish the thing/);
  assert.match(doc, /### compact · [\s\S]*compacted in place/);

  assert.equal(h.calls.some((c) => c.at === 'create'), false);
  assert.equal(h.calls.some((c) => c.at === 'delete'), false);
  assert.equal(h.calls.some((c) => c.at === 'carry'), false);
  const told = h.notes.filter((n) => n.type === 'project.compacted');
  assert.equal(told.length, 1);
  assert.equal(told[0].inPlace, true);
  assert.equal(told[0].oldSessionId, 'ses_old');
  assert.equal(told[0].sessionId, 'ses_old');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a compact that never gets a handover deletes nothing', async () => {
  const dir = project();
  const h = harness({ dir, neverSummaries: true });
  await assert.rejects(() => h.api.compactSession('ses_old', { timeoutMs: 1200 }), (err) => err.status === 504);
  assert.equal(h.calls.some((c) => c.at === 'create'), false);
  assert.equal(h.calls.some((c) => c.at === 'delete'), false);
  assert.equal(fs.existsSync(path.join(dir, '.project', 'project.md')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a compact the engine refuses deletes nothing', async () => {
  const dir = project();
  const h = harness({ dir, compactFails: 'the engine is having a moment' });
  await assert.rejects(() => h.api.compactSession('ses_old', { timeoutMs: 3000 }), (err) => err.status === 502);
  assert.equal(h.calls.some((c) => c.at === 'delete'), false);
  assert.equal(h.calls.some((c) => c.at === 'create'), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a compact the engine cancels deletes nothing', async () => {
  const dir = project();
  const h = harness({ dir, compactionFails: true });
  await assert.rejects(() => h.api.compactSession('ses_old', { timeoutMs: 3000 }), (err) => err.status === 409);
  assert.equal(h.calls.some((c) => c.at === 'create'), false);
  assert.equal(h.calls.some((c) => c.at === 'delete'), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Stop cancels an in-flight compact instead of waiting out the timeout', async () => {
  const dir = project();
  const h = harness({ dir, neverSummaries: true });
  const pending = h.api.compactSession('ses_old', { timeoutMs: 10000 });
  await new Promise((r) => setTimeout(r, 150));
  await h.api.interrupt('ses_old');
  await assert.rejects(pending, (err) => err.status === 409 && /cancel/i.test(err.message));
  assert.equal(h.calls.some((c) => c.at === 'create'), false);
  assert.equal(h.calls.some((c) => c.at === 'delete'), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a working project cannot be compacted', async () => {
  const dir = project();
  const h = harness({ dir, active: ['ses_old'] });
  await assert.rejects(() => h.api.compactSession('ses_old', { timeoutMs: 3000 }), (err) => err.status === 409);
  assert.equal(h.calls.some((c) => c.at === 'compact'), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an empty conversation has nothing to compact', async () => {
  const dir = project();
  const h = harness({ dir, before: [] });
  await assert.rejects(() => h.api.compactSession('ses_old', { timeoutMs: 3000 }), (err) => err.status === 400);
  assert.equal(h.calls.some((c) => c.at === 'compact'), false);
  fs.rmSync(dir, { recursive: true, force: true });
});
