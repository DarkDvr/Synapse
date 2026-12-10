// What the one waiting line says, asked of the pure resolver.
//
// The page may have engine events, a local server's live counter, both, or
// neither. These cases pin the judgement: a fact that is more specific wins, a
// missing fact falls back, and no state invents a connection or a token count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WAIT, waitBegin, waitStep, waitReasoning, waitWriting, waitRetry, waitMetrics, waitHolding, waitEnd, waitingText } from '../web/waiting.js';

const at = 1_700_000_000_000;
const now = at;

test('a cloud turn starts at the honest generic state', () => {
  const wait = waitBegin({ sessionId: 's1', at, local: false });
  assert.equal(wait.phase, WAIT.waiting);
  assert.equal(waitingText(wait, now), 'Waiting for the model…');
});

test('a local turn starts connecting', () => {
  const wait = waitBegin({ sessionId: 's1', at, local: true });
  assert.equal(wait.phase, WAIT.connecting);
  assert.equal(waitingText(wait, now), 'Connecting…');
});

test('a live prefill count wins over the generic wait', () => {
  const started = waitBegin({ sessionId: 's1', at, local: true });
  const wait = waitMetrics(started, {
    ok: true,
    reachable: true,
    state: 'prefill',
    read: 8192,
    total: 108553,
    generated: 0,
    elapsed: 10,
  }, now);
  assert.equal(wait.phase, WAIT.prefill);
  assert.equal(waitingText(wait, now), 'Reading the prompt 8% (8,192 / 108,553 tokens)…');
});

test('a reachable server with no prompt count is simply connected', () => {
  const started = waitBegin({ sessionId: 's1', at, local: true });
  const wait = waitMetrics(started, { ok: true, reachable: true, state: 'connected' }, now);
  assert.equal(wait.phase, WAIT.connected);
  assert.equal(waitingText(wait, now), 'Connected — waiting for the prompt…');
});

test('the server’s own load and queue words are kept', () => {
  const started = waitBegin({ sessionId: 's1', at, local: true });
  const loading = waitMetrics(started, { ok: true, reachable: true, state: 'loading' }, now);
  assert.equal(waitingText(loading, now), 'Model loading…');
  const queued = waitMetrics(started, { ok: true, reachable: true, state: 'queued' }, now);
  assert.equal(waitingText(queued, now), 'Queued…');
});

test('a server that says it cannot load is an error, not progress', () => {
  const started = waitBegin({ sessionId: 's1', at, local: true });
  const wait = waitMetrics(started, {
    ok: true,
    reachable: true,
    state: 'error',
    detail: 'cannot be loaded',
  }, now);
  assert.equal(wait.phase, WAIT.error);
  assert.equal(waitingText(wait, now), 'Server error — cannot be loaded');
});

test('a word the server chose is repeated, never turned into "connected"', () => {
  const started = waitBegin({ sessionId: 's1', at, local: true });
  const wait = waitMetrics(started, {
    ok: true,
    reachable: true,
    state: 'reported',
    detail: 'warming the experts',
  }, now);
  assert.equal(wait.phase, WAIT.reported);
  assert.equal(waitingText(wait, now), 'The server says “warming the experts”');
});

test('the line names the model when the page knows it', () => {
  const cloud = waitBegin({ sessionId: 's1', at, local: false, model: 'Qwen4-35B' });
  assert.equal(waitingText(cloud, now), 'Waiting for Qwen4-35B…');

  const local = waitBegin({ sessionId: 's1', at, local: true, model: 'Qwen4-35B' });
  assert.equal(waitingText(local, now), 'Connecting to Qwen4-35B…');
  const loading = waitMetrics(local, { ok: true, reachable: true, state: 'loading' }, now);
  assert.equal(waitingText(loading, now), 'Waiting for Qwen4-35B to load…');
});

