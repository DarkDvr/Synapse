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
const { formatWindows, pickWindow, minimizedNote, replacementWindow } = await import('../src/desktop/windows-list.js');

test('there is a tool to see what is open and a tool to look at one window', () => {
  assert.deepEqual(TOOLS.map((t) => t.name).slice(0, 2), ['windows', 'capture_window']);
  const capture = TOOLS.find((t) => t.name === 'capture_window').description;
  // The two paths are named, because a model decides with this sentence.
  assert.match(capture, /photographed where it stands/, 'in-place capture is not described');
  assert.match(capture, /desktop nobody can see|hidden desktop/, 'the hidden-desktop launch is not described');
  // And the honest limit: some apps refuse, and the answer says so.
  assert.match(capture, /black rectangle/, 'the refusal is not described');
  assert.match(capture, /\.project\/shots/, 'the picture is not placed where the chat can show it');
  const list = TOOLS.find((t) => t.name === 'windows').description;
  assert.match(list, /noth(?:ing|ing) is moved|Nothing is moved/i, 'the reader is not promised a look-only tool');
  // The tool a model searches for when the operator says "use my screen/kb/mouse" (7 Dec):
  // it has to learn from the description that this is not that tool, and what is.
  assert.match(list, /nothing in this harness clicks, types or presses a key/, 'the limit is not stated');
  assert.match(list, /UI Automation in PowerShell/, 'the route to drive an app is not named');
  assert.match(capture, /capture never clicks or types/, 'the photographed window is not promised to stay untouched');
});

test('the engine is handed the screen server', () => {
  const engine = fs.readFileSync(path.join(ROOT, 'src', 'engines', 'opencode.js'), 'utf8');
  assert.match(engine, /servers\['synapse-screen'\]/);
  assert.match(engine, /SCREEN_SERVER/);
  assert.match(engine, /delete servers\['synapse-screen'\]/, 'a stale registration could survive');
});

test('the screen tool outlasts the configured Auto-Permissions wait', () => {
  const server = fs.readFileSync(path.join(ROOT, 'src', 'mcp', 'screen-server.js'), 'utf8');
  assert.match(server, /function screenAskTimeout\(\)/);
  assert.match(server, /cfg\?\.automation\?\.permissionsSec/);
  assert.match(server, /timeoutMs: screenAskTimeout\(\)/);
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
  assert.deepEqual(byId(2)?.result?.tools?.map((t) => t.name), [
    'windows', 'capture_window', 'take_control', 'release', 'click', 'move', 'drag', 'scroll', 'type', 'key',
  ]);
  const listing = byId(3)?.result?.content?.[0]?.text || '';
  assert.ok(listing.length > 0, 'the window list came back empty');
  // Either windows were found (a table with a handle) or the answer says there are none:
  // both are valid on a machine with no windows, a lie is not.
  assert.ok(/^handle\s+state\s+title/.test(listing) || /No windows are open/.test(listing) || /No window matches/.test(listing), listing.slice(0, 200));
});

test('the input tools are the operator’s, and they say so', () => {
  const names = TOOLS.map((t) => t.name);
  assert.deepEqual(names, ['windows', 'capture_window', 'take_control', 'release', 'click', 'move', 'drag', 'scroll', 'type', 'key']);
  const take = TOOLS.find((t) => t.name === 'take_control');
  assert.match(take.description, /ask the operator/i, 'the lease does not say it is asked for');
  assert.match(take.description, /refuses without one/i, 'the rest of the tools do not point at the lease');
  assert.deepEqual(take.inputSchema.required, ['seconds', 'reason'], 'a lease with no time or reason is not a lease');
  assert.equal(take.inputSchema.properties.seconds.minimum, 5, 'a lease shorter than five seconds is a twitch');
  assert.equal(take.inputSchema.properties.seconds.maximum, 120, 'a lease longer than two minutes is the machine');
  assert.match(take.description, /without another card/i, 'the tool does not say an active lease is reused');
  assert.match(take.description, /how many seconds are actually left/i, 'the reply does not promise the real time left');
  assert.match(take.description, /different app waits/i, 'a different app is not fenced off');
  const click = TOOLS.find((t) => t.name === 'click');
  assert.match(click.description, /window/i, 'a click does not say it is window-relative');
  assert.match(click.description, /take_control/, 'a click does not say it needs the lease');
  assert.match(TOOLS.find((t) => t.name === 'release').description, /ends by itself/, 'release does not say the lease expires');
});

test('a click without the lease does nothing and says why', async () => {
  // The server has no lease here: the harness is not running, so the check comes back
  // empty. The answer must be a refusal, not a click at (0,0).
  const answers = await askServer([
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'click', arguments: { x: 10, y: 10 } } },
  ]);
  const out = answers.find((a) => a.id === 1)?.result;
  assert.equal(out?.isError, true, 'a click with no lease was not refused');
  assert.match(out?.content?.[0]?.text || '', /take_control/, 'the refusal does not name the way in');
  assert.match(out?.content?.[0]?.text || '', /clicks nothing|not yours/i);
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

