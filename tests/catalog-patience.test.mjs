// An empty catalog is a timing problem, not a fact.
//
// The engine answers `/api/models` from its own provider registry, and a newer engine
// builds that registry after it reports ready: on 2.4.5 the first read came back empty and
// the page kept it, so the picker said "No models match" over a catalog of 160 (5 Dec).
// Both ends now wait and ask again, and the picker asks again when it is opened on nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('the page retries an empty catalog instead of keeping it', () => {
  const app = read('web/app.js');
  const fn = /async function loadModels\(\) \{([\s\S]*?)\n\}/.exec(app);
  assert.ok(fn, 'loadModels is a function');
  assert.match(fn[1], /for \(let attempt = 0; attempt < 4/, 'it tries more than once');
  assert.match(fn[1], /if \(state\.models\.length\) break/, 'and stops as soon as there are models');
  assert.match(fn[1], /setTimeout/, 'with a pause between tries');
  assert.match(fn[1], /fillRoleModels\(\)/, 'and still fills the roles');
});

test('opening the picker on an empty list asks again', () => {
  const picker = read('web/model-picker.js');
  assert.match(picker, /loadModels: missing\('loadModels'\)/, 'the reader is wired');
  const open = /export function openModelMenu\([\s\S]*?\n\}/.exec(picker);
  assert.ok(open, 'openModelMenu exists');
  assert.match(open[0], /!state\.models\.length && !menuReloading/, 'an empty list triggers one reload');
  assert.match(open[0], /wired\.loadModels\(\)/, 'through the wired reader');
  assert.match(open[0], /menuReloading = false;[\s\S]*?openModelMenu\(menuRole, true\)/, 'and the menu opens again with the result');
  assert.match(read('web/app.js'), /modelPickerWiring\(\{ fillRoleModels, modelLabel, modelMeta, modelTitle, issuesTitle, loadModels \}\)/, 'app hands it over');
});

test('the boot read waits for a catalog that is being built', () => {
  const boot = read('src/index.js');
  // The engine says it is ready before it has registered the providers from its config, so
  // the boot read waits for the providers the config declares — not merely for a non-empty
  // list, which the built-in pair alone already satisfies (measured 6 Dec).
  assert.match(boot, /for \(let attempt = 0; attempt < 20; attempt \+= 1\) \{/, 'it keeps asking while providers are missing');
  assert.match(boot, /missingProviders\(list, expected\)/, 'and knows which ones it is waiting for');
  assert.match(boot, /the engine lists no models at all[\s\S]*?Settings → Providers/, 'and says where to look if it stays empty');
});
