// A batch is one permission, one local-model handoff, and a warm renderer.
//
// The engine can ask for several pictures in one step; those calls must not unload and
// reload the chat model for each picture. These tests pin the order of those side effects
// without a GPU, a renderer or a real operator.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { runImageBatch } from '../src/imagegen/batch.js';

const CFG = {
  engine: 'http://host:8080',
  url: 'http://renderer:8188',
  readySec: 1,
  keepWarm: false,
};

const job = (n, cfg = CFG) => ({ n, cfg, args: { transparent: false }, prompt: `picture ${n}`, editing: false });

function makeOps(overrides = {}) {
  const calls = [];
  const state = {
    loaded: ['local-model'],
    allowed: { allowed: true, started: false },
    ready: { ok: true, waitedMs: 0 },
    restore: { ok: true, loadMs: 200 },
    ...overrides,
  };
  const ops = {
    loadedModels: async (engine) => {
      calls.push(['loaded', engine]);
      return state.loaded;
    },
    ask: async ({ jobs, freeing }) => {
      calls.push(['ask', jobs.length, freeing]);
      return state.allowed;
    },
    releaseHost: async (engine) => {
      calls.push(['release', engine]);
      return state.release || { ok: true, released: true, models: ['local-model'], unloadMs: 100 };
    },
    settleAfterUnload: async (ms) => {
      calls.push(['settle', ms]);
    },
    waitForComfy: async (url, seconds) => {
      calls.push(['wait', url, seconds]);
      return state.ready;
    },
    render: async (item, { warm }) => {
      calls.push(['render', item.n, warm]);
      if (state.render) return state.render(item, { warm });
      return { ok: true, file: `out${item.n}.png`, bytes: 1, elapsedMs: 1, seed: 1, size: { width: 1, height: 1 } };
    },
    restoreHost: async (engine, model) => {
      calls.push(['restore', engine, model]);
      return state.restore;
    },
    freeRenderer: async (url) => {
      calls.push(['free', url]);
    },
    log: (line) => calls.push(['log', line]),
  };
  return { ops, calls, state };
}

test('one batch asks once, takes the local model once, and asks ComfyUI to unload only after the last call', async () => {
  const { ops, calls } = makeOps();
  const jobs = [1, 2, 3].map((n) => job(n));
  const batch = await runImageBatch(jobs, ops);

  assert.equal(batch.permissionError, null);
  assert.equal(batch.denied, null);
  assert.equal(batch.failure, null);
  assert.deepEqual(batch.outcomes.map((outcome) => outcome.out.ok), [true, true, true]);
  assert.deepEqual(calls.filter((call) => call[0] === 'ask'), [['ask', 3, true]]);
  assert.deepEqual(
    calls.filter((call) => call[0] === 'render').map((call) => [call[1], call[2]]),
    [[1, true], [2, true], [3, false]],
    'the earlier calls keep the renderer; the last call is allowed to clean up',
  );
  assert.equal(calls.filter((call) => call[0] === 'release').length, 1);
  assert.equal(calls.filter((call) => call[0] === 'restore').length, 1);
  assert.equal(calls.filter((call) => call[0] === 'settle').length, 1, 'one post-unload wait covers the whole batch');
  assert.deepEqual(
    calls.filter((call) => ['render', 'free', 'restore'].includes(call[0])).map((call) => call[0]),
    ['render', 'render', 'render', 'free', 'restore'],
    'the unload request must come after the imagegen work and before the chat model returns',
  );
  assert.deepEqual(batch.released.models, ['local-model']);
  assert.equal(batch.restore.ok, true);
});

test('a finished render is reported before the next one begins, and the last waits for the handoff', async () => {
  let releaseSecond = null;
  const gate = new Promise((resolve) => {
    releaseSecond = resolve;
  });
  const emitted = [];
  let firstReported = null;
  const reported = new Promise((resolve) => {
    firstReported = resolve;
  });
  const { ops } = makeOps({
    render: async (item) => {
      if (item.n === 2) await gate;
      return { ok: true, file: `out${item.n}.png`, bytes: 1, elapsedMs: 1, seed: 1 };
    },
  });
  ops.emit = (index, outcome) => {
    emitted.push([index, outcome.out.ok]);
    if (index === 0) firstReported();
  };
  const running = runImageBatch([job(1), job(2)], ops);
  await reported;
  assert.deepEqual(emitted, [[0, true]], 'the first render is reported while the second is still gated');
  releaseSecond();
  const batch = await running;
  assert.deepEqual(emitted, [[0, true]], 'the last render is answered only after the batch handoff');
  assert.deepEqual(batch.outcomes.map((outcome) => outcome.out.ok), [true, true]);
});

