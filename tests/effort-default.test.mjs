// A new model's starting thinking effort.
//
// The operator's rules (17 Dec, 30 Dec): a model with three or more thinking
// levels starts one below its maximum, and changing a project's model always
// selects that default for the new model. Their local Qwen4 ladder is
// xhigh/high/low, so a new model begins at high even if the old level was valid.
// Choosing another effort still works, and a shorter ladder keeps the old
// empty/default choice.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { installPage, FakeElement } from './fake-page.mjs';

installPage();
const { state } = await import('../web/state.js');
const { defaultEffortFor, effortFor, topEfforts } = await import('../web/run-view.js');
const { renderEffort, setRoleModel, cycleEffort, roleModelsWiring } = await import('../web/role-models.js');

roleModelsWiring({
  modelLabel: (name) => name,
  modelTitle: () => '',
  openDialog: async () => null,
  renderRoleActivity: () => {},
});

const variants = (ids) => ids.map((id) => ({ id, label: id }));
const qwen = { ref: 'local/qwen4', name: 'Qwen4', variants: variants(['low', 'high', 'xhigh']) };

const response = (obj) => ({
  ok: true,
  status: 200,
  headers: { get: () => null },
  text: async () => JSON.stringify(obj),
});

function useProject(saved, models) {
  state.sessionId = 's1';
  state.config = { roles: {} };
  state.models = models;
  state.projects = [{
    id: 'p1',
    directory: 'F:/p1',
    sessions: [{ id: 's1', model: 'local/old', variant: saved }],
    roles: { architect: { ref: 'local/old', variant: saved } },
  }];
}

function stubFetch() {
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), method: opts?.method || 'GET', body: opts?.body });
    if (String(url).endsWith('/roles')) {
      const sent = JSON.parse(opts.body);
      return response({
        ok: true,
        roles: { ...state.projects[0].roles, [sent.role]: { ref: sent.ref, variant: sent.variant } },
      });
    }
    return response({ ok: true });
  };
  return calls;
}

async function choose(role, ref, saved, models, previousRef = 'local/old') {
  useProject(saved, models);
  state.projects[0].roles[role] = { ref: previousRef, variant: saved };
  state.projects[0].sessions[0].model = previousRef;
  const calls = stubFetch();
  const oldGet = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === 'toastRegion' ? null : oldGet(id));
  try {
    await setRoleModel(role, ref);
  } finally {
    globalThis.document.getElementById = oldGet;
  }
  return JSON.parse(calls.find((call) => call.url.endsWith('/roles')).body);
}

async function clickEffort(role, current, models) {
  useProject(current, models);
  state.projects[0].roles[role] = { ref: qwen.ref, variant: current };
  const calls = stubFetch();
  const select = { value: qwen.ref, classList: { add() {}, remove() {} } };
  const button = new FakeElement('', 'button');
  const oldQuery = globalThis.document.querySelector;
  globalThis.document.querySelector = (selector) =>
    selector.includes('.role-model') ? select : selector.includes('.role-effort') ? button : null;
  try {
    await cycleEffort(role);
  } finally {
    globalThis.document.querySelector = oldQuery;
  }
  return JSON.parse(calls.find((call) => call.url.endsWith('/roles')).body).variant;
}

test('a three-level model with no saved effort starts one below its maximum', async () => {
  const sent = await choose('architect', qwen.ref, '', [qwen]);
  assert.equal(sent.ref, qwen.ref);
  assert.equal(sent.variant, 'high', 'xhigh is the maximum, high is one below it');
});

test('changing a project model always starts at one below its maximum', async () => {
  const savedLow = await choose('architect', qwen.ref, 'low', [qwen]);
  assert.equal(savedLow.variant, 'high', 'the old model’s low was still valid, but the model changed');

  const twoLevel = { ref: 'local/two', name: 'Two', variants: variants(['low', 'high']) };
  const savedHigh = await choose('architect', twoLevel.ref, 'high', [twoLevel]);
  assert.equal(savedHigh.variant, '', 'a two-level model has no one-below-max default');
});

test('saving the same model keeps the explicit effort the operator chose', async () => {
  const same = await choose('architect', qwen.ref, 'low', [qwen], qwen.ref);
  assert.equal(same.variant, 'low', 'no model change happened, so the chosen low stays');
});

test('a click walks the thinking ladder from weakest to strongest, then wraps', async () => {
  assert.equal(await clickEffort('architect', 'low', [qwen]), 'high');
  assert.equal(await clickEffort('architect', 'high', [qwen]), 'xhigh');
  assert.equal(await clickEffort('architect', 'xhigh', [qwen]), 'low');
});

test('a saved level the new model does not offer gives way to the new default', async () => {
  const sent = await choose('architect', qwen.ref, 'medium', [qwen]);
  assert.equal(sent.variant, 'high');
});

test('shorter ladders keep the old empty choice, including an on/off switch', async () => {
  const twoLevel = { ref: 'local/two', name: 'Two', variants: variants(['low', 'high']) };
  const two = await choose('architect', twoLevel.ref, '', [twoLevel]);
  assert.equal(two.variant, '', 'two levels have no second-from-max default');

  const toggle = { ref: 'local/one', name: 'One', variants: variants(['off', 'high']) };
  const one = await choose('architect', toggle.ref, '', [toggle]);
  assert.equal(one.variant, '', 'the off/on switch is not a three-rung ladder');
});

test('more than three levels still start at the second strongest', () => {
  const six = { variants: variants(['a', 'b', 'c', 'd', 'e', 'f']) };
  assert.deepEqual(topEfforts(six).map((v) => v.id), ['d', 'e', 'f']);
  assert.equal(defaultEffortFor(six), 'e', 'second strongest of the full ladder');
  assert.equal(effortFor(six, ''), 'e');
  assert.equal(effortFor(six, 'd'), 'd', 'a saved rung the button offers stays the operator’s choice');
  assert.equal(effortFor(six, 'missing'), 'e');
  assert.equal(defaultEffortFor({ variants: variants(['off', 'high']) }), '');
  assert.equal(defaultEffortFor({ variants: [] }), '');
});

test('the card draws the starting effort without waiting for a click', () => {
  useProject('', [qwen]);
  const select = { value: qwen.ref };
  const button = new FakeElement('', 'button');
  const oldQuery = globalThis.document.querySelector;
  globalThis.document.querySelector = (selector) =>
    selector.includes('.role-model') ? select : selector.includes('.role-effort') ? button : null;
  try {
    renderEffort('architect');
    assert.equal(button.dataset.level, '2', 'high is two chevrons, not the three of xhigh');
    assert.equal(button.title, 'Thinking effort: high — 2 of 3 levels');
    assert.equal(button.getAttribute('aria-label'), button.title);

    useProject('xhigh', [qwen]);
    renderEffort('architect');
    assert.equal(button.dataset.level, '3', 'an explicitly saved xhigh is still shown as saved');
  } finally {
    globalThis.document.querySelector = oldQuery;
  }
});
