// One local model server's live progress, in the page's own words.
//
// A local server is the only place that can say "8,192 of 108,553 tokens read":
// the engine's event stream starts a step, then goes quiet until the first token.
// The server's own /metrics knows the middle. This module asks it, normalises the
// answer to the small shape `web/waiting.js` consumes, and says nothing when the
// server has no such endpoint.
//
// It is deliberately local-only at the caller: `src/api.js` refuses a remote
// provider before this runs. The endpoint is a capability, not a contract — a
// server that does not answer gets `ok: false` and the page keeps its generic
// line.

const CACHE_MS = 700;
const cache = new Map();

// A server's own word about itself. The order matters: "cannot be loaded" contains
// "load", and reading it as progress is the one sentence that keeps a broken model
// on screen looking as if it were starting.
const ERROR_STATE = /(?:cannot|can't|could not|failed to|unable to)\s+(?:be\s+)?load|\berror\b|refus|denied|out of memory|\boom\b|crash/i;
const LOAD_STATE = /\bload(?:ing)?\b|\bstart(?:ing)?\b/i;
const QUEUE_STATE = /queue|wait/i;
const READY_STATE = /\b(?:ready|active|idle|connected|serving|running)\b/i;

const cleanState = (text) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 60);

/**
 * The phase one state word names, or `reported` when it is a word we do not know.
 *
 * A word we do not know is still a fact the server chose to say: showing it beats
 * calling it "connected", which is a claim nobody made.
 */