test('a quiet local host means the card is not counting memory about to be freed', async () => {
  const { ops, calls, state } = makeOps();
  state.loaded = [];
  await runImageBatch([job(1)], ops);
  assert.deepEqual(calls.find((call) => call[0] === 'ask'), ['ask', 1, false]);
});

test('keepWarm keeps every render warm and leaves cleanup to the operator choice', async () => {
  const cfg = { ...CFG, keepWarm: true };
  const { ops, calls } = makeOps();
  const batch = await runImageBatch([job(1, cfg), job(2, cfg)], ops);
  assert.equal(batch.failure, null);
  assert.deepEqual(
    calls.filter((call) => call[0] === 'render').map((call) => call[2]),
    [true, true],
  );
  assert.equal(calls.some((call) => call[0] === 'free'), false);
  assert.equal(calls.some((call) => call[0] === 'restore'), false, 'the chat model is not reloaded beside the warm image model');
  assert.equal(batch.restore.deferred, true);
  assert.equal(batch.released.released, true);
});

test('a last render that fails frees the renderer before the local model is loaded back', async () => {
  const { ops, calls, state } = makeOps({
    render: async (item) =>
      item.n === 2
        ? { ok: false, why: 'renderer exploded' }
        : { ok: true, file: `out${item.n}.png`, bytes: 1, elapsedMs: 1, seed: 1 },
  });
  const batch = await runImageBatch([job(1), job(2)], ops);
  assert.equal(batch.failure, null);
  assert.equal(batch.outcomes[1].out.ok, false);
  const tail = calls.filter((call) => call[0] === 'free' || call[0] === 'restore').map((call) => call[0]);
  assert.deepEqual(tail, ['free', 'restore']);
  assert.equal(state.restore.ok, true);
});

test('a denied permission returns no host work and no renders', async () => {
  const { ops, calls } = makeOps({ allowed: { allowed: false, reason: 'not now' } });
  const batch = await runImageBatch([job(1), job(2)], ops);
  assert.equal(batch.denied.reason, 'not now');
  assert.deepEqual(batch.outcomes, []);
  assert.deepEqual(calls.map((call) => call[0]), ['loaded', 'ask']);
});

test('permission that cannot be asked for is reported before any host work', async () => {
  const { ops, calls } = makeOps();
  ops.ask = async () => {
    throw new Error('control room is down');
  };
  const batch = await runImageBatch([job(1)], ops);
  assert.match(batch.permissionError.message, /control room is down/);
  assert.equal(calls.some((call) => call[0] === 'release'), false);
});

test('a host that cannot unload stops the batch without rendering', async () => {
  const { ops, calls } = makeOps({ release: { ok: false, why: 'the host refused' } });
  const batch = await runImageBatch([job(1), job(2)], ops);
  assert.deepEqual(batch.failure, { stage: 'unload', why: 'the host refused' });
  assert.equal(calls.some((call) => call[0] === 'render'), false);
  assert.equal(calls.some((call) => call[0] === 'restore'), false);
  assert.equal(calls.some((call) => call[0] === 'settle'), false, 'a failed unload does not start the settle wait');
});

test('a renderer that did not start stops the batch and still puts the local model back', async () => {
  const { ops, calls } = makeOps({
    allowed: { allowed: true, started: true },
    ready: { ok: false, waitedMs: 3000 },
  });
  const batch = await runImageBatch([job(1)], ops);
  assert.equal(batch.failure.stage, 'start');
  assert.equal(batch.failure.waitedMs, 3000);
  assert.equal(calls.some((call) => call[0] === 'render'), false);
  assert.equal(calls.some((call) => call[0] === 'restore'), true);
});

test('a planned renderer starts only after the memory grant and host unload, then is awaited', async () => {
  const { ops, calls } = makeOps({ allowed: { allowed: true, started: true } });
  ops.startRenderer = async (cfg) => {
    calls.push(['start', cfg.engine]);
    return { ok: true };
  };
  ops.acquireResources = async () => {
    calls.push(['acquire-resources']);
    return { ok: true, token: 'granted', resources: ['ram', 'vram'] };
  };
  ops.releaseResources = async () => { calls.push(['release-resources']); };
  const batch = await runImageBatch([job(1)], ops);
  assert.equal(batch.failure, null);
  assert.deepEqual(
    calls
      .filter((row) => ['ask', 'acquire-resources', 'release', 'start', 'wait', 'render', 'restore', 'release-resources'].includes(row[0]))
      .map((row) => row[0]),
    ['ask', 'acquire-resources', 'release', 'start', 'wait', 'render', 'restore', 'release-resources'],
  );
});