// The rules the first test round got wrong, now as units (30 Nov).
//
// A list of 51 rows of helper windows, minimized windows dropped by a size filter, and a
// `match` that answered "Synapse" with a different application — each is one assertion here.
test('the window list hides the junk and puts the windows a person means first', () => {
  const rows = [
    { hwnd: 1, title: 'CiceroUIWndFrame', class: 'CiceroUIWndFrame', process: 'Glia', w: 200, h: 200, visible: false, minimized: false },
    { hwnd: 2, title: 'Hidden Window', class: 'Chrome_WidgetWin_1', process: 'Glia', w: 1920, h: 1029, visible: false, minimized: false },
    { hwnd: 3, title: 'Window', class: 'WorkerW', process: 'explorer', w: 1920, h: 1040, visible: false, minimized: false },
    { hwnd: 4, title: 'Program Manager', class: 'Progman', process: 'explorer', w: 2560, h: 2520, visible: true, minimized: false },
    // A minimized app: its rect is the 160×28 title bar, and dropping it made MO2 invisible.
    { hwnd: 5, title: 'Mod Organizer 2', class: 'Qt51517QWindowIcon', process: 'ModOrganizer', w: 160, h: 28, visible: true, minimized: true },
    // Two helpers of one program with one title are one row.
    { hwnd: 6, title: 'Glia', class: 'HwndWrapper[Glia;;a]', process: 'Glia', w: 128, h: 152, visible: false, minimized: false },
    { hwnd: 7, title: 'Glia', class: 'HwndWrapper[Glia;;b]', process: 'Glia', w: 160, h: 188, visible: false, minimized: false },
    { hwnd: 8, title: 'Synapse', class: 'HwndWrapper', process: 'Synapse', w: 1920, h: 1040, visible: true, minimized: false },
    { hwnd: 9, title: 'Calculator', class: 'ApplicationFrameWindow', process: 'CalculatorApp', w: 320, h: 532, visible: true, minimized: false },
  ];
  const list = formatWindows(rows);
  assert.doesNotMatch(list, /CiceroUIWndFrame|Hidden Window|Program Manager/, 'a helper window is still listed');
  assert.match(list, /Mod Organizer 2/, 'a minimized window is not listed');
  assert.equal((list.match(/^\s*\d+\s+\w+\s+Glia\s+\[Glia\]/gm) || []).length, 1, 'the same window is listed twice');
  // Open windows first: the model reads the top of the list.
  const openAt = list.indexOf('open');
  const minAt = list.indexOf('minimized');
  assert.ok(openAt >= 0 && minAt > openAt, 'the minimized row is above the open ones');
  assert.match(list, /^\s*handle\s+state\s+title/m);
  // A filtered miss says so — "No windows with a title are open" was a lie with 50 open.
  assert.match(formatWindows(rows, { match: 'zzz' }), /No window matches/);
  assert.doesNotMatch(formatWindows(rows, { match: 'zzz' }), /No windows are open/);
});

test('a match finds the window named, not the biggest window containing the word', () => {
  const rows = [
    { hwnd: 10, title: 'Synapse chat — DeepSeek Harness', process: 'DeepSeek Harness', w: 1936, h: 1056, visible: true, minimized: false },
    { hwnd: 11, title: 'Synapse', process: 'Synapse', w: 1920, h: 1040, visible: true, minimized: false },
  ];
  assert.equal(pickWindow(rows, 'Synapse')?.hwnd, 11, 'the exact title lost to a bigger window');
  assert.equal(pickWindow(rows, 'synapse')?.hwnd, 11, 'the title match is case-sensitive');
  assert.equal(pickWindow(rows, 'DeepSeek')?.hwnd, 10);
  assert.equal(pickWindow(rows, 'zzz'), null);
});

test('the list is capped, and says how to see the rest', () => {
  const many = Array.from({ length: 40 }, (_, i) => ({
    hwnd: 100 + i, title: `App ${i}`, process: `app${i}`, w: 400, h: 300, visible: true, minimized: false,
  }));
  const list = formatWindows(many, { limit: 10 });
  assert.equal((list.match(/App \d+/g) || []).length, 10);
  assert.match(list, /and 30 more/);
});

test('a minimized window is explained, not photographed', () => {
  const said = minimizedNote({ title: 'Mod Organizer 2' });
  assert.match(said, /Mod Organizer 2 is minimized/);
  assert.match(said, /title bar/, 'it does not say why it cannot be used');
  assert.match(said, /Ask the operator to restore it/, 'it does not say what to do');
});


