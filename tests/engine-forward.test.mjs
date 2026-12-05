// The engine can go forward even when this Synapse is the newest release.
//
// It used to refuse: "this Synapse is built for 2.2.6, npm offers 2.4.5 — update Synapse
// first", when there was no newer Synapse to update to. And even if it had been allowed,
// the boot repair put the old engine back at every start. Both halves of "no path forward"
// (5 Dec).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { engineAheadWarning, compareVersions } from '../src/engine-update.js';
import { runtimeRepairNeeded } from '../src/runtime-repair.js';

test('a newer engine is allowed, with a sentence about what it is', () => {
  const warn = engineAheadWarning({ offered: '2.4.5', built: '2.2.6', app: '1.98.13' });
  assert.ok(warn, 'there is a warning');
  assert.match(warn, /1\.98\.13/, 'it names this Synapse');
  assert.match(warn, /2\.2\.6/, 'the engine it was built with');
  assert.match(warn, /2\.4\.5/, 'and the one being installed');
  assert.match(warn, /opencode\.exe\.bak/, 'and how to go back');
});

test('nothing is said when there is nothing to say', () => {
  assert.equal(engineAheadWarning({ offered: '2.2.6', built: '2.2.6', app: '1.0.0' }), null, 'same version');
  assert.equal(engineAheadWarning({ offered: '2.1.0', built: '2.2.6', app: '1.0.0' }), null, 'older');
  assert.equal(engineAheadWarning({ offered: '', built: '2.2.6' }), null, 'nothing offered');
  assert.equal(engineAheadWarning({ offered: '2.4.5', built: '' }), null, 'no expectation to break');
});

test('the boot repair replaces an older engine and never a newer one', () => {
  assert.equal(runtimeRepairNeeded({ got: '2.1.0', want: '2.2.6' }), true, 'an old runtime is the case it exists for');
  assert.equal(runtimeRepairNeeded({ got: '2.2.5', want: '2.2.6' }), true, 'a patch behind is still behind');
  assert.equal(runtimeRepairNeeded({ got: '2.4.5', want: '2.2.6' }), false, 'a newer engine is the operator’s choice');
  assert.equal(runtimeRepairNeeded({ got: '2.2.6', want: '2.2.6' }), false, 'the same engine needs nothing');
  assert.equal(runtimeRepairNeeded({ got: '', want: '2.2.6' }), false, 'an engine that cannot say is left alone');
  assert.equal(runtimeRepairNeeded({ got: '2.4.5', want: '' }), false, 'no expectation, no repair');
});

test('the comparison is numeric, not lexical', () => {
  assert.equal(compareVersions('2.10.0', '2.9.0'), 1, '2.10 is after 2.9');
  assert.equal(compareVersions('2.4.5', '2.4.5'), 0);
  assert.equal(compareVersions('v2.2.6', '2.2.6'), 0, 'a tag prefix is the same version');
});
