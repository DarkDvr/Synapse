// A trace whose run is over must stop looking live.
//
// A worker that ends a turn with nothing (the model stops after thinking) finishes with a
// normal "completed" event, so nothing marked its trace over: the pane stayed open on the
// last reasoning it wrote, and collapsing it left the pane's own "Thinking…" chip behind —
// a live promise about a turn that ended minutes ago (4 Dec, qwen4-roles t4a).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPage } from './fake-page.mjs';

installPage();
const { state } = await import('../web/state.js');
const { renderTrace, settleTraces, tracesWiring, traceKeyOf } = await import('../web/traces.js');

const trace = (over = {}) => {
  const dir = 'F:\\dev\\Synapse.Projects\\demo';
  const task = over.task || 't4a';
  const startedAt = over.startedAt ?? 1000;
  return {
    key: traceKeyOf({ dir, task, startedAt }),
    dir,
    role: 'coder-1',
    task,
    title: 'Fix the QC findings',
    startedAt,
    finishedAt: 0,
    notes: [],
    stream: { kind: 'think', text: 'thinking about the fix', ended: false },
    compactions: 0,
    loops: 0,
    marks: [],
    ...over,
  };
};

function reset({ runs = [], traces = [] } = {}) {
  state.runs = new Map(runs.map((r) => [traceKeyOf(r), r]));
  state.traces = new Map(traces.map((t) => [t.key, t]));
  state.sessionId = 'ses_test';
}

test('a live pane is drawn only while the trace is live', () => {
  reset();
  const live = trace();
  state.traces.set(live.key, live);
  assert.match(renderTrace(live), /trace-flow-body/, 'a running worker streams');

  // The run ended: the same text is behind a fold, and no pane says "Thinking…".
  const done = trace({ finishedAt: 2000, reasons: [{ text: 'thinking about the fix', at: 2000 }] });
  const html = renderTrace(done);
  assert.doesNotMatch(html, /trace-flow-body/, 'a finished trace has no live pane');
  assert.doesNotMatch(html, /Thinking…/, 'and no live promise');
});

test('a trace whose run left the board is closed, and its stream folded', () => {
  const t = trace({ startedAt: Date.now() - 10 * 60_000 });
  reset({ traces: [t] });
  let folded = 0;
  tracesWiring({ foldStream: (x) => { folded += 1; assert.equal(x, t); } });
  const settled = settleTraces(Date.now());
  assert.equal(settled.length, 1, 'it was settled');
  assert.ok(t.finishedAt > 0, 'and is finished');
  assert.equal(t.outcome, 'finished');
  assert.equal(t.settled, true, 'marked, so a reader knows no report came');
  assert.equal(folded, 1, 'the open stream became a reasoning fold');
});

test('a run still on the board is left alone, and a young one gets its grace', () => {
  const running = trace({ startedAt: Date.now() - 10 * 60_000 });
  reset({ runs: [running], traces: [running] });
  assert.equal(settleTraces(Date.now()).length, 0, 'a live run is not settled');

  const young = trace({ key: 'dir|t4b|2000', task: 't4b', startedAt: Date.now() - 1000 });
  reset({ traces: [young] });
  assert.equal(settleTraces(Date.now()).length, 0, 'a run that just started keeps its grace');
});

test('the run key of a real run matches the trace key it builds', () => {
  // The same key for a run and its trace, with or without a trailing separator.
  const run = { dir: 'F:\\dev\\Synapse.Projects\\demo\\', task: 't4a', startedAt: 1000 };
  assert.equal(traceKeyOf(run), traceKeyOf({ ...run, dir: 'f:\\dev\\synapse.projects\\demo' }));
});
