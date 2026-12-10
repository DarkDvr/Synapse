// The local live counter, normalised. The page only needs a few fields; the
// server's raw JSON (hardware, queues, history) never crosses this boundary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchProviderLive, clearProviderLiveCache } from '../src/provider-live.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const response = (body, { ok = true, status = 200 } = {}) => ({
  ok,
  status,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

const provider = { id: 'local-test', baseURL: 'http://127.0.0.1:8080/v1', apiKey: '' };

test('the live block is reduced to the waiting line fields', async () => {
  clearProviderLiveCache();
  const out = await fetchProviderLive(provider, {
    now: 1000,
    fetchImpl: async () => response({
      live: {
        state: 'generating',
        phase: 'thinking',
        prompt_read: 8192,
        prompt_total: 108553,
        generated: 0,
        elapsed_s: 10,
        tok_s: 78,
      },
      hardware: { gpu: 'never returned' },
    }),
  });
  assert.equal(out.ok, true);
  assert.equal(out.state, 'prefill');
  assert.equal(out.read, 8192);
  assert.equal(out.total, 108553);
  assert.equal(out.elapsed, 10);
  assert.equal(out.hardware, undefined);
});

test('prompt_tokens is read as the total, never as the read counter', async () => {
  clearProviderLiveCache();
  const out = await fetchProviderLive({ ...provider, id: 'local-total' }, {
    now: 1500,
    fetchImpl: async () => response({ live: { state: 'generating', prompt_read: 100, prompt_tokens: 1000 } }),
  });
  assert.equal(out.state, 'prefill');
  assert.equal(out.read, 100);
  assert.equal(out.total, 1000);
});

test('a slots answer is understood when metrics is absent', async () => {
  clearProviderLiveCache();
  const calls = [];
  const out = await fetchProviderLive(provider, {
    now: 2000,
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (String(url).endsWith('/metrics')) return response('not found', { ok: false, status: 404 });
      return response([{ is_processing: true, prompt_n: 10, prompt_total: 100, n_decoded: 0 }]);
    },
  });
  assert.equal(out.ok, true);
  assert.equal(out.state, 'prefill');
  assert.equal(out.read, 10);
  assert.equal(out.total, 100);
  // 9 Dec: the manager's live answer is asked first, and falls through here because it
  // says nothing live; the old ladder is then unchanged.
  assert.deepEqual(calls, [
    'http://127.0.0.1:8080/api/health',
    'http://127.0.0.1:8080/health',
    'http://127.0.0.1:8080/metrics',
    'http://127.0.0.1:8080/api/metrics?since=0',
    'http://127.0.0.1:8080/slots',
  ]);
});

test('a server without either endpoint is not a claim about the model', async () => {
  clearProviderLiveCache();
  const out = await fetchProviderLive(provider, {
    now: 3000,
    fetchImpl: async () => response('nope', { ok: false, status: 404 }),
  });
  assert.equal(out.ok, false);
  assert.equal(out.reachable, false);
});

test('"cannot be loaded" is an error, with the server’s own words', async () => {
  clearProviderLiveCache();
  const out = await fetchProviderLive({ ...provider, id: 'local-error' }, {
    now: 3100,
    fetchImpl: async (url) => (String(url).endsWith('/metrics')
      ? response({ live: { state: 'model cannot be loaded' } })
      : response('nope', { ok: false, status: 404 })),
  });
  assert.equal(out.state, 'error');
  assert.equal(out.detail, 'model cannot be loaded');
});

test('a state word nobody knows is reported, not read as connected', async () => {
  clearProviderLiveCache();
  const out = await fetchProviderLive({ ...provider, id: 'local-odd' }, {
    now: 3200,
    fetchImpl: async (url) => (String(url).endsWith('/metrics')
      ? response({ live: { state: 'warming the experts' } })
      : response('nope', { ok: false, status: 404 })),
  });
  assert.equal(out.state, 'reported');
  assert.equal(out.detail, 'warming the experts');
});

