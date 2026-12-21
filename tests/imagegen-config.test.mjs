// The image tool no longer has a model allow-list. The old marker and remote fields
// are not settings any more, and the renderer hands the card back by default.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { normalize } from '../src/config.js';

test('the image tool config has no marker, remote, or experiment switch', () => {
  const cfg = normalize({
    imagegen: {
      enabled: true,
      marker: 'imagegen',
      remote: true,
      unloadEngine: true,
    },
  });
  assert.equal('marker' in cfg.imagegen, false);
  assert.equal('remote' in cfg.imagegen, false);
  assert.equal('unloadEngine' in cfg.imagegen, false);
  assert.equal(cfg.imagegen.keepWarm, false, 'a renderer hands the card back unless told otherwise');
  assert.equal('releaseSec' in cfg.imagegen, false, 'there is no pre-turn renderer memory deadline');
});

test('a config that asks for a warm renderer keeps that choice and drops the retired release wait', () => {
  assert.equal(normalize({ imagegen: { keepWarm: true } }).imagegen.keepWarm, true);
  assert.equal(normalize({ imagegen: { keepWarm: 'yes' } }).imagegen.keepWarm, false);
  assert.equal('releaseSec' in normalize({ imagegen: { releaseSec: 30 } }).imagegen, false);
});
