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

import { fetchProviderModels } from '../src/providers.js';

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
