// Stop Run on a permission card must stop the turn before refusing the card.
// Refusing alone can be read as "try another way" and let the model immediately go on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../src/api.js';

function fixture({ replyThrows = null, desk = null } = {}) {
  let active = ['ses_worker'];
  let messages = [{ id: 'm1', type: 'assistant', completed: null }];
  const interrupted = [];
  const replied = [];
  const synthetic = [];
  const answered = [];
  const engine = {
    status: () => ({ ready: true, kind: 'stub' }),
    getSession: async (id) => ({ id, directory: 'F:\\projects\\demo', single: true }),
    listSessions: async () => [{ id: 'ses_worker', directory: 'F:\\projects\\demo' }],
    listActiveSessions: async () => active,
    listForms: async () => [],
    listPendingPermissions: async () => [],
    listSessionPermissions: async () => [],
    listSessionForms: async () => [],
    getMessages: async () => messages,
    interrupt: async (id) => {
      interrupted.push(id);
      active = [];
      messages = [...messages, { id: `idle_${interrupted.length}`, type: 'idle' }];
    },
    replyPermission: async (sessionId, requestId, decision) => {
      if (replyThrows) throw replyThrows;
      replied.push({ sessionId, requestId, decision });
    },
    synthetic: async (sessionId, text) => { synthetic.push({ sessionId, text }); },
  };
  const logger = { channel: () => ({ info() {}, debug() {}, warn() {}, error() {} }) };
  const permissionLog = {
    get: (id) => id === 'per_1' ? {
      requestId: id, sessionId: 'ses_worker', role: 'coder-1', scope: 'outside',
      action: 'edit', resources: ['src/app.js'],
    } : null,
    answer: (id, decision, by, note) => {
      answered.push({ id, decision, by, note });
      return { requestId: id, sessionId: 'ses_worker', effect: decision === 'reject' ? 'deny' : 'allow', note };
    },
  };
  const api = createApi({
    getConfig: () => ({}), applyConfig: async () => {}, engine, logger,
    getBootError: () => null, projects: {}, toolStats: null, probe: null,
    modelCache: null, inspectModel: null, probeDir: null,
    runs: null, engineUpdate: null, restart: null, notify: null, guard: null,
    permissionLog, permissionGate: { remember() {} }, desk,
  });
  return { api, interrupted, replied, synthetic, answered };
}

test('Stop Run arms the hard stop, refuses the pending permission, and sends no carry-on note', async () => {
  const { api, interrupted, replied, synthetic, answered } = fixture();
  const out = await api.permission('ses_worker', {
    requestId: 'per_1', decision: 'reject', stopRun: true,
  });
  assert.equal(out.ok, true);
  assert.equal(out.stopped, true);
  assert.deepEqual(interrupted, ['ses_worker'], 'the engine was interrupted before the card was refused');
  assert.deepEqual(replied, [{ sessionId: 'ses_worker', requestId: 'per_1', decision: 'reject' }]);
  assert.equal(synthetic.length, 0, 'Stop Run must not inject a refusal note telling the role to carry on');
  assert.equal(answered[0].decision, 'reject');
  assert.equal(answered[0].note, 'Stop Run');
});

test('an ordinary Reject still explains the refusal and does not interrupt the turn', async () => {
  const { api, interrupted, replied, synthetic } = fixture();
  const out = await api.permission('ses_worker', { requestId: 'per_1', decision: 'reject' });
  assert.equal(out.ok, true);
  assert.equal(out.stopped, undefined);
  assert.deepEqual(interrupted, []);
  assert.equal(replied[0].decision, 'reject');
  assert.equal(synthetic.length, 1, 'plain rejection keeps its existing carry-on guidance');
});

test('Stop Run still succeeds when interrupting already settled the engine card', async () => {
  const err = new Error('permission not found');
  const { api, interrupted, synthetic } = fixture({ replyThrows: err });
  const out = await api.permission('ses_worker', { requestId: 'per_1', decision: 'reject', stopRun: true });
  assert.equal(out.ok, true);
  assert.equal(out.already, true);
  assert.deepEqual(interrupted, ['ses_worker']);
  assert.equal(synthetic.length, 0);
});

test('a late screen answer is already resolved and never becomes an engine permission', async () => {
  let deskAnswers = 0;
  const { api, replied } = fixture({
    desk: {
      answer: async () => {
        deskAnswers += 1;
        return { ok: false, reason: 'that request is gone' };
      },
    },
  });
  const out = await api.permission('ses_worker', { requestId: 'scr_late_1', decision: 'once' });
  assert.equal(deskAnswers, 1, 'the desk was not asked about the screen request');
  assert.equal(out.ok, true);
  assert.equal(out.screen, true);
  assert.equal(out.already, true);
  assert.equal(replied.length, 0, 'a screen request id was sent to the engine as a permission');
});
