// A catalog that has not finished loading is not a catalog.
//
// Measured 6 Dec, after the engine moved to 2.4.5: on three restarts out of five the page
// showed two models instead of 172 — the engine's built-in pair — with every configured
// provider missing, and roles that pointed at them reported "no longer offered". The engine
// answers its API as soon as it is up and only then registers the providers from its config,
// so a page that asks in that gap gets a partial list. The fix is at the source: the catalog
// waits until every provider this config declares has arrived.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { configuredProvidersWithModels, missingProviders } from '../src/api.js';

const cfgWith = (providers) => ({ engine: { opencode: { providers } } });

test('the providers this config expects are the ones with models', () => {
  const cfg = cfgWith([
    { id: 'oc-go', models: [{ id: 'a' }, { id: 'b' }] },
    { id: 'emptied', models: [] },
    { id: 'no-models' },
    { id: 'glia', models: [{ id: 'q' }] },
  ]);
  assert.deepEqual(configuredProvidersWithModels(cfg), ['oc-go', 'glia'], 'an emptied row is not expected');
  assert.deepEqual(configuredProvidersWithModels({}), [], 'no config, nothing expected');
});

test('a partial catalog is reported as missing providers', () => {
  // The exact failure: the engine's own two models, nothing else.
  const partial = [{ provider: 'opencode' }, { provider: 'deepseek' }, { provider: 'deepseek' }];
  assert.deepEqual(missingProviders(partial, ['deepseek', 'oc-go', 'oc-zen', 'glia']), ['oc-go', 'oc-zen', 'glia']);
  assert.deepEqual(missingProviders([{ provider: 'oc-go' }, { provider: 'glia' }], ['oc-go', 'glia']), []);
  assert.deepEqual(missingProviders([], ['glia']), ['glia'], 'an empty catalog is missing everything');
  assert.deepEqual(missingProviders(null, null), []);
});

test('the endpoint waits for the configured providers before it answers', async () => {
  const fs = await import('node:fs');
  const api = fs.readFileSync('src/api.js', 'utf8');
  assert.match(api, /const expected = configuredProvidersWithModels\(getConfig\(\)\)/, 'the expectation comes from the config');
  assert.match(api, /for \(let attempt = 0; attempt < 20; attempt \+= 1\) \{[\s\S]{0,220}?if \(!missingProviders\(list, expected\)\.length\) break;/, 'it polls until they are all there');
  assert.match(api, /setTimeout\(r, 400\)/, 'with a short wait between tries');
  assert.match(api, /catalog: \$\{missing\.join\(', '\)\} did not reach the engine's list/, 'and names what never arrived');
});
