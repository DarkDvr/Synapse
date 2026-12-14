// Unloading the local model host around a render.
//
// The image model and the chat model are never resident on the card together. After the
// operator allows a render, the tool asks the host to stop its engine — freeing RAM and
// VRAM for the renderer — and loads the same model back before the tool returns. Nothing
// here guesses memory: the host's own `/v1/models` says which model is loaded and its
// `/api/health` says whether it is in use.
//
// This uses Glia's control API, the host this machine runs. A different host, or a
// model Glia only proxies (an adopted `openai` endpoint), is refused by name rather
// than pretending its weights were released.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** How long the host may take to answer a stop or a load, after the call returns. */
export const RELOAD_WAIT_MS = 240_000;
/**
 * The tool call starts in the same instant the model's earlier request closes, so the
 * host can still report `working` for a moment after the tool has already begun. Waiting
 * this long tells that apart from a different request that is really running.
 */
export const WORKING_WAIT_MS = 10_000;
const POLL_MS = 500;
const IDLE_POLL_MS = 250;

const baseOf = (url) => String(url || '').trim().replace(/\/+$/, '');

async function call(url, { method = 'GET', body, timeoutMs = 10_000, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(url, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    // A 204 or an empty error body has nothing to read; the status still decides.
  }
  if (!res.ok) {
    const reason = data?.error?.message || data?.error || data?.message || `HTTP ${res.status}`;
    const error = new Error(String(reason));
    error.status = res.status;
    throw error;
  }
  return data;
}

const healthOf = (base, fetchImpl) => call(`${base}/api/health`, { timeoutMs: 5000, fetchImpl });

async function loadedOf(base, fetchImpl) {
  const body = await call(`${base}/v1/models`, { timeoutMs: 5000, fetchImpl });
  const rows = Array.isArray(body?.data) ? body.data : [];
  return rows
    .filter((row) => (row?.status?.value || '') === 'loaded')
    .map((row) => ({ id: String(row?.id || ''), ownedBy: String(row?.owned_by || '') }))
    .filter((row) => row.id);
}

/**
 * Ask the host what it is doing and what is loaded.
 *
 * Returns `{ ok, health, loaded }` or `{ ok: false, why }`. `unreachable` marks the cases
 * where no model can be asked for: nothing is configured, or the host is not answering.
 * A host that does not answer as Glia is marked differently, because something is there
 * and cannot be unloaded by this tool.
 */
export async function inspectHost(
  engineUrl,
  { fetchImpl = fetch, waitMs = 0, pollMs = IDLE_POLL_MS } = {},
) {
  const base = baseOf(engineUrl);
  if (!base) {
    return { ok: false, unreachable: true, why: 'No local model host is configured (imagegen.engine).' };
  }
  let health = null;
  let loaded = null;
  let waitedMs = 0;
  try {
    const started = Date.now();
    for (;;) {
      [health, loaded] = await Promise.all([healthOf(base, fetchImpl), loadedOf(base, fetchImpl)]);
      waitedMs = Date.now() - started;
      const state = String(health?.state || '').toLowerCase();
      if (state !== 'working' || waitedMs >= waitMs) break;
      await sleep(pollMs);
    }
  } catch (err) {
    return {
      ok: false,
      unreachable: err?.status === undefined,
      why: `The model host at ${base} could not be asked (${err.message}).`,
    };
  }
  if (String(health?.service || '').toLowerCase() !== 'glia') {
    return {
      ok: false,
      why:
        `${base} does not answer as Glia. Unloading a model needs a host that can stop its engine ` +
        'and start it again, and this one did not say it can.',
    };
  }
  return { ok: true, base, health, loaded, waitedMs };
}

/**
 * May this render proceed when the host is going to be unloaded for it?
 *
 * The model is removed before the render, so its name no longer decides. What remains is
 * a model that really is generating, and a model whose weights belong to an endpoint Glia
 * only proxies.
 */
export function releaseVerdict(host) {
  const state = String(host?.health?.state || '').toLowerCase();
  if (state === 'working') {
    const waited = Number(host?.waitedMs) || 0;
    const note = waited >= 1000 ? ` (waited ${Math.round(waited / 1000)}s)` : '';
    return {
      ok: false,
      why:
        `The model host is still generating for another request${note}. An image render would stop ` +
        'that work, so this render was not started — wait for it to finish and call again.',
    };
  }
  if (state === 'loading') {
    return {
      ok: false,
      why:
        'The model host is still loading a model. Give it a moment to finish, then call again — ' +
        'unloading it mid-load would only lose that work.',
    };
  }
  if (state === 'error') {
    const problem = host?.health?.problem ? `: ${host.health.problem}` : '';
    return { ok: false, why: `The model host reported an error${problem}. Fix that, then call again.` };
  }
  const external = (host?.loaded || []).find((row) => row.ownedBy.toLowerCase() === 'openai');
  if (external) {
    return {
      ok: false,
      why:
        `The card is held by ${external.id}, which is an external endpoint Glia only proxies. ` +
        'Stopping Glia would not unload its weights, so this render was not started.',
    };
  }
  return { ok: true, why: '', loaded: host?.loaded || [] };
}

/**
 * Stop the host's engine and remember what was loaded.
 *
 * Returns `{ ok, released, models, unloadMs }` or `{ ok: false, why }`. When it returns
 * `released: true`, the caller must call `restoreHost` with `models[0]` afterwards.
 */
export async function releaseHost(
  engineUrl,
  { fetchImpl = fetch, waitMs = WORKING_WAIT_MS, pollMs = IDLE_POLL_MS } = {},
) {
  const host = await inspectHost(engineUrl, { fetchImpl, waitMs, pollMs });
  if (!host.ok) {
    // No host answering means no model taking the card. The render can proceed; there
    // is simply nothing to unload and nothing to restore.
    if (host.unreachable) return { ok: true, released: false, models: [], unloadMs: 0, skipped: true };
    return { ok: false, why: host.why };
  }
  const verdict = releaseVerdict(host);
  if (!verdict.ok) return { ok: false, why: verdict.why };
  const models = verdict.loaded.map((row) => row.id);
  if (!models.length) return { ok: true, released: false, models: [], unloadMs: 0 };
  const started = Date.now();
  try {
    await call(`${host.base}/api/server/stop`, { method: 'PUT', timeoutMs: 60_000, fetchImpl });
  } catch (err) {
    return { ok: false, why: `The model host could not unload ${models.join(', ')}: ${err.message}` };
  }
  return { ok: true, released: true, models, unloadMs: Date.now() - started };
}

/**
 * Load the model the host had before the render, and wait until it answers again.
 *
 * Returns `{ ok, loadMs }` or `{ ok: false, why, loadMs }`. A failure is not the
 * render's failure: the picture is already on disk, and the next message will load the
 * model on demand anyway. The caller tells the operator which of those happened.
 */
export async function restoreHost(
  engineUrl,
  model,
  { fetchImpl = fetch, waitMs = RELOAD_WAIT_MS, pollMs = POLL_MS } = {},
) {
  const base = baseOf(engineUrl);
  const id = String(model || '');
  if (!id) return { ok: true, loadMs: 0, skipped: true };
  if (!base) return { ok: false, why: 'No local model host is configured (imagegen.engine).', loadMs: 0 };
  const started = Date.now();
  try {
    await call(`${base}/api/models/restart`, {
      method: 'POST',
      body: { model: id },
      timeoutMs: waitMs + 5000,
      fetchImpl,
    });
  } catch (err) {
    return { ok: false, why: `The model host could not load ${id} back: ${err.message}`, loadMs: Date.now() - started };
  }
  while (Date.now() - started < waitMs) {
    try {
      const health = await healthOf(base, fetchImpl);
      const state = String(health?.state || '').toLowerCase();
      const running = health?.model == null || String(health.model) === id;
      if ((state === 'ready' || state === 'working') && running) {
        return { ok: true, loadMs: Date.now() - started, state };
      }
      if (state === 'error') {
        const problem = health?.problem ? `: ${health.problem}` : '';
        return { ok: false, why: `The model host could not load ${id} back${problem}`, loadMs: Date.now() - started };
      }
    } catch {
      // A health answer that arrives a moment late is not a refusal; poll again.
    }
    await sleep(pollMs);
  }
  return {
    ok: false,
    why: `The model host did not report ${id} ready within ${Math.round(waitMs / 1000)}s`,
    loadMs: Date.now() - started,
  };
}