function phaseOf(state, { read = 0, total = 0, generated = 0 } = {}) {
  const s = String(state || '').toLowerCase().trim();
  if (s && ERROR_STATE.test(s)) return 'error';
  if (s && LOAD_STATE.test(s)) return 'loading';
  if (s && QUEUE_STATE.test(s)) return 'queued';
  if (read > 0 && total > 0 && read < total) return 'prefill';
  if (s && /prefill|prompt|read/.test(s) && total > 0) return 'prefill';
  if ((s && /generat|think|decode/.test(s)) || generated > 0) return 'generating';
  if (read > 0 && total > 0) return 'prefill';
  if (!s) return 'connected';
  if (READY_STATE.test(s)) return 'connected';
  return 'reported';
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

const rootOf = (baseURL) =>
  String(baseURL || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/v1$/i, '');

const pick = (obj, keys) => {
  for (const key of keys) {
    if (obj && obj[key] !== undefined && obj[key] !== null && obj[key] !== '') return obj[key];
  }
  return 0;
};

/** The common shape the page reads. Never includes a key, a base URL or raw hardware. */
function normalise(body, at) {
  if (!body || typeof body !== 'object') return null;

  // A local wrapper may put the live request under `live`. A server that reports
  // its slots instead answers /slots with an array; `fromSlot` handles that.
  const live = body.live && typeof body.live === 'object' ? body.live : body;
  if (!live || typeof live !== 'object') return null;

  const state = String(live.state || live.phase || '').trim();
  const read = num(pick(live, ['prompt_read', 'prompt_n', 'promptRead', 'prompt_tokens_read']));
  // `prompt_tokens` is the total on the servers that report it beside
  // `prompt_read`; it is never used as the read counter.
  const total = num(pick(live, ['prompt_total', 'promptTotal', 'prompt_tokens_total', 'prompt_tokens']));
  const generated = num(pick(live, ['generated', 'n_decoded', 'output_tokens', 'tokens_generated']));
  const elapsed = num(pick(live, ['elapsed_s', 'elapsed', 'prompt_seconds', 'seconds']));
  const tokPerSec = num(pick(live, ['tok_s', 'tokens_per_second', 'tokPerSecond']));

  const phase = phaseOf(state, { read, total, generated });

  return {
    ok: true,
    reachable: true,
    state: phase,
    // The server's own word, for the line: "cannot be loaded" has to reach the
    // operator, not be replaced by a phase name.
    detail: cleanState(state),
    read,
    total,
    generated,
    elapsed,
    tokPerSec,
    at,
  };
}

/** A `/slots` answer: the active slot is the one being processed. */
function fromSlot(body, at) {
  const slots = Array.isArray(body) ? body : Array.isArray(body?.slots) ? body.slots : null;
  if (!slots || !slots.length) return null;
  const slot = slots.find((s) => s && (s.is_processing || /process|generat/i.test(String(s.state || '')))) || slots[0];
  if (!slot || typeof slot !== 'object') return null;
  const read = num(pick(slot, ['prompt_n', 'prompt_read', 'promptRead']));
  const total = num(pick(slot, ['prompt_total', 'n_prompt_tokens', 'prompt_tokens']));
  const generated = num(pick(slot, ['n_decoded', 'generated']));
  const processing = Boolean(slot.is_processing) || /process|generat/i.test(String(slot.state || ''));
  return {
    ok: true,
    reachable: true,
    state: !processing ? 'connected' : read > 0 && total > 0 && read < total ? 'prefill' : 'generating',
    detail: '',
    read,
    total,
    generated,
    elapsed: num(pick(slot, ['elapsed_s', 'elapsed'])),
    tokPerSec: num(pick(slot, ['tok_s', 'tokens_per_second'])),
    at,
  };
}

/**
 * A server that describes itself on its own route — a local manager reports
 * `{state, model, progress}` at /api/health. It is asked last, only to make the
 * waiting line better: it is never a gate, and a route that is absent costs one
 * short request.
 */
async function healthLive(root, headers, at) {
  for (const route of ['/api/health', '/health']) {
    const hit = await getJson(`${root}${route}`, headers);
    if (!hit.ok || !hit.body || typeof hit.body !== 'object') continue;
    const said = String(hit.body.state || hit.body.status || '').trim();
    const model = String(hit.body.model || hit.body.model_name || '').trim();
    if (!said && !model) continue;
    const state = phaseOf(said);
    return {
      ok: true,
      reachable: true,
      state,
      detail: cleanState([said, model].filter(Boolean).join(' — ')),
      read: 0,
      total: 0,
      generated: 0,
      elapsed: 0,
      tokPerSec: 0,
      at,
    };
  }
  return null;
}

async function getJson(url, { apiKey = '', fetchImpl = fetch, timeoutMs = 700 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, Number(timeoutMs) || 700));
  timer.unref?.();
  try {
    const res = await fetchImpl(url, {
      headers: {
        accept: 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, status: res.status };
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      // A body that is not JSON is the provider's own shape, not a transport failure.
      return { ok: false, status: res.status, json: false };
    }
    return { ok: true, body, status: res.status };
  } catch (err) {
    return { ok: false, error: err?.name === 'AbortError' ? 'timeout' : String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ask a local provider for its live request.
 *
 * `ok: false` means "this server does not speak this dialect" — not that the turn
 * failed. The page then keeps the engine's own line.
 */
export async function fetchProviderLive(provider, { fetchImpl = fetch, timeoutMs = 1200, now = Date.now() } = {}) {
  const root = rootOf(provider?.baseURL);
  if (!root || !/^https?:\/\//i.test(root)) {
    return { ok: false, reachable: false, permanent: true, reason: 'no local address', at: now };
  }
  const key = String(provider?.id || root);
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_MS) return hit.value;

  const headers = { apiKey: String(provider?.apiKey || '').trim(), fetchImpl, timeoutMs };
  const attempts = [];

  // The live shape first: it carries the read/total count while the prompt is
  // being processed. /slots is the llama.cpp-family fallback.
  const metrics = await getJson(`${root}/metrics`, headers);
  attempts.push(metrics);
  if (metrics.ok) {
    const live = normalise(metrics.body, now);
    if (live) {
      cache.set(key, { at: now, value: live });
      return live;
    }
  }

  const slots = await getJson(`${root}/slots`, headers);
  attempts.push(slots);
  if (slots.ok) {
    const live = fromSlot(slots.body, now);
    if (live) {
      cache.set(key, { at: now, value: live });
      return live;
    }
    const connected = { ok: true, reachable: true, state: 'connected', detail: '', read: 0, total: 0, generated: 0, elapsed: 0, tokPerSec: 0, at: now };
    cache.set(key, { at: now, value: connected });
    return connected;
  }

  // The app's own readiness route. A local manager that says "loading model X" or
  // "cannot be loaded" is understood here, and nowhere else — this is the line,
  // not a gate.
  const health = await healthLive(root, headers, now);
  if (health) {
    cache.set(key, { at: now, value: health });
    return health;
  }

  // Did anything answer at all? An HTTP answer means the routes exist but are not
  // this dialect: asking again will not change it. No answer — a timeout, a shut
  // port, a server busy loading — is worth retrying, because the line should come
  // back when the server does.
  const answered = attempts.some((attempt) => Number(attempt.status) > 0);
  const failed = {
    ok: false,
    reachable: false,
    permanent: answered,
    retry: !answered,
    reason: answered ? 'no live endpoint' : 'no answer',
    at: now,
  };
  cache.set(key, { at: now, value: failed });
  return failed;
}

/** Drop the short cache; used by tests and by a provider edit. */
export function clearProviderLiveCache() {
  cache.clear();
}