test('a batch waits five seconds after an actual unload before starting or rendering', async () => {
  const { ops, calls } = makeOps({ allowed: { allowed: true, started: true } });
  ops.startRenderer = async () => {
    calls.push(['start']);
    return { ok: true };
  };
  const batch = await runImageBatch([job(1)], ops);
  assert.equal(batch.failure, null);
  assert.deepEqual(calls.find((call) => call[0] === 'settle'), ['settle', 5000]);
  assert.equal(batch.released.settleMs, 5000);
  assert.deepEqual(
    calls.filter((row) => ['release', 'settle', 'start', 'wait', 'render'].includes(row[0])).map((row) => row[0]),
    ['release', 'settle', 'start', 'wait', 'render'],
    'the wait follows the unload and comes before the renderer or workflow',
  );
});

test('no local model was unloaded, so there is no five-second settle wait', async () => {
  const { ops, calls, state } = makeOps();
  state.loaded = [];
  state.release = { ok: true, released: false, models: [], unloadMs: 0 };
  const batch = await runImageBatch([job(1)], ops);
  assert.equal(batch.failure, null);
  assert.equal(calls.some((call) => call[0] === 'settle'), false);
  assert.equal(batch.released.settleMs, undefined);
});

test('a failed deferred renderer start renders nothing, reloads the model and releases the grant', async () => {
  const { ops, calls } = makeOps({ allowed: { allowed: true, started: false } });
  ops.startRenderer = async () => {
    calls.push(['start']);
    return { ok: false, why: 'launcher missing' };
  };
  ops.acquireResources = async () => ({ ok: true, token: 'granted', resources: ['ram', 'vram'] });
  ops.releaseResources = async () => { calls.push(['release-resources']); };
  const batch = await runImageBatch([job(1)], ops);
  assert.equal(batch.failure.stage, 'start');
  assert.match(batch.failure.why, /launcher missing/);
  assert.equal(calls.some((call) => call[0] === 'wait'), false);
  assert.equal(calls.some((call) => call[0] === 'render'), false);
  assert.equal(calls.filter((call) => call[0] === 'restore').length, 1);
  assert.equal(calls.filter((call) => call[0] === 'release-resources').length, 1);
});

test('a renderer reported up at permission is checked again after the grant, in case a local handover stopped it', async () => {
  const { ops, calls } = makeOps({ allowed: { allowed: true, started: false } });
  ops.acquireResources = async () => ({ ok: true, token: 'granted', resources: ['ram', 'vram'] });
  ops.releaseResources = async () => {};
  ops.startRenderer = async () => {
    calls.push(['start']);
    return { ok: true, started: true };
  };
  const batch = await runImageBatch([job(1)], ops);
  assert.equal(batch.failure, null);
  assert.deepEqual(
    calls.filter((row) => ['acquire-resources', 'release', 'start', 'wait', 'render'].includes(row[0])).map((row) => row[0]),
    ['release', 'start', 'wait', 'render'],
    'the renderer is ensured after the grant even when permission saw it up',
  );
});

test('a failed restore is reported and does not throw away finished renders', async () => {
  const { ops } = makeOps({ restore: { ok: false, why: 'weights missing', loadMs: 1 } });
  const batch = await runImageBatch([job(1)], ops);
  assert.equal(batch.restore.ok, false);
  assert.match(batch.restore.why, /weights missing/);
  assert.equal(batch.outcomes[0].out.ok, true);
});

test('a render that throws is one failed outcome, not the end of the batch', async () => {
  const { ops } = makeOps({
    render: async (item) => {
      if (item.n === 1) throw new Error('graph refused');
      return { ok: true, file: `out${item.n}.png`, bytes: 1, elapsedMs: 1, seed: 1 };
    },
  });
  const batch = await runImageBatch([job(1), job(2)], ops);
  assert.equal(batch.failure, null);
  assert.match(batch.outcomes[0].out.why, /graph refused/);
  assert.equal(batch.outcomes[1].out.ok, true);
});

test('a single call still takes the permission and the handoff itself', async () => {
  const { ops, calls } = makeOps();
  const batch = await runImageBatch([job(1)], ops);
  assert.deepEqual(calls.filter((call) => call[0] === 'ask'), [['ask', 1, true]]);
  assert.deepEqual(calls.filter((call) => call[0] === 'render'), [['render', 1, false]]);
  assert.equal(batch.outcomes[0].out.ok, true);
});