test('a readiness route is understood when the counters are absent', async () => {
  clearProviderLiveCache();
  const out = await fetchProviderLive({ ...provider, id: 'local-health' }, {
    now: 3300,
    fetchImpl: async (url) => {
      if (String(url).endsWith('/api/health')) return response({ state: 'loading', model: 'qwen-27b' });
      return response('nope', { ok: false, status: 404 });
    },
  });
  assert.equal(out.ok, true);
  assert.equal(out.state, 'loading');
  assert.match(out.detail, /qwen-27b/);
});

test('a definitive answer stops the poll; a timeout is worth retrying', async () => {
  clearProviderLiveCache();
  const answered = await fetchProviderLive({ ...provider, id: 'local-answered' }, {
    now: 3400,
    fetchImpl: async () => response('nope', { ok: false, status: 404 }),
  });
  assert.equal(answered.permanent, true);
  assert.equal(answered.retry, false);

  clearProviderLiveCache();
  const timedOut = await fetchProviderLive({ ...provider, id: 'local-timeout' }, {
    now: 3500,
    fetchImpl: async () => { throw new Error('The operation was aborted'); },
  });
  assert.equal(timedOut.permanent, false);
  assert.equal(timedOut.retry, true);
});

test('the live decode rate wins while the server is generating', async () => {
  clearProviderLiveCache();
  const out = await fetchProviderLive({ ...provider, id: 'local-ladder-live' }, {
    now: 4000,
    fetchImpl: async (url) => {
      if (String(url).includes('/api/metrics')) return response([]);
      if (String(url).endsWith('/metrics')) {
        return response({
          live: { state: 'generating', tok_s: 97.8, phase: 'thinking' },
          history: { tok_s: [0, 90, 98] },
        });
      }
      return response('nope', { ok: false, status: 404 });
    },
  });
  assert.equal(out.tokPerSec, 97.8);
  assert.equal(out.tokSource, 'live');
  assert.equal(out.livePhase, 'thinking');
});

test('after a turn, the last finished request is the number', async () => {
  // This is the one that survives idle: the card keeps a real speed after the model
  // has stopped writing.
  clearProviderLiveCache();
  const out = await fetchProviderLive({ ...provider, id: 'local-ladder-last' }, {
    now: 4100,
    fetchImpl: async (url) => {
      if (String(url).includes('/api/metrics')) {
        return response({ requests: [{ at: 1796502923.94, model: 'Qwen4', decode_tps: 85.8, gen_tokens: 3338 }] });
      }
      if (String(url).endsWith('/metrics')) {
        return response({ live: { state: 'idle', tok_s: null }, history: { tok_s: [0, 80, 90, 100] } });
      }
      return response('nope', { ok: false, status: 404 });
    },
  });
  assert.equal(out.tokPerSec, 85.8);
  assert.equal(out.tokSource, 'last');
  assert.equal(out.lastModel, 'Qwen4');
});

test('with no live rate and no finished row, the recent median is the fallback', async () => {
  clearProviderLiveCache();
  const out = await fetchProviderLive({ ...provider, id: 'local-ladder-recent' }, {
    now: 4200,
    fetchImpl: async (url) => {
      if (String(url).includes('/api/metrics')) return response([]);
      if (String(url).endsWith('/metrics')) {
        return response({ live: { state: 'idle', tok_s: null }, history: { tok_s: [0, 80, 0, 90, 100] } });
      }
      return response('nope', { ok: false, status: 404 });
    },
  });
  assert.equal(out.tokPerSec, 90);
  assert.equal(out.tokSource, 'recent');
});

test('a null rate is "no turn", never a speed of zero', async () => {
  clearProviderLiveCache();
  const out = await fetchProviderLive({ ...provider, id: 'local-ladder-none' }, {
    now: 4300,
    fetchImpl: async (url) => {
      if (String(url).includes('/api/metrics')) return response([]);
      if (String(url).endsWith('/metrics')) {
        return response({ live: { state: 'idle', tok_s: null }, history: { tok_s: [] } });
      }
      return response('nope', { ok: false, status: 404 });
    },
  });
  assert.equal(out.tokPerSec, 0);
  assert.equal(out.tokSource, '');
});

