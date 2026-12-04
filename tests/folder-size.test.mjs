// How big a folder is, fast enough to ask on a click.
//
// The reason it exists: the engine stages a revert by walking the workspace and gets
// thirty seconds like every other call. A project that had grown to 137 GB — a model
// downloaded its own weights into `.project\scratch` — answered "no answer within 30s",
// and the operator had nothing to go on (4 Dec, Glia). Measuring first turns a timeout
// into a sentence naming the size and the folder to clear.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { folderBytes, folderLabel } from '../src/folder-size.js';

function scratchTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'foldersize-'));
  fs.writeFileSync(path.join(root, 'a.bin'), Buffer.alloc(1000));
  fs.mkdirSync(path.join(root, 'deep', 'deeper'), { recursive: true });
  fs.writeFileSync(path.join(root, 'deep', 'deeper', 'b.bin'), Buffer.alloc(2048));
  fs.writeFileSync(path.join(root, 'deep', 'c.bin'), Buffer.alloc(56));
  return root;
}

test('it adds up every file, at any depth, and counts them', () => {
  const root = scratchTree();
  const size = folderBytes(root);
  assert.equal(size.bytes, 1000 + 2048 + 56);
  assert.equal(size.files, 3);
  assert.equal(size.complete, true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a folder that is gone is zero, never a throw', () => {
  const size = folderBytes('F:/no/such/folder/anywhere');
  assert.equal(size.bytes, 0);
  assert.equal(size.files, 0);
});

test('it gives up on time, not on size, and says the walk was cut short', () => {
  const root = scratchTree();
  // A budget that is spent before the walk starts: it reads what it can, then says so.
  const size = folderBytes(root, { budgetMs: -1 });
  assert.equal(size.complete, false, 'the caller knows the number is a floor');
  fs.rmSync(root, { recursive: true, force: true });
});

test('the words a message can use', () => {
  assert.equal(folderLabel(0), '0 KB');
  assert.equal(folderLabel(2048), '2 KB');
  assert.equal(folderLabel(5 * 1024 ** 2), '5 MB');
  assert.equal(folderLabel(3 * 1024 ** 3), '3 GB');
  assert.equal(folderLabel(2 * 1024 ** 4), '2 TB');
});
