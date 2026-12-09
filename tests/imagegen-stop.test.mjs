// The renderer's stop: the folder is the identity, and nothing else is.
//
// The chip in the rail's ComfyUI row stops ComfyUI with no question, so the selector it
// runs is the one thing that must be right. A wrong one kills somebody else's python; a
// loose one kills a sibling folder. These are the pure facts about that selector, plus the
// queue's own count, which is what makes "generating" a fact rather than a guess.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { comfyStopScript, stopComfy } from '../src/imagegen/launch.js';
import { createQueue, renderBusy } from '../src/imagegen/queue.js';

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

test('a quote in the folder is escaped the way PowerShell expects', () => {
  assert.ok(comfyStopScript("F:\\AI\\Comfy's").includes("Comfy''s"));
});

test('stopping without a folder refuses instead of guessing', async () => {
  const said = await stopComfy({ home: '' });
  assert.equal(said.ok, false);
  assert.match(said.why, /ComfyUI folder/);
});

test('the queue says when a render is in flight', async () => {
  assert.equal(renderBusy(), false);
  const enqueue = createQueue();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const job = enqueue(async () => {
    assert.equal(renderBusy(), true, 'a running render is not reported');
    await gate;
    return 'done';
  });
  // The microtask has to run before the counter moves.
  await Promise.resolve();
  assert.equal(renderBusy(), true);
  release();
  assert.equal(await job, 'done');
  assert.equal(renderBusy(), false, 'a finished render still counts');
});
