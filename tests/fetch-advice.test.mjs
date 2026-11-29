// Every failed fetch tells the model what it can do next.
//
// The report was a Nexus page behind Cloudflare and an error that named the wall and
// stopped there: the model had no move except the same call again, or giving up on the
// page. Each failure kind now carries a "Next:" with our own tools named exactly (30 Nov).
import { test } from 'node:test';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { webFetch, httpKind, fetchHelp } from '../src/fetch.js';
import { searchHelp, SearchError } from '../src/search.js';

/** A fetch that answers one fixture. */
const answering = (status, body, type = 'text/html; charset=utf-8') =>
  async () => new Response(body, { status, headers: { 'content-type': type } });

test('the kind of an HTTP refusal is the one the advice branches on', () => {
  assert.equal(httpKind(404), 'not-found');
  assert.equal(httpKind(410), 'not-found');
  assert.equal(httpKind(401), 'forbidden');
  assert.equal(httpKind(403), 'forbidden');
  assert.equal(httpKind(429), 'rate-limited');
  assert.equal(httpKind(503), 'server');
  assert.equal(httpKind(418), 'http');
});

test('a bot check sends the model to SynaBrowse, by its exact name', () => {
  const err = { kind: 'blocked', status: 403 };
  const help = fetchHelp(err, 'https://www.nexusmods.com/skyrimspecialedition/mods/135618');
  assert.match(help, /^Next:/, 'the advice does not start with a next step');
  assert.match(help, /synapse-browser_open/, 'the browser is not named — the model cannot call it');
  assert.match(help, /synapse-browser_snapshot/);
  assert.match(help, /synapse-browser_handoff/);
  assert.match(help, /sign in to www\.nexusmods\.com/, 'the hand-off sentence does not name the host');
  assert.match(help, /Do not send the same address to webfetch again/, 'it invites the same call again');
});

test('every other kind has its own move, and none of them is "try again" alone', () => {
  const cases = {
    'not-found': /synapse-search_websearch/,
    forbidden: /synapse-browser_open/,
    'rate-limited': /wait a minute/,
    server: /retry once/,
    network: /retry once/,
    javascript: /synapse-browser_open/,
    'bad-url': /full web address/,
    http: /synapse-browser_open/,
  };
  for (const [kind, re] of Object.entries(cases)) {
    const help = fetchHelp({ kind }, 'https://example.com/x');
    assert.match(help, /^Next:/, `${kind} has no next step`);
    assert.match(help, re, `${kind} does not name the move`);
  }
});

test('a real walled fetch carries the kind as well as the sentence', async () => {
  const err = await webFetch('https://example.com/big-mod', {
    fetchImpl: answering(403, '<title>Just a moment...</title><div>checking your browser</div>'),
  }).catch((e) => e);
  assert.equal(err.name, 'FetchError');
  assert.equal(err.kind, 'blocked', 'the wall was not classified');
  assert.equal(err.blocked, true);
  assert.match(err.message, /bot check/i);
  // And the tool answer is the sentence plus the move.
  assert.match(`${err.message}\n\n${fetchHelp(err, 'https://example.com/big-mod')}`, /synapse-browser_open/);
});

test('a 404 is a wrong address, not a wall', async () => {
  const err = await webFetch('https://example.com/missing', { fetchImpl: answering(404, 'not found') }).catch((e) => e);
  assert.equal(err.kind, 'not-found');
  assert.match(fetchHelp(err, 'https://example.com/missing'), /address is wrong/);
});

test('a page built by script says so, and names the browser', async () => {
  const err = await webFetch('https://example.com/app', {
    fetchImpl: answering(200, '<html><body><div id="root"></div><script src="/app.js"></script></body></html>'),
  }).catch((e) => e);
  assert.equal(err.kind, 'javascript');
  assert.match(fetchHelp(err, 'https://example.com/app'), /synapse-browser_open/);
});

test('a blocked search offers the browser route instead of the same query again', () => {
  const err = new SearchError('duckduckgo: blocked; bing: blocked', {
    attempts: [
      { engine: 'DuckDuckGo', reason: 'blocked', blocked: true },
      { engine: 'Bing', reason: 'blocked', blocked: true },
    ],
  });
  const help = searchHelp(err);
  assert.match(help, /^Next:/);
  assert.match(help, /Every engine was walled/, 'the advice does not say why every path failed');
  assert.match(help, /Do not repeat this query unchanged/);
  assert.match(help, /synapse-browser_open/, 'no browser route is offered');
  assert.match(help, /synapse-browser_type|synapse-browser_read/);
  assert.match(help, /synapse-search_webfetch/, 'the direct-read route is not offered');
  // An empty answer is not a wall, and must not be described as one.
  const empty = new SearchError('nothing', { attempts: [{ engine: 'Bing', reason: 'no results', blocked: false }] });
  assert.doesNotMatch(searchHelp(empty), /walled/);
});

test('the tool answers carry the advice, so the model reads it in the failure', () => {
  const src = fs.readFileSync(new URL('../src/mcp/search-server.js', import.meta.url), 'utf8');
  assert.match(src, /fetchHelp\(err, args\.url\)/, 'a failed fetch is answered without the next step');
  assert.match(src, /searchHelp\(err\)/, 'a failed search is answered without the next step');
});
