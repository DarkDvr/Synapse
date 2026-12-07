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

import { fetchProviderModels, fetchModelThinking, fetchModelLevels, fetchProviderLevels, pickLevel, thinkingVariants } from '../src/providers.js';
import { levelForSend } from '../src/api.js';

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

test('a server that answers "no levels" has answered, and that is not silence', async () => {
  const serve = (answers) => async (url) => {
    const body = answers(url);
    return body ? { ok: true, status: 200, text: async () => JSON.stringify(body) } : { ok: false, status: 404, text: async () => '{}' };
  };
  const none = await fetchModelThinking(
    { baseURL: 'http://127.0.0.1:8080/v1' },
    'gemma-2-9b-ataraxy-WoW',
    { fetchImpl: serve((url) => (url.includes('/api/thinking') ? { model: 'gemma-2-9b-ataraxy-WoW', rungs: [], count: 0 } : null)) },
  );
  assert.deepEqual(none, { levels: [], known: true }, 'an empty rungs array is an answer, not silence');

  const one = await fetchModelThinking(
    { baseURL: 'http://127.0.0.1:8080/v1' },
    'Qwen3.8-4B-Heretic-Abliterated',
    { fetchImpl: serve((url) => (url.includes('/api/thinking') ? { model: 'Qwen3.8-4B-Heretic-Abliterated', rungs: ['high'] } : null)) },
  );
  assert.deepEqual(one, { levels: ['high'], known: true });

  // A route that answers about somebody else is not this model's ladder.
  const other = await fetchModelThinking(
    { baseURL: 'http://127.0.0.1:8080/v1' },
    'x',
    { fetchImpl: serve((url) => (url.includes('/api/thinking') ? { model: 'somebody-else', rungs: ['high'] } : null)) },
  );
  assert.deepEqual(other, { levels: [], known: false });

  const silent = await fetchModelThinking({ baseURL: 'http://127.0.0.1:8080/v1' }, 'x', { fetchImpl: serve(() => null) });
  assert.deepEqual(silent, { levels: [], known: false }, 'a server that does not answer has said nothing');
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

test('every model has its levels from the list that carries them', async () => {
  // A local app answers two lists: /v1/models carries the windows, /api/models carries the
  // thinking levels. One call asks the dedicated list first, so the whole catalog costs one
  // request rather than one per model.
  const urls = [];
  const serve = (answers) => async (url) => {
    urls.push(url);
    const body = answers(url);
    return body ? { ok: true, status: 200, text: async () => JSON.stringify(body) } : { ok: false, status: 404, text: async () => '{}' };
  };

  const map = await fetchProviderLevels(
    { baseURL: 'http://127.0.0.1:8080/v1' },
    {
      fetchImpl: serve((url) =>
        url.includes('/api/models')
          ? {
              data: [
                { id: 'qwen4-35b-a3b-512k', thinking: ['xhigh', 'high', 'low'] },
                { id: 'qwen3.8-flash', thinking: ['xhigh', 'medium', 'low'] },
                { id: 'no-levels', thinking: [] },
              ],
            }
          : { data: [{ id: 'qwen4-35b-a3b-512k' }] },
      ),
    },
  );
  assert.deepEqual(map.get('qwen4-35b-a3b-512k'), ['xhigh', 'high', 'low'], 'highest first, as reported');
  assert.deepEqual(map.get('qwen3.8-flash'), ['xhigh', 'medium', 'low']);
  assert.deepEqual(map.get('no-levels'), [], 'a model with no levels is in the map with nothing: that is its answer');
  assert.match(urls[0], /\/api\/models$/, 'the list that carries the levels is asked first');

  // A server with only the OpenAI list is still read.
  const fallback = await fetchProviderLevels(
    { baseURL: 'http://127.0.0.1:8080/v1' },
    {
      fetchImpl: serve((url) =>
        url.includes('/api/models') ? null : { data: [{ id: 'only-list', thinking: ['high', 'low'] }] },
      ),
    },
  );
  assert.deepEqual(fallback.get('only-list'), ['high', 'low']);
});

test('the catalog offers the levels the server reports', async () => {
  // Measured 6 Dec: the engine listed `low, medium, high` for a Qwen4 whose server reports
  // `xhigh, high, low`, so the card offered a level the model refuses. The provider's list
  // replaces the catalog's for its models, through one rule that also knows the shapes
  // (7 Dec): a ladder, a one-level on/off switch, or no control at all.
  const fs = await import('node:fs');
  const api = fs.readFileSync('src/api.js', 'utf8');
  assert.match(api, /const said = localLevels\.get\(String\(m\.provider\)\)\?\.get\(String\(m\.id\)\)/, 'the provider list is looked up per model');
  assert.match(api, /Array\.isArray\(said\) \? thinkingVariants\(said\) : m\.variants/, 'and becomes the catalog variants through that rule');
  assert.match(api, /const thinking = Array\.isArray\(said\) \? \(said\.length \? 'levels' : 'none'\) : undefined;/, 'with what the server said about thinking, for the dot');
  assert.match(api, /variants,\r?\n\s+\.\.\.\(thinking \? \{ thinking \} : \{\}\)/, 'the variants the page receives are those, not the engine’s');
});

test('one level is an on/off switch, several are a ladder, none is no control', () => {
  assert.deepEqual(thinkingVariants([]), [], 'no levels: no control');
  assert.deepEqual(thinkingVariants(['high']), [{ id: 'off', label: 'off' }, { id: 'high', label: 'high' }], 'one level: off beside it');
  assert.deepEqual(
    thinkingVariants(['xhigh', 'high', 'low']),
    [
      { id: 'low', label: 'low' },
      { id: 'high', label: 'high' },
      { id: 'xhigh', label: 'xhigh' },
    ],
    'a ladder stays a ladder, strongest last',
  );
});

test('the send path hands the level resolver its dependencies', async () => {
  // Measured 6 Dec: "Message not sent: modelCache is not defined" on the first send with an
  // effort — the resolver read `modelCache` and `getConfig()` out of a factory it was not
  // inside. It takes them as parameters now, which is also what makes this test possible.
  const levels = ['xhigh', 'high', 'low'];
  const ask = async () => levels;
  const none = { get: () => ({ variants: [] }) };

  assert.equal(await levelForSend('glia/qwen4', 'high', { cache: none, ask }), 'high', 'a level the model has is sent');
  assert.equal(await levelForSend('glia/qwen4', 'medium', { cache: none, ask }), 'xhigh', 'one it does not have is replaced');
  assert.equal(await levelForSend('glia/qwen4', '', { cache: none, ask }), '', 'no level, nothing sent');
  assert.equal(await levelForSend('glia/qwen4', 'medium', { cache: none, ask: async () => [] }), 'medium', 'an unreadable provider changes nothing');

  // What the server answered about the model, and whether it answered at all. A model it
  // lists with no levels is one Synapse has no control over: a saved word is not sent.
  const says = (levels, known = true) => async () => ({ levels, known });
  assert.equal(await levelForSend('glia/gemma', 'high', { cache: none, ask: says([], true) }), '', 'no levels: nothing is sent');
  assert.equal(await levelForSend('glia/4b', 'high', { cache: none, ask: says(['high']) }), 'high', 'a one-level model keeps its level');
  // The switch is not a rung: it is sent for a model whose ladder does not list it.
  assert.equal(await levelForSend('glia/4b', 'off', { cache: none, ask: says(['high']) }), 'off', 'off reaches a one-level model');
  assert.equal(await levelForSend('glia/qwen4', 'off', { cache: none, ask: says(['xhigh', 'high', 'low']) }), 'off', 'and a ladder model');
  assert.equal(await levelForSend('glia/qwen4', 'medium', { cache: none, ask: says([], false) }), 'medium', 'silence is not a verdict');

  // A catalog that lists this model and not this level still wins: the engine would ignore it.
  const catalog = { get: () => ({ variants: [{ id: 'low' }, { id: 'high' }] }) };
  assert.equal(await levelForSend('glia/qwen4', 'medium', { cache: catalog, ask }), '', 'a word the catalog lacks is not sent');

  // And the substitution is said out loud.
  const lines = [];
  await levelForSend('glia/qwen4', 'medium', { cache: none, ask, log: (line) => lines.push(line) });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /thinking effort "medium" is not one glia\/qwen4 reports \(xhigh, high, low\); using "xhigh"/);
});
