// How a browser tool appears in the chat.
//
// The model's tools arrive named `synapse-browser_open`, and a tool call emits nothing
// until it finishes — so a page load that takes twenty seconds used to look like a dead
// turn. These two helpers are what the chat says instead: a readable name for the card,
// and a line while the call is running.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { toolLabel, browserLine, isBrowserTool, renderBrowserGroup, renderTool } from '../web/transcript.js';
import { toolTarget } from '../web/format.js';

test('a browser tool is named in the operator’s words', () => {
  assert.equal(toolLabel({ name: 'synapse-browser_open' }), 'SynaBrowse · Open');
  assert.equal(toolLabel({ name: 'synapse-browser_read' }), 'SynaBrowse · Read');
  assert.equal(toolLabel({ name: 'synapse-browser_handoff' }), 'SynaBrowse · Handoff');
  assert.equal(toolLabel({ name: 'synapse-browser.screenshot' }), 'SynaBrowse · Screenshot');
  // An unknown browser tool still says whose it is; another tool is left alone.
  assert.equal(toolLabel({ name: 'synapse-browser_teleport' }), 'SynaBrowse');
  assert.equal(toolLabel({ name: 'shell' }), 'shell');
  assert.equal(toolLabel({}), 'tool');
});

test('a running browser call says what it is doing', () => {
  assert.equal(browserLine({ url: 'https://www.example.test/a/b?c=1' }), 'SynaBrowse is opening example.test…');
  assert.equal(browserLine({ links: 20, maxChars: 8000 }), 'SynaBrowse is reading the page…');
  assert.equal(browserLine({ text: 'Sign in' }), 'SynaBrowse is clicking “Sign in”…');
  assert.equal(browserLine({ selector: '#submit' }), 'SynaBrowse is clicking #submit…');
  assert.equal(browserLine({ full: true }), 'SynaBrowse is taking a picture…');
  assert.equal(browserLine({ ms: 1200 }), 'SynaBrowse is watching the page…');
  assert.equal(browserLine({ host: 'example.test' }), 'SynaBrowse is waiting for you…');
  assert.equal(browserLine({ url: 'https://example.test/', what: 'sign in to example.test' }), 'SynaBrowse is asking you to sign in…');
});

test('a call that is not the browser is not given a browser line', () => {
  assert.equal(browserLine({ command: 'ls -la' }), '');
  assert.equal(browserLine({ filePath: 'a.txt' }), '');
  assert.equal(browserLine(null), '');
  assert.equal(browserLine({ url: 'not a url' }), 'SynaBrowse is opening a page…', 'a bad address still says what is happening');
});

test('a run of browser calls is one card, and a single call is itself', () => {
  assert.equal(isBrowserTool({ name: 'synapse-browser_open' }), true);
  assert.equal(isBrowserTool({ name: 'shell' }), false);

  const group = renderBrowserGroup([
    { name: 'synapse-browser_open', status: 'completed', input: { url: 'https://www.example.test/a' } },
    { name: 'synapse-browser_read', status: 'completed', input: { maxChars: 6000 } },
    { name: 'synapse-browser_handoff', status: 'error', input: { url: 'https://www.example.test/a' } },
  ]);
  assert.match(group, /SynaBrowse/);
  assert.match(group, /3 calls/);
  assert.match(group, /1 failed/, 'the group says how many failed');
  assert.match(group, /SynaBrowse · Open/);
  assert.match(group, /SynaBrowse · Read/);
  assert.match(group, /example\.test/, 'the address is in the row');
  assert.equal((group.match(/tool-group-row/g) || []).length, 3);
});

test('a browser call label is one line, not two', () => {
  const css = fs.readFileSync(new URL('../web/synapse.css', import.meta.url), 'utf8');
  assert.match(
    css,
    /\.tool-group-row \{[^}]*grid-template-columns: 10px minmax\(0, max-content\) minmax\(0, 1fr\)/,
    'the name column must size to the label, not a fixed 120px',
  );
  assert.match(css, /\.tool-group-name \{[^}]*white-space: nowrap/, 'the label may not wrap');
});

// The screen tools are the second family with a wire name; the card is a line the
// operator reads (30 Nov: `synapse-screen_capture_window` and a blank target).
test('a screen tool is named in the operator’s words', () => {
  assert.equal(toolLabel({ name: 'synapse-screen_windows' }), 'Screen · Windows');
  assert.equal(toolLabel({ name: 'synapse-screen_capture_window' }), 'Screen · Capture');
  assert.equal(toolLabel({ name: 'synapse-screen.teleport' }), 'Screen');
  // It is not a browser tool, and must not borrow the browser's name.
  assert.equal(isBrowserTool({ name: 'synapse-screen_capture_window' }), false);
});

test('a window handle is the card’s target', () => {
  assert.equal(toolTarget({ name: 'synapse-screen_capture_window', input: { hwnd: 67192 } }), 'hwnd 67192');
  assert.equal(toolTarget({ name: 'synapse-screen_capture_window', input: { match: 'Glia' } }), 'Glia');
  assert.equal(
    toolTarget({ name: 'synapse-screen_capture_window', input: { launch: 'C:\\Windows\\System32\\notepad.exe' } }),
    'C:\\Windows\\System32\\notepad.exe',
  );
  // A number that is not a handle stays out of the target: `limit: 5` is not a name.
  assert.equal(toolTarget({ name: 'websearch', input: { query: 'skyrim', limit: 5 } }), 'skyrim');
});

test('a failed call says why on the card, not only inside the fold', () => {
  const html = renderTool({
    type: 'tool',
    name: 'synapse-screen_capture_window',
    status: 'error',
    failed: true,
    input: { hwnd: 1 },
    output: 'No window has the handle 1. Call `windows` again and use a handle from the list.',
  });
  assert.match(html, /class="tool-state state-pill err" title="No window has the handle 1/);
  assert.match(html, /Screen · Capture/, 'the card still says the wire name');
  assert.match(html, /hwnd 1/);
});
