// The SynaBrowse MCP server, over its real stdio: the protocol a model speaks.
//
// The tools are worthless if the server does not answer `initialize` and `tools/call`
// the way the engine expects, so this drives the actual process: spawn it, speak
// JSON-RPC, open a local page, click, screenshot, close. No network, no engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from './tmpdir.mjs';
import { findEdge } from '../src/browser/browser.js';
import { artifactDir, shotDir } from '../src/browser/artifacts.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'src', 'mcp', 'browser-server.js');

/** A tiny JSON-RPC client over the server's stdio. */
function speak(child) {
  let buffer = '';
  const waiting = new Map();
  const notes = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && waiting.has(msg.id)) {
        const { resolve } = waiting.get(msg.id);
        waiting.delete(msg.id);
        resolve(msg);
      } else {
        notes.push(msg);
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => notes.push(String(d).trim()));
  let seq = 0;
  return {
    notes,
    call(method, params) {
      const id = ++seq;
      let timer = null;
      const promise = new Promise((resolve, reject) => {
        waiting.set(id, { resolve });
        // A timer that is never cleared holds the process open for its whole duration,
        // which is how this file once took 34 s to finish while running in 4.
        timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 30000);
        timer.unref?.();
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return promise.finally(() => { if (timer) clearTimeout(timer); });
    },
  };
}