test('the batch reserves RAM and VRAM after permission and releases only after the model is back', async () => {
  const { ops, calls } = makeOps();
  ops.acquireResources = async (cfg, jobs) => {
    calls.push(['acquire-resources', jobs.length, cfg.engine]);
    return { ok: true, token: 'one-batch-token', resources: ['ram', 'vram'] };
  };
  ops.releaseResources = async (claim) => {
    calls.push(['release-resources', claim.token]);
  };
  const batch = await runImageBatch([job(1), job(2), job(3)], ops);
  assert.equal(batch.failure, null);
  const sequence = calls.filter((row) => ['ask', 'acquire-resources', 'release', 'render', 'restore', 'release-resources'].includes(row[0]));
  assert.deepEqual(sequence.map((row) => row[0]), [
    'ask',
    'acquire-resources',
    'release',
    'render',
    'render',
    'render',
    'restore',
    'release-resources',
  ]);
  assert.equal(sequence.filter((row) => row[0] === 'acquire-resources').length, 1, 'one grant covers the whole batch');
  assert.equal(sequence.filter((row) => row[0] === 'release-resources').length, 1);
});

test('a refused resource reservation stops before unloading any local model or starting a render', async () => {
  const { ops, calls } = makeOps();
  ops.acquireResources = async () => {
    calls.push(['acquire-resources']);
    return { ok: false, why: 'waited 3600s without a lease' };
  };
  const batch = await runImageBatch([job(1)], ops);
  assert.deepEqual([batch.failure.stage, batch.failure.why], ['resources', 'waited 3600s without a lease']);
  assert.equal(calls.some((row) => ['release', 'render', 'wait', 'restore'].includes(row[0])), false);
});

test('a nested imagegen call from an active local turn never keeps the renderer warm beside the resuming model', async () => {
  const { ops, calls } = makeOps();
  const cfg = { ...CFG, keepWarm: true };
  ops.acquireResources = async () => ({ ok: true, token: 'borrowed-from-parent', resources: ['ram', 'vram'], nested: true });
  ops.releaseResources = async (claim) => { calls.push(['release-resources', claim.token, claim.nested]); };
  const batch = await runImageBatch([job(1, cfg), job(2, cfg)], ops);
  assert.equal(batch.failure, null);
  assert.deepEqual(calls.filter((row) => row[0] === 'render').map((row) => row[2]), [true, false], 'last nested render cleans the image model so Glia can resume');
  assert.equal(calls.some((row) => row[0] === 'restore'), true, 'the paused local turn gets its model restored');
  assert.equal(batch.restore.deferred, undefined);
});

test('a stuck render terminates the renderer and the next job starts on the fresh one', async () => {
  const { ops, calls } = makeOps();
  ops.render = async (item, { warm }) => {
    calls.push(['render', item.n, warm]);
    if (item.n === 1) {
      return { ok: false, stuck: true, needsRestart: true, cancelled: false, why: 'ComfyUI produced no result; declared stuck.' };
    }
    return { ok: true, file: `out${item.n}.png`, bytes: 1, elapsedMs: 1, seed: 1, size: { width: 1, height: 1 } };
  };
  ops.recoverRenderer = async (cfg) => {
    calls.push(['recover', cfg.url]);
    return { ok: true, restarted: true, waitedMs: 1200 };
  };
  const batch = await runImageBatch([job(1), job(2)], ops);
  assert.equal(batch.failure, null);
  assert.equal(batch.outcomes[0].out.ok, false);
  assert.match(batch.outcomes[0].out.why, /declared stuck\. The renderer was terminated and a fresh one started\./);
  assert.equal(batch.outcomes[1].out.ok, true, 'the next render did not run on the fresh renderer');
  assert.deepEqual(
    calls.filter((call) => call[0] === 'render' || call[0] === 'recover').map((call) => [call[0], call[1]]),
    [['render', 1], ['recover', 'http://renderer:8188'], ['render', 2]],
  );
  assert.equal(calls.filter((call) => call[0] === 'restore').length, 1, 'the host model is still put back only once');
});

test('a stuck render that ComfyUI itself cancels still gets a fresh renderer', async () => {
  const { ops, calls } = makeOps();
  ops.render = async (item) => {
    calls.push(['render', item.n]);
    if (item.n === 1) {
      return { ok: false, stuck: true, cancelled: true, needsRestart: true, why: 'ComfyUI produced no result; declared stuck and cancelled the job.' };
    }
    return { ok: true, file: `out${item.n}.png`, bytes: 1, elapsedMs: 1, seed: 1 };
  };
  ops.recoverRenderer = async () => {
    calls.push(['recover']);
    return { ok: true, restarted: true, waitedMs: 900 };
  };
  const batch = await runImageBatch([job(1), job(2)], ops);
  assert.equal(batch.outcomes[1].out.ok, true);
  assert.equal(calls.filter((call) => call[0] === 'recover').length, 1);
  assert.match(batch.outcomes[0].out.why, /cancelled the job\. The renderer was terminated and a fresh one started\./);
  assert.deepEqual(calls.filter((call) => call[0] === 'render').map((call) => call[1]), [1, 2]);
});

