// One render at a time.
//
// Measured 8 Dec: a model asked for three versions of a picture, the engine ran the three
// tool calls in parallel, and three permission cards appeared on one screen for one GPU.
// The queue is what makes a batch of calls cost three turns of the renderer instead of
// three renders at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createQueue } from '../src/imagegen/queue.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('jobs run one at a time, in the order they were asked for', async () => {
  const enqueue = createQueue();
  const ran = [];
  const job = (n, ms) =>
    enqueue(async () => {
      ran.push(`start ${n}`);
      await sleep(ms);
      ran.push(`end ${n}`);
      return n;
    });

  const all = [job(1, 30), job(2, 5), job(3, 1)];
  assert.deepEqual(await Promise.all(all), [1, 2, 3], 'each caller gets its own result');
  assert.deepEqual(ran, ['start 1', 'end 1', 'start 2', 'end 2', 'start 3', 'end 3']);
});

test('a job that fails does not stop the ones behind it', async () => {
  const enqueue = createQueue();
  const first = enqueue(async () => {
    throw new Error('the renderer said no');
  });
  const second = enqueue(async () => 'still here');
  await assert.rejects(first, /the renderer said no/);
  assert.equal(await second, 'still here', 'the queue is re-anchored, not poisoned');
});

test('a rejection is the caller\'s, not the queue\'s', async () => {
  // The queue decides *when*, never *what*: a refused card must reach its own tool call,
  // and the next call must not inherit the reason.
  const enqueue = createQueue();
  const refused = enqueue(async () => {
    throw new Error('refused');
  });
  const after = enqueue(async () => 'allowed');
  await assert.rejects(refused, /refused/);
  assert.equal(await after, 'allowed');
});