test('the server answers the protocol and its tools work on a local page', async (t) => {
  const edge = findEdge();
  if (!edge) {
    t.skip('no Edge on this machine');
    return;
  }
  const dir = tmpdir('synabrowse-mcp-');
  const profile = path.join(dir, 'profile');
  const page = path.join(dir, 'page.html');
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(page, '<!doctype html><title>MCP page</title><h1 id="t">alpha</h1>'
    + '<button onclick="document.getElementById(\'t\').textContent=\'beta\'">Go</button>');

  // A local page is allowed only inside the projects folder (a model's own mock), and this
  // test's folder is a temp dir, so it serves its own folder on loopback — which is also
  // the path a real page takes.
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent(String(req.url || '/').split('?')[0]).replace(/^\/+/, '') || 'page.html';
    try {
      const body = fs.readFileSync(path.join(dir, name));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(body);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  fs.writeFileSync(config, JSON.stringify({ browser: {} }));

  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      SYNAPSE_BROWSER_CONFIG: config,
      SYNAPSE_BROWSER_ENGINE: 'edge',
      SYNAPSE_BROWSER_EDGE_PROFILE: profile,
      SYNAPSE_BROWSER_HIDDEN_DESKTOP: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rpc = speak(child);
  try {
    const init = await rpc.call('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'synapse-browser');

    const tools = await rpc.call('tools/list', {});
    const names = tools.result.tools.map((tool) => tool.name);
    for (const expected of ['open', 'read', 'snapshot', 'click', 'type', 'press', 'wait', 'screenshot', 'watch', 'tabs', 'handoff', 'download', 'close']) {
      assert.ok(names.includes(expected), `the server is missing ${expected}`);
    }

    const opened = await rpc.call('tools/call', {
      name: 'open',
      arguments: { url: `${origin}/page.html`, settleMs: 300 },
    });
    assert.match(opened.result.content[0].text, /MCP page/);

    const clicked = await rpc.call('tools/call', { name: 'click', arguments: { text: 'Go' } });
    assert.equal(clicked.result.isError, false, clicked.result.content?.[0]?.text);

    const read = await rpc.call('tools/call', { name: 'read', arguments: {} });
    assert.match(read.result.content[0].text, /beta/);

    // Two calls in one batch must not race on the one browser. A wait sent first has to
    // finish before the read sent beside it starts; without the queue the read came back
    // first and two real downloads both returned the second URL's file (29 Dec).
    const order = [];
    const waiting = rpc.call('tools/call', { name: 'wait', arguments: { ms: 1200 } })
      .then((msg) => { order.push('wait'); return msg; });
    const beside = rpc.call('tools/call', { name: 'read', arguments: {} })
      .then((msg) => { order.push('read'); return msg; });
    const [waited, besideRead] = await Promise.all([waiting, beside]);
    assert.deepEqual(order, ['wait', 'read'], 'a parallel browser tool call overtook the one before it');
    assert.equal(waited.result.isError, false, waited.result.content?.[0]?.text);
    assert.match(besideRead.result.content[0].text, /beta/);

    // A long page, captured whole: the answer names a file in the project rather than
    // handing back a cut, so a model reads one artifact instead of stitching six reads
    // together (13 Nov).
    const whole = await rpc.call('tools/call', { name: 'read', arguments: { full: true } });
    const said = whole.result.content[0].text;
    assert.match(said, /The whole page is saved: /, 'the answer names the file');
    assert.match(said, /characters/, 'and says how much it held');
    const saved = /The whole page is saved: (.+)/.exec(said)[1].trim();
    assert.ok(fs.existsSync(saved), 'the file exists');
    const body = fs.readFileSync(saved, 'utf8');
    assert.match(body, /Source: http/, 'it records where it came from');
    assert.match(body, /beta/, 'and holds the page text');
    fs.rmSync(path.dirname(saved), { recursive: true, force: true });

    const shot = await rpc.call('tools/call', { name: 'screenshot', arguments: {} });
    const file = /Screenshot: (.*) \(/.exec(shot.result.content[0].text)?.[1];
    assert.ok(file && fs.existsSync(file), 'the screenshot was not written');
    assert.match(shot.result.content[0].text, /cite it exactly as !\[\]\(/, 'the answer must give a path the chat can render');
    assert.match(shot.result.content[0].text, /browser-\d/, 'the answer names the file');

    // The fence is the browser itself, not a host list — and a `file:` page is allowed
    // only for a file inside the projects folder. The engine binary is outside it, so
    // this is refused with the sentence that says where a local page may live (14 Nov).
    const blocked = await rpc.call('tools/call', { name: 'open', arguments: { url: `file:///${process.execPath.replace(/\\/g, '/')}` } });
    assert.equal(blocked.result.isError, true, 'a file:// address outside the projects was accepted');
    assert.match(blocked.result.content[0].text, /inside the projects folder/);

    const closed = await rpc.call('tools/call', { name: 'close', arguments: {} });
    assert.match(closed.result.content[0].text, /closed/i);
  } finally {
    try { child.kill(); } catch { /* gone */ }
    await new Promise((resolve) => server.close(resolve));
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* swept at exit */ }
  }
});

// Where a project's browsing leaves its files. The engine gives a project's server that
// project's folder as its working directory (measured 11 Nov), so the artifacts live in
// the project: deleted with it, and never shared between two projects. A *picture* goes
// in `.project/shots` — the folder every brief names — and the tool's own evidence
// (snapshots, frame strips) in `.project/browser`.
test('a project server writes its screenshot in the brief’s folder, and its evidence beside it', () => {
  const root = 'F:\\dev\\Synapse.Projects';
  const project = 'F:\\dev\\Synapse.Projects\\demo';
  assert.equal(shotDir(project, root), 'F:\\dev\\Synapse.Projects\\demo\\.project\\shots');
  assert.equal(artifactDir(project, root), 'F:\\dev\\Synapse.Projects\\demo\\.project\\browser\\shots');
  // The projects root is the "all projects" context, not a project.
  assert.match(shotDir(root, root), /data.*browser.*shots$/);
  // The harness's own folder is not a project either.
  assert.match(shotDir('F:\\dev\\Synapse', root), /data.*browser.*shots$/);
  // A sibling whose name starts with the root's name is not inside it.
  assert.match(shotDir('F:\\dev\\Synapse.Projects2\\x', root), /data.*browser.*shots$/);
});

// A process whose working directory is a folder keeps that folder undeletable on Windows.
// The engine starts this server with the project as its cwd, so the server takes the path
// it needs and then steps out — otherwise deleting the project fails in the Recycle Bin
// with "The directory is not empty" (11 Nov, reproduced: EPERM).
test('the server does not keep the project folder locked', async () => {
  const dir = tmpdir('synabrowse-cwd-');
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ browser: {} }));
  const child = spawn(process.execPath, [SERVER], {
    cwd: dir,
    env: { ...process.env, SYNAPSE_BROWSER_CONFIG: config, SYNAPSE_BROWSER_HIDDEN_DESKTOP: '0' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.doesNotThrow(() => fs.rmSync(dir, { recursive: true, force: true }), 'the folder was still held');
  } finally {
    try { child.kill(); } catch { /* gone */ }
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* swept at exit */ }
  }
});

// A long page is cut, and the cut says so: two models were benched on one thread and both
// believed they had all of it (13 Nov).
test('a cut read says how much is missing, and maxChars is honoured', async () => {
  const page = { title: 'A thread', url: 'https://example.test/t', text: 'x'.repeat(20000), total: 41000, links: [] };
  // Never import the server module here: importing it STARTS it, and it waits on stdin
  // for ever — that cost a hung suite on 13 Nov. The rule is checked in the source.
  const src = fs.readFileSync(path.join(ROOT, 'src', 'mcp', 'browser-server.js'), 'utf8');
  assert.match(src, /\[… truncated: \$\{shown\.length/, 'the cut is named');
  assert.match(src, /slice\(0, maxChars\)/, 'maxChars is the caller\'s');
  assert.match(src, /slice\(0, links\)/, 'links is the caller\'s');
});

// A click that reloads the document can come back with no address at all, and judging
// "no address" as a refused page turned a working click into an error on a local mock
// (14 Nov: "click failed: that is not an http(s) address").
test('a click that cannot report its address is still a click', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'mcp', 'browser-server.js'), 'utf8');
  assert.match(src, /if \(url\) guard\(url\)/, 'an empty address is not a refused page');
  assert.match(src, /url \? ` -> \$\{url\}` : ''/, 'and the answer does not print an empty arrow');
});

// The operator closes the hand-off window and the model must hear about it at once, with
// a move rather than a verdict: "the site is unavailable" while the page sat there usable
// is how a hand-off became a dead end (30 Nov).
test('closing the hand-off window answers the model immediately, and says what to do', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'mcp', 'browser-server.js'), 'utf8');
  assert.match(src, /The operator closed the hand-off window/, 'a close is still reported as a failure');
  assert.doesNotMatch(src, /Treat the site as unavailable and carry on\./, 'the dead end is back');
  assert.match(src, /Do not treat the site as unavailable until you have looked/, 'the model is not told to look');
  assert.match(src, /watchIntervalMs: 750/, 'a close waits out the default two-second poll');
  assert.match(src, /endedByOperator\(ending\)/, 'the close and the timeout are not told apart');
});

// The fetch error names the wall and the next move, not just the wall.
test('a walled fetch names SynaBrowse, not only the wall', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'mcp', 'search-server.js'), 'utf8');
  assert.match(src, /fetchHelp\(err, args\.url\)/);
});
