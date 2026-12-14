// Unloading Glia's model around an image render.
//
// The renderer needs the whole card. When Glia has a local model loaded, Synapse stops
// Glia's engine immediately after the operator allows a render, and restarts the same
// profile when the render ends. The imagegen call owns the card and does not wait for
// Glia to be ready: working or loading is not a reason to refuse.
//
// A cloud chat model is not in Glia, so when Glia has no model loaded there is nothing to
// stop and nothing to start. The tool does not know which chat called it, so it acts on
// whatever local model Glia reports.
//
// None of this touches Synapse's local-server lease (src/local-lease.js). The turn that is
// waiting for the image keeps the lease until its own engine idle; another project waiting
// in that queue does not advance because Glia was stopped.
//
// Glia's control API is used as documented: GET /v1/models finds the running profile,
// PUT /api/server/stop unloads it, and POST /api/models/restart loads it back.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** How long Glia may take to bring the profile back. */
export const RELOAD_WAIT_MS = 240_000;
const POLL_MS = 500;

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

/**
 * Which models Glia has loaded (or is loading). No health question is asked here:
 * a working or loading host is still a host whose model imagegen may take.
 *
 * An unreachable host is [] — there is nothing it can be asked to stop. A cloud chat has
 * no local model there, so a cloud imagegen call normally takes this empty path.
 */
export async function loadedModels(engineUrl, { fetchImpl = fetch } = {}) {
  const base = baseOf(engineUrl);
  if (!base) return [];
  try {
    const body = await call(`${base}/v1/models`, { timeoutMs: 5000, fetchImpl });
    const rows = Array.isArray(body?.data) ? body.data : [];
    return rows
      .filter((row) => ['loaded', 'loading'].includes(String(row?.status?.value || '').toLowerCase()))
      .map((row) => String(row?.id || ''))
      .filter(Boolean);
  } catch {
    // No host, or no readable model list: there is no profile name to stop or restore.
    return [];
  }
}

/**
 * Force Glia's engine to stop and remember what was loaded.
 *
 * Returns `{ ok, released, models, unloadMs }` or `{ ok: false, why }`. No state is
 * allowed to refuse the stop; a host that is generating is the card being taken, not a
 * reason to wait. When `released` is true, the caller must call `restoreHost` with
 * `models[0]` afterwards.
 */
export async function releaseHost(engineUrl, { fetchImpl = fetch } = {}) {
  const base = baseOf(engineUrl);
  if (!base) return { ok: true, released: false, models: [], unloadMs: 0, skipped: true };
  const models = await loadedModels(base, { fetchImpl });
  if (!models.length) return { ok: true, released: false, models: [], unloadMs: 0 };
  const started = Date.now();
  try {
    await call(`${base}/api/server/stop`, { method: 'PUT', timeoutMs: 60_000, fetchImpl });
  } catch (err) {
    return { ok: false, why: `Glia could not unload ${models.join(', ')}: ${err.message}` };
  }
  return { ok: true, released: true, models, unloadMs: Date.now() - started };
}

/**
 * Force Glia to load the model it had before the render, and wait until it answers.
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
  if (!base) return { ok: false, why: 'No Glia address is configured (imagegen.engine).', loadMs: 0 };
  const started = Date.now();
  try {
    await call(`${base}/api/models/restart`, {
      method: 'POST',
      body: { model: id },
      timeoutMs: waitMs + 5000,
      fetchImpl,
    });
  } catch (err) {
    return { ok: false, why: `Glia could not load ${id} back: ${err.message}`, loadMs: Date.now() - started };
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
        return { ok: false, why: `Glia could not load ${id} back${problem}`, loadMs: Date.now() - started };
      }
    } catch {
      // A health answer that arrives a moment late is not a refusal; poll again.
    }
    await sleep(pollMs);
  }
  return {
    ok: false,
    why: `Glia did not report ${id} ready within ${Math.round(waitMs / 1000)}s`,
    loadMs: Date.now() - started,
  };
}
