// Renders arrive in batches.
//
// The engine runs one step's tool calls in parallel, so a model that asks for several
// versions of a picture sends those calls together. The MCP server gathers calls that
// arrive within a short quiet window and runs them as one batch: one permission card, one
// handoff of the chat model, and one warm image renderer. Calls that arrive while a batch
// is running wait for the next batch.
//
// `run(jobs, emit)` may answer a call before the batch ends with `emit(index, result)`.
// That caller gets its result as soon as its own render finishes; the shared handoff stays
// with the batch's final answer. A returned list still answers every call not already
// emitted (in batch order). If every call was emitted, `run` may return nothing. A batch
// that throws rejects the calls it still holds; early answers stand and the queue is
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
    const settled = new Set();
    const emit = (index, value) => {
      const entry = batch[index];
      if (!entry || settled.has(index)) return false;
      settled.add(index);
      entry.resolve(value);
      return true;
    };
    try {
      const results = await run(batch.map((entry) => entry.job), emit);
      if (results === undefined) {
        if (settled.size !== batch.length) {
          throw new Error(`the image batch answered ${settled.size} of ${batch.length} calls`);
        }
      } else {
        if (!Array.isArray(results) || results.length !== batch.length) {
          throw new Error(
            `the image batch returned ${Array.isArray(results) ? results.length : 0} results for ${batch.length} calls`,
          );
        }
        batch.forEach((entry, i) => {
          if (!settled.has(i)) {
            settled.add(i);
            entry.resolve(results[i]);
          }
        });
      }
    } catch (err) {
      batch.forEach((entry, i) => {
        if (!settled.has(i)) {
          settled.add(i);
          entry.reject(err);
        }
      });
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