test('an idle manager answers 503 and still gives the last request rate', async () => {
  // Measured on Glia 6 Dec: with no engine loaded, /metrics is 503 and the finished
  // request lives at /api/metrics under a `requests` array. That row is the number
  // the card keeps after the turn. 7 Dec: the manager's word for "no engine" is
  // `idle` now (it used to say `stopped`), with `service: "glia"` naming who answers.
  clearProviderLiveCache();
  const out = await fetchProviderLive({ ...provider, id: 'local-ladder-503' }, {
    now: 4400,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/api/metrics')) {
        return response({ requests: [{ at: 1796503000.5, model: 'Qwen4', decode_tps: 91.2 }] });
      }
      if (u.endsWith('/metrics')) return response('no engine', { ok: false, status: 503 });
      if (u.endsWith('/slots')) return response('nope', { ok: false, status: 404 });
      if (u.endsWith('/api/health')) return response({ service: 'glia', state: 'idle', model: null });
      return response('nope', { ok: false, status: 404 });
    },
  });
  assert.equal(out.ok, true);
  assert.equal(out.state, 'reported', 'idle is not a live engine');
  assert.equal(out.detail, 'idle');
  assert.equal(out.tokPerSec, 91.2);
  assert.equal(out.tokSource, 'last');
});

test('the manager\'s state words read as their manual says', async () => {
  // Glia's /api/health (docs/glia.md §2, docs/api.md): idle = up with no engine,
  // unloaded = engine up with no model, loading, ready = model loaded, working =
  // generating, error. Only `ready` is liveness; the first two load on the next
  // request, so neither may be drawn as a connected engine.
  const cases = [
    ['idle', null, 'reported'],
    ['idle', 'qwen4-35b-a3b-1m', 'reported'],
    ['unloaded', null, 'reported'],
    ['loading', null, 'loading'],
    ['ready', 'qwen4-35b-a3b-1m', 'connected'],
    ['working', 'qwen4-35b-a3b-1m', 'generating'],
    ['error', null, 'error'],
  ];
  for (const [state, model, want] of cases) {
    clearProviderLiveCache();
    const out = await fetchProviderLive({ ...provider, id: `local-vocab-${state}-${model || 'none'}` }, {
      now: 4500,
      fetchImpl: async (url) => (String(url).endsWith('/api/health')
        ? response({ service: 'glia', state, model })
        : response('nope', { ok: false, status: 404 })),
    });
    assert.equal(out.state, want, `${state} with model ${JSON.stringify(model)}`);
  }
});

test('a plain health route that says ok is a loaded server', async () => {
  // llama.cpp answers /health with {"status":"ok"} while it is serving. That is a
  // connected server, not a word to repeat back at the operator (7 Dec).
  clearProviderLiveCache();
  const out = await fetchProviderLive({ ...provider, id: 'local-health-ok' }, {
    now: 4600,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.endsWith('/api/health')) return response('nope', { ok: false, status: 404 });
      if (u.endsWith('/health')) return response({ status: 'ok' });
      return response('nope', { ok: false, status: 404 });
    },
  });
  assert.equal(out.state, 'connected');
});

test('the short cache stops two pollers from asking twice', async () => {
  clearProviderLiveCache();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return response({ live: { state: 'prefill', prompt_read: 1, prompt_total: 2 } });
  };
  await fetchProviderLive(provider, { now: 4000, fetchImpl });
  const afterFirst = calls;
  await fetchProviderLive(provider, { now: 4300, fetchImpl });
  assert.equal(calls, afterFirst, 'the cached answer was asked for again');
  assert.ok(afterFirst >= 1, 'the first poll did nothing');
});