test('a renderer that goes silent mid-batch is restarted and the next job runs on the fresh one', async () => {
  const { ops, calls } = makeOps();
  let resourcesReleased = 0;
  ops.acquireResources = async () => ({ ok: true, token: 'batch-token', resources: ['ram', 'vram'] });
  ops.releaseResources = async () => { resourcesReleased += 1; };
  ops.render = async (item) => {
    calls.push(['render', item.n]);
    if (item.n === 1) {
      return { ok: false, rendererDown: true, needsRestart: true, why: 'ComfyUI stopped answering while this render was running; the render was cancelled.' };
    }
    return { ok: true, file: `out${item.n}.png`, bytes: 1, elapsedMs: 1, seed: 1 };
  };
  ops.recoverRenderer = async () => {
    calls.push(['recover']);
    return { ok: true, restarted: true, waitedMs: 1500 };
  };
  const batch = await runImageBatch([job(1), job(2), job(3)], ops);
  assert.equal(batch.failure, null);
  assert.deepEqual(batch.outcomes.map((entry) => entry.out.ok), [false, true, true]);
  assert.equal(batch.outcomes[0].out.rendererDown, false, 'the recovered renderer is not reported as still down');
  assert.match(batch.outcomes[0].out.why, /ComfyUI stopped answering.*The renderer was terminated and a fresh one started\./);
  assert.equal(calls.filter((call) => call[0] === 'render').length, 3, 'the remaining jobs did not run on the fresh renderer');
  assert.equal(calls.filter((call) => call[0] === 'recover').length, 1, 'the silent renderer was not restarted exactly once');
  assert.equal(calls.some((call) => call[0] === 'free'), true, 'the healthy fresh renderer is still cleaned up at batch end');
  assert.equal(calls.filter((call) => call[0] === 'restore').length, 1, 'the local model was not loaded back');
  assert.equal(resourcesReleased, 1, 'RAM + VRAM were not released');
});

test('an operator-stopped renderer is never auto-restarted and the remaining jobs are cancelled', async () => {
  const { ops, calls } = makeOps();
  const claim = { ok: true, token: 'batch-token', resources: ['ram', 'vram'], revoked: false };
  ops.acquireResources = async () => claim;
  ops.render = async (item) => {
    calls.push(['render', item.n]);
    claim.revoked = true;
    return { ok: false, rendererDown: true, needsRestart: false, why: 'The image batch was stopped and its RAM and VRAM reservation was released.' };
  };
  ops.recoverRenderer = async () => {
    calls.push(['recover']);
    return { ok: true };
  };
  const batch = await runImageBatch([job(1), job(2), job(3)], ops);
  assert.equal(batch.failure, null);
  assert.deepEqual(batch.outcomes.map((entry) => entry.out.ok), [false, false, false]);
  assert.equal(calls.filter((call) => call[0] === 'render').length, 1, 'a stopped batch touched the renderer again');
  assert.equal(calls.some((call) => call[0] === 'recover'), false, 'the operator-stopped renderer was restarted');
  assert.equal(calls.some((call) => call[0] === 'free'), false, 'the stopped renderer was asked to free models');
  assert.equal(calls.filter((call) => call[0] === 'restore').length, 1);
});

test('a claim revoked while the batch is running is reported as stopped and still releases resources', async () => {
  const { ops, calls } = makeOps();
  const claim = { ok: true, token: 'batch-token', resources: ['ram', 'vram'], revoked: false };
  let released = false;
  ops.acquireResources = async () => claim;
  ops.releaseResources = async () => { released = true; };
  ops.render = async (item) => {
    calls.push(['render', item.n]);
    claim.revoked = true;
    return { ok: true, file: 'out.png', bytes: 1, elapsedMs: 1, seed: 1 };
  };
  const batch = await runImageBatch([job(1), job(2)], ops);
  assert.equal(batch.outcomes[0].out.ok, true, 'a picture already saved stays a success');
  assert.equal(batch.outcomes[1].out.ok, false);
  assert.equal(batch.outcomes[1].out.rendererDown, true);
  assert.equal(calls.filter((call) => call[0] === 'render').length, 1, 'the second job did not touch the stopped batch');
  assert.equal(released, true);
});
