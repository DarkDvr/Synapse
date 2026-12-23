// The PROHIBITED tier: two permissions per path — may it be changed, and may it
// be read?
//
// This is the layer that does not ask. Its unit is a path; its promise is that a
// write, an edit or a destructive shell command aimed at Windows (or Synapse
// itself, or the Brave data) is denied before a permission card exists. Reads are
// a separate answer on the same row, because reading the event log is useful work
// and reading Brave is a reset.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { decide, refusalNote } from '../src/permissions.js';
import { normalize } from '../src/config.js';
import { tmpdir } from './tmpdir.mjs';
import {
  braveEntries,
  builtinEntries,
  covers,
  entryBlockingWrite,
  protectionEntries,
  protectionFor,
} from '../src/protection.js';

const HARNESS = 'F:/dev/Synapse';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('a path covers itself and everything under it, and nothing beside it', () => {
  assert.equal(covers('C:\\Windows', 'C:\\Windows\\System32\\drivers\\etc\\hosts'), true);
  assert.equal(covers('C:\\Windows', 'C:\\Windows'), true);
  assert.equal(covers('C:\\Windows', 'C:\\Windows.old\\x'), false);
  assert.equal(covers('C:/Windows/', 'c:/windows/system32'), true, 'case and slashes do not matter');
});

test('the built-in list is the machine, and it always has Synapse in it', () => {
  const entries = builtinEntries();
  const ids = entries.map((entry) => entry.id);
  assert.ok(ids.includes('synapse'), 'Synapse itself is built in');
  assert.ok(ids.includes('windows'), 'the Windows folder is built in');
  for (const entry of entries) assert.ok(fs.existsSync(entry.path), `${entry.id} exists`);
  const synapse = entries.find((entry) => entry.id === 'synapse');
  assert.equal(covers(synapse.path, path.join(ROOT, 'src')), true);
});

test('two boxes per entry: writes refused, reads allowed by default', () => {
  const entries = protectionEntries(normalize({}));
  for (const entry of entries) {
    // One entry is sealed on purpose: the projects root (15 Nov). Every other entry
    // keeps the tier's promise that OS folders can still be read.
    if (entry.mandatory) continue;
    assert.equal(entry.write, false, `${entry.path} refuses writes`);
    assert.equal(entry.read, true, `${entry.path} allows reads`);
  }
  const projects = entries.find((entry) => entry.id === 'projects');
  assert.ok(projects, 'the projects root is in the list');
  assert.equal(projects.write, false, 'another project cannot be changed');
  assert.equal(projects.read, false, 'or looked into');
  assert.equal(projects.mandatory, true, 'and the boxes are not the operator\'s to tick');
  // Switching a built-in's Write back on is an id list; clearing its Read is another.
  const off = protectionEntries(
    normalize({ protection: { builtinsOff: ['windows'], builtinsSealed: ['program-data'] } }),
  );
  assert.equal(off.find((entry) => entry.id === 'windows').write, true);
  assert.equal(off.find((entry) => entry.id === 'program-data').read, false);
});

test('an added path keeps its own answers, and old ones migrate', () => {
  const cfg = normalize({
    protection: {
      paths: [
        { path: 'D:\\Data', label: 'Data', write: true, read: true },
        { path: 'D:\\Archive', label: 'Archive', write: false, read: false },
        // The one-box list: enabled meant "protected", sealed meant "no reads".
        { path: 'D:\\Old', enabled: true },
        { path: 'D:\\Open', enabled: false },
        { path: 'C:\\Users\\tester\\AppData\\Local\\BraveSoftware' },
      ],
    },
  });
  const by = (p) => cfg.protection.paths.find((entry) => entry.path === p);
  assert.deepEqual(by('D:\\Data'), { path: 'D:\\Data', label: 'Data', write: true, read: true });
  assert.deepEqual(by('D:\\Archive'), { path: 'D:\\Archive', label: 'Archive', write: false, read: false });
  assert.equal(by('D:\\Old').write, false, 'enabled:true meant protected');
  assert.equal(by('D:\\Old').read, true);
  assert.equal(by('D:\\Open').write, true, 'enabled:false meant writes allowed');
  assert.equal(
    by('C:\\Users\\tester\\AppData\\Local\\BraveSoftware').read,
    false,
    'a Brave path written before the boxes is read-refused',
  );

  const entries = protectionEntries(cfg);
  const data = entries.find((entry) => entry.path === 'D:\\Data');
  assert.equal(data.write, true);
  assert.equal(data.builtin, false);
  assert.equal(protectionFor(cfg).find((entry) => entry.path === 'D:\\Archive').read, false);
});

