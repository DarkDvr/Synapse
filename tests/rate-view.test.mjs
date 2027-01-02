// The context figure can never be larger than the window it is a fraction of: some
// providers report \`cache.read\` as a running total, and a 27B once showed five million
// against a 262K window (12 Nov). The display clamps; this is the rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { withinWindow, cacheShare, lastPromptOf, noteArchitectCompaction, noteArchitectUsage, rateViewWiring, noteDelta, noteStepStart, writingWindowMs, noteWorkerUsage, resetRate, forgetUsageSamples, sessionRate, rateText, noteTranscriptRates, noteRunRate } from '../web/rate-view.js';
import { getRoleRate, roleRateKey } from '../web/role-rate-store.js';
import { state } from '../web/state.js';
import { resetCompactions, noteCompactionLifecycle } from '../web/compaction-lifecycle.js';
import { EV } from '../web/events.js';
import { promptParts } from '../src/runs.js';

const read = (rel) => fs.readFileSync(new URL(`../web/${rel}`, import.meta.url), 'utf8');

test('a context figure is never larger than its window', () => {
  assert.equal(withinWindow(222325, 262144), 222325);
  assert.equal(withinWindow(5_000_000, 262144), 262144, 'a cumulative provider figure is capped at the window');
  assert.equal(withinWindow(1200, 0), 1200, 'no window known: the number is left alone');
  assert.equal(withinWindow(0, 262144), 0);
  assert.equal(withinWindow(NaN, 262144), 0);
});

test('the cache share is read from the two halves the provider reports', () => {
  // The operator's example: 120k of a 262k window, 92% of it cached.
  const share = cacheShare(9600, 110400, 262144);
  assert.equal(share.total, 120000);
  assert.equal(share.pct, 92);
  assert.equal(share.ok, true);

  // The real figures from test_27b: 699 fresh, 208,809 cached.
  assert.equal(cacheShare(699, 208809, 262144).pct, 99.7);

  // A provider that reports no cache figures has no share to show.
  assert.equal(cacheShare(4200, 0, 262144).ok, false);

  // A cumulative cache counter is not a prompt: refuse rather than invent.
  assert.equal(cacheShare(15_000, 5_000_000, 262144).ok, false);

  // No window known: the share is still computable, it is the cap that is missing.
  assert.equal(cacheShare(100, 900, 0).pct, 90);
});

// After a compaction there is no honest number until the next step reports its size.
// The compaction's own usage is the prompt it summarised: measured 13 Nov, 167,193 for a
// context that came out at 10,121 — printing it would be the same lie in a new place.
test('a compaction newer than the last step says so, and prints no size', () => {
  state.sessionId = 'sess_x';
  resetCompactions();
  const step = { id: 'm1', type: 'assistant', created: 1000, raw: { tokens: { input: 160000, cache: { read: 7193 } } } };
  const pack = { id: 'c1', type: 'compaction', created: 2000, raw: { status: 'completed', tokens: { input: 167193, output: 2338 } } };
  const done = lastPromptOf([step, pack]);
  assert.equal(done.used, 0, 'no size is claimed');
  assert.equal(done.pending, 'compacted');

  // An admitted compaction has not changed anything yet; a card appears only when
  // its first summary delta proves the engine is working, and only then is the
  // previous prompt size no longer the truth.
  const admitted = { ...pack, raw: { ...pack.raw, status: 'running' } };
  const before = lastPromptOf([step, admitted]);
  assert.equal(before.used, 167193, 'an admitted compaction threw away the previous prompt size');
  assert.equal(before.pending, undefined, 'an admitted compaction claimed it was already compacting');
  noteCompactionLifecycle({ type: EV.compactionDelta, sessionId: 'sess_x', compactionId: 'c1' });
  const running = lastPromptOf([step, admitted]);
  assert.equal(running.pending, 'compacting');

  // A step after it is the real context again: 10,121 tokens.
  const after = { id: 'm2', type: 'assistant', created: 3000, raw: { tokens: { input: 9000, cache: { read: 1121 } } } };
  assert.equal(lastPromptOf([step, pack, after]).used, 10121);
});