test('an unknown model name falls back to the generic words, never a blank', () => {
  for (const model of ['', '   ', undefined, null]) {
    const cloud = waitingText(waitBegin({ sessionId: 's1', at, local: false, model }), now);
    assert.equal(cloud, 'Waiting for the model…', `model=${JSON.stringify(model)}`);
    assert.doesNotMatch(cloud, /undefined|null/, 'a missing name leaked into the line');
    const local = waitingText(waitBegin({ sessionId: 's1', at, local: true, model }), now);
    assert.equal(local, 'Connecting…', `model=${JSON.stringify(model)}`);
    assert.doesNotMatch(local, /undefined|null/);
  }
});

test('a server with no model loaded names the model it is waiting for', () => {
  const started = waitBegin({ sessionId: 's1', at, local: true, model: 'Qwen4' });
  // Glia's vocabulary (7 Dec): `idle` is it answering with no engine at all, and the
  // old word for that was `stopped`. `unloaded` is an engine up with no model. All
  // three mean the same thing to the line: nothing is loaded, it loads on this request.
  for (const detail of ['idle — Qwen4', 'unloaded — Qwen4', 'stopped — Qwen4']) {
    const wait = waitMetrics(started, { ok: true, reachable: true, state: 'reported', detail }, now);
    assert.equal(
      waitingText(wait, now),
      'No model loaded (Qwen4) — waiting for it to start…',
      `detail ${JSON.stringify(detail)}`,
    );
  }
});

test('a generating metric ends the wait even before the next engine step', () => {
  const started = waitBegin({ sessionId: 's1', at, local: true });
  const wait = waitMetrics(started, {
    ok: true,
    reachable: true,
    state: 'generating',
    generated: 12,
  }, now);
  assert.equal(wait.phase, WAIT.thinking);
  assert.equal(waitingText(wait, now), 'Thinking…');
});

test('a missing metrics endpoint falls back to waiting, not to a false connection', () => {
  const started = waitBegin({ sessionId: 's1', at, local: true });
  const wait = waitMetrics(started, { ok: false, reachable: false }, now);
  assert.equal(wait.phase, WAIT.waiting);
  assert.equal(waitingText(wait, now), 'Waiting for the model…');
});

test('a step means the prompt is being read, not that the model is thinking', () => {
  // 8 Dec, the operator: "It's not true. Model is not thinking, it's reading prompt."
  // A step beginning means the request reached the model; on a local server the next
  // minute is prefill. The server's own counter then says how far it has got.
  const started = waitBegin({ sessionId: 's1', at, local: true });
  const step = waitStep(started, now);
  assert.equal(step.phase, WAIT.prefill);
  assert.equal(waitingText(step, now), 'Reading the prompt…');

  const counted = waitMetrics(step, { ok: true, reachable: true, state: 'prefill', read: 8192, total: 45370 }, now + 9000);
  assert.equal(counted.phase, WAIT.prefill);
  assert.equal(waitingText(counted, now + 9000), 'Reading the prompt 18% (8,192 / 45,370 tokens, 910 tok/s)… 9s');
  // The clock keeps the phase's own start: a poll every second is not a new beginning.
  const later = waitMetrics(counted, { ok: true, reachable: true, state: 'prefill', read: 12000, total: 45370 }, now + 12_000);
  assert.equal(waitingText(later, now + 12_000), 'Reading the prompt 26% (12,000 / 45,370 tokens, 1,000 tok/s)… 12s');

  // The first reasoning token, and only that, is thinking.
  const thinking = waitReasoning(later, now + 20_000);
  assert.equal(thinking.phase, WAIT.thinking);
  assert.equal(waitingText(thinking, now + 21_000), 'Thinking… 1s');
  // A metric a second behind cannot take it back.
  const stale = waitMetrics(thinking, { ok: true, reachable: true, state: 'prefill', read: 1, total: 2 }, now + 22_000);
  assert.equal(stale.phase, WAIT.thinking);
});

