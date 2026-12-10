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
const READY_STATE = /\b(?:ready|active|idle|connected|serving|running|ok)\b/i;

const cleanState = (text) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 60);

// The last finished request per provider. A local manager keeps these after the turn,
// so this is the one speed that survives idle — and the one to show on a card once the
// model has stopped writing. `since` is the row's own epoch-seconds stamp, so a poll
// only asks for rows it has not seen.
const lastRequests = new Map();
const lastSince = new Map();

const median = (values) => {
  const list = values.filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (!list.length) return 0;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
};

/** The recent speed from the server's one-second samples: median of the non-zero tail. */
function recentTokOf(history) {
  const list = Array.isArray(history?.tok_s) ? history.tok_s : [];
  return median(list.slice(-15).map((n) => Number(n)));
}

async function lastFinished(root, headers, key) {
  const since = Number(lastSince.get(key)) || 0;
  const hit = await getJson(`${root}/api/metrics?since=${encodeURIComponent(since)}`, headers);
  if (hit.ok) {
    const rows = Array.isArray(hit.body)
      ? hit.body
      : Array.isArray(hit.body?.requests)
        ? hit.body.requests
        : Array.isArray(hit.body?.data)
          ? hit.body.data
          : [];
    const row = rows[rows.length - 1];
    if (row && typeof row === 'object') {
      lastRequests.set(key, row);
      const at = Number(row.at);
      if (Number.isFinite(at)) lastSince.set(key, at);
    }
  }
  return lastRequests.get(key) || null;
}

/** A finished request's own decode rate, under either spelling in the wild. */
const requestTok = (row) => Number(row?.decode_tps ?? row?.decode_tok_s ?? row?.tok_s) || 0;

/**
 * The ladder: the live rate while it is generating, then the last finished request,
 * then the recent median. Null means "no turn", never zero — a zero would draw a
 * chart that says the model stopped writing while it is merely idle.
 */
function pickTok({ live, recent, last }) {
  if (Number(live) > 0) return { tokPerSec: Number(live), tokSource: 'live' };
  if (Number(last) > 0) return { tokPerSec: Number(last), tokSource: 'last' };
  if (Number(recent) > 0) return { tokPerSec: Number(recent), tokSource: 'recent' };
  return { tokPerSec: 0, tokSource: '' };
}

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
  // A server saying "reading the prompt" is reading the prompt, with or without a
  // count: on Glia 2.9.1 the first second of a read has no number yet, and the old
  // rule (a count is required) called that "reported" and repeated the word back.
  // `ready` must not match `read`, hence the explicit words.
  if (s && /prefill|prompt processing|reading (the )?prompt/.test(s)) return 'prefill';
  if (read > 0 && total > 0 && read < total) return 'prefill';
  // `working` is Glia's word for generating (its /api/health), beside the engines'
  // own "generating" and "decode".
  if ((s && /generat|think|decode|working/.test(s)) || generated > 0) return 'generating';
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
  // The reused prefix inside the read count: llama.cpp's n_prompt_tokens_cache.
  const cached = num(pick(live, ['prompt_cached', 'promptCached', 'cache_n', 'prompt_tokens_cache']));
  const elapsed = num(pick(live, ['elapsed_s', 'elapsed', 'prompt_seconds', 'seconds']));
  const tokPerSec = num(pick(live, ['tok_s', 'tokens_per_second', 'tokPerSecond']));
  // The percentage the server itself computed, where it publishes one: Glia's
  // `prefill_pct` is the read over the total on engines that know both, and the
  // engine's own console fraction for llama.cpp, which has no total while it reads.
  const prefillPct = Math.min(100, num(pick(live, ['prefill_pct', 'prefillPct', 'prompt_pct'])));

  const phase = phaseOf(state, { read, total, generated });
  // The live decode rate is only real while the engine is generating: the manager
  // reports null when idle, and that is "no turn", not a speed of zero.
  const liveTok = /generat/i.test(String(live.state || '').trim()) ? num(live.tok_s) : 0;
  const recentTok = recentTokOf(body.history);
  const livePhase = String(live.phase || '').trim();

  return {
    ok: true,
    reachable: true,
    state: phase,
    // The server's own word, for the line: "cannot be loaded" has to reach the
    // operator, not be replaced by a phase name.
    detail: cleanState(state),
    // Which half of a turn this is ("thinking" / "answer"), when the server says.
    livePhase,
    read,
    total,
    generated,
    prefillPct,
    elapsed,
    tokPerSec,
    // The ladder's inputs; fetchProviderLive turns them into one reading.
    liveTok,
    recentTok,
    at,
  };
}

