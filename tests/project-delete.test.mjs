// Deleting a project removes its folder, so the refusals are the part that matters.
//
// These are the safety rules and how `bin\` is measured. The recycle itself needs
// the Windows shell and is not called here — it was proved by hand instead: a
// scratch folder with a nested `bin\app.exe` left the filesystem, exit 0, and the
// Recycle Bin listed it as `_recycle-test` from its original parent folder.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { mayRecycleFolder } from '../src/projects.js';
import { binContents } from '../src/api.js';
import { tmpdir } from './tmpdir.mjs';

const harness = 'F:\\dev\\Synapse';
const projectsRoot = 'F:\\dev\\Synapse.Projects';
const opts = { projectsRoot, harness };

test('a project folder may go to the bin', () => {
  assert.equal(mayRecycleFolder(`${projectsRoot}\\clock-test-2`, opts).ok, true);
});

test('a drive root is refused', () => {
  // The normalised form of `F:\` is `F:`, a drive-relative path, so this has to be
  // judged before the trailing separator is stripped.
  assert.equal(mayRecycleFolder('F:\\', opts).ok, false);
  assert.equal(mayRecycleFolder('F:/', opts).ok, false);
});

test('the projects root is refused', () => {
  const verdict = mayRecycleFolder(projectsRoot, opts);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /projects root/);
});

test('the harness is refused, and so is anything containing it', () => {
  assert.equal(mayRecycleFolder(harness, opts).ok, false);
  const parent = mayRecycleFolder('F:\\dev', opts);
  assert.equal(parent.ok, false);
  assert.match(parent.reason, /contains Synapse/);
});

test('a case-only or separator-only difference is the same folder', () => {
  assert.equal(mayRecycleFolder('f:\\DEV\\synapse', opts).ok, false);
  assert.equal(mayRecycleFolder('F:/dev/Synapse/', opts).ok, false);
});

test('a sibling whose name merely starts with the harness name is not the harness', () => {
  // `F:\dev\Synapse.Projects` starts with `F:\dev\Synapse` as text. Only a path
  // boundary counts, or every project would be refused as "Synapse itself".
  assert.equal(mayRecycleFolder(`${projectsRoot}\\one`, opts).ok, true);
  assert.equal(mayRecycleFolder('F:\\dev\\Synapse.Projects.backup', opts).ok, true);
});

test('bin\\ is measured, not assumed', () => {
  const dir = tmpdir('synapse-del-');
  const bin = path.join(dir, 'bin');

  // No bin at all: nothing to consent to.
  assert.deepEqual(binContents(dir), { path: bin, exists: false, files: 0, bytes: 0 });

  // An empty bin is still nothing to consent to.
  fs.mkdirSync(bin);
  assert.deepEqual(binContents(dir), { path: bin, exists: true, files: 0, bytes: 0 });

  // Nested deliverables are what the checkbox is about.
  fs.mkdirSync(path.join(bin, 'ui'));
  fs.writeFileSync(path.join(bin, 'App.exe'), 'xxxxx');
  fs.writeFileSync(path.join(bin, 'ui', 'index.html'), '<!doctype html>');
  const full = binContents(dir);
  assert.equal(full.files, 2);
  assert.equal(full.bytes, 5 + '<!doctype html>'.length);

  fs.rmSync(dir, { recursive: true, force: true });
});

// The engine holds a project loaded once it has served a turn there, and a loaded
// location keeps a handle on the folder — so the Recycle Bin refuses with "being
// used" and Synapse used to blame "something else on the machine" for its own handle
// (3 Dec: the engine released the location at 11:00:47 and the folder was still
// locked at 11:01:00, while six empty test projects deleted without trouble).
test('the chats are closed before the folder is recycled', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/api.js'), 'utf8');
  const at = src.indexOf('deleteProject: async (id, body)');
  const body = src.slice(at, src.indexOf('if (wasPrivate) {', at));
  const drop = body.indexOf('const dropSessions = ');
  const firstClose = body.indexOf('await dropSessions();');
  const recycle = body.indexOf('await recycleFolder(current.directory);');
  assert.ok(drop > -1 && firstClose > -1 && recycle > -1, 'the delete keeps its three steps');
  assert.ok(firstClose < recycle, 'the chats are closed after the folder is moved, so the engine holds it');
  // And the report says which of the two it was, instead of blaming the machine.
  assert.match(body, /Synapse\\'s own engine is still holding the folder/);
  assert.match(body, /Synapse let go of the folder, so a file in it is open in something else/);
});
