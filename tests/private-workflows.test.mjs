// The Moss V3 image workflow lives only on this PC. It must be ignored by its
// own rule, never tracked, and never have entered this repository's history.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW = 'data/comfy/synapse_moss_v3_api.json';
const git = (...args) =>
  spawnSync('git', ['-C', ROOT, ...args], { encoding: 'utf8', windowsHide: true });

test('the private Moss workflow is explicitly ignored and has never been tracked', () => {
  const rules = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').split(/\r?\n/).map((line) => line.trim());
  assert.ok(
    rules.includes('/data/comfy/synapse_moss_v3_api.json'),
    'data/ may ignore it today, but the workflow needs its own explicit rule',
  );
  const ignore = git('check-ignore', '-q', '--', WORKFLOW);
  assert.equal(ignore.status, 0, `the private workflow is not ignored: ${ignore.stderr}`);
  const tracked = git('ls-files', '--', WORKFLOW);
  assert.equal(tracked.status, 0, tracked.stderr);
  assert.equal(tracked.stdout.trim(), '', 'the private workflow is in the git index');
  const history = git('rev-list', '--objects', '--all');
  assert.equal(history.status, 0, history.stderr);
  assert.doesNotMatch(
    history.stdout,
    /^[0-9a-f]+ data\/comfy\/synapse_moss_v3_api\.json\r?$/m,
    'the private workflow is present in repository history',
  );
});
