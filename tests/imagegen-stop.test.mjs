// The renderer's stop: the folder is the identity, and nothing else is.
//
// The chip in the rail's ComfyUI row stops ComfyUI with no question, so the selector it
// runs is the one thing that must be right. A wrong one kills somebody else's python; a
// loose one kills a sibling folder. These are the pure facts about that selector, plus the
// queue's own count, which is what makes "generating" a fact rather than a guess.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { comfyStopScript, comfyHiddenVbs, stopComfy } from '../src/imagegen/launch.js';
import { comfyBusy, comfyQueue } from '../src/imagegen/launch.js';

const FOLDER = 'F:\\AI\\ComfyUI\\portable';
const SELF = 'F:\\AI\\ComfyUI\\portable\\';

test('the selector is built from the folder, never from a process name', () => {
  const script = comfyStopScript(FOLDER);
  assert.ok(script.startsWith(`$target = '${SELF}'`), 'the folder is not the identity');
  assert.ok(script.includes("ExecutablePath.StartsWith($target, 'OrdinalIgnoreCase')"), 'the path prefix is not used');
  assert.ok(script.includes("Name='python.exe'"), 'the process is not narrowed to python');
  // A PowerShell automatic variable ($home, $pid) is read-only: assigning one makes the
  // whole script fail before it stops anything.
  assert.doesNotMatch(script, /\$(home|pid|input|args|error)\s*=/, 'a PowerShell automatic variable is assigned');
  // The trailing separator is what stops "C:\Comfy" matching "C:\ComfyOld".
  assert.ok(SELF.endsWith('\\'));
  assert.equal(script.includes(`${SELF}\\'`), false, 'the prefix ends in two separators');
});

test('a folder that is not an absolute path builds nothing', () => {
  assert.equal(comfyStopScript(''), '');
  assert.equal(comfyStopScript('   '), '');
  assert.equal(comfyStopScript('relative\\path'), '');
  assert.equal(comfyStopScript('F:/forward/slashes'), '');
  assert.equal(comfyStopScript('\\\\server\\share'), '');
});

test("the launcher's own cmd is stopped too, and only by its own path", () => {
  const launcher = 'F:\\dev\\Synapse\\data\\comfy\\synapse-launch.bat';
  const script = comfyStopScript(FOLDER, launcher);
  assert.ok(script.includes(`$launcher = '${launcher}'`), 'the launcher is not named');
  assert.ok(script.includes("Name='cmd.exe'"), 'the launcher cmd is not narrowed by name');
  assert.ok(script.includes('CommandLine.IndexOf($launcher'), 'the launcher is not matched by its own path');
  // Without a launcher the second pass is not there at all.
  assert.equal(comfyStopScript(FOLDER).includes("Name='cmd.exe'"), false);
});

test('a quote in the folder is escaped the way PowerShell expects', () => {
  assert.ok(comfyStopScript("F:\\AI\\Comfy's").includes("Comfy''s"));
});

test('stopping without a folder refuses instead of guessing', async () => {
  const said = await stopComfy({ home: '' });
  assert.equal(said.ok, false);
  assert.match(said.why, /ComfyUI folder/);
});

test('the renderer’s own queue is what makes the row say generating', async () => {
  const busy = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });
  const real = globalThis.fetch;
  try {
    globalThis.fetch = async () => busy({ queue_running: [[1, 'p', {}, {}, []]], queue_pending: [] });
    assert.equal(await comfyBusy('http://127.0.0.1:8188'), true, 'a running prompt is not a busy renderer');
    assert.equal((await comfyQueue('http://127.0.0.1:8188')).ok, true, 'a valid queue answer was not recognised');
    globalThis.fetch = async () => busy({ queue_running: [], queue_pending: [[2, 'p']] });
    assert.equal(await comfyBusy('http://127.0.0.1:8188'), false, 'a queued prompt is a render in flight');
    globalThis.fetch = async () => busy({}, false);
    assert.equal(await comfyBusy('http://127.0.0.1:8188'), false, 'an error answer is a busy renderer');
    assert.equal((await comfyQueue('http://127.0.0.1:8188')).ok, false);
    globalThis.fetch = async () => {
      throw new Error('down');
    };
    assert.equal(await comfyBusy('http://127.0.0.1:8188'), false, 'an unreachable renderer is busy');
    assert.equal(await comfyBusy(''), false);
  } finally {
    globalThis.fetch = real;
  }
});

test('the hidden launcher is VBScript with an escaped, quoted path', () => {
  const file = 'F:\\dev\\Synapse\\data\\comfy\\synapse-launch.bat';
  const vbs = comfyHiddenVbs(file);
  const lines = vbs.trimEnd().split('\r\n');
  assert.equal(lines.length, 2, 'the script is not two lines');
  assert.equal(lines[0], 'Set sh = CreateObject("WScript.Shell")');
  // """<path>""" is an escaped quote, the path, another escaped quote: without it wscript
  // answered "Expected end of statement" in a dialog on the operator's screen.
  assert.equal(lines[1], `sh.Run """${file}""", 0, True`, 'the hidden wrapper must stay alive so Exit can stop its process tree');
});

test('launching records the wrapper pid for Exit and a Stop clears it', () => {
  const source = fs.readFileSync('src/imagegen/launch.js', 'utf8');
  assert.match(source, /noteComfySpawn\(child\.pid, file\)/, 'the launched wrapper pid was not recorded');
  assert.match(source, /pid: child\.pid/, 'launchComfy did not return the wrapper pid');
  assert.match(source, /COMFY_SPAWN_FILE[\s\S]*JSON\.stringify\(\{ pid: Number\(pid\), at: Date\.now\(\), launcher: file \}\)/);
  assert.match(source, /clearComfySpawn\(\);[\s\S]*finish\(\{ ok: true, killed:/, 'a successful Stop did not clear the launch marker');
});
