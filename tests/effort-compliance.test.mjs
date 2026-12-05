// Thinking levels are the model's own, not words Synapse hopes it has.
//
// Glia used to rewrite them: `medium` became `low` for a model without that level. Since
// 5 Dec it passes the request through byte for byte, so a stale saved level now reaches the
// engine and is refused — the dev's own warning. Synapse therefore asks only for a level the
// catalog lists for that model, and falls back to the model's default when it does not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advertisedVariant } from '../src/api.js';

const cache = (variants) => ({ get: () => ({ variants }) });

test('a level the model has is passed through', () => {
  assert.equal(advertisedVariant('glia/qwen4', 'high', cache([{ id: 'high' }, { id: 'low' }])), 'high');
  assert.equal(advertisedVariant('x/y', 'xhigh', cache(['xhigh'])), 'xhigh', 'a bare string variant counts');
});

test('a level the model does not have is dropped', () => {
  // This is the exact case the dev described: a Qwen4 has high and low, and `medium` is not
  // one of them. Sending it is now the engine's error, not a substitution.
  assert.equal(advertisedVariant('glia/qwen4', 'medium', cache([{ id: 'high' }, { id: 'low' }])), '');
  assert.equal(advertisedVariant('glia/qwen4', 'max', cache([{ id: 'high' }])), '');
});

test('no variant asked for is no variant sent', () => {
  assert.equal(advertisedVariant('glia/qwen4', '', cache([{ id: 'high' }])), '');
  assert.equal(advertisedVariant('glia/qwen4', null, cache([{ id: 'high' }])), '');
  assert.equal(advertisedVariant('glia/qwen4', 'default', cache([{ id: 'high' }])), '', 'default is not a level');
});

test('a catalog that says nothing is not evidence', () => {
  // A provider whose model has no variants at all (or a cache miss) must not have its saved
  // level silently stripped: the engine still decides, and guessing "no levels" would break
  // models that take a free-form effort.
  assert.equal(advertisedVariant('x/no-variants', 'high', cache([])), 'high');
  assert.equal(
    advertisedVariant('x/cache-miss', 'high', {
      get: () => {
        throw new Error('not here');
      },
    }),
    'high',
  );
});
