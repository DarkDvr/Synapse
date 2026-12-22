// Exit from the tray confirms once, then ends Synapse regardless of what is running.
// It never asks the server for permission or shows a refusal popup. Stop Server and
// Restart keep their guarded answers. The shell dialog is our opaque ClearType WPF
// window, not the blurry native message box.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const app = fs.readFileSync('shell/App.xaml.cs', 'utf8');
const host = fs.readFileSync('shell/ServerHost.cs', 'utf8');
const main = fs.readFileSync('shell/MainWindow.xaml.cs', 'utf8');
const promptXaml = fs.readFileSync('shell/ShellPrompt.xaml', 'utf8');
const promptCode = fs.readFileSync('shell/ShellPrompt.xaml.cs', 'utf8');

test('tray Exit is always enabled and asks one own-dialog confirmation before forcing exit', () => {
  assert.match(app, /Item\("Exit Synapse", ExitAsync, true\)/);
  const method = app.slice(app.indexOf('void ExitAsync()'), app.indexOf('/// <summary>The server asked to close'));
  assert.ok(method.length > 100);
  assert.match(method, /ShellPrompt\.Ask\(\s*_window,\s*"Exit Synapse"/);
  assert.match(method, /if \(!confirmed\) return;/);
  assert.match(method, /Server\.ForceStop\(\);[\s\S]{0,80}FinishExit\(\);/);
  assert.doesNotMatch(method, /StopAsync|StopServerAsync|LastStopRefusal|MessageBox|Synapse Is Working/);
});

test('an update quit stays automatic and distinct from the tray Exit confirmation', () => {
  assert.match(app, /Server\.QuitRequested \+= \(\) => Dispatcher\.InvokeAsync\(QuitForUpdate\)/);
  const method = app.slice(app.indexOf('void QuitForUpdate()'), app.indexOf('void FinishExit()'));
  assert.match(method, /FinishExit\(\);/);
  assert.doesNotMatch(method, /ShellPrompt|StopAsync|ForceStop|MessageBox/);
});

test('emergency exit force-kills the server tree, leftovers and the ComfyUI Synapse spawned, with no request or wait', () => {
  const method = host.slice(host.indexOf('public void ForceStop()'), host.indexOf('/// <summary>Did the server answer'));
  assert.ok(method.length > 100);
  assert.match(method, /child\.Kill\(entireProcessTree: true\)/);
  assert.match(method, /StopLeftovers\(0\)/);
  assert.match(method, /StopSpawnedComfy\(\)/);
  assert.doesNotMatch(method, /\bawait\b|StopAsync|\/api\/shutdown|WaitForExitAsync/);
});

test('ComfyUI cleanup kills only the verified wrapper Synapse tracked', () => {
  const method = host.slice(host.indexOf('void StopSpawnedComfy()'), host.indexOf('/// <summary>', host.indexOf('void StopSpawnedComfy()') + 10));
  assert.ok(method.length > 200);
  assert.match(method, /data", "comfy", "spawned\.json"/);
  assert.match(method, /"wscript\.exe"/);
  assert.match(method, /proc\.StartTime/);
  assert.match(method, /proc\.Kill\(entireProcessTree: true\)/);
  assert.match(method, /proc\.WaitForExit\(2500\)/);
  assert.match(method, /File\.Delete\(marker\)/);
});

test('the guarded Stop Server and Restart actions keep their refusal paths in the shell dialog', () => {
  assert.match(app, /if \(!await Server\.StopAsync\(\)\)/);
  assert.match(app, /if \(!await Server\.RestartAsync\(\)\)/);
  assert.match(host, /public async Task<bool> StopAsync\(\)/);
  assert.match(host, /public async Task<bool> RestartAsync\(\)/);
  assert.match(app, /ShellPrompt\.Tell\(\s*_window,\s*"Synapse Is Working"/);
});

test('the native message box is gone from the shell; its own dialog forces crisp ClearType text on an opaque surface', () => {
  assert.doesNotMatch(app, /System\.Windows\.MessageBox/);
  assert.doesNotMatch(main, /System\.Windows\.MessageBox/);
  assert.match(promptXaml, /WindowStyle="None"/);
  assert.doesNotMatch(promptXaml, /AllowsTransparency="True"/);
  assert.match(promptXaml, /TextOptions\.TextFormattingMode="Display"/);
  assert.match(promptXaml, /TextOptions\.TextRenderingMode="ClearType"/);
  assert.match(promptXaml, /RenderOptions\.ClearTypeHint="Enabled"/);
  assert.match(promptXaml, /Background="#1D1F23"/);
  assert.match(promptCode, /static bool Ask\(/);
  assert.match(promptCode, /static void Tell\(/);
});
