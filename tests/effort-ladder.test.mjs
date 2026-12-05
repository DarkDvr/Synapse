// The levels a local server reports, carried into Synapse in the order the card counts.
//
// The chain the Glia dev described (5 Dec): the provider reports the levels its model really
// has, highest first; Synapse stores them lowest first (the order the three-chevron rule
// counts in); the button takes the top three. The last link — declaring them to the engine so
// a click reaches the model — is parked: in a provider entry the engine's config allows
// `variants: { <id>: { disabled } }` only, and the effort list belongs in a model definition
// (`capabilities.reasoning.effort`), which is a different section and still to be proven.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { fetchProviderModels, fetchModelLevels, pickLevel } from '../src/providers.js';

const stub = (body) => async () => ({ ok: true, status: 200, text: async () => body });

test('the levels a local server reports are kept, lowest first', async () => {
  const r = await fetchProviderModels(
    { baseURL: 'http://127.0.0.1:8080/v1', apiKey: '' },
    {
      fetchImpl: stub(
        JSON.stringify({
          object: 'list',
          data: [
            // Glia reports `thinking`, highest first — the reverse of the order the card
            // counts chevrons in.
            { id: 'qwen4-35b-a3b-512k', thinking: ['xhigh', 'high', 'low'], thinkingDefault: 'high' },
            { id: 'qwen3.8-flash', thinking: ['xhigh', 'medium', 'low'], thinkingDefault: 'xhigh' },
            // A provider that answers only the /api/thinking shape.
            { id: 'from-rungs', rungs: ['high', 'low'] },
            { id: 'no-levels', object: 'model' },
          ],
        }),
      ),
    },
  );
  const byId = (id) => r.models.find((m) => m.id === id);
  assert.deepEqual(byId('qwen4-35b-a3b-512k').efforts, ['low', 'high', 'xhigh'], 'highest first becomes lowest first');
  assert.deepEqual(byId('qwen3.8-flash').efforts, ['low', 'medium', 'xhigh']);
  assert.deepEqual(byId('from-rungs').efforts, ['low', 'high'], 'rungs are read the same way');
  assert.equal(byId('no-levels').efforts, undefined, 'a model with no levels gets no list, not an invented one');
});

test('the button takes the top three, strongest last, and counts from the top', async () => {
  const { topEfforts } = await import('../web/run-view.js');
  const model = { variants: ['low', 'high', 'xhigh'].map((id) => ({ id, label: id })) };
  assert.deepEqual(topEfforts(model).map((v) => v.id), ['low', 'high', 'xhigh']);
  const six = { variants: ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id, label: id })) };
  assert.deepEqual(topEfforts(six).map((v) => v.id), ['d', 'e', 'f'], 'the top three of six');
});

test('the level to send: the saved one if the model has it, otherwise the strongest', () => {
  // Measured 6 Dec: three projects had `medium` saved for a Qwen4 whose levels are
  // xhigh/high/low. The provider passes the word through now, so the engine refused the turn.
  assert.deepEqual(pickLevel(['xhigh', 'high', 'low'], 'medium'), { word: 'xhigh', replaced: true });
  assert.deepEqual(pickLevel(['xhigh', 'high', 'low'], 'high'), { word: 'high', replaced: false });
  // Nothing reported is not a verdict: the level the operator chose is left alone.
  assert.deepEqual(pickLevel([], 'medium'), { word: 'medium', replaced: false });
  assert.deepEqual(pickLevel(['xhigh'], ''), { word: '', replaced: false });
});

test('a local server is asked per model, by the route built to answer it', async () => {
  const asked = [];
  const serve = (answers) => async (url) => {
    asked.push(url);
    const body = answers(url);
    return body ? { ok: true, status: 200, text: async () => JSON.stringify(body) } : { ok: false, status: 404, text: async () => '{}' };
  };

  // The dedicated route wins.
  const dedicated = await fetchModelLevels(
    { baseURL: 'http://127.0.0.1:8080/v1' },
    'qwen4-35b-a3b-512k',
    { fetchImpl: serve((url) => (url.includes('/api/thinking') ? { rungs: ['xhigh', 'high', 'low'] } : null)) },
  );
  assert.deepEqual(dedicated, ['xhigh', 'high', 'low']);
  assert.match(asked[0], /\/api\/thinking\?model=qwen4-35b-a3b-512k$/, 'asked for this model');
  assert.match(asked[0], /^http:\/\/127\.0\.0\.1:8080\/api\//, 'the front door, not the /v1 prefix');

  // A server that only lists models is read from the list.
  const listed = await fetchModelLevels(
    { baseURL: 'http://127.0.0.1:8080/v1' },
    'qwen3.8-flash',
    {
      fetchImpl: serve((url) =>
        url.includes('/api/thinking')
          ? null
          : { data: [{ id: 'other', thinking: ['xhigh'] }, { id: 'qwen3.8-flash', thinking: ['xhigh', 'medium', 'low'] }] },
      ),
    },
  );
  assert.deepEqual(listed, ['xhigh', 'medium', 'low']);

  // A server that says nothing gets an empty list — never a guess.
  const silent = await fetchModelLevels({ baseURL: 'http://127.0.0.1:8080/v1' }, 'x', { fetchImpl: serve(() => null) });
  assert.deepEqual(silent, []);
});
