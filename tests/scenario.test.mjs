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
  // Three shapes survive a growing turn: a reasoning fold in the chat post, one reasoning
  // fold inside a trace, and the finished trace itself. The two archive folds that used to
  // be here (the post's and the trace's) no longer exist: the window replaced them (1 Dec).
  staysOpen(frames, scenario.steps, 'm1:0');
  staysOpen(frames, scenario.steps, 'k1:r120');
  staysOpen(frames, scenario.steps, 'k1:fold');
});

test('the folds were closed before the operator opened them', async () => {
  const { frames } = await play(scenario);
  for (const key of ['m1:0', 'k1:r120']) {
    const at = scenario.steps.findIndex((s) => s.do === 'open' && s.key === key);
    for (const frame of frames.filter((f) => f.step < at && f.html.includes(`data-k="${key}"`))) {
      assert.equal(foldOpen(frame.html, key), false, `${key} was already open before it was clicked`);
    }
  }
});

// One chip, and the oldest node goes behind it like any other — open or closed. The
// operator's rule (1 Dec): the newest twenty nodes are the post, the rest is history,
// and an open fold is not an exception to a count.
test('a node older than the window drops into the chip, open or closed', async () => {
  const archiveScenario = read('S2-archive.json');
  const { frames } = await play(archiveScenario);
  assert.ok(frames.length >= 4, `only ${frames.length} frames were drawn`);
  const opened = archiveScenario.steps.findIndex((s) => s.do === 'open' && s.key === 'm1:0');
  const last = frames.at(-1);
  assert.ok(last.step > opened);
  // Twenty-one nodes, then two more: three are older than the window, and the one the
  // operator had open is one of them.
  assert.doesNotMatch(last.html, /data-k="m1:0"/, 'the oldest node is still drawn');
  assert.match(
    last.html,
    /Load Earlier<span class="load-nodes-count">×3<\/span>/,
    'the chip does not hold the three oldest nodes',
  );
});

// The same rule in a worker's trace: one window of twenty, one chip, and no second fold.
test('a worker’s trace keeps its newest twenty nodes and one chip', async () => {
  const { frames } = await play(read('S3-trace-archive.json'));
  assert.ok(frames.length >= 4, `only ${frames.length} frames were drawn`);
  const last = frames.at(-1).html;
  assert.equal((last.match(/class="reasoning is-trace"/g) || []).length, 20, 'the trace does not show twenty nodes');
  assert.match(last, /Load Earlier<span class="load-nodes-count">×3<\/span>/, 'the trace has no chip for its history');
  assert.doesNotMatch(last, /Older entries/, 'the old archive fold is still drawn');
  assert.doesNotMatch(last, /data-k="k1:r100"/, 'a node older than the window is still drawn');
});

// A trace still keeps what the operator opened open, as long as it is in the window: the
// window hides, it does not collapse.
test('a fold the operator opened in a trace stays open while it is in the window', async () => {
  const traceScenario = read('S3-trace-archive.json');
  const { frames } = await play(traceScenario);
  assert.ok(frames.length >= 4, `only ${frames.length} frames were drawn`);
  const opened = traceScenario.steps.findIndex((s) => s.do === 'open' && s.key === 'k1:r2000');
  const after = frames.filter((f) => f.step > opened);
  assert.ok(after.length >= 2, 'the scenario never grew the trace after the fold was opened');
  for (const frame of after) {
    assert.match(frame.html, /data-k="k1:r2000"/, `the open fold left the window at step ${frame.step}`);
    assert.equal(foldOpen(frame.html, 'k1:r2000'), true, `the open fold closed at step ${frame.step}`);
  }
});
