// A role whose saved model has left the catalog says so on its own card: the
// select is empty, red, and carries the reason. It does not raise a toast.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../web/role-models.js', import.meta.url), 'utf8');

test('a missing role model is marked on its card instead of announced by toast', () => {
  assert.doesNotMatch(src, /toast\(['"]No Model for This Role/);
  assert.match(src, /sel\.classList\.add\('is-missing'\)/);
  assert.match(src, /No model — choose one/);
  assert.match(src, /p\.input\.classList\.toggle\('is-missing', gone\)/);
});
