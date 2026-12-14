// Renders arrive in batches.
//
// Measured 8 Dec and again 15 Dec: a model asked for three versions in one step, the engine
// ran the three tool calls in parallel, and one permission covers the batch. The queue
// gathers calls that arrive together and runs them as one batch (one handoff, one card).
// Each call can answer as its own render finishes; the engine still receives the whole
// step's results together. Calls that arrive while a batch is running wait their turn in
// the next batch.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createBatchQueue } from '../src/imagegen/queue.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('calls that arrive together run as one batch and resolve with their own results', async () => {
  const batches = [];
  const spend = [];
  const enqueue = createBatchQueue({
    windowMs: 20,
    maxWaitMs: 60,
    run: async (jobs) => {
      batches.push(jobs.map((job) => job.n));
      spend.push('start');
      await sleep(10);
      spend.push('end');
      return jobs.map((job) => `result ${job.n}`);
    },
  });

  const pending = [1, 2, 3].map((n) => enqueue({ n }));
  assert.equal(batches.length, 0, 'nothing ran while the quiet window was open');
  assert.deepEqual(await Promise.all(pending), ['result 1', 'result 2', 'result 3']);
  assert.deepEqual(batches, [[1, 2, 3]], 'the three calls were one batch');
  assert.deepEqual(spend, ['start', 'end'], 'a run that returns its results at the end answers then');
});

test('a finished call can resolve while the rest of the batch is still rendering', async () => {
  let releaseOthers = null;
  const gate = new Promise((resolve) => {
    releaseOthers = resolve;
  });
  const enqueue = createBatchQueue({
    windowMs: 20,
    maxWaitMs: 60,
    run: async (jobs, emit) => {
      emit(0, `result ${jobs[0].n}`);
      await gate;
      return jobs.map((job) => `result ${job.n}`);
    },
  });

  const first = enqueue({ n: 1 });
  const second = enqueue({ n: 2 });
  assert.equal(await first, 'result 1', 'the first answer arrives before the batch finishes');
  let secondDone = false;
  second.then(() => {
    secondDone = true;
  });
  await Promise.resolve();
  assert.equal(secondDone, false, 'the rest wait for the batch');
  releaseOthers();
  assert.equal(await second, 'result 2');
});

test('a batch that emitted every answer need not return a list', async () => {
  const enqueue = createBatchQueue({
    windowMs: 20,
    maxWaitMs: 60,
    run: async (jobs, emit) => {
      jobs.forEach((job, i) => emit(i, `result ${job.n}`));
    },
  });

  assert.deepEqual(
    await Promise.all([enqueue({ n: 1 }), enqueue({ n: 2 })]),
    ['result 1', 'result 2'],
  );
});

test('a call that arrives while a batch is running waits for the next batch', async () => {
  const batches = [];
  let releaseFirst = null;
  let startedFirst = null;
  const gate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const firstStarted = new Promise((resolve) => {
    startedFirst = resolve;
  });
  const enqueue = createBatchQueue({
    windowMs: 20,
    maxWaitMs: 60,
    run: async (jobs) => {
      batches.push(jobs.map((job) => job.n));
      if (batches.length === 1) {
        startedFirst();
        await gate;
      }
      return jobs.map((job) => job.n);
    },
  });

  const first = [enqueue({ n: 1 }), enqueue({ n: 2 })];
  await firstStarted;
  const third = enqueue({ n: 3 });
  releaseFirst();
  assert.deepEqual(await Promise.all(first), [1, 2]);
  assert.equal(await third, 3);
  assert.deepEqual(batches, [[1, 2], [3]]);
});

test('a batch that throws rejects its calls, and the next batch still runs', async () => {
  const batches = [];
  const enqueue = createBatchQueue({
    windowMs: 20,
    maxWaitMs: 60,
    run: async (jobs) => {
      batches.push(jobs.map((job) => job.n));
      if (batches.length === 1) throw new Error('the renderer said no');
      return jobs.map((job) => job.n);
    },
  });

  const settled = await Promise.allSettled([enqueue({ n: 1 }), enqueue({ n: 2 })]);
  assert.deepEqual(settled.map((item) => item.status), ['rejected', 'rejected']);
  for (const item of settled) assert.match(item.reason.message, /the renderer said no/);
  assert.equal(await enqueue({ n: 3 }), 3, 'the queue is re-anchored, not poisoned');
});

test('a result list that does not match the batch is an error for the whole batch', async () => {
  const enqueue = createBatchQueue({
    windowMs: 20,
    maxWaitMs: 60,
    run: async () => ['only one'],
  });
  const settled = await Promise.allSettled([enqueue({ n: 1 }), enqueue({ n: 2 })]);
  assert.deepEqual(settled.map((item) => item.status), ['rejected', 'rejected']);
  assert.match(settled[0].reason.message, /returned 1 results for 2 calls/);
});