test('the card carries the compacting state until the next step', () => {
  state.sessionId = 'sess_x';
  state.archCtx = { sessionId: 'sess_x', used: 167193, fresh: 167193, cached: 0, at: Date.now() };
  noteArchitectCompaction('sess_x', 'start');
  assert.equal(state.archCtx.pending, 'compacting');
  assert.equal(state.archCtx.used, 0);
  noteArchitectCompaction('sess_x', 'end');
  assert.equal(state.archCtx.pending, 'compacted');
  // Only a step's own message can put a size back: the usage event is a session total,
  // so it neither clears the state nor prints a number (6 Dec).
  noteArchitectUsage({ sessionId: 'sess_x', raw: { data: { tokens: { input: 12, output: 90 } } } });
  assert.equal(state.archCtx.pending, 'compacted');
  assert.equal(state.archCtx.used, 0);
  // another chat's compaction must not touch this card
  noteArchitectCompaction('sess_other', 'start');
  assert.equal(state.archCtx.pending, 'compacted');
});

// The worker's card is fed by promptParts on the server: the same rule, one mode over.
test('a worker\'s compaction hides its size too', () => {
  const step = { type: 'assistant', created: 1000, raw: { tokens: { input: 150000, cache: { read: 17193 } } } };
  const pack = { type: 'compaction', created: 2000, raw: { status: 'completed', tokens: { input: 167193 } } };
  assert.equal(promptParts([step, pack]).pending, 'compacted');
  assert.equal(promptParts([step, pack]).used, 0);
  assert.equal(promptParts([step, { ...pack, raw: { status: 'running' } }]).pending, 'compacting');
  const after = { type: 'assistant', created: 3000, raw: { tokens: { input: 9000, cache: { read: 1121 } } } };
  assert.equal(promptParts([step, pack, after]).used, 10121);
});

// The card flickered between 53K/524K and a number around 230K: the usage event is the
// engine's session counter (input, cache.read and output are running totals for the whole
// session), and the card painted that total as the step's prompt. The provider's own
// /api/metrics agrees with the transcript — 54,576 prompt tokens where the session total
// already read 230K — so the context comes from the step's message, and the event is only
// a speed (6 Dec, a 512K model with 460K of cache read in its session).
test('the usage event never sets the card’s context', () => {
  state.sessionId = 'sess_x';
  state.archCtx = { sessionId: 'sess_x', used: 53_000, fresh: 50, cached: 52_950, at: 1 };
  const before = state.archCtx;
  rateViewWiring({ modelByRef: () => ({ context: 524288 }), selectionFor: () => ({ ref: 'arch' }) });
  noteArchitectUsage({ sessionId: 'sess_x', raw: { data: { tokens: { input: 35_399, cache: { read: 460_064 } } } } });
  assert.equal(state.archCtx, before, 'a session total is not a prompt');
  // And the number the card uses is the step's own, which is the one the provider's
  // metrics agree with.
  const step = { type: 'assistant', created: 2, raw: { tokens: { input: 24, cache: { read: 72_345 } } } };
  assert.equal(lastPromptOf([step]).used, 72_369);
});

