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

import { fetchProviderModels, fetchModelLevels, fetchProviderLevels, pickLevel } from '../src/providers.js';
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
                { id: 'no-levels' },
              ],
            }
          : { data: [{ id: 'qwen4-35b-a3b-512k' }] },
      ),
    },
  );
  assert.deepEqual(map.get('qwen4-35b-a3b-512k'), ['xhigh', 'high', 'low'], 'highest first, as reported');
  assert.deepEqual(map.get('qwen3.8-flash'), ['xhigh', 'medium', 'low']);
  assert.equal(map.has('no-levels'), false, 'a model with no levels is not in the map');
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
  // replaces the catalog's for its models, reversed into the card's ascending order.
  const fs = await import('node:fs');
  const api = fs.readFileSync('src/api.js', 'utf8');
  assert.match(api, /const said = localLevels\.get\(String\(m\.provider\)\)\?\.get\(String\(m\.id\)\)/, 'the provider list is looked up per model');
  assert.match(api, /\[\.\.\.said\]\.reverse\(\)\.map\(\(word\) => \(\{ id: word, label: word \}\)\)/, 'and becomes the catalog variants, strongest last');
  assert.match(api, /variants,\r?\n\s+context: window\.context/, 'the variants the page receives are those, not the engine’s');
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

  // A catalog that lists this model and not this level still wins: the engine would ignore it.
  const catalog = { get: () => ({ variants: [{ id: 'low' }, { id: 'high' }] }) };
  assert.equal(await levelForSend('glia/qwen4', 'medium', { cache: catalog, ask }), '', 'a word the catalog lacks is not sent');

  // And the substitution is said out loud.
  const lines = [];
  await levelForSend('glia/qwen4', 'medium', { cache: none, ask, log: (line) => lines.push(line) });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /thinking effort "medium" is not one glia\/qwen4 reports \(xhigh, high, low\); using "xhigh"/);
});

test('a local model that is still loading is waited for, not failed on', async () => {
  // Measured 6 Dec: a send to a local model whose app was still loading it failed with an
  // error that said nothing about the load. The app can say what it is doing, so Synapse
  // waits — with one plain sentence — instead of inventing a retry around a transport error.
  const { waitForLocalProvider } = await import('../src/api.js');
  const { providerHealth, waitingSentence } = await import('../src/providers.js');
  const config = { engine: { opencode: { providers: [{ id: 'local', name: 'Local', baseURL: 'http://127.0.0.1:9/v1' }] } } };

  let calls = 0;
  const lines = [];
  const health = async () => {
    calls += 1;
    return calls < 3
      ? { known: true, state: 'stopped', ready: false, model: '' }
      : { known: true, state: 'ready', ready: true, model: '' };
  };
  const result = await waitForLocalProvider('local/qwen4', { config, log: (l) => lines.push(l), pollMs: 1, health });
  assert.equal(result.ready, true, 'it waited until the app was ready');
  assert.equal(calls, 3, 'it asked until ready');
  assert.deepEqual(lines, ['Local has no model loaded — waiting for it to start'], 'said once, in plain words');

  // A server with nothing to say is not waited on, and a cloud provider never is.
  const silent = await waitForLocalProvider('local/x', { config, pollMs: 1, health: async () => ({ known: false }) });
  assert.equal(silent.ready, true);
  const cloud = await waitForLocalProvider('vendor/x', { config, pollMs: 1, health });
  assert.deepEqual(cloud, { ready: true, waitedMs: 0 });

  // The wait ends, and says so, rather than hanging on a model that never arrives.
  const timedOut = await waitForLocalProvider('local/x', {
    config,
    waitMs: 5,
    pollMs: 1,
    log: (l) => lines.push(l),
    health: async () => ({ known: true, state: 'starting', ready: false }),
  });
  assert.equal(timedOut.ready, false);
  assert.equal(timedOut.state, 'starting');
  assert.match(lines[lines.length - 1], /still starting after \d+s — sending the turn anyway/);

  // And the live route is read, not assumed.
  const live = await providerHealth({ baseURL: 'http://127.0.0.1:8080/v1' });
  assert.equal(typeof live.known, 'boolean');
  assert.equal(waitingSentence('Glia', { known: true, state: 'ready', ready: true }), '');
});
