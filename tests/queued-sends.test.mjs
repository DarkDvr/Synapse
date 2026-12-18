// Messages waiting for a local server, kept on disk across a restart.
//
// The queue is memory; the ledger is what lets the next boot send what was waiting.
// Confirmed 21 Nov: a restart erased a queued message and the chat said nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  loadQueued,
  queuedMessageView,
  saveQueued,
  putQueued,
  dropQueued,
  renameQueuedDir,
} from '../src/queued-sends.js';
import { createApi } from '../src/api.js';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-queue-')), 'queued.json');

test('a queued message survives a write and a read', () => {
  const file = tmp();
  assert.deepEqual(loadQueued(file), [], 'a missing ledger is empty');
  putQueued({ sessionId: 'ses_a', dir: 'F:\\p\\a', text: 'draw a cat', files: [], at: 1 }, file);
  const list = loadQueued(file);
  assert.equal(list.length, 1);
  assert.equal(list[0].text, 'draw a cat');
  assert.equal(list[0].dir, 'F:\\p\\a');
});

test('one message per chat, and it leaves when it starts', () => {
  const file = tmp();
  putQueued({ sessionId: 'ses_a', text: 'first', at: 1 }, file);
  putQueued({ sessionId: 'ses_b', text: 'second', at: 2 }, file);
  putQueued({ sessionId: 'ses_a', text: 'first again', at: 3 }, file);
  const list = loadQueued(file);
  assert.equal(list.length, 2, 'a second message for one chat replaced the first');
  assert.equal(list.find((e) => e.sessionId === 'ses_a').text, 'first again');
  dropQueued('ses_a', file);
  assert.deepEqual(loadQueued(file).map((e) => e.sessionId), ['ses_b']);
  dropQueued('ses_b', file);
  assert.deepEqual(loadQueued(file), []);
});

test('a broken or empty ledger is empty, not a crash', () => {
  const file = tmp();
  fs.writeFileSync(file, '{not json', 'utf8');
  assert.deepEqual(loadQueued(file), []);
  fs.writeFileSync(file, JSON.stringify([{ text: 'no session' }, { sessionId: 's1', text: 'ok' }]), 'utf8');
  assert.deepEqual(loadQueued(file).map((e) => e.sessionId), ['s1'], 'an entry with no session is dropped');
  saveQueued([], file);
  assert.deepEqual(loadQueued(file), []);
});

test('a rename moves a waiting message on disk too', () => {
  const file = tmp();
  putQueued({ sessionId: 'ses_a', dir: 'F:\\p\\queue-f', text: 'hi', label: 'queue-f - your message', at: 1 }, file);
  assert.equal(renameQueuedDir('F:\\p\\queue-f', 'F:\\p\\queue-f2', file), 1);
  const entry = loadQueued(file)[0];
  assert.equal(entry.dir, 'F:\\p\\queue-f2');
  assert.equal(entry.label, 'queue-f2 - your message');
  assert.equal(renameQueuedDir('F:\\p\\nope', 'F:\\p\\x', file), 0);
});

test('the browser sees a queued message with attachment names, never their bytes', () => {
  const view = queuedMessageView({
    sessionId: 'ses_a',
    dir: 'F:\\p\\a',
    text: 'Some issues I found:\n1. Save button',
    files: [
      { name: 'screen.png', mime: 'image/png', data: 'A'.repeat(500_000), uri: 'data:image/png;base64,AAAA' },
      { name: 'notes.txt', mime: 'text/plain', data: 'secret bytes' },
    ],
    ref: 'glia/local',
    at: 1797616403409,
  });
  assert.deepEqual(view, {
    text: 'Some issues I found:\n1. Save button',
    files: [
      { name: 'screen.png', mime: 'image/png' },
      { name: 'notes.txt', mime: 'text/plain' },
    ],
    at: 1797616403409,
  });
  assert.equal(JSON.stringify(view).includes('data:image'), false);
  assert.equal(queuedMessageView(null), null);
  assert.equal(queuedMessageView({ sessionId: 's', text: '' }), null, 'an empty queue record shows no blank post');
});

test('/api/pending carries the queued message only for that chat’s send place', async () => {
  const quiet = { info() {}, debug() {}, warn() {}, error() {} };
  const entry = {
    sessionId: 'ses_a',
    dir: 'F:/p/a',
    text: 'A queued request',
    files: [{ name: 'shot.png', mime: 'image/png', data: 'A'.repeat(50_000) }],
    at: 12345,
  };
  const sendLease = {
    waiting: { server: 'Glia', holder: 'imagegen-ns - your message', kind: 'send', since: 12345 },
    held: null,
    ahead: [],
    aheadCount: 0,
  };
  const timerLease = {
    waiting: { server: 'Glia', holder: 'demo - a timer', kind: 'timer', since: 12345 },
    held: null,
    ahead: [],
    aheadCount: 0,
  };
  const api = createApi({
    getConfig: () => ({}),
    applyConfig: async () => {},
    engine: {
      status: () => ({ ready: true, kind: 'stub' }),
      listPendingPermissions: async () => [],
      listActiveSessions: async () => [],
      listSessions: async () => [],
      listForms: async () => [],
      getSession: async (id) => ({ id, directory: id === 'ses_a' ? 'F:/p/a' : 'F:/p/b' }),
    },
    logger: { channel: () => quiet },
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
    notify: null,
    guard: null,
    localLease: { forDir: (_dir, id) => (id === 'ses_a' ? sendLease : timerLease) },
    loadQueue: () => [entry],
  });
  const out = await api.pending('ses_a');
  assert.deepEqual(out.lease.queued, {
    text: 'A queued request',
    files: [{ name: 'shot.png', mime: 'image/png' }],
    at: 12345,
  });
  assert.equal(JSON.stringify(out).includes('AAAA'), false, 'attachment bytes came back on the poll');
  const other = await api.pending('ses_b');
  assert.equal(other.lease.queued, undefined, 'a waiting timer or another chat got the queued message');
});
