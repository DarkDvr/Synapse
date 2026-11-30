// Reading the operator's desktop: the two tools, and the two ways that never show anything.
//
// The rule these tests exist for was learned the hard way on 30 Nov — a probe launched
// Notepad, then moved it "out of the way", and the operator saw it twice. A window is
// visible the moment the app makes it; moving it afterwards is a flash, and restoring it
// is a second one. So there are exactly two invisible ways: photograph it where it stands,
// or start it on a desktop nobody can see.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { TOOLS } = await import('../src/mcp/screen-tools.js');

test('there is a tool to see what is open and a tool to look at one window', () => {
  assert.deepEqual(TOOLS.map((t) => t.name), ['windows', 'capture_window']);
  const capture = TOOLS.find((t) => t.name === 'capture_window').description;
  // The two paths are named, because a model decides with this sentence.
  assert.match(capture, /photographed where it stands/, 'in-place capture is not described');
  assert.match(capture, /desktop nobody can see|hidden desktop/, 'the hidden-desktop launch is not described');
  // And the honest limit: some apps refuse, and the answer says so.
  assert.match(capture, /black rectangle/, 'the refusal is not described');
  assert.match(capture, /\.project\/shots/, 'the picture is not placed where the chat can show it');
  const list = TOOLS.find((t) => t.name === 'windows').description;
  assert.match(list, /noth(?:ing|ing) is moved|Nothing is moved/i, 'the reader is not promised a look-only tool');
});

test('the engine is handed the screen server', () => {
  const engine = fs.readFileSync(path.join(ROOT, 'src', 'engines', 'opencode.js'), 'utf8');
  assert.match(engine, /servers\['synapse-screen'\]/);
  assert.match(engine, /SCREEN_SERVER/);
  assert.match(engine, /delete servers\['synapse-screen'\]/, 'a stale registration could survive');
});

/** Ask the real server its questions and collect the answers. */
function askServer(messages, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    const wanted = new Set(messages.filter((m) => m.id !== undefined).map((m) => m.id));
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'mcp', 'screen-server.js')], {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const answers = [];
    let buf = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* already gone */ }
      resolve(answers);
    };
    const timer = setTimeout(finish, timeoutMs);
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let at;
      while ((at = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, at).trim();
        buf = buf.slice(at + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          answers.push(parsed);
          // Every question answered: there is nothing left to wait for, and the server
          // would otherwise sit on stdin until the timeout.
          if (parsed.id !== undefined && wanted.has(parsed.id)) wanted.delete(parsed.id);
          if (!wanted.size) finish();
        } catch { /* a stderr line slipped in */ }
      }
    });
    for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`);
  });
}

test('the server answers, lists its tools and reads the windows', async () => {
  const answers = await askServer([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'windows', arguments: {} } },
  ]);
  const byId = (id) => answers.find((a) => a.id === id);
  assert.equal(byId(1)?.result?.serverInfo?.name, 'synapse-screen');
  assert.deepEqual(byId(2)?.result?.tools?.map((t) => t.name), ['windows', 'capture_window']);
  const listing = byId(3)?.result?.content?.[0]?.text || '';
  assert.ok(listing.length > 0, 'the window list came back empty');
  // Either windows were found (a table with a handle) or the answer says there are none:
  // both are valid on a machine with no windows, a lie is not.
  assert.ok(/^handle\s+title/.test(listing) || /No windows with a title/.test(listing), listing.slice(0, 200));
});

test('a launch is photographed on a hidden desktop and the program is closed', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const notepad = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe');
  if (!fs.existsSync(notepad)) return;
  const answers = await askServer([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'capture_window', arguments: { launch: notepad } },
    },
  ], { timeoutMs: 45_000 });
  const answer = answers.find((a) => a.id === 2);
  const text = answer?.result?.content?.[0]?.text || '';
  assert.equal(answer?.result?.isError, false, text);
  assert.match(text, /hidden desktop/, 'the answer does not say how it was taken');
  assert.match(text, /window-.*\.png/, 'the answer does not name the picture');
  const rel = /Picture: (\S+)/.exec(text)?.[1] || '';
  const file = path.join(ROOT, rel);
  assert.ok(fs.existsSync(file), `the picture is not where the answer says: ${file}`);
  // A real capture, not a black frame: the helper's own evidence is in the answer.
  assert.match(text, /Evidence: \d+ colours/, text);
  const colours = Number(/Evidence: (\d+) colours/.exec(text)?.[1] || 0);
  assert.ok(colours > 1, 'the capture is one flat colour');
  fs.rmSync(file, { force: true });
});