test('the route exists and the API refuses a remote caller', () => {
  const server = read('src/server.js');
  const api = read('src/api.js');
  assert.match(server, /providers' && seg\[1\] === 'live'/);
  assert.match(server, /api\.providerLive\(/);
  assert.match(api, /providerLive: async \(id, \{ remote = false \} = \{\}\)/);
  assert.match(api, /if \(remote\) return \{ ok: false, reachable: false, reason: 'local only' \}/);
  assert.match(api, /!isLocalProvider\(provider\)/);
});

// 9 Dec: Glia's new live answer for a llama.cpp engine — a phase, the tokens in the
// slot, the reused prefix, and no total while reading. /metrics answers 501 for that
// engine, so this route is the only place the count comes from.
test('the manager’s live phase is preferred over the generic state, with no invented total', async () => {
  clearProviderLiveCache();
  const calls = [];
  const out = await fetchProviderLive({ ...provider, id: 'glia-live' }, {
    now: 9000,
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (String(url).endsWith('/api/health')) {
        return response({
          service: 'glia',
          state: 'working',
          model: 'Qwen4',
          phase: 'reading the prompt',
          prompt_read: 4096,
          prompt_cached: 3000,
          prompt_total: null,
          progress: 'reading prompt 4,096 tokens',
          age_s: 12,
        });
      }
      if (String(url).includes('/api/metrics')) return response('', { ok: false, status: 501 });
      return response('', { ok: false, status: 404 });
    },
  });
  assert.equal(out.ok, true);
  assert.equal(out.state, 'prefill');
  assert.equal(out.read, 4096);
  assert.equal(out.cached, 3000);
  assert.equal(out.total, 0, 'a null total is invented');
  // 10 Dec: `age_s` is the age of the manager's slot, not of this request — it climbed
  // from 274 to 380 while nothing was running at all. The line's seconds come from the
  // page's own clock instead, so this reading carries no elapsed time.
  assert.equal(out.elapsed, 0, 'the slot age was carried as the request’s duration');
  assert.equal(calls[0].endsWith('/api/health'), true, 'health is not asked first');
});

// 10 Dec: Glia 2.9.1 says `phase: "reading the prompt"` from the first second of a read,
// before the engine has counted a single token. The old rule required a count, so that
// second was "reported" and the line repeated the server's word back instead of saying
// what was happening.
test('a phase that says it is reading is prefill, before any count arrives', async () => {
  clearProviderLiveCache();
  const out = await fetchProviderLive({ ...provider, id: 'glia-nocount' }, {
    now: 9300,
    fetchImpl: async (url) => {
      if (String(url).endsWith('/api/health')) {
        return response({
          service: 'glia',
          state: 'working',
          phase: 'reading the prompt',
          model: 'Qwen4',
          prompt_read: null,
          prompt_total: null,
          prompt_cached: null,
          prefill_pct: null,
        });
      }
      return response('', { ok: false, status: 404 });
    },
  });
  assert.equal(out.state, 'prefill');
  assert.equal(out.read, 0);
});

test('the word ready is not the word read', async () => {
  clearProviderLiveCache();
  const out = await fetchProviderLive({ ...provider, id: 'glia-ready' }, {
    now: 9400,
    fetchImpl: async (url) => {
      if (String(url).endsWith('/api/health')) return response({ service: 'glia', state: 'ready', model: 'Qwen4' });
      return response('', { ok: false, status: 404 });
    },
  });
  assert.equal(out.state, 'connected');
});

// The percentage Glia computes for itself: read over total where the engine knows both,
// and for llama.cpp the engine's own console fraction, which arrives with no total.
test('the manager’s own percentage is carried, and clamped', async () => {
  clearProviderLiveCache();
  const out = await fetchProviderLive({ ...provider, id: 'glia-pct' }, {
    now: 9500,
    fetchImpl: async (url) => {
      if (String(url).endsWith('/api/health')) {
        return response({
          service: 'glia',
          state: 'working',
          phase: 'reading the prompt',
          model: 'Qwen4',
          prompt_read: 12288,
          prompt_total: null,
          prompt_cached: 0,
          prefill_pct: 85,
        });
      }
      return response('', { ok: false, status: 404 });
    },
  });
  assert.equal(out.state, 'prefill');
  assert.equal(out.read, 12288);
  assert.equal(out.total, 0, 'a null total is invented');
  assert.equal(out.prefillPct, 85);
});

test('a manager that says it is generating reads as thinking, not prefill', async () => {
  clearProviderLiveCache();
  const out = await fetchProviderLive({ ...provider, id: 'glia-gen' }, {
    now: 9100,
    fetchImpl: async (url) => {
      if (String(url).endsWith('/api/health')) {
        return response({ service: 'glia', state: 'working', phase: 'generating', prompt_read: 11010, prompt_total: 11010 });
      }
      return response('', { ok: false, status: 404 });
    },
  });
  assert.equal(out.state, 'generating');
  assert.equal(out.read, 11010);
  assert.equal(out.total, 11010);
});