// A new model's starting thinking effort.
//
// The operator's rule (17 Dec): a model with three or more thinking levels starts
// one below its maximum. Their local Qwen4 ladder is xhigh/high/low, so its new
// models begin at high. A saved effort the new model still offers wins, and a
// shorter ladder keeps the old empty/default choice.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { installPage, FakeElement } from './fake-page.mjs';

installPage();
const { state } = await import('../web/state.js');
const { defaultEffortFor, effortFor, topEfforts } = await import('../web/run-view.js');
const { renderEffort, setRoleModel, roleModelsWiring } = await import('../web/role-models.js');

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

async function choose(role, ref, saved, models) {
  useProject(saved, models);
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

test('a three-level model with no saved effort starts one below its maximum', async () => {
  const sent = await choose('architect', qwen.ref, '', [qwen]);
  assert.equal(sent.ref, qwen.ref);
  assert.equal(sent.variant, 'high', 'xhigh is the maximum, high is one below it');
});

test('a valid saved effort for the project is kept instead of the default', async () => {
  const savedLow = await choose('architect', qwen.ref, 'low', [qwen]);
  assert.equal(savedLow.variant, 'low', 'the operator already chose low for this project');

  const twoLevel = { ref: 'local/two', name: 'Two', variants: variants(['low', 'high']) };
  const savedHigh = await choose('architect', twoLevel.ref, 'high', [twoLevel]);
  assert.equal(savedHigh.variant, 'high');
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
