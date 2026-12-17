// Exit from the tray is the emergency door. Idle exit stays graceful; live work
// gets one explicit question, and Yes kills the entire Synapse process tree
// immediately without asking the server, waiting for a boundary, or starting a
// fresh turn. Stop Server and Restart keep their guarded behaviour.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const app = fs.readFileSync('shell/App.xaml.cs', 'utf8');
const host = fs.readFileSync('shell/ServerHost.cs', 'utf8');

test('tray Exit offers an emergency shutdown only when the server refuses live work', () => {
  assert.match(app, /async Task ExitAsync\(\)/);
  assert.match(app, /stopped = await Server\.StopAsync\(\)/);
  assert.match(app, /if \(!stopped\)/);
  assert.match(app, /MessageBoxButton\.YesNo/);
  assert.match(app, /MessageBoxResult\.No/);
  assert.match(app, /Stop all work and shut down Synapse\?/);
  assert.match(app, /Choosing Yes terminates the engine and every running project immediately/);
  assert.match(app, /if \(answer != MessageBoxResult\.Yes\) return;/);
  assert.match(app, /Server\.ForceStop\(\);\s*FinishExit\(\);/);
  assert.match(app, /ShowWindow\(\);\s*var why = Server\.LastStopRefusal/);
});

test('emergency exit force-kills the server tree and its engine, with no graceful request or wait', () => {
  const method = host.slice(host.indexOf('public void ForceStop()'), host.indexOf('/// <summary>Did the server answer'));
  assert.ok(method.length > 100);
  assert.match(method, /child\.Kill\(entireProcessTree: true\)/);
  assert.match(method, /StopLeftovers\(0\)/, 'a detached engine pid written by Synapse is cleaned up without waiting too');
  assert.doesNotMatch(method, /\bawait\b|StopAsync|\/api\/shutdown|WaitForExitAsync/);
});

test('the guarded Stop Server and Restart actions keep their refusal paths', () => {
  assert.match(app, /if \(!await Server\.StopAsync\(\)\)/);
  assert.match(app, /if \(!await Server\.RestartAsync\(\)\)/);
  assert.match(host, /public async Task<bool> StopAsync\(\)/);
  assert.match(host, /public async Task<bool> RestartAsync\(\)/);
});
