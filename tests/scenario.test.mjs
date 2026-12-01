// The first scenario, and the promise it checks: nothing the operator opened closes.
//
// The player (./scenario-player.mjs) feeds a scenario to the page's own renderer with no
// server and no browser. This case is the operator's 18 Nov complaint — a reasoning
// archive, an older step history, one reasoning fold and a finished trace, each opened,
// then the conversation updates. Every one must still be open in every later frame.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { play, foldOpen } from './scenario-player.mjs';

const read = (name) => JSON.parse(fs.readFileSync(path.join(process.cwd(), 'tests/scenarios', name), 'utf8'));

const scenario = read('S1-folds.json');

/** Every frame drawn after the step that opened `key` keeps it open. */
function staysOpen(frames, steps, key) {
  const at = steps.findIndex((s) => s.do === 'open' && s.key === key);
  assert.ok(at >= 0, `the scenario never opens ${key}`);
  const after = frames.filter((f) => f.step > at);
  assert.ok(after.length >= 2, `only ${after.length} frame(s) after opening ${key}`);
  for (const frame of after) {
    assert.equal(foldOpen(frame.html, key), true, `${key} closed itself at step ${frame.step}`);
  }
}

test('nothing the operator opened closes when the conversation updates', async () => {
  const { frames } = await play(scenario);
  assert.ok(frames.length >= 6, `only ${frames.length} frames were drawn`);
  // The four shapes: a message's reasoning archive, a trace's older-entries fold, one
  // reasoning fold inside the trace, and the finished trace itself.
  staysOpen(frames, scenario.steps, 'm1:0');
  staysOpen(frames, scenario.steps, 'k1:older');
  staysOpen(frames, scenario.steps, 'k1:r120');
  staysOpen(frames, scenario.steps, 'k1:fold');
});

test('the folds were closed before the operator opened them', async () => {
  const { frames } = await play(scenario);
  for (const key of ['m1:0', 'k1:older', 'k1:r120']) {
    const at = scenario.steps.findIndex((s) => s.do === 'open' && s.key === key);
    for (const frame of frames.filter((f) => f.step < at && f.html.includes(`data-k="${key}"`))) {
      assert.equal(foldOpen(frame.html, key), false, `${key} was already open before it was clicked`);
    }
  }
});

// One chip, and an open fold stays out of it. Rolling an open block behind "Load Earlier"
// is the chat shutting what the operator was reading, and it happened whenever a turn ran
// past ten reasoning blocks.
test('a reasoning fold the operator has open is never hidden', async () => {
  const archiveScenario = read('S2-archive.json');
  const { frames } = await play(archiveScenario);
  assert.ok(frames.length >= 4, `only ${frames.length} frames were drawn`);
  const opened = archiveScenario.steps.findIndex((s) => s.do === 'open' && s.key === 'm1:0');
  const after = frames.filter((f) => f.step > opened);
  assert.ok(after.length >= 3, 'the scenario never grew the turn after the fold was opened');
  for (const frame of after) {
    assert.match(frame.html, /data-k="m1:0"/, `the open fold was hidden at step ${frame.step}`);
    assert.equal(foldOpen(frame.html, 'm1:0'), true, `the open fold closed at step ${frame.step}`);
  }
  // Twenty-one nodes, then two more: three are older than the window, one of those is
  // the open block, so the chip holds the other two.
  assert.match(
    frames.at(-1).html,
    /Load Earlier<span class="load-nodes-count">×2<\/span>/,
    'the chip holds the wrong number of nodes',
  );
});

// The same rule in a worker's trace: Multi draws a coder's thinking as its own folds, and its
// "Older entries" fold swallowed an open one the same way.
test("a coder's reasoning fold the operator has open is never archived", async () => {
  const traceScenario = read('S3-trace-archive.json');
  const { frames } = await play(traceScenario);
  assert.ok(frames.length >= 4, `only ${frames.length} frames were drawn`);
  const opened = traceScenario.steps.findIndex((s) => s.do === 'open' && s.key === 'k1:r200');
  const after = frames.filter((f) => f.step > opened);
  assert.ok(after.length >= 3, 'the scenario never grew the trace after the fold was opened');
  for (const frame of after) {
    assert.match(frame.html, /data-k="k1:r200"/, `the open fold was archived at step ${frame.step}`);
    assert.equal(foldOpen(frame.html, 'k1:r200'), true, `the open fold closed at step ${frame.step}`);
  }
  assert.match(frames.at(-1).html, /Older entries \(2\)/, 'the archive holds the wrong number of entries');
});