/** A `/slots` answer: the active slot is the one being processed. */
function fromSlot(body, at) {
  const slots = Array.isArray(body) ? body : Array.isArray(body?.slots) ? body.slots : null;
  if (!slots || !slots.length) return null;
  const slot = slots.find((s) => s && (s.is_processing || /process|generat/i.test(String(s.state || '')))) || slots[0];
  if (!slot || typeof slot !== 'object') return null;
  // llama.cpp b12977's slot, per its own documentation: `n_prompt_tokens_processed` is
  // what has been read, `n_prompt_tokens_cache` the reused prefix inside it, and
  // `next_token[0].n_decoded` the only honest phase signal (0 until generation starts).
  // `n_prompt_tokens` is **not** a total: it grows with the read and then with the
  // answer, so a denominator taken from it is wrong twice (Glia's llamacpp.md).
  const read = num(pick(slot, ['n_prompt_tokens_processed', 'prompt_n', 'prompt_read', 'promptRead']));
  const cached = num(pick(slot, ['n_prompt_tokens_cache', 'cache_n', 'prompt_cached']));
  // A total only when the slot states one: `n_prompt_tokens` is llama.cpp's growing
  // counter (the read, then the answer), never a denominator.
  const total = num(pick(slot, ['prompt_total', 'prompt_tokens_total', 'promptTotal']));
  const decoded = num(pick(slot.next_token?.[0] || {}, ['n_decoded']));
  const generated = decoded || num(pick(slot, ['n_decoded', 'generated']));
  const processing = Boolean(slot.is_processing) || /process|generat/i.test(String(slot.state || ''));
  return {
    ok: true,
    reachable: true,
    state: !processing
      ? 'connected'
      : total > 0 && read < total
        ? 'prefill'
        : generated > 0
          ? 'generating'
          : 'prefill',
    detail: '',
    livePhase: '',
    read,
    cached,
    total,
    generated,
    prefillPct: 0,
    elapsed: num(pick(slot, ['elapsed_s', 'elapsed'])),
    tokPerSec: num(pick(slot, ['tok_s', 'tokens_per_second'])),
    tokSource: '',
    at,
  };
}

/**
 * A server that describes itself on its own route — a local manager reports
 * `{service, state, model, progress}` at /api/health. It is asked last, only to make
 * the waiting line better: it is never a gate, and a route that is absent costs one
 * short request.
 *
 * **The manager's vocabulary is not the engine's** (Glia's docs, 7 Dec). Glia answers
 * `state: "idle"` when it is up with **no engine at all** — the old word for that was
 * `stopped`, which it no longer sends — and `unloaded` when an engine is up with no
 * model. Both load on the next request, so both are "nothing in memory", never
 * "connected": a client that read idle as a live engine would sit on "Connected —
 * waiting for the prompt" through the 20–40 s load it is actually waiting for. A
 * health row that says `idle` *and* names a model is a loaded engine between turns,
 * and that one is connected.
 */
