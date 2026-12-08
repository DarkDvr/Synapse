// A role's model change must reach the run that is waiting on it.
//
// The operator's words (30 Oct): when I switch a model for a role that is stuck
// waiting on a timeout — a temporary provider limit — stop that timeout and tell
// the role to continue. The runner does the waking (tests/ladder.test.mjs); this
// is the wiring: a saved config whose role reference changed calls wakeRole, and
// a save that changed nothing does not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createApi } from '../src/api.js';

const read = (rel) => fs.readFileSync(path.join(import.meta.dirname, '..', rel), 'utf8');

const quiet = { info() {}, debug() {}, warn() {}, error() {} };

function harness(initial) {
  let current = structuredClone(initial);
  const woken = [];
  const api = createApi({
    getConfig: () => current,
    applyConfig: (next) => {
      current = next;
      return next;
    },
    engine: { status: () => ({ ready: true, kind: 'stub' }) },
    logger: { channel: () => quiet },
    getBootError: () => null,
    projects: {},
    toolStats: null,
    probe: null,
    modelCache: null,
    inspectModel: null,
    probeDir: null,
    runs: {
      wakeRole: (role, model) => {
        woken.push({ role, model });
        return 1;
      },
    },
    engineUpdate: null,
    synapseUpdate: null,
    restart: null,
    notify: null,
    permissionLog: null,
    permissionGate: { retime() {} },
  });
  return { api, woken };
}

const CONFIG = {
  roles: { 'coder-1': { ref: 'provider/one' }, designer: { ref: 'provider/design' } },
};

test('choosing a model never asks the model anything', () => {
  // 8 Dec: saving a role's model fired POST /api/models/inspect, which prompts the model to
  // list its tools — and on a local provider that prompt is a load, several gigabytes on
  // the card because somebody opened a picker. Boot did the same for every chosen model.
  // Choosing a model is a decision about a file: nothing is sent to it.
  assert.doesNotMatch(read('web/role-models.js'), /api\('POST', '\/api\/models\/inspect'/);
  assert.doesNotMatch(
    read('src/index.js'),
    /for \(const sel of Object\.values\(getConfig\(\)\.roles/,
    'boot must not re-ask every role model',
  );
  // The endpoint itself stays: an explicit check is still allowed to cost a load.
  assert.match(read('src/server.js'), /api\.inspectModel/);
});

test('a changed role reference wakes that role on the new model', async () => {
  const { api, woken } = harness(CONFIG);
  await api.saveConfig({ roles: { 'coder-1': { ref: 'provider/two' }, designer: { ref: 'provider/design' } } });
  assert.equal(woken.length, 1);
  assert.equal(woken[0].role, 'coder-1');
  assert.equal(woken[0].model.ref, 'provider/two');
});

test('a save that changes no model wakes nobody', async () => {
  const { api, woken } = harness(CONFIG);
  await api.saveConfig(structuredClone(CONFIG));
  assert.deepEqual(woken, []);
});

test('two roles changed in one save are both woken', async () => {
  const { api, woken } = harness(CONFIG);
  await api.saveConfig({ roles: { 'coder-1': { ref: 'provider/two' }, designer: { ref: 'provider/design-2' } } });
  assert.equal(woken.length, 2);
  assert.deepEqual(woken.map((w) => w.role).sort(), ['coder-1', 'designer']);
});