test('the first answer token is writing, and it stays writing', () => {
  const started = waitBegin({ sessionId: 's1', at, local: true });
  const thinking = waitReasoning(waitStep(started, now), now + 2000);
  const writing = waitWriting(thinking, now + 5000);
  assert.equal(writing.phase, WAIT.writing);
  assert.equal(waitingText(writing, now + 6000), 'Writing the answer… 1s');
  assert.equal(waitWriting(writing, now + 7000), writing, 'later tokens cost nothing');
  const stale = waitMetrics(writing, { ok: true, reachable: true, state: 'generating' }, now + 8000);
  assert.equal(stale.phase, WAIT.writing);
  // A model that never reasons goes straight from the prompt to the answer.
  assert.equal(waitWriting(waitStep(started, now), now + 1000).phase, WAIT.writing);
});

test('a retry names the reason and counts down when the engine gave a time', () => {
  const started = waitBegin({ sessionId: 's1', at, local: false });
  const wait = waitRetry(started, { at, retryAt: at + 20_000, detail: '429 Too Many Requests' });
  assert.equal(wait.phase, WAIT.retry);
  assert.equal(waitingText(wait, now + 1000), 'Retrying in 19s — 429 Too Many Requests');
});

test('a retry without a known time still says what happened', () => {
  const started = waitBegin({ sessionId: 's1', at, local: false });
  const wait = waitRetry(started, { at, detail: 'connection reset' });
  assert.equal(waitingText(wait, now + 5000), 'Retrying… — connection reset');
});

test('elapsed seconds appear once there is something to see', () => {
  const started = waitBegin({ sessionId: 's1', at, local: false });
  assert.equal(waitingText(started, at + 4000), 'Waiting for the model… 4s');
});

test('ending clears the line', () => {
  assert.equal(waitEnd(), null);
  assert.equal(waitingText(null, now), '');
});

test('the line never grows into a paragraph', () => {
  const started = waitBegin({ sessionId: 's1', at, local: false });
  const wait = waitRetry(started, {
    at,
    detail: 'x'.repeat(400),
  });
  assert.ok(waitingText(wait, now).length < 120, waitingText(wait, now));
});

// 9 Dec: a llama.cpp engine reports the tokens in the slot and *no* total while it
// reads — its prompt grows in batches, so a denominator from n_prompt_tokens would be
// wrong twice (Glia's llamacpp.md). The line says what it knows and never invents the
// other half; the reused prefix is named beside the read count.
test('a read count with no total says the tokens and how fast, not a fraction of nothing', () => {
  const wait = waitMetrics(
    waitStep(waitBegin({ sessionId: 's1', at, local: true, model: 'Qwen4' }), at),
    { ok: true, state: 'prefill', read: 4096, cached: 0, total: 0, elapsed: 12 },
    at,
  );
  assert.equal(wait.phase, WAIT.prefill);
  assert.equal(waitingText(wait, at + 20_000), 'Reading the prompt 4,096 tokens, 205 tok/s… 20s');
});

test('a reused prefix is named, and is not a second read', () => {
  const wait = waitMetrics(
    waitStep(waitBegin({ sessionId: 's1', at, local: true }), at),
    { ok: true, state: 'prefill', read: 11010, cached: 11006, total: 0, elapsed: 2 },
    at,
  );
  assert.equal(waitingText(wait, at + 12_000), 'Reading the prompt 11,010 tokens, 11,006 cached, 918 tok/s… 12s');
});

// Glia 2.9.1 computes `prefill_pct` itself: the read over the total where the engine
// knows both, and for llama.cpp — which has no total while it reads — the engine's own
// console fraction. A percentage with no denominator is still a percentage.
test('the server’s own percentage is shown even with no total', () => {
  const wait = waitMetrics(
    waitStep(waitBegin({ sessionId: 's1', at, local: true }), at),
    { ok: true, state: 'prefill', read: 12288, cached: 0, total: 0, prefillPct: 85, elapsed: 0 },
    at,
  );
  assert.equal(waitingText(wait, at + 4000), 'Reading the prompt 85% (12,288 tokens, 3,072 tok/s)… 4s');
});