// The card's second row is 13px and the clock owns its right half. Measured on the
// narrowest card (288px): the rate line had 154px and wanted 207 with the cache share
// on it, so the ellipsis ate "(100% ca…" and the clock read "00:05:47 / 00:57:04" with
// two spaces the line could not afford (13 Nov). The share moved to the hover, the
// slash lost its air, and the line is 132px — a 4-digit rate and an "M" window still fit.
test('the card line fits the narrowest card, and the cache share is in the hover', () => {
  const code = read('rate-view.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  assert.doesNotMatch(code, /share\.pct\}% cache/, 'the share is no longer printed on the line');
  assert.match(code, /% from the provider's cache/, 'it is in the tooltip, with the figures');
  assert.ok(code.includes('${share.fresh} fresh, ${share.read} read'), 'the halves are named');
  const clocks = read('clocks.js');
  assert.ok(
    clocks.includes('${hhmmss(active ? running : last || 0)}/${hhmmss(total)}'),
    'the clock has no air around its slash',
  );
});

// The card's speed divides the step's tokens by the time the model was writing — and a
// tool call's arguments are writing too. They are counted in `tokens.output` but arrive
// as tool-input events, not deltas; without marking the window with them, a step that
// wrote a file divided the file's tokens by the seconds spent thinking around it. The
// operator's Designer card read 279 tok/s while the provider's own log said 60–174, and
// a step that was one big write read 1000+ (13 Nov).
const wire = () => rateViewWiring({
  currentRun: () => ({ dir: 'F:/p', workerId: 'w', role: 'designer' }),
  dirKey: (d) => String(d || '').toLowerCase(),
  fmtTokens: (n) => String(n),
});

test('the speed window ends with the tool call the step wrote', () => {
  const app = read('app.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  assert.match(
    app,
    /EV\.toolInputStarted \|\| ev\.type === EV\.toolInputEnded\) noteDelta\(ev\)/,
    'the tool-input events are part of the writing window',
  );
});

test('a buffered step uses its own clock; a tool step keeps its stream window', () => {
  // A server that releases a whole step at the end exposes 139 s of a 1,083 s
  // step; the card should read 29.5 tok/s, not 230.
  assert.equal(writingWindowMs(139_000, 1_083_000, false), 1_083_000);
  // A tool's execution time is inside the step but is not the model writing.
  assert.equal(writingWindowMs(139_000, 1_083_000, true), 139_000);
  // A window that is most of the step is already the measurement.
  assert.equal(writingWindowMs(600_000, 1_000_000, false), 600_000);
  assert.equal(writingWindowMs(0, 1_000_000, false), 0);
});

test('a step start is the clock the sample falls back to', () => {
  noteStepStart('buffered', Date.now() - 5_000);
  // No measured window: there is no sample either, but the start is remembered.
  assert.equal(writingWindowMs(0, 5_000, false), 0);
});

test('a buffered Architect step is measured against its own clock', async () => {
  wire();
  state.sessionId = 'arch_buffered';
  noteArchitectUsage({ sessionId: 'arch_buffered', raw: { data: { tokens: { input: 10, output: 100 } } } });
  noteStepStart('arch_buffered', Date.now() - 5_000);
  noteDelta({ sessionId: 'arch_buffered' });
  await new Promise((r) => setTimeout(r, 450));
  noteDelta({ sessionId: 'arch_buffered' });
  noteArchitectUsage({ sessionId: 'arch_buffered', raw: { data: { tokens: { input: 10, output: 200 } } } });
  const rec = sessionRate('arch_buffered');
  assert.ok(rec, 'the step became a sample');
  assert.equal(rec.tokens, 100);
  assert.ok(rec.ms >= 4_000, `the step clock is the denominator (${rec.ms}ms)`);
});

test('a reconnect re-baselines the speed instead of adding two steps', () => {
  wire();
  resetRate({ dir: 'F:/p' });
  noteWorkerUsage({ sessionId: 'w', raw: { data: { tokens: { output: 100 } } } });
  noteDelta({ sessionId: 'w' });
  forgetUsageSamples();
  noteWorkerUsage({ sessionId: 'w', raw: { data: { tokens: { output: 300 } } } });
  assert.equal(state.rates.get('f:/p'), undefined, 'no sample is invented across the gap');
});

test('a step with a window becomes one sample of written tokens over its own time', async () => {
  wire();
  resetRate({ dir: 'F:/p' });
  noteWorkerUsage({ sessionId: 'w', raw: { data: { tokens: { output: 100 } } } });
  noteDelta({ sessionId: 'w' });
  await new Promise((r) => setTimeout(r, 450));
  noteDelta({ sessionId: 'w' });
  noteWorkerUsage({ sessionId: 'w', raw: { data: { tokens: { output: 200 } } } });
  const rec = state.rates.get('f:/p');
  assert.ok(rec, 'the step is a sample');
  assert.equal(rec.tokens, 100, 'the step wrote a hundred tokens');
  assert.ok(rec.ms >= 400, `the window is the step's own (${rec.ms}ms)`);
});

// The operator's rule (16 Nov): when there is no fresh figure, keep the last one until a
// new step is measured — and measure the Architect too, whose card used to show a window
// and never a speed, and Single mode, which has no card at all.
test('the Architect is measured from its own usage event, like a worker', async () => {
  wire();
  state.sessionId = 'arch_1';
  state.archCtx = null;
  noteArchitectUsage({ sessionId: 'arch_1', raw: { data: { tokens: { input: 10, output: 80 } } } });
  noteDelta({ sessionId: 'arch_1' });
  await new Promise((r) => setTimeout(r, 450));
  noteDelta({ sessionId: 'arch_1' });
  noteArchitectUsage({ sessionId: 'arch_1', raw: { data: { tokens: { input: 10, output: 180 } } } });
  const rec = sessionRate('arch_1');
  assert.ok(rec, 'the step became a sample');
  assert.equal(rec.tokens, 100);
});

test('a rate the operator has seen stays, however old the sample is', () => {
  // 45 s of quiet used to erase the figure from the card. It is the same tally now,
  // ten minutes later, and it still reads.
  const old = { tokens: 900, ms: 3000, at: Date.now() - 10 * 60 * 1000 };
  assert.equal(rateText(old), '300 tok/s');
  // A tally saved by the new store carries an empty step window; it is still a tally.
  assert.equal(rateText({ ...old, tps: 0, samples: [] }), '300 tok/s');
  assert.equal(rateText({ tokens: 0, ms: 0, at: Date.now() }), '', 'nothing measured: nothing invented');
  assert.equal(rateText(null), '');
});

test('a provider’s own rate is shown even below the tally’s floor', () => {
  // A local model writing 22 tok/s is real; the tally's 40-token floor exists to
  // reject noise from a step window, not to hide a provider's own counter.
  assert.equal(rateText({ tps: 21.6, at: Date.now() }), '22 tok/s');
  // The provider's rate wins over a tally when both are present.
  assert.equal(rateText({ tps: 97.8, tokens: 900, ms: 3000 }), '98 tok/s');
});

test('a finished cloud step gives its own speed, once', () => {
  // The engine's per-step tokens and firstToken/streamed, from a real turn:
  // 1,000 tokens over 10 s = 100 tok/s. A cloud provider has no endpoint to ask.
  wire();
  state.sessionId = 'cloud_1';
  state.roleRates = new Map();
  const messages = [
    { id: 'u-cloud', type: 'user', created: 1 },
    {
      id: 'a-cloud-1',
      type: 'assistant',
      created: 2,
      raw: { tokens: { output: 500, reasoning: 500 }, time: { firstToken: 1000, streamed: 11000 } },
    },
  ];
  assert.equal(noteTranscriptRates(messages, { sessionId: 'cloud_1' }), 1, 'the step was not measured');
  assert.equal(rateText(getRoleRate('F:/p', 'architect', '')), '100 tok/s');
  // A reload re-reads the same transcript: the step must not be added twice.
  assert.equal(noteTranscriptRates(messages, { sessionId: 'cloud_1' }), 0);
  assert.equal(rateText(getRoleRate('F:/p', 'architect', '')), '100 tok/s');
});

test('a worker’s steps average in a recent window, not the newest alone', () => {
  state.roleRates = new Map();
  noteRunRate({ dir: 'F:/p', role: 'designer', model: 'm1', written: 2000, ms: 10000, stepId: 'w1', at: 5 });
  noteRunRate({ dir: 'F:/p', role: 'designer', model: 'm1', written: 1000, ms: 10000, stepId: 'w2', at: 6 });
  assert.equal(rateText(getRoleRate('F:/p', 'designer', 'm1')), '150 tok/s');
  assert.equal(
    noteRunRate({ dir: 'F:/p', role: 'designer', model: 'm1', written: 1000, ms: 10000, stepId: 'w2', at: 7 }),
    false,
    'the same finished step is not added twice',
  );
  assert.equal(rateText(getRoleRate('F:/p', 'designer', 'm1')), '150 tok/s');
  assert.equal(
    noteRunRate({ dir: 'F:/p', role: 'designer', model: 'm1', written: 400, ms: 900, stepId: 'w3', at: 8 }),
    false,
    'a sub-second step is skipped',
  );
  assert.equal(rateText(getRoleRate('F:/p', 'designer', 'm1')), '150 tok/s');
  // A single-step rate from an older runner still works until the server restarts.
  noteRunRate({ dir: 'F:/p', role: 'designer', model: 'm1', tps: 73.4, at: 9 });
  assert.equal(rateText(getRoleRate('F:/p', 'designer', 'm1')), '73 tok/s');
});

test('the recent step window survives a page reload with the same reading', () => {
  state.roleRates = new Map();
  noteRunRate({ dir: 'F:/q', role: 'coder-1', model: 'm2', written: 2000, ms: 10000, stepId: 'p1', at: 1 });
  noteRunRate({ dir: 'F:/q', role: 'coder-1', model: 'm2', written: 1000, ms: 10000, stepId: 'p2', at: 2 });
  const saved = getRoleRate('F:/q', 'coder-1', 'm2');
  // A fresh page loads the same record from storage.
  state.roleRates = new Map([[roleRateKey('F:/q', 'coder-1'), { ...saved }]]);
  assert.equal(rateText(getRoleRate('F:/q', 'coder-1', 'm2')), '150 tok/s');
  assert.equal(
    noteRunRate({ dir: 'F:/q', role: 'coder-1', model: 'm2', written: 1000, ms: 10000, stepId: 'p2', at: 3 }),
    false,
    'a replayed step does not change the window after reload',
  );
  assert.equal(rateText(getRoleRate('F:/q', 'coder-1', 'm2')), '150 tok/s');
});

test('a cloud usage event never overwrites the step average', () => {
  const previousConfig = state.config;
  state.config = {
    engine: { opencode: { providers: [
      { id: 'oc-go', type: 'openai', baseURL: 'https://opencode.ai/zen/go/v1' },
    ] } },
  };
  rateViewWiring({
    currentProject: () => ({ directory: 'F:/p' }),
    selectionFor: () => ({ ref: 'oc-go/deepseek-v4.1-flash' }),
  });
  state.roleRates = new Map();
  state.sessionId = 'cloud_2';
  state.archCtx = null;
  const messages = [
    { id: 'a-c1', type: 'assistant', created: 1, raw: { tokens: { output: 1000, reasoning: 1000 }, time: { firstToken: 1000, streamed: 11000 } } },
    { id: 'a-c2', type: 'assistant', created: 2, raw: { tokens: { output: 600, reasoning: 400 }, time: { firstToken: 1000, streamed: 11000 } } },
  ];
  noteTranscriptRates(messages, { sessionId: 'cloud_2' });
  assert.equal(rateText(getRoleRate('F:/p', 'architect', 'oc-go/deepseek-v4.1-flash')), '150 tok/s');
  // The engine's per-step usage event (a later bigger step) must not move it.
  noteDelta({ sessionId: 'cloud_2' });
  noteArchitectUsage({ sessionId: 'cloud_2', raw: { data: { tokens: { output: 1200, reasoning: 1500 } } } });
  assert.equal(sessionRate('cloud_2'), null, 'no stream sample for a cloud session');
  assert.equal(rateText(getRoleRate('F:/p', 'architect', 'oc-go/deepseek-v4.1-flash')), '150 tok/s');
  // A new finished step joins the recent window: (2000 + 1000 + 1000) / 25 s = 160.
  const more = [...messages, {
    id: 'a-c3',
    type: 'assistant',
    created: 3,
    raw: { tokens: { output: 500, reasoning: 500 }, time: { firstToken: 1000, streamed: 6000 } },
  }];
  noteTranscriptRates(more, { sessionId: 'cloud_2' });
  assert.equal(rateText(getRoleRate('F:/p', 'architect', 'oc-go/deepseek-v4.1-flash')), '160 tok/s');
  state.config = previousConfig;
});

test('a cloud worker usage event never overwrites its step average', async () => {
  const previousConfig = state.config;
  state.config = {
    engine: { opencode: { providers: [
      { id: 'oc-go', type: 'openai', baseURL: 'https://opencode.ai/zen/go/v1' },
    ] } },
  };
  rateViewWiring({
    currentRun: () => ({ dir: 'F:/p', workerId: 'w-cloud', role: 'designer', model: 'oc-go/deepseek-v4.1-flash' }),
    dirKey: (d) => String(d || '').toLowerCase(),
    currentProject: () => ({ directory: 'F:/p' }),
    selectionFor: () => ({ ref: 'oc-go/deepseek-v4.1-flash' }),
    fmtTokens: (n) => String(n),
  });
  state.roleRates = new Map();
  state.rates.clear();
  noteRunRate({ dir: 'F:/p', role: 'designer', model: 'oc-go/deepseek-v4.1-flash', written: 2000, ms: 10000, stepId: 'r1', at: 1 });
  noteDelta({ sessionId: 'w-cloud' });
  await new Promise((r) => setTimeout(r, 450));
  noteDelta({ sessionId: 'w-cloud' });
  noteWorkerUsage({ sessionId: 'w-cloud', raw: { data: { tokens: { output: 2500, reasoning: 1000 } } } });
  assert.equal(state.rates.get('f:/p'), undefined, 'no stream-measured sample');
  assert.equal(rateText(getRoleRate('F:/p', 'designer', 'oc-go/deepseek-v4.1-flash')), '200 tok/s');
  state.config = previousConfig;
});

test('a local server still feeds its speed from the usage event', async () => {
  const previousConfig = state.config;
  state.config = {
    engine: { opencode: { providers: [
      { id: 'glia', type: 'openai', baseURL: 'http://127.0.0.1:8080/v1' },
    ] } },
  };
  rateViewWiring({
    currentProject: () => ({ directory: 'F:/p' }),
    selectionFor: () => ({ ref: 'glia/qwen' }),
  });
  state.roleRates = new Map();
  state.sessionId = 'local_1';
  noteArchitectUsage({ sessionId: 'local_1', raw: { data: { tokens: { input: 10, output: 80 } } } });
  noteDelta({ sessionId: 'local_1' });
  await new Promise((r) => setTimeout(r, 1050));
  noteDelta({ sessionId: 'local_1' });
  noteArchitectUsage({ sessionId: 'local_1', raw: { data: { tokens: { input: 10, output: 180 } } } });
  const rec = getRoleRate('F:/p', 'architect', 'glia/qwen');
  assert.ok(rec, 'the usage event still gives a local reading');
  assert.equal(rec.tokens, 100, 'the session total still yields a step sample');
  assert.match(rateText(rec), /tok\/s$/, 'the local card still reads its rate');
  state.config = previousConfig;
});

test('a role card keeps its own rate, not the active worker\'s', async () => {
  wire();
  state.roleRates = new Map();
  state.rates.clear();
  noteWorkerUsage({ sessionId: 'w', raw: { data: { tokens: { output: 100 } } } });
  noteDelta({ sessionId: 'w' });
  await new Promise((r) => setTimeout(r, 450));
  noteDelta({ sessionId: 'w' });
  noteWorkerUsage({ sessionId: 'w', raw: { data: { tokens: { output: 200 } } } });
  assert.ok(getRoleRate('F:/p', 'designer', ''), 'the worker that wrote has a reading');
  assert.equal(getRoleRate('F:/p', 'coder-1', ''), null, 'an idle role must not borrow it');
  assert.equal(getRoleRate('F:/p', 'inventor', ''), null);
});

test('the Architect\'s reading is remembered on its own role', async () => {
  rateViewWiring({
    currentProject: () => ({ directory: 'F:/p' }),
    selectionFor: () => ({ ref: 'arch-model' }),
  });
  state.roleRates = new Map();
  state.sessionId = 'arch_2';
  noteArchitectUsage({ sessionId: 'arch_2', raw: { data: { tokens: { input: 10, output: 80 } } } });
  noteDelta({ sessionId: 'arch_2' });
  await new Promise((r) => setTimeout(r, 450));
  noteDelta({ sessionId: 'arch_2' });
  noteArchitectUsage({ sessionId: 'arch_2', raw: { data: { tokens: { input: 10, output: 180 } } } });
  const saved = getRoleRate('F:/p', 'architect', 'arch-model');
  assert.ok(saved, 'the Architect has a persistent reading');
  assert.equal(saved.tokens, 100);
  assert.equal(getRoleRate('F:/p', 'architect', 'other-model'), null, 'a model change drops it');
});