async function healthLive(root, headers, at) {
  for (const route of ['/api/health', '/health']) {
    const hit = await getJson(`${root}${route}`, headers);
    if (!hit.ok || !hit.body || typeof hit.body !== 'object') continue;
    const said = String(hit.body.state || hit.body.status || '').trim();
    const model = String(hit.body.model || hit.body.model_name || '').trim();
    if (!said && !model) continue;
    // `service: "glia"` is who is answering, and with it the state words mean what the
    // manager's manual says. Without the name, the same reading is still taken when
    // the row names no model at all: nothing loaded is nothing loaded.
    const service = String(hit.body.service || '').trim().toLowerCase();
    const noModel = /^(?:idle|unloaded)$/i.test(said) && (service === 'glia' || !model);
    // The manager's new live answer (Glia 2.7.1 + llama.cpp b12977): a phase, how much
    // of the prompt is in the slot, how much of that was a reused prefix, and a progress
    // string of its own. `prompt_total` is null while reading and settles to the whole
    // prompt once generation starts — a denominator is never invented here.
    //
    // `age_s` is deliberately not carried: it is the age of the manager's slot, not of
    // this request, and it climbs while nothing is running (10 Dec: 274 → 380 with the
    // engine idle through the whole twenty seconds). The line's seconds come from the
    // page's own clock, which starts when the phase does.
    const phase = cleanState(hit.body.phase);
    const read = num(pick(hit.body, ['prompt_read', 'promptRead']));
    const cached = num(pick(hit.body, ['prompt_cached', 'promptCached']));
    const total = num(pick(hit.body, ['prompt_total', 'promptTotal']));
    // Glia 2.9.1 computes the percentage itself: the read over the total where the
    // engine knows both, and for llama.cpp — which has no total while it reads — the
    // engine's own console fraction, which appears once the read has passed 3 s.
    const prefillPct = Math.min(100, num(pick(hit.body, ['prefill_pct', 'prefillPct'])));
    const progress = cleanState(hit.body.progress);
    // "reading the prompt" / "waiting for the engine" / "generating" are the manager's
    // own three words; the engine's state word is `working` for all of them.
    const phaseWord = /reading/i.test(phase)
      ? 'reading the prompt'
      : /waiting for the engine/i.test(phase)
        ? 'loading'
        : /generat/i.test(phase)
          ? 'generating'
          : '';
    const live = Boolean(phaseWord || read > 0 || prefillPct > 0);
    const state = noModel ? 'reported' : phaseOf(phaseWord || said, { read, total });
    return {
      ok: true,
      reachable: true,
      // Is this the richer answer the ladder should prefer over /metrics? Only when the
      // manager actually said something live; an older build keeps the old order.
      live,
      state,
      detail: cleanState([said, model].filter(Boolean).join(' — ')),
      livePhase: '',
      read,
      cached,
      total,
      prefillPct,
      progress,
      generated: 0,
      elapsed: 0,
      tokPerSec: 0,
      tokSource: '',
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

  // The manager's own live answer is asked first (llamacpp.md, 9 Dec): it is the only
  // route that reports a phase and a read count for a llama.cpp engine — /metrics answers
  // 501 there and /slots never leaves the internal port. When it carries the live shape
  // it wins; when it does not, the ladder below is exactly what it was.
  const healthEarly = await healthLive(root, headers, now);
  if (healthEarly && healthEarly.live) {
    const finishedEarly = await lastFinished(root, headers, key);
    const pick = pickTok({ live: 0, recent: 0, last: requestTok(finishedEarly) });
    const answer = { ...healthEarly, ...pick, lastModel: String(finishedEarly?.model || '') };
    cache.set(key, { at: now, value: answer });
    return answer;
  }

  // The live shape next: it carries the read/total count while the prompt is
  // being processed. /slots is the llama.cpp-family fallback.
  const metrics = await getJson(`${root}/metrics`, headers);
  attempts.push(metrics);
  // The last finished request lives on its own route, and it survives an engine that
  // is between turns — a local manager answers 503 on /metrics then. Ask whenever
  // anything answered at all; a server with no such route costs one 404.
  const finished = Number(metrics.status) > 0 ? await lastFinished(root, headers, key) : null;
  if (metrics.ok) {
    const live = normalise(metrics.body, now);
    if (live) {
      // The last finished request is what the card should keep once the turn ends:
      // it survives idle, and it is the server's own measure of the whole request.
      const pick = pickTok({ live: live.liveTok, recent: live.recentTok, last: requestTok(finished) });
      const { liveTok, recentTok, ...rest } = live;
      const answer = { ...rest, ...pick, lastModel: String(finished?.model || '') };
      cache.set(key, { at: now, value: answer });
      return answer;
    }
  }

  const slots = await getJson(`${root}/slots`, headers);
  attempts.push(slots);
  if (slots.ok) {
    const live = fromSlot(slots.body, now);
    if (live) {
      const pick = pickTok({ live: live.tokPerSec, recent: 0, last: requestTok(finished) });
      const answer = { ...live, ...pick, lastModel: String(finished?.model || '') };
      cache.set(key, { at: now, value: answer });
      return answer;
    }
    const connected = { ok: true, reachable: true, state: 'connected', detail: '', livePhase: '', read: 0, total: 0, generated: 0, prefillPct: 0, elapsed: 0, tokPerSec: 0, tokSource: '', at: now };
    cache.set(key, { at: now, value: connected });
    return connected;
  }

  // The app's own readiness route. A local manager that says "loading model X" or
  // "cannot be loaded" is understood here, and nowhere else — this is the line,
  // not a gate.
  const health = healthEarly || (await healthLive(root, headers, now));
  if (health) {
    const pick = pickTok({ live: 0, recent: 0, last: requestTok(finished) });
    const answer = { ...health, ...pick, lastModel: String(finished?.model || '') };
    cache.set(key, { at: now, value: answer });
    return answer;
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
