// One voice for the finish sound.
//
// Every page that shows Synapse is a view, and each one plays its own sounds — so two open
// views meant two chimes over each other for one finish (7 Dec, and the second view turned
// out to be another program's window, not a browser tab). The app's own window says so when
// it opens the stream, presence carries the flag, and the finish and blocked sounds play
// there while it is connected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const page = fs.readFileSync('web/app.js', 'utf8');
const server = fs.readFileSync('src/server.js', 'utf8');
const presence = fs.readFileSync('src/presence.js', 'utf8');

test('the app window says it is the app window', () => {
  assert.match(page, /new EventSource\(inApp \? '\/api\/stream\?app=1' : '\/api\/stream'\)/, 'the stream carries the flag');
  assert.match(page, /Boolean\(window\.chrome\?\.webview\)/, 'and WebView2 is how it knows');
  assert.match(server, /app: String\(query\?\.get\('app'\) \|\| ''\) === '1'/, 'the server reads it from the query');
  assert.match(presence, /app: app === true/, 'presence keeps it');
});

test('the finish and blocked sounds play in one view only', () => {
  assert.match(page, /function soundsHere\(\)/, 'one rule decides');
  assert.match(page, /if \(!views\.some\(\(v\) => v\.app\)\) return true;/, 'nobody is the app: whoever is looking hears it');
  assert.match(page, /function playFinishChime\(key = ''\) \{\r?\n  if \(!soundsHere\(\)\) return;/, 'the chime asks it first');
  assert.match(page, /onBlocked: \(dir\) => \{\r?\n    if \(!soundsHere\(\)\) return;/, 'and so does the blocked knock');
});
