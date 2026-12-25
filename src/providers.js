// Provider definitions: a type the Settings screen can offer, an id derived from
// the operator's own name, and one honest network call.
//
// Everything here is about *describing* a provider. Registration still happens in
// src/engines/opencode.js (one engine's business), and the key rule in
// src/config.js (one config's business) — this file is the part both the API and
// the tests can share without dragging an engine along.

/** The types the Settings screen offers. `opencode` is not one of them: the
 *  engine's own catalog is already registered and always will be, so a second
 *  copy would be the same models twice under a different name.
 *
 *  `llamacpp` is a *local* server too — it is the same kind of thing as `local`,
 *  reached over the same OpenAI chat API, and it differs only in how it answers
 *  questions about itself (`/props` instead of LM Studio's `/api/v0/models`). It is
 *  named for the dialect rather than for one product, because any wrapper around
 *  llama.cpp speaks it: llama-server, KoboldCpp, and the game-PC MoE engines. */
const ADDABLE_PROVIDER_TYPES = ['local', 'llamacpp', 'openai'];

/** Is this provider a server on this machine? `llamacpp` is one, and so is any
 *  address that points at localhost whatever it calls itself. */
export function isLocalProvider(provider) {
  return providerType(provider) === 'local';
}


/** Loopback, 0.0.0.0, or a private address (10/8, 172.16/12, 192.168/16, 169.254/16). */
export function isPrivateHost(url) {
  const host = String(url || '')
    .replace(/^[a-z]+:\/\//i, '')
    .split(/[/:?#]/)[0]
    .toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || host === '0.0.0.0' || host === '[::1]' || host === '::1') return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!v4) return false;
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  if (a === 127 || a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

/** What a provider *is*, from what it points at. A config written before types
 *  existed answers the same way the screen would, so nothing is lost by not
 *  having stored it. `llamacpp` is folded into `local`: every check downstream is
 *  about "a server on this machine", not about which dialect it speaks.
 *
 *  The address is asked first. A custom local runtime added as "openai" (a
 *  PolyStrata server on 127.0.0.1, 4 Nov) used to be classified by the stored
 *  type, so the Local LLM row and the window probe both ignored the one server
 *  that was answering. A localhost URL is a local server whatever the row says;
 *  the declared type still decides for every remote address. */
export function providerType(provider) {
  const declared = String(provider?.type || '').trim().toLowerCase();
  if (declared === 'llamacpp' || declared === 'local') return 'local';
  const url = String(provider?.baseURL || '');
  // This machine, or this network. A server on 192.168.1.20 is as much "yours" as one on
  // 127.0.0.1: it runs on hardware you own, at no cost per token, and the operator said
  // so plainly (9 Dec). Public addresses are cloud, whatever the row declares.
  if (isPrivateHost(url)) return 'local';
  if (ADDABLE_PROVIDER_TYPES.includes(declared)) return declared;
  return 'openai';
}

/** The declared type, kept for the screen. A stored `llamacpp` stays `llamacpp`;
 *  anything unrecognised becomes the kind it behaves as. */
export function declaredProviderType(provider) {
  const declared = String(provider?.type || '').trim().toLowerCase();
  if (ADDABLE_PROVIDER_TYPES.includes(declared)) return declared;
  return providerType(provider);
}

/**
 * A model's own display name, for the places that say "the model".
 *
 * The name is the operator's own entry on the provider row (or the provider's
 * label); the id is the fallback, because a name nobody can read is worse than the
 * id the catalog uses. Never invented: an unknown ref answers with its own last
 * segment, which is still the model's name in every catalog that exists.
 */
export function modelDisplayName(config, ref) {
  const text = String(ref || '').trim();
  if (!text) return '';
  const slash = text.indexOf('/');
  const providerId = slash > 0 ? text.slice(0, slash) : '';
  const modelId = slash > 0 ? text.slice(slash + 1) : text;
  const providers = config?.engine?.opencode?.providers || [];
  const provider = providers.find((p) => String(p?.id || '') === providerId);
  const model = (provider?.models || []).find((m) => String(m?.id || '') === modelId);
  return String(model?.name || modelId || '').trim();
}

/** A stable id from a display name: `DeepSeek (official)` -> `deepseek-official`.
 *  It is what a model ref is built from (`deepseek/deepseek-flash`), so it is
 *  chosen once, when the provider is created, and never derived again. */
export function providerId(name, taken = []) {
  const base =
    String(name || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'provider';
  const used = new Set((taken || []).map((t) => String(t).toLowerCase()));
  if (!used.has(base)) return base;
  for (let n = 2; n < 100; n += 1) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

const CONTEXT_KEYS = ['context_length', 'max_context_length', 'loaded_context_length', 'max_model_len', 'context_window'];

// Which of those describe what the server will *serve*, and which only describe the// model's ceiling. The difference matters: LM Studio's `max_context_length` is what
// the model could take, not what it was loaded at, and reporting it as a window is
// how a 42k model gets treated as a 262k one.
const LOADED_KEYS = ['loaded_context_length', 'n_ctx', 'context_length', 'max_model_len'];
// profile_context and max_context are what the Glia/Basalt family answers: one is what the
// profile file asks for, the other the ceiling it was built with. context is deliberately
// *not* read here — that one is the running engine's, and null until the model is loaded
// (the dev's note, 5 Dec).
const MAX_ONLY_KEYS = ['profile_context', 'max_context', 'max_context_length', 'context_window'];

/**
 * The window a list entry reports, wherever that server chose to put it.
 *
 * Three shapes are in the wild and each nests it differently: LM Studio puts
 * `loaded_context_length` at the top of each entry, vLLM puts `max_model_len`
 * there, and a llama.cpp-family server answers `/v1/models` with
 * `meta: { n_ctx }`. Reading only the top level meant a server that was saying
 * its window plainly was reported as having none — and for a local provider that
 * is a model with no window at all: no watchdog, and no limit handed to the
 * engine, which then budgets from a catalog that has never heard of it.
 *
 * `loadedOnly` is for the probe that decides what a run budgets from: there a
 * maximum is not an answer, so the keys that only describe the ceiling are skipped.
 */
function contextFrom(m, { loadedOnly = false } = {}) {
  if (!m || typeof m !== 'object') return 0;
  const keys = loadedOnly ? LOADED_KEYS : [...LOADED_KEYS, ...MAX_ONLY_KEYS];
  const pick = (holder) => {
    for (const key of keys) {
      const n = Number.parseInt(holder[key], 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return 0;
  };
  const top = pick(m);
  if (top) return top;
  // OpenRouter and OpenCode Zen describe the window as `limit: { context, output }`,
  // and it is the only place they say it. Miss it and a 1M model is read as
  // whatever the engine's shipped catalog remembers — measured 7 Nov: oc-go's
  // `deepseek-v4.1-flash` is 1M at the provider and 200k in the binary, so the
  // Architect was budgeted 200k while the model it was talking to had 1M.
  //
  // Not in `loadedOnly`: that probe asks what a local server has *reserved*, and
  // this key is a ceiling.
  if (!loadedOnly && m.limit && typeof m.limit === 'object') {
    const n = Number.parseInt(m.limit.context, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  for (const nested of [m.meta, m.status, m.default_generation_settings]) {
    if (!nested || typeof nested !== 'object') continue;
    const n = pick(nested);
    if (n) return n;
  }
  return 0;
}

/** Ollama's native list is at `/api/tags`, and its base URL is usually given with
 *  the OpenAI `/v1` on the end. Both spellings land on the same place here. */
function ollamaTagsUrl(root) {
  return `${root.replace(/\/v1$/i, '')}/api/tags`;
}

/**
 * Ask a server what it serves. `POST /api/providers/models` in the Settings
 * screen is this function, and it is the only place Synapse contacts a provider
 * outside a turn — because the operator pressed a button, exactly like the
 * engine update check. Nothing here is periodic and nothing runs at boot.
 *
 * Two list formats exist in the wild and both are worth trying: the OpenAI
 * `/models` (LM Studio, vLLM, most of the paid vendors) and Ollama's `/api/tags`.
 * `format` only chooses which is tried first — a server that answers the other
 * one is still understood, so the operator does not have to know which it is.
 *
 * The answer is normalised to what the models editor needs (an id, a readable
 * name, a window when the server offers one) and an error is returned as a
 * sentence, never as a stack trace. The API key is never echoed back.
 */
export async function fetchProviderModels({ baseURL, apiKey, format, type } = {}, { fetchImpl = fetch, timeoutMs = 8000, windows = true } = {}) {
  const root = String(baseURL || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(root)) return { ok: false, models: [], error: 'The server URL must start with http:// or https://.' };
  const key = String(apiKey || '').trim();
  const openAiUrl = `${root}/models`;
  const tagsUrl = ollamaTagsUrl(root);
  const order = format === 'ollama' ? [tagsUrl, openAiUrl] : [openAiUrl, tagsUrl];
  const notes = [];

  for (const url of order) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetchImpl(url, {
        headers: {
          accept: 'application/json',
          ...(key ? { authorization: `Bearer ${key}` } : {}),
        },
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        const detail = firstLine(text);
        notes.push(`answered ${res.status} at ${label(url)}${detail ? ` ("${detail}")` : ''}`);
        continue;
      }
      let body;
      try { body = JSON.parse(text); } catch {
        notes.push(`answered something that is not JSON at ${label(url)}`);
        continue;
      }
      const models = normaliseList(body);
      if (!models.length) {
        notes.push(`listed no models at ${label(url)}`);
        continue;
      }
      // A local runtime knows the window of the model it has *loaded* — LM
      // Studio answers /api/v0/models with loaded_context_length. An unloaded
      // model reports none, and guessing its maximum would be a bigger lie than
      // saying nothing: the watchdog would never compact and the server would
      // truncate. So only the loaded length is taken — and it wins over any
      // maximum the list itself offered, because a maximum is not a window.
      if (type === 'local' && windows) {
        const windows = await probeLoadedWindows(root, fetchImpl, timeoutMs);
        if (windows.size) {
          for (const m of models) {
            // `*` is the single loaded model a /props server reports; loadedFor
            // decides whether it can be about *this* id (see its comment).
            const known = loadedFor(windows, String(m.id || '').trim(), models.length);
            if (known) m.context = known;
            else delete m.context;
          }
        }
      }
      return { ok: true, models, error: '' };
    } catch (err) {
      notes.push(
        err?.name === 'AbortError'
          ? `did not answer within ${Math.round(timeoutMs / 1000)} seconds`
          : err?.cause?.code === 'ECONNREFUSED'
            ? 'refused the connection (nothing is listening there)'
            : `failed with ${firstLine(err?.message || String(err))}`,
      );
      // A refused connection will be refused at the other endpoint too.
      if (err?.cause?.code === 'ECONNREFUSED') break;
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, models: [], error: sentence(notes) };
}

/**
 * Every window a local runtime reports as *loaded*, by model id.
 *
 * Several answers exist and a server has whichever it has, so all of them are
 * tried against one shared deadline — this runs at boot, and a provider that
 * cannot be reached must cost the start-up a second at most, not three:
 *
 *   /api/v0/models   LM Studio   — `loaded_context_length` per model
 *   /props           llama.cpp   — `default_generation_settings.n_ctx` for the one
 *                                  model it has loaded, named by `model_alias`
 *   /v1/models       a wrapper   — `meta.n_ctx`, via contextFrom
 *
 * Only what the server has *reserved* is taken. `max_context_length` is what the
 * model could take; a model nobody loaded has been given no window at all, and
 * guessing one would have the watchdog wait for a limit the server never had.
 */
async function probeLoadedWindows(root, fetchImpl, timeoutMs) {
  const windows = new Map();
  const base = root.replace(/\/v1$/i, '');
  const deadline = Date.now() + Math.max(200, Number(timeoutMs) || 1500);

  const get = async (path) => {
    const left = deadline - Date.now();
    if (left < 150) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), left);
    timer.unref?.();
    try {
      const res = await fetchImpl(`${base}${path}`, {
        headers: { accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return JSON.parse(await res.text());
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  // LM Studio first: it reports a window for every loaded model at once, and its
  // answer is the most precise of the three.
  const lm = await get('/api/v0/models');
  const lmList = Array.isArray(lm?.data) ? lm.data : Array.isArray(lm?.models) ? lm.models : [];
  for (const m of lmList) {
    const id = String(m?.id || m?.model_key || '').trim();
    const n = Number.parseInt(m?.loaded_context_length, 10);
    if (id && Number.isFinite(n) && n > 0) windows.set(id, n);
  }
  if (windows.size) return windows;

  // The server's own list, which may carry a window for *every* model it serves.
  // This is the most precise answer for the models that are not loaded, and it used
  // to be asked last: a /props server answers for the one model it has loaded, the
  // code returned there, and a provider serving four models had all four measured as
  // the loaded one (7 Nov — the 200k model read 127K in the picker while the
  // server's own list said 204800).
  const list = await get('/v1/models');
  const entries = Array.isArray(list?.data) ? list.data : Array.isArray(list?.models) ? list.models : [];
  for (const m of entries) {
    const id = String(m?.id || m?.model || m?.name || '').trim();
    if (!id) continue;
    // A row that says it is the loaded one, and carries the running `context`, is the
    // exact measurement for that id. A local manager marks it this way and leaves
    // `context` null until it is loaded (Glia's own rule, 6 Dec); the explicit loaded
    // keys still win when present. Without this a 700K model was read as the engine's
    // 200K default, because `/props` named the model by its file alias and not its id.
    const status = typeof m?.status === 'object' ? m.status?.value : m?.status;
    const running = /^(loaded|running|active|generating)$/i.test(String(status || '').trim())
      ? Number.parseInt(m?.context, 10)
      : 0;
    const n = Number.isFinite(running) && running > 0 ? running : contextFrom(m, { loadedOnly: true });
    if (n > 0) windows.set(id, n);
  }

  // Then llama.cpp's own endpoint, asked even when the list answered: it names the
  // model the server has *loaded* and the window it is really running with. That can
  // differ from the size the model file declares — a server started with a smaller
  // `-c` — and when it does, the loaded number is the true one for that model.
  const props = await get('/props');
  const alias = String(props?.model_alias || '').trim();
  const ctx = Number.parseInt(props?.default_generation_settings?.n_ctx, 10);
  if (Number.isFinite(ctx) && ctx > 0) {
    if (alias) windows.set(alias, ctx);
    // Recorded under `*` as well, for the case where the server did not name the
    // model. `alias` rides along on the map so a caller can tell "this is the model
    // the server has" from "this is some other id in the same list" — the difference
    // that matters at the call sites, and the bug when it is ignored (6 Nov).
    windows.set('*', ctx);
    windows.alias = alias;
  }
  return windows;
}

/**
 * The window this provider has loaded for one of its models, or 0.
 *
 * `*` is a fact about the single model a /props server has loaded. It may stand in
 * for that model when the server did not name it (and the provider offers one
 * model, so there is nothing else it could be about), or when the id *is* the name
 * it gave. It may never stand in for a different id in the same list: applied to
 * all four PolyStrata rows it stamped the loaded 126k onto the 200k model, the
 * corner read "150K/127K ctx" and every run on that model budgeted and compacted
 * for a window it did not have (6 Nov).
 */
function loadedFor(windows, id, count) {
  const exact = windows.get(id);
  if (exact) return exact;
  // One model in the list: the server's loaded model *is* that model, whatever it
  // calls it, so `*` is the right answer.
  if (count <= 1) return windows.get('*') || 0;
  // Several: `*` is a fact about the one the server named, and it is already in the
  // map under that name. Any other id is a different model whose loaded window
  // nobody has measured — and guessing it is the bug.
  return 0;
}

/**
 * Every window a local runtime reports as *loaded*, by model id. One request.
 *
 * This is the number that matters, and it is the runtime's, not this app's: LM
 * Studio loads a model at whatever context the operator picked over there, and
 * the engine's own compaction rule is a function of the number the engine was
 * told. Empty when the server is not LM Studio or is not answering.
 */
export async function providerLoadedWindows({ baseURL } = {}, { fetchImpl = fetch, timeoutMs = 1500 } = {}) {
  const root = String(baseURL || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(root)) return new Map();
  return probeLoadedWindows(root, fetchImpl, timeoutMs);
}

/**
 * The window a local server has *actually loaded* for one model, or 0 when it
 * cannot say. Asked at run start, per model, so it must be one cheap request.
 *
 * This is the check that would have saved Shift Test 2: the operator changed the
 * context in LM Studio to 16k while Synapse still believed the 39k in its config,
 * and a 17.7k request was refused by the server mid-task.
 */
export async function providerLoadedWindow({ baseURL, model, models = 1 }, opts = {}) {
  const windows = await providerLoadedWindows({ baseURL }, opts);
  const wanted = String(model || '').trim();
  // `models` is how many the provider offers. A caller that does not know says 1,
  // which keeps the lenient answer: a server with one model can only have that one
  // loaded, whatever it calls it. A caller that knows there are several gets the
  // strict one — the window belongs to the model the server named (see loadedFor).
  return loadedFor(windows, wanted, Number(models) || 1);
}

/**
 * Is this local server answering right now?
 *
 * One GET to the models endpoint, which every OpenAI-compatible server has, and
 * a timeout short enough that a dead port cannot hold the sidebar. It is a
 * question about *now*, not about configuration: a server can be registered and
 * off, which is the case the operator keeps hitting - they turn one on and want
 * to know whether Synapse can see it.
 */
export async function providerUp(provider, { fetchImpl = fetch, timeoutMs = 3000 } = {}) {
  const root = String(provider?.baseURL || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(root)) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${root}/models`, { signal: ctrl.signal });
    return Boolean(res?.ok);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Put what the local runtimes have loaded into the config, and say what changed.
 *
 * Called once at boot, before the engine is handed its config: a window typed
 * into a form is a claim, and this is the measurement that outranks it. Two
 * things follow from doing it here rather than in the UI — nobody has to retype
 * a number when they reload a model, and the engine is *told* the same window the
 * watchdog uses, so its own compaction point is not 18k below ours.
 *
 * A server that is not answering changes nothing: the last known window stands.
 */
/**
 * What every provider serves, asked once at boot, before the engine is configured.
 *
 * The engine is handed its provider definitions at start and reads them once, so a
 * model discovered after that start cannot run until the next restart. That is why
 * this is not a background task: it has to finish before `engine.start()`, under one
 * short deadline shared by every provider.
 *
 * The answer is authoritative for *ids*: a model the provider no longer lists is
 * removed, because a role pointing at it would fail silently at the next run and the
 * operator needs to see that now, not tonight. What is *kept* is the operator's own
 * entry for a model that survives — its name, its window, its output ceiling — since
 * a `/models` listing is not a measurement.
 *
 * A provider that does not answer keeps its list exactly as it was. So does one that
 * answers with nothing usable: an empty list must never be read as "no models here".
 * Both are reported, so the page can say which lists are the old ones.
 */
export async function syncProviderModels(config, { fetchImpl = fetch, timeoutMs = 3000, keyFor = (p) => p?.apiKey } = {}) {
  const providers = config?.engine?.opencode?.providers;
  if (!Array.isArray(providers) || !providers.length) {
    return { changed: false, failed: [], added: 0, removed: 0, removedIds: [] };
  }
  const deadlineAt = Date.now() + Math.max(250, Number(timeoutMs) || 3000);
  const answers = await Promise.all(
    providers.map(async (p) => {
      const root = String(p?.baseURL || '').trim();
      if (!/^https?:\/\//i.test(root)) return { p, ok: false, models: [], error: 'No address.' };
      const left = deadlineAt - Date.now();
      if (left < 100) return { p, ok: false, models: [], error: 'The shared 3-second deadline ran out.' };
      try {
        // The deadline is enforced here, not trusted to the fetch: an implementation
        // that ignores the abort signal must not be able to hold the boot open. This
        // raced a real `fetch` in a test and lost — the whole sync hung on a promise
        // that never settled.
        let timer = null;
        const late = new Promise((resolve) => {
          timer = setTimeout(
            () => resolve({ ok: false, models: [], error: 'No answer before the deadline.' }),
            Math.max(1, left),
          );
        });
        const answer = await Promise.race([
          fetchProviderModels(
            { baseURL: root, apiKey: keyFor(p), format: p?.format, type: providerType(p) },
            // No window probe here: that is the boot measurement's job, and a list
            // query must stay one request per provider.
            { fetchImpl, timeoutMs: left, windows: false },
          ),
          late,
        ]);
        clearTimeout(timer);
        return { p, ok: answer.ok, models: answer.models || [], error: answer.error || '' };
      } catch (err) {
        return { p, ok: false, models: [], error: String(err?.message || err) };
      }
    }),
  );

  const failed = [];
  const updated = [];
  const removedIds = [];
  let added = 0;
  let removed = 0;
  let changed = false;
  for (const { p, ok, models, error } of answers) {
    if (!ok || !models.length) {
      failed.push({ id: String(p?.id || ''), name: String(p?.name || p?.id || 'a provider'), error: String(error || 'It listed no models.') });
      continue;
    }
    const before = Array.isArray(p.models) ? p.models : [];
    const byId = new Map(before.map((m) => [String(m.id || ''), m]));
    const next = [];
    let gained = 0;
    for (const m of models) {
      const id = String(m.id || '').trim();
      if (!id) continue;
      const old = byId.get(id);
      // A survivor keeps the operator's entry; the provider only decides that it is
      // still served, and what its default name is when the entry has none.
      next.push(old ? { ...old, name: old.name || m.name || id } : { id, name: m.name || id });
      if (!old) gained += 1;
    }
    if (!next.length) {
      failed.push({ id: String(p?.id || ''), name: String(p?.name || p?.id || 'a provider'), error: 'It listed no usable models.' });
      continue;
    }
    const kept = new Set(next.map((m) => String(m.id)));
    let lost = 0;
    for (const old of before) {
      if (kept.has(String(old.id || ''))) continue;
      lost += 1;
      removedIds.push(`${p?.id || '?'}/${old.id}`);
    }
    const sameIds = before.length === next.length && before.every((m) => kept.has(String(m.id)));
    if (!sameIds) changed = true;
    // A provider that answered with exactly what it had is not news: it is named in
    // the notice only when something was gained or lost.
    if (gained || lost) {
      updated.push({ id: String(p?.id || ''), name: String(p?.name || p?.id || 'a provider'), added: gained, removed: lost });
    }
    added += gained;
    removed += lost;
    p.models = next;
  }
  return { changed, failed, updated, added, removed, removedIds, at: Date.now() };
}

export async function measureLocalWindows(config, { fetchImpl = fetch, timeoutMs = 1500 } = {}) {
  const providers = config?.engine?.opencode?.providers;
  if (!Array.isArray(providers)) return [];
  const changes = [];
  for (const p of providers) {
    if (providerType(p) !== 'local') continue;
    const windows = await providerLoadedWindows(p, { fetchImpl, timeoutMs });
    if (!windows.size) continue;
    for (const m of Array.isArray(p.models) ? p.models : []) {
      const loaded = loadedFor(windows, String(m.id || '').trim(), (p.models || []).length);
      if (!loaded) continue;
      const from = Number(m.context) || 0;
      if (from === loaded) continue;
      m.context = loaded;
      changes.push({ ref: `${p.id || 'local'}/${m.id}`, from, to: loaded });
    }
  }
  return changes;
}

/** The endpoint as the operator sees it: /models or /api/tags. */
function label(url) {
  try { return new URL(url).pathname; } catch { return url; }
}

function normaliseList(body) {
  const list = Array.isArray(body?.data)
    ? body.data
    : Array.isArray(body?.models)
      ? body.models
      : Array.isArray(body)
        ? body
        : [];
  return list
    .map((m) => {
      // Ollama tags carry `name` and `model`; OpenAI carries `id`.
      const id = String(typeof m === 'string' ? '' : m?.id || m?.name || m?.model || '').trim();
      if (!id) return null;
      // A bare string entry names a model and nothing else.
      const name = String(typeof m === 'string' ? '' : m?.name || m?.display_name || '').trim();
      const context = typeof m === 'string' ? 0 : contextFrom(m);
      // The output ceiling rides in the same shape (`limit.output`), and the model
      // editor has a field for it — so a provider that states it is recorded rather
      // than left to the engine's catalog. Only what the server said, never a guess.
      const output = typeof m === 'string' ? 0 : Number.parseInt(m?.limit?.output, 10) || 0;
      // Thinking levels the server reports for this model, highest first (`thinking` on a
      // Glia row, `rungs` from its /api/thinking). Stored **lowest first**, the way the
      // page's three-chevron rule counts them: last is the strongest, so three chevrons is
      // that one. Only what the server said; a model with none is left with none.
      const said = typeof m === 'string' ? [] : Array.isArray(m?.thinking) ? m.thinking : Array.isArray(m?.rungs) ? m.rungs : [];
      const efforts = said
        .map((word) => String(word || '').trim())
        .filter(Boolean)
        .reverse();
      return {
        id,
        name: name || id,
        context,
        ...(output > 0 ? { output } : {}),
        ...(efforts.length ? { efforts } : {}),
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * The thinking levels a local server reports for **one model**, highest first.
 *
 * Two shapes are in the wild and the same server can offer either: a dedicated route
 * (`/api/thinking?model=<id>` answering `rungs`) and a field on the model list row
 * (`thinking`). Both are read, the dedicated route first because it is the one built to
 * answer the question. `known` says whether the server *answered*: a model it lists with no
 * levels is one Synapse has no control over — not the same as a server that said nothing,
 * and not a claim that the model cannot think (7 Dec).
 */
export async function fetchModelThinking({ baseURL, apiKey } = {}, modelId, { fetchImpl = fetch, timeoutMs = 4000 } = {}) {
  const root = String(baseURL || '').trim().replace(/\/+$/, '');
  const id = String(modelId || '').trim();
  if (!/^https?:\/\//i.test(root) || !id) return { levels: [], known: false };
  const origin = root.replace(/\/v1$/i, '');
  const read = async (url) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetchImpl(url, {
        headers: { accept: 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return JSON.parse(await res.text());
    } catch {
      // A server that does not answer this route is not an error: the next shape is tried.
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const words = (value) => (Array.isArray(value) ? value.map((w) => String(w || '').trim()).filter(Boolean) : []);

  const dedicated = await read(`${origin}/api/thinking?model=${encodeURIComponent(id)}`);
  // The route names the model it answered about; an answer for another model is not this
  // one's ladder. Its `rungs` array is the answer even when it is empty.
  if (dedicated && Array.isArray(dedicated.rungs) && String(dedicated.model || id) === id) {
    return { levels: words(dedicated.rungs), known: true };
  }

  const list = await read(`${root}/models`);
  const rows = Array.isArray(list?.data) ? list.data : Array.isArray(list?.models) ? list.models : [];
  const row = rows.find((m) => String(m?.id || m?.name || m?.model || '') === id);
  const said = Array.isArray(row?.thinking) ? row.thinking : Array.isArray(row?.rungs) ? row.rungs : null;
  if (said) return { levels: words(said), known: true };
  return { levels: [], known: false };
}

/** The levels alone, for a caller that does not care whether the server answered. */
export async function fetchModelLevels(options, modelId, opts) {
  return (await fetchModelThinking(options, modelId, opts)).levels;
}

/**
 * The card's variants, from the levels a server reported (highest first).
 *
 * `off` is the switch, never a rung (Glia's own words, 5 Dec): a model that declares one
 * level is an on/off thinking model, so the card offers off beside that level and the
 * operator can turn it off. A model that declares several keeps its ladder, and one that
 * declares none gets no control at all (7 Dec).
 *
 * When the engine's variants are supplied, the reported rungs are translated to the
 * engine selectors that carry them (`mappedThinkingLevels`); the card keeps the provider's
 * words as labels. The engine is not asked to accept a provider word as a variant id.
 */
export function thinkingVariants(levels, engineVariants = null) {
  const list = Array.isArray(levels) ? levels.map((w) => String(w || '').trim()).filter(Boolean) : [];
  if (!list.length) return [];
  const mapped = Array.isArray(engineVariants) ? mappedThinkingLevels(list, engineVariants) : list.map((word) => ({ word, engine: word }));
  const ascending = [...mapped].reverse().map(({ word }) => ({ id: word, label: word }));
  return ascending.length === 1 ? [{ id: 'off', label: 'off' }, ...ascending] : ascending;
}

/** The ids in a variant list, whether the list carries strings or `{ id }` entries. */
export function variantIdsOf(variants) {
  return Array.isArray(variants)
    ? variants.map((v) => String((typeof v === 'string' ? v : v?.id) || '').trim()).filter(Boolean)
    : [];
}

/** Engine variants with their selector id and provider-facing label, strongest last. */
function engineEfforts(variants) {
  return (Array.isArray(variants) ? variants : [])
    .map((v) => {
      const id = String((typeof v === 'string' ? v : v?.id) || '').trim();
      const label = String(
        typeof v === 'string' ? v : v?.label || v?.settings?.reasoningEffort || id,
      ).trim();
      return id ? { id, label: label || id } : null;
    })
    .filter(Boolean);
}

/**
 * Provider rungs translated to the engine variant selectors that carry them.
 *
 * The two sides describe the same strength ladder in different vocabularies. Glia reports
 * a model's own rungs (`xhigh, high, low`); the engine advertises selectors (`low,
 * medium, high`) whose `reasoningEffort` settings its provider translates. The selector is
 * what the engine validates and receives; the provider word is what the card shows.
 *
 * Walk the provider's ladder strongest first. A rung whose own label is still available
 * takes that selector; otherwise it takes the strongest unused selector. That keeps exact
 * labels where they are unambiguous and translates the rest by position. Examples:
 * Qwen4 `xhigh/high/low` -> engine `high/medium/low`; Qwen3.8 `xhigh/medium/low` ->
 * engine `high/medium/low`. A lower rung beyond the engine's count still keeps its exact
 * selector when one exists. No provider word is invented or sent as an engine id.
 *
 * Returns highest-first `{ word, engine }` entries. With no engine variants on file the
 * provider words are left alone, as before.
 */
export function mappedThinkingLevels(levels, engineVariants) {
  const reported = Array.isArray(levels)
    ? levels.map((now) => String(now || '').trim()).filter(Boolean)
    : [];
  if (!reported.length) return [];
  const variants = engineEfforts(engineVariants);
  if (!variants.length) return reported.map((word) => ({ word, engine: word }));
  const strongestFirst = [...variants].reverse();
  const used = new Set();
  const mapped = [];
  for (const word of reported) {
    const lower = word.toLowerCase();
    const same = (v) => v.id.toLowerCase() === lower || v.label.toLowerCase() === lower;
    let pick = strongestFirst.find((v) => !used.has(v.id) && same(v));
    if (!pick) pick = strongestFirst.find((v) => !used.has(v.id));
    if (!pick) {
      // More provider rungs than engine selectors: an extra lower rung may still have an
      // exact selector (the card's top-three window hides it; a saved value can name it).
      pick = strongestFirst.find(same);
      if (!pick) continue;
    }
    if (!used.has(pick.id)) used.add(pick.id);
    mapped.push({ word, engine: pick.id });
  }
  return mapped;
}

/**
 * Which level to send: the saved one when the model has it, otherwise the strongest the
 * server reports. Never a word the model does not have — the provider passes requests
 * through unchanged, so an invented level is the engine's refusal, not a hint.
 *
 * `off` is not a level and is never listed: it is the switch that turns thinking off, and a
 * thinking-capable model takes it however short its ladder is. It used to be replaced by the
 * strongest rung, which is why "off" could never be chosen.
 */
export function pickLevel(levels, wanted) {
  const want = String(wanted || '').trim();
  const list = Array.isArray(levels) ? levels.filter(Boolean) : [];
  if (!want) return { word: '', replaced: false };
  if (want === 'off') return { word: 'off', replaced: false };
  if (!list.length) return { word: want, replaced: false }; // nothing reported: leave it alone
  if (list.includes(want)) return { word: want, replaced: false };
  return { word: list[0], replaced: true };
}

/**
 * Every model's thinking levels, from one call to a local server's model list.
 *
 * One request instead of one per model: the catalog asks about all of them at once, and a
 * local server answers `thinking` on each row, highest first. Keyed by model id; an empty map
 * means it said nothing about any of them.
 */
export async function fetchProviderLevels({ baseURL, apiKey } = {}, { fetchImpl = fetch, timeoutMs = 4000 } = {}) {
  const root = String(baseURL || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(root)) return new Map();
  // A local app answers two lists: the OpenAI-shaped one at `/v1/models`, which carries the
  // windows, and its own at `/api/models`, which carries the thinking levels. The dedicated
  // one is asked first; the other is the fallback for a server that has only one list.
  const origin = root.replace(/\/v1$/i, '');
  const urls = [...new Set([`${origin}/api/models`, `${root}/models`])];
  for (const url of urls) {
    const map = await readLevels(url, { apiKey, fetchImpl, timeoutMs });
    if (map.size) return map;
  }
  return new Map();
}

async function readLevels(url, { apiKey, fetchImpl, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, {
      headers: { accept: 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      signal: controller.signal,
    });
    if (!res.ok) return new Map();
    const body = JSON.parse(await res.text());
    const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
    const out = new Map();
    for (const row of rows) {
      const id = String(row?.id || row?.name || row?.model || '').trim();
      const said = row?.thinking || row?.rungs;
      if (!id || !Array.isArray(said)) continue;
      // An empty array is an answer: the server lists the model and declares no levels, so
      // Synapse has no control over its thinking. Keeping it in the map (with no words) is
      // what tells that apart from a model this list never mentioned.
      out.set(id, said.map((w) => String(w || '').trim()).filter(Boolean));
    }
    return out;
  } catch {
    // A server that does not answer this list is not a verdict: the next one is tried.
    return new Map();
  } finally {
    clearTimeout(timer);
  }
}


function sentence(notes) {
  const unique = [...new Set(notes)];
  if (!unique.length) return 'The server did not answer.';
  const said = unique.length === 1 ? unique[0] : `${unique.slice(0, -1).join('; ')}; and ${unique[unique.length - 1]}`;
  return `The server ${said}.`.replace(/^The server ([a-z])/, (_, c) => `The server ${c}`);
}

function firstLine(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 160);
}
