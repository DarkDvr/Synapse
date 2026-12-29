// The permission card and the lease reply name the window in the operator's words.
// A handle is how the tool acts; it is not what the operator calls the window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { windowFor } from '../src/desktop/window-target.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const server = fs.readFileSync(path.join(ROOT, 'src', 'mcp', 'screen-server.js'), 'utf8');

const rows = [
  { hwnd: 329316, title: 'Ambient Templates for Lighting Mods', process: 'ModOrganizer', w: 1373, h: 801, visible: true, minimized: false },
  { hwnd: 1248786, title: 'ATLM FOMOD', process: 'ModOrganizer', w: 1373, h: 801, visible: true, minimized: false },
  { hwnd: 42, title: '', process: 'Notepad', w: 800, h: 600, visible: true, minimized: false },
];

const listWindows = async (match) => ({ ok: true, all: rows, windows: rows, text: '', match });

test('an hwnd resolves to the window title the operator knows', async () => {
  const calls = [];
  const out = await windowFor({ hwnd: 329316 }, {
    listWindows: async (match) => {
      calls.push(match);
      return listWindows(match);
    },
  });
  assert.deepEqual(out, { ok: true, hwnd: 329316, title: 'Ambient Templates for Lighting Mods', process: 'ModOrganizer' });
  assert.deepEqual(calls, [''], 'the whole window list is read for the handle');
  assert.doesNotMatch(out.title, /329316|window \d+/, 'the label is still a handle');
});

test('a window with no title is named by its program, never its handle', async () => {
  const out = await windowFor({ hwnd: 42 }, { listWindows });
  assert.equal(out.title, 'Notepad window');
  const untitled = await windowFor({ hwnd: 43 }, {
    listWindows: async () => ({ ok: true, all: [{ hwnd: 43, title: '', process: '', w: 10, h: 10 }] }),
  });
  assert.equal(untitled.title, 'Untitled window');
});

test('a closed or unknown handle is refused before the operator is asked', async () => {
  const out = await windowFor({ hwnd: 999 }, { listWindows });
  assert.equal(out.ok, false);
  assert.match(out.text, /No window has the handle 999/);
  assert.match(out.text, /Call `windows` again/);
});

test('matching by title still picks the window and names it', async () => {
  const out = await windowFor({ match: 'ATLM FOMOD' }, { listWindows });
  assert.deepEqual(out, { ok: true, hwnd: 1248786, title: 'ATLM FOMOD', process: 'ModOrganizer' });
  const missing = await windowFor({ match: 'no such window' }, { listWindows });
  assert.equal(missing.ok, false);
  assert.match(missing.text, /No window matches/);
});

test('take_control asks with the resolved title, not the handle', () => {
  assert.match(server, /windowFor\(args, \{ listWindows \}\)/);
  assert.match(server, /body: \{ seconds, reason, window: window\.title, app: window\.process \|\| '', dir: START_DIR \}/);
  assert.doesNotMatch(server, /window: `\$\{window\.title\} \(\$\{window\.hwnd\}\)`/);
  assert.doesNotMatch(server, /`window \$\{hwnd\}`/);
});