test('Brave is an added entry, seeded once, refused for both answers', () => {
  const home = tmpdir('synapse-brave-');
  try {
    const brave = path.join(home, 'AppData', 'Local', 'BraveSoftware');
    fs.mkdirSync(brave, { recursive: true });
    const seeded = braveEntries(normalize({}), { home });
    assert.equal(seeded.length, 1, 'the folder on this machine is offered once');
    assert.equal(seeded[0].path, brave);
    assert.deepEqual([seeded[0].write, seeded[0].read], [false, false]);

    const listed = { protection: { paths: seeded } };
    assert.equal(braveEntries(listed, { home }).length, 0, 'not added twice');
    const entry = protectionEntries(listed).find((e) => e.path === brave);
    assert.equal(entry.read, false, 'a Brave folder refuses reads');
    assert.equal(entry.builtin, false, 'and is not a built-in');

    const removed = { protection: { paths: [], removed: [brave] } };
    assert.equal(braveEntries(removed, { home }).length, 0, 'a deleted entry does not come back at boot');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ── the policy itself ───────────────────────────────────────────
const protection = [{ path: 'C:\\Windows', label: 'Windows', write: false, read: true }];
const call = (action, resources, extra = {}) =>
  decide({
    action,
    resources,
    cwd: 'F:/dev/Synapse.Projects/demo',
    projectRoot: 'F:/dev/Synapse.Projects/demo',
    harnessRoot: HARNESS,
    scratchRoot: 'F:/dev/Synapse.Projects/_scratch',
    home: 'C:/Users/tester',
    protection,
    ...extra,
  });

test('a write inside a protected path is refused, not asked', () => {
  const verdict = call('edit', ['C:\\Windows\\System32\\drivers\\etc\\hosts']);
  assert.equal(verdict.effect, 'deny');
  assert.equal(verdict.scope, 'prohibited');
  assert.match(verdict.reason, /PROHIBITED/);
});

test('reading it is allowed: OS logs are the operator’s work', () => {
  const verdict = call('read', ['C:\\Windows\\System32\\winevt\\Logs\\System.evtx']);
  assert.equal(verdict.effect, 'allow');
});

test('a destructive shell command is refused; reading the same file is not', () => {
  const del = call('shell', ['Remove-Item C:\\Windows\\System32\\drivers\\etc\\hosts']);
  assert.equal(del.effect, 'deny');
  assert.equal(del.scope, 'prohibited');
  const read = call('shell', ['Get-Content C:\\Windows\\System32\\drivers\\etc\\hosts']);
  assert.equal(read.effect, 'allow');
  // `cd` first: the write names nothing, and still lands in Windows.
  const cd = call('shell', ['cd C:\\Windows\\System32', 'del hosts']);
  assert.equal(cd.effect, 'deny', 'a write inherits the directory it runs in');
});

test('the Read box is independent: refused reads, allowed writes', () => {
  const brave = [{ path: 'C:\\Users\\tester\\AppData\\Local\\BraveSoftware', label: 'Brave', write: false, read: false }];
  const read = call('read', ['C:\\Users\\tester\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data\\Cookies'], {
    protection: brave,
  });
  assert.equal(read.effect, 'deny');
  assert.equal(read.scope, 'prohibited');

  // A path with writes allowed but reads refused: the read is denied, and a write
  // inside it is allowed by the tick on Write.
  const odd = [{ path: 'D:\\Secrets', label: 'Secrets', write: true, read: false }];
  assert.equal(call('read', ['D:\\Secrets\\x'], { protection: odd }).effect, 'deny');
  assert.equal(call('edit', ['D:\\Secrets\\x'], { protection: odd }).effect, 'allow');
});

test('a ticked Write box is a grant: the folder is allowed, not merely un-refused', () => {
  // The box says "Changes allowed: untick to refuse every change to this path", so a
  // tick has to mean allowed. It was only read as "not prohibited", which left every
  // write outside the project asking for a card and being allowed after the wait —
  // the operator added a folder as read/write allowed and kept being asked (1 Dec).
  const open = [{ path: 'C:\\Windows', label: 'Windows', write: true, read: true }];
  const verdict = call('edit', ['C:\\Windows\\System32\\drivers\\etc\\hosts'], { protection: open });
  assert.equal(verdict.effect, 'allow', 'a folder the operator allowed still asks');
  assert.equal(verdict.scope, 'granted');
  assert.notEqual(verdict.scope, 'prohibited');
  assert.equal(
    entryBlockingWrite('C:\\Windows\\System32\\drivers\\etc\\hosts', { protection: { paths: [] } }, { env: {} }),
    null,
  );
  // The most specific path still wins: a protected folder inside an allowed one refuses.
  const nested = [
    { path: 'C:\\Windows', label: 'Windows', write: true, read: true },
    { path: 'C:\\Windows\\System32', label: 'System32', write: false, read: true },
  ];
  assert.equal(call('edit', ['C:\\Windows\\System32\\drivers\\etc\\hosts'], { protection: nested }).effect, 'deny');
  assert.equal(call('write', ['C:\\Windows\\temp\\x.txt'], { protection: nested }).effect, 'allow');
});

test('a refusal names the actual protected entry and path, so a more specific allowance is never blamed', () => {
  const rules = [
    { path: 'C:\\Program Files', label: 'Program Files', write: false, read: true },
    { path: 'C:\\Program Files\\Glia', label: 'Glia', write: true, read: true },
    { path: 'F:\\AI\\models', label: 'models', write: false, read: true },
  ];
  const allowed = call('write', ['C:\\Program Files\\Glia\\engine\\probe.txt'], { protection: rules });
  assert.equal(allowed.effect, 'allow');
  assert.equal(allowed.scope, 'granted');

  const denied = call('write', ['C:\\Program Files\\Other\\probe.txt'], { protection: rules });
  assert.equal(denied.effect, 'deny');
  assert.equal(denied.scope, 'prohibited');
  assert.match(denied.reason, /C:\/Program Files\/Other\/probe\.txt/, 'the refused target is named');
  assert.match(denied.reason, /protected by C:\\Program Files \(Write cleared\)/, 'the general entry is named, not the Glia allowance');
  assert.doesNotMatch(denied.reason, /Glia/, 'a permitted sibling is not blamed');
});

test('a shell refusal explains why a read-looking custom function was treated as a possible change', () => {
  const rules = [{ path: 'F:\\AI\\models', label: 'models', write: false, read: true }];
  const probe = [
    'function ReadSpeed($p) { $fs=[System.IO.File]::Open($p,"Open","Read","ReadWrite"); $fs.Read($buf,0,1); $fs.Dispose() }',
    "ReadSpeed 'F:\\AI\\models\\mmproj.gguf' 256",
  ].join('\n');
  const verdict = call('shell', [probe], { protection: rules });
  assert.equal(verdict.effect, 'deny');
  assert.equal(verdict.scope, 'prohibited');
  assert.match(verdict.reason, /F:\/AI\/models\/mmproj\.gguf/, 'the model file is named');
  assert.match(verdict.reason, /protected by F:\\AI\\models \(Write cleared\)/, 'the exact entry and box are named');
  assert.match(verdict.reason, /Shell statement "ReadSpeed" is not a recognised read-only command/, 'the classification is explained');
  assert.match(verdict.reason, /counts as a possible change/, 'why it was refused follows from that');
  assert.match(verdict.reason, /Get-Content or Get-Item can read it/, 'a recognised read-only way is offered');

  const plain = call('shell', ["Get-Item 'F:\\AI\\models\\mmproj.gguf'"], { protection: rules });
  assert.equal(plain.effect, 'allow', 'a recognised read-only command is still allowed');
  assert.doesNotMatch(plain.reason, /PROHIBITED/);

  // The synthetic note the model actually receives must carry that sentence,
  // not replace it with the old generic "this path is on the protected list".
  const note = refusalNote({ role: null, scope: verdict.scope, reason: verdict.reason, policy: true });
  assert.match(note, /F:\/AI\/models\/mmproj\.gguf/);
  assert.match(note, /protected by F:\\AI\\models \(Write cleared\)/);
  assert.match(note, /Shell statement "ReadSpeed"/);
  assert.match(note, /If you only meant to read, use Get-Content or Get-Item; that is allowed\./, 'a read-only retry is permitted');
  assert.match(note, /Do not try to change that path with another tool/, 'the close leaves the allowed read route open');
  assert.doesNotMatch(note, /Do not try another tool, another path or a shell command to reach the same place/);
  assert.match(note, /If you were trying to change it, stop and say so in your report/);
  assert.doesNotMatch(note, /this path is on the operator's protected list/);
  assert.doesNotMatch(note, /They said/);
  assert.equal((note.match(/PROHIBITED:/g) || []).length, 1, 'the prefix is not repeated');
});

test('the config keeps both answers, strips junk, and defaults sensibly', () => {
  const cfg = normalize({
    protection: {
      builtinsOff: ['windows', '', 7],
      builtinsSealed: ['program-data'],
      paths: [{ path: 'D:\\Keep', label: 'Keep', write: false, read: true }, { path: '', label: 'no' }],
      removed: ['C:\\Users\\x\\AppData\\Local\\BraveSoftware'],
    },
  });
  assert.deepEqual(cfg.protection.builtinsOff, ['windows', '7']);
  assert.deepEqual(cfg.protection.builtinsSealed, ['program-data']);
  assert.deepEqual(cfg.protection.paths, [{ path: 'D:\\Keep', label: 'Keep', write: false, read: true }]);
  assert.deepEqual(cfg.protection.removed, ['C:\\Users\\x\\AppData\\Local\\BraveSoftware']);
  const blank = normalize({});
  assert.deepEqual(blank.protection, { builtinsOff: [], builtinsSealed: [], paths: [], removed: [] });
});

// The projects fence is a rule about models, not a veto on the operator (15 Nov). It
// blocked Delete Project because the delete path consults the same protected list.
test('the operator can delete a project inside the fence; a model still cannot reach it', () => {
  const at = 'F:/dev/Synapse.Projects/demo';
  assert.ok(entryBlockingWrite(at, normalize({})), 'a model sees the projects fence');
  assert.equal(entryBlockingWrite(at, normalize({}), { operator: true }), null, 'the operator does not');
  // The machine is still refused for the operator too: a project wrongly pointing at
  // Windows must not be deletable as "just a project".
  const windows = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  assert.ok(entryBlockingWrite(windows, normalize({}), { operator: true }), 'Windows stays refused');
});