test('a null or zero percentage is not drawn', () => {
  const wait = waitMetrics(
    waitStep(waitBegin({ sessionId: 's1', at, local: true }), at),
    { ok: true, state: 'prefill', read: 4096, cached: 0, total: 0, prefillPct: null, elapsed: 0 },
    at,
  );
  assert.equal(waitingText(wait, at + 8000), 'Reading the prompt 4,096 tokens, 512 tok/s… 8s');
});

// 10 Dec: the operator asked for "percent (read/total tokens, tok/s)… seconds". The
// percent needs a denominator, and a manager that sends one gets the whole line.
test('a server that does report a total gets the percent, the fraction and the rate', () => {
  const wait = waitMetrics(
    waitStep(waitBegin({ sessionId: 's1', at, local: true }), at),
    { ok: true, state: 'prefill', read: 8400, total: 19500, elapsed: 30 },
    at,
  );
  assert.equal(waitingText(wait, at + 20_000), 'Reading the prompt 43% (8,400 / 19,500 tokens, 420 tok/s)… 20s');
});

test('the percent never passes a hundred when the read reaches the total', () => {
  const wait = waitMetrics(
    waitStep(waitBegin({ sessionId: 's1', at, local: true }), at),
    { ok: true, state: 'prefill', read: 8924, total: 8927, elapsed: 15 },
    at,
  );
  assert.match(waitingText(wait, at + 15_000), /Reading the prompt 100% \(8,924 \/ 8,927 tokens/);
});

// The manager's own age is its slot's, not this request's: it climbs while nothing is
// running (10 Dec), so a line that trusted it counted the engine's idle time.
test('the seconds are the turn’s clock, never the server’s slot age', () => {
  const wait = waitMetrics(
    waitStep(waitBegin({ sessionId: 's1', at, local: true }), at),
    { ok: true, state: 'prefill', read: 2048, total: 0, elapsed: 999 },
    at,
  );
  assert.equal(waitingText(wait, at + 4000), 'Reading the prompt 2,048 tokens, 512 tok/s… 4s');
});

test('a rate is not claimed from a clock that has barely ticked', () => {
  const wait = waitMetrics(
    waitStep(waitBegin({ sessionId: 's1', at, local: true }), at),
    { ok: true, state: 'prefill', read: 2048, total: 0, elapsed: 0 },
    at,
  );
  assert.equal(waitingText(wait, at + 1000), 'Reading the prompt 2,048 tokens… 1s');
});
// A compaction the harness starts itself at the end of a turn (src/idle-compact.js)
// holds the operator's next message until the new context exists. The model has not
// been asked anything yet, so the line must not read as a prefill.
test('a message held for a compaction says what it is waiting for', () => {
  const started = waitBegin({ sessionId: 's1', at, local: true, model: 'Qwen4' });
  const held = waitHolding(started, at);
  assert.equal(held.phase, WAIT.holding);
  assert.equal(waitingText(held, at), 'Compacting the context before your message…');
  assert.equal(waitingText(held, at + 12_000), 'Compacting the context before your message… 12s');
  assert.ok(waitingText(held, at + 119_000).length < 120);
});

test('the hold carries no counts, because nothing has been read', () => {
  const held = waitHolding(waitBegin({ sessionId: 's1', at, local: true }), at);
  assert.equal(held.read, 0);
  assert.equal(held.total, 0);
  assert.equal(held.prefillPct, 0);
});

test('the engine starting the turn replaces the hold with the real prefill', () => {
  const held = waitHolding(waitBegin({ sessionId: 's1', at, local: true }), at);
  const reading = waitStep(held, at + 3000);
  assert.equal(reading.phase, WAIT.prefill);
  assert.match(waitingText(reading, at + 4000), /^Reading the prompt/);
});
