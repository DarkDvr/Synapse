// The name the chat says when it means a model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modelDisplayName } from '../src/providers.js';

const config = {
  engine: {
    opencode: {
      providers: [
        { id: 'glia', name: 'Glia', models: [{ id: 'qwen4', name: 'Qwen4-35B-A3B Uncensored' }] },
      ],
    },
  },
};

test('the provider entry’s own name wins', () => {
  assert.equal(modelDisplayName(config, 'glia/qwen4'), 'Qwen4-35B-A3B Uncensored');
});

test('a model the config does not name answers with its id, never a guess', () => {
  assert.equal(modelDisplayName(config, 'glia/unknown-model'), 'unknown-model');
});

test('no ref is no name', () => {
  assert.equal(modelDisplayName(config, ''), '');
  assert.equal(modelDisplayName(config, 'glia/'), '');
  assert.equal(modelDisplayName(config, '   '), '');
  assert.equal(modelDisplayName(null, 'glia/qwen4'), 'qwen4');
});
