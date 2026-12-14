// Renders arrive in batches.
//
// The engine runs one step's tool calls in parallel, so a model that asks for several
// versions of a picture sends those calls together. The MCP server gathers calls that
// arrive within a short quiet window and runs them as one batch: one permission card, one
// handoff of the chat model, one warm image renderer, and all the results returned
// together. Calls that arrive while a batch is running wait for the next batch.
//
// `run(jobs)` must return one result per job, in the same order. A job's promise resolves
// with its own result only after the whole batch has finished, so the engine receives the
// batch's answers at once. A batch that throws rejects the calls it holds; the queue is
// re-anchored, so the next batch still runs.
export function createBatchQueue({ windowMs = 250, maxWaitMs = 1000, run } = {}) {
  if (typeof run !== 'function') throw new TypeError('createBatchQueue needs a run function');
  const quietMs = Math.max(0, Number(windowMs) || 0);
  const capMs = Math.max(quietMs, Number(maxWaitMs) || quietMs);

  const waiting = [];
  let timer = null;
  let running = false;
  let firstAt = 0;

  function schedule() {
    if (running || timer || !waiting.length) return;
    if (!firstAt) firstAt = Date.now();
    const elapsed = Date.now() - firstAt;
    const delay = Math.min(quietMs, Math.max(0, capMs - elapsed));
    timer = setTimeout(flush, delay);
  }

  async function flush() {
    timer = null;
    if (running || !waiting.length) return;
    running = true;
    const batch = waiting.splice(0);
    firstAt = 0;
    try {
      const results = await run(batch.map((entry) => entry.job));
      if (!Array.isArray(results) || results.length !== batch.length) {
        throw new Error(
          `the image batch returned ${Array.isArray(results) ? results.length : 0} results for ${batch.length} calls`,
        );
      }
      batch.forEach((entry, i) => entry.resolve(results[i]));
    } catch (err) {
      for (const entry of batch) entry.reject(err);
    } finally {
      running = false;
      if (waiting.length) {
        firstAt = Date.now();
        schedule();
      }
    }
  }

  return function enqueue(job) {
    return new Promise((resolve, reject) => {
      if (!waiting.length && !running) firstAt = 0;
      waiting.push({ job, resolve, reject });
      if (!running) {
        if (timer) clearTimeout(timer);
        timer = null;
        if (!firstAt) firstAt = Date.now();
        schedule();
      }
    });
  };
}
