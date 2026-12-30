// One batch of image calls: one permission, one local-model handoff, and a warm renderer
// between the jobs in the batch.
//
// The other modules each know one side of this: the queue gathers the calls, the host
// helpers take the card and put the model back, and the renderer builds one graph. This
// module orders those steps for a whole batch. The caller supplies the side effects so
// the order and the failures can be tested without a GPU.
//
// The first job keeps the image renderer warm for the jobs after it; the last job is
// allowed to run its cleanup nodes. Once every job has finished, the caller asks ComfyUI
// to unload its image models unless the operator chose keep-warm. Nothing here reclaims
// memory for a local turn: it is the imagegen tool's own end-of-batch cleanup.
// Every finished job but the last is reported at once through ops.emit, so its card
// carries its own status while the batch continues; the last answer waits for the shared handoff.
const seconds = (ms) => `${(Number(ms || 0) / 1000).toFixed(1)}s`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A local host's stop returning is not proof the GPU has finished reclaiming the
// model's memory. Give the driver a fixed settle window before ComfyUI starts
// allocating for the first workflow; the incident and measurements live in
// docs/notes/imagegen.md.
const UNLOAD_SETTLE_MS = 5000;

/**
 * @param {Array<{cfg: object}>} jobs   ordered calls in one batch
 * @param {object} ops
 *   loadedModels(engine) -> Promise<string[]>
 *   ask({jobs, freeing}) -> Promise<allowed>
 *   acquireResources(cfg, jobs) -> Promise<{ok, token?, why?}> optional; taken after
 *     permission and before any host model is unloaded or the renderer is touched
 *   startRenderer(cfg, {claim}) -> Promise<{ok, why?}> optional; when permission planned
 *     to start the renderer, called only after the resource grant and host unload
 *   releaseResources(claim) -> Promise optional; always called after the batch handoff
 *   releaseHost(engine) -> Promise<done>
 *   settleAfterUnload(ms, {claim}) -> Promise optional; called only after a local
 *     model was actually unloaded, before the renderer is started or a workflow is
 *     submitted; defaults to waiting the full time
 *   waitForComfy(url, seconds, {claim}) -> Promise<ready>
 *   render(job, {warm, claim}) -> Promise<out>
 *   recoverRenderer(cfg, {claim}) -> Promise<{ok, why?}> optional; called after a stuck render
 *   restoreHost(engine, model) -> Promise<restore>
 *   freeRenderer(url) -> Promise<void>; called once after the last job, unless keepWarm
 *   emit(index, {out, warm}) -> void   optional; called as each non-final render finishes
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
  let cfg = jobs[0].cfg || {};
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
  let attempted = false;
  let shouldFree = false;
  let rendererDown = '';
  let resources = null;

  if (ops.acquireResources) {
    try {
      resources = await ops.acquireResources(cfg, jobs);
    } catch (err) {
      resources = { ok: false, why: err.message || String(err) };
    }
    if (!resources?.ok) {
      const why = resources?.why || 'The image batch could not reserve RAM and VRAM.';
      ops.log?.(`imagegen: resources not granted — ${why}\n`);
      return {
        denied: null,
        permissionError: null,
        failure: { stage: 'resources', why },
        outcomes: [],
        released: null,
        restore: null,
      };
    }
    if (resources.nested) {
      // This render was called by the very local turn that owns RAM/VRAM and is
      // paused waiting for the tool. Hand the memory back ready for that turn:
      // keepWarm would leave both models competing when the parent resumes.
      cfg = { ...cfg, keepWarm: false };
      jobs = jobs.map((job) => ({ ...job, cfg: { ...job.cfg, keepWarm: false } }));
    }
  }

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
        await (ops.settleAfterUnload || sleep)(UNLOAD_SETTLE_MS, { claim: resources });
        released = { ...done, settleMs: UNLOAD_SETTLE_MS };
      }
      // `allowed.started` means permission-time inspection found it down. The
      // real tool also supplies startRenderer even when it was up then, because
      // the operator or a crash may have stopped the renderer while this batch
      // waited for its resources. Start is idempotent: up answers up.
      const ensureRenderer = Boolean(allowed.started || ops.startRenderer);
      if (ensureRenderer && !failure) {
        let launched = { ok: true };
        if (ops.startRenderer) {
          try {
            launched = await ops.startRenderer(cfg, { claim: resources });
          } catch (err) {
            launched = { ok: false, why: err.message || String(err) };
          }
        }
        if (!launched?.ok) {
          failure = launched?.cancelled
            ? { stage: 'stopped', why: launched.why || 'The image batch was stopped.' }
            : { stage: 'start', waitedMs: 0, why: launched?.why || 'ComfyUI could not be started.' };
        }
      }
      if (ensureRenderer && !failure) {
        let ready;
        try {
          ready = await ops.waitForComfy(cfg.url, cfg.readySec, { claim: resources });
        } catch (err) {
          ready = { ok: false, waitedMs: 0, why: err.message || String(err) };
        }
        if (!ready?.ok) {
          failure = ready?.cancelled
            ? { stage: 'stopped', why: ready.why || 'The image batch was stopped.' }
            : { stage: 'start', waitedMs: ready?.waitedMs || 0, why: ready?.why };
        }
      }
      if (!failure) {
        for (let i = 0; i < jobs.length; i += 1) {
          const warm = cfg.keepWarm === true || i !== jobs.length - 1;
          let out;
          if (resources?.revoked && !rendererDown) {
            rendererDown = 'The image batch was stopped and its RAM and VRAM reservation was released.';
          }
          if (rendererDown) {
            out = { ok: false, rendererDown: true, why: rendererDown };
          } else {
            attempted = true;
            try {
              out = await ops.render(jobs[i], { warm, claim: resources });
            } catch (err) {
              out = { ok: false, why: err.message || String(err) };
            }
          }
          if (!out || typeof out !== 'object') out = { ok: false, why: 'The render returned no answer.' };
          if (!out.ok && resources?.revoked) {
            out.rendererDown = true;
            if (!out.why) out.why = 'The image batch was stopped and its RAM and VRAM reservation was released.';
          }
          // A render that timed out or a renderer that went silent mid-render gets a
          // clean process before anything else touches the card — unless the operator
          // stopped the renderer (the revoked lease says so, so Stop never restarts).
          if (!out.ok && out.needsRestart && !resources?.revoked) {
            let recovered;
            try {
              recovered = ops.recoverRenderer
                ? await ops.recoverRenderer(cfg, { claim: resources })
                : { ok: false, why: 'this caller cannot restart the renderer' };
            } catch (err) {
              recovered = { ok: false, why: err.message || String(err) };
            }
            if (recovered?.ok) {
              out.why = `${out.why} The renderer was terminated and a fresh one started.`;
              if (out.rendererDown) out.rendererDown = false;
              ops.log?.(
                `imagegen: ${out.stuck ? 'declared a render stuck' : 'the renderer stopped answering'} ` +
                  `and restarted it after ${seconds(recovered.waitedMs || 0)}\n`,
              );
            } else {
              const why = recovered?.why || 'no reason given';
              out.why = `${out.why} The renderer could not be restarted: ${why}`;
              out.rendererDown = true;
              rendererDown = `The previous render got stuck and the renderer could not be restarted: ${why}`;
            }
          }
          if (!out.ok && out.rendererDown) rendererDown = out.why || 'The renderer stopped during the batch.';
          outcomes[i] = { out, warm };
          if (i < jobs.length - 1) {
            try {
              ops.emit?.(i, outcomes[i]);
            } catch (err) {
              ops.log?.(`imagegen: could not report a finished render: ${err.message || String(err)}\n`);
            }
          }
        }
        // The imagegen work is finished now: ask ComfyUI to unload its image models
        // once, before the chat model is loaded back. Keep Warm is the operator's
        // explicit choice to skip this request. A local turn never triggers it.
        if (cfg.keepWarm !== true && attempted && !rendererDown) shouldFree = true;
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
    const rendererKeptWarm = cfg.keepWarm === true && attempted && !rendererDown;
    if (released?.released && rendererKeptWarm) {
      // Keep Warm leaves the chat model unloaded beside the image model. Glia
      // allocates memory for the next local turn itself; Synapse does not stop
      // ComfyUI or reclaim its memory for that turn.
      restore = { ok: false, deferred: true, why: 'the image model was kept warm', loadMs: 0 };
      ops.log?.('imagegen: kept the renderer warm; left the local model unloaded until the next local turn\n');
    } else if (released?.released) {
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
    if (resources) {
      try {
        await ops.releaseResources?.(resources);
      } catch (err) {
        ops.log?.(`imagegen: could not release the resource lease: ${err.message || String(err)}\n`);
      }
    }
  }

  return { denied: null, permissionError: null, failure, outcomes, released, restore };
}
