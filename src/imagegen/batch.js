// One batch of image calls: one permission, one local-model handoff, and a warm renderer
// between the jobs in the batch.
//
// The other modules each know one side of this: the queue gathers the calls, the host
// helpers take the card and put the model back, and the renderer builds one graph. This
// module orders those steps for a whole batch. The caller supplies the side effects so
// the order and the failures can be tested without a GPU.
//
// The first job keeps the image renderer warm for the jobs after it; the last job is
// allowed to run its cleanup nodes. If the last job cannot finish, the caller's
// freeRenderer is used as a safety net.
const seconds = (ms) => `${(Number(ms || 0) / 1000).toFixed(1)}s`;

/**
 * @param {Array<{cfg: object}>} jobs   ordered calls in one batch
 * @param {object} ops
 *   loadedModels(engine) -> Promise<string[]>
 *   ask({jobs, freeing}) -> Promise<allowed>
 *   releaseHost(engine) -> Promise<done>
 *   waitForComfy(url, seconds) -> Promise<ready>
 *   render(job, {warm}) -> Promise<out>
 *   restoreHost(engine, model) -> Promise<restore>
 *   freeRenderer(url) -> Promise<void>
 *   log(line) -> void
 * @returns {Promise<{
 *   denied: object|null, permissionError: Error|null,
 *   failure: {stage: string, why?: string, waitedMs?: number}|null,
 *   outcomes: Array<{out: object, warm: boolean}|null>,
 *   released: object|null, restore: object|null
 * }>}
 */
export async function runImageBatch(jobs, ops = {}) {
  if (!Array.isArray(jobs) || !jobs.length) {
    return { denied: null, permissionError: null, failure: null, outcomes: [], released: null, restore: null };
  }
  const cfg = jobs[0].cfg || {};
  let loaded = [];
  try {
    loaded = await ops.loadedModels(cfg.engine);
  } catch {
    // An unreadable host is no host to unload; the normal permission path still runs.
  }
  const freeing = Array.isArray(loaded) && loaded.length > 0;

  let allowed;
  try {
    allowed = await ops.ask({ jobs, freeing });
  } catch (err) {
    return {
      denied: null,
      permissionError: err,
      failure: null,
      outcomes: [],
      released: null,
      restore: null,
    };
  }
  if (!allowed || allowed.allowed !== true) {
    return {
      denied: allowed || {},
      permissionError: null,
      failure: null,
      outcomes: [],
      released: null,
      restore: null,
    };
  }

  const outcomes = jobs.map(() => null);
  let failure = null;
  let released = null;
  let restore = null;
  let lastOut = null;
  let attempted = false;
  let shouldFree = false;

  try {
    let done;
    try {
      done = await ops.releaseHost(cfg.engine);
    } catch (err) {
      done = { ok: false, why: err.message || String(err) };
    }
    if (!done?.ok) {
      failure = { stage: 'unload', why: done?.why || 'The local model could not be unloaded.' };
    } else {
      released = done;
      if (done.released) {
        ops.log?.(`imagegen: unloaded ${done.models.join(', ')} from the local model host in ${seconds(done.unloadMs)}\n`);
      }
      if (allowed.started) {
        let ready;
        try {
          ready = await ops.waitForComfy(cfg.url, cfg.readySec);
        } catch (err) {
          ready = { ok: false, waitedMs: 0, why: err.message || String(err) };
        }
        if (!ready?.ok) failure = { stage: 'start', waitedMs: ready?.waitedMs || 0, why: ready?.why };
      }
      if (!failure) {
        for (let i = 0; i < jobs.length; i += 1) {
          const warm = cfg.keepWarm === true || i !== jobs.length - 1;
          let out;
          attempted = true;
          try {
            out = await ops.render(jobs[i], { warm });
          } catch (err) {
            out = { ok: false, why: err.message || String(err) };
          }
          if (!out || typeof out !== 'object') out = { ok: false, why: 'The render returned no answer.' };
          outcomes[i] = { out, warm };
          lastOut = out;
        }
        if (cfg.keepWarm !== true && attempted && !lastOut?.ok) shouldFree = true;
      }
    }
  } finally {
    if (shouldFree) {
      try {
        await ops.freeRenderer?.(cfg.url);
      } catch (err) {
        ops.log?.(`imagegen: could not free the renderer: ${err.message || String(err)}\n`);
      }
    }
    if (released?.released) {
      try {
        restore = await ops.restoreHost(cfg.engine, released.models[0]);
      } catch (err) {
        restore = { ok: false, why: err.message || String(err), loadMs: 0 };
      }
      ops.log?.(
        restore?.ok
          ? `imagegen: loaded back ${released.models[0]} in ${seconds(restore.loadMs)}\n`
          : `imagegen: could not load back ${released.models[0]}: ${restore?.why || 'unknown reason'}\n`,
      );
    }
  }

  return { denied: null, permissionError: null, failure, outcomes, released, restore };
}