// The server, against this desktop: each failure kind answers in its own words.
test('the server names the failure instead of guessing', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const answers = await askServer([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'capture_window', arguments: { hwnd: 1 } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'capture_window', arguments: { launch: 'notepad.exe' } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'capture_window', arguments: { match: 'zzz-no-such-window' } } },
  ], { timeoutMs: 30_000 });
  const text = (id) => answers.find((a) => a.id === id)?.result?.content?.[0]?.text || '';
  assert.equal(answers.find((a) => a.id === 2)?.result?.isError, true);
  assert.match(text(2), /No window has the handle 1/, 'a handle that never existed is called a closed window');
  assert.doesNotMatch(text(2), /closed between the list/);
  assert.match(text(3), /There is no program at/, 'a bare name is not diagnosed');
  assert.match(text(3), /full path to the \.exe/);
  assert.match(text(4), /No window matches/, 'an empty match is not said plainly');
});

// A packaged app is two windows with one title: the frame Windows draws and the app's own.
test('the frame of a packaged app is dropped, and the app is what a match finds', () => {
  const rows = [
    { hwnd: 20, title: 'Calculator', class: 'ApplicationFrameWindow', process: 'ApplicationFrameHost', w: 336, h: 541, visible: true, minimized: false },
    { hwnd: 21, title: 'Calculator', class: 'Windows.UI.Core.CoreWindow', process: 'CalculatorApp', w: 320, h: 532, visible: true, minimized: false },
    { hwnd: 22, title: 'Settings', class: 'ApplicationFrameWindow', process: 'ApplicationFrameHost', w: 2576, h: 1416, visible: true, minimized: false },
    { hwnd: 23, title: 'Settings', class: 'Windows.UI.Core.CoreWindow', process: 'SystemSettings', w: 2560, h: 1400, visible: true, minimized: false },
  ];
  const list = formatWindows(rows);
  assert.doesNotMatch(list, /ApplicationFrameHost/, 'the frame is listed beside its app');
  assert.equal((list.match(/^\s*\d+\s+\w+\s+Calculator\s+\[CalculatorApp\]/gm) || []).length, 1, 'the frame and the app are two rows');
  assert.match(list, /CalculatorApp/, 'the app window was dropped instead of the frame');
  assert.equal(pickWindow(rows, 'Calculator')?.hwnd, 21);
  assert.equal(pickWindow(rows, 'Settings')?.hwnd, 23);
});

test('a replaced dialog is found only when one window of the same app and title stands in', () => {
  const rows = [
    { hwnd: 1, title: 'Quick Install', process: 'ModOrganizer', w: 424, h: 123, visible: true, minimized: false },
    { hwnd: 2, title: 'Quick Install', process: 'ModOrganizer', w: 561, h: 123, visible: true, minimized: false },
    { hwnd: 3, title: 'Mod Organizer 2', process: 'ModOrganizer', w: 1400, h: 900, visible: true, minimized: false },
    { hwnd: 4, title: 'Quick Install', process: 'Notepad', w: 424, h: 123, visible: true, minimized: false },
  ];
  const found = replacementWindow(rows, { hwnd: 1, title: 'Quick Install', process: 'ModOrganizer' });
  assert.equal(found.ok, true);
  assert.deepEqual(found.matches.map((row) => row.hwnd), [2]);

  const two = replacementWindow(rows.concat([
    { hwnd: 5, title: 'Quick Install', process: 'ModOrganizer', w: 416, h: 123, visible: true, minimized: false },
  ]), { hwnd: 1, title: 'Quick Install', process: 'ModOrganizer' });
  assert.equal(two.ok, false, 'two candidates were guessed between');
  assert.equal(two.count, 2);

  const hidden = replacementWindow([
    { hwnd: 6, title: 'Quick Install', process: 'ModOrganizer', w: 424, h: 123, visible: false, minimized: false },
    { hwnd: 7, title: 'Quick Install', process: 'ModOrganizer', w: 424, h: 123, visible: true, minimized: true },
  ], { hwnd: 1, title: 'Quick Install', process: 'ModOrganizer' });
  assert.equal(hidden.ok, false);
  assert.equal(hidden.count, 0, 'a hidden or minimized window was taken as the replacement');
});

// A packaged app's content is drawn by the compositor: the answer must say so rather than
// hand back a picture of the frame's splash (30 Nov, Calculator).
test('a packaged app says why there is no picture', { skip: process.platform !== 'win32' && 'Windows only' }, async (t) => {
  const answers = await askServer([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'windows', arguments: { match: 'Calculator' } } },
  ], { timeoutMs: 20_000 });
  const listing = answers.find((a) => a.id === 2)?.result?.content?.[0]?.text || '';
  if (/No window matches/.test(listing)) {
    t.skip('Calculator is not open on this machine');
    return;
  }
  const shot = await askServer([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'capture_window', arguments: { match: 'Calculator' } } },
  ], { timeoutMs: 20_000 });
  const text = shot.find((a) => a.id === 2)?.result?.content?.[0]?.text || '';
  if (!/Could not photograph/.test(text)) {
    t.skip(`Calculator answered with a picture, so this build captures it`);
    return;
  }
  assert.match(text, /packaged Windows app/, 'a packaged app is refused without saying why');
});
