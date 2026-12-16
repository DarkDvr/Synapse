// The number in the role card's corner: how fast the model is writing, and how
// much of its window the last prompt filled.
//
// Both come from the stream itself, never from the engine's timestamps — the
// measurement and the reasons are in the block below, which is why it is one file:
// the maths, the memory of the current step and the paint of the card all describe
// one number.
import { state } from './state.js';
import { EV } from './events.js';
import { addRecentStep, addSample, rateOf, recentRateOf, stepRateOf } from './rate.js';
import { api } from './api.js';
import { isLocalServer } from './settings-data.js';
import { isBusy } from './projects.js';
import { clearRoleRate, getRoleRate, loadRoleRates, rememberRoleRate, roleRateKey } from './role-rate-store.js';
import { compactionView, compactionVisible } from './compaction-lifecycle.js';

// Five things this file needs from app.js: the folder key, the run on screen, the
// model behind a ref, the role's selection, and the token formatter. Wired at boot.
const wired = {
  dirKey: (dir) => String(dir || '').toLowerCase(),
  currentRun: () => null,
  currentProject: () => null,
  modelByRef: () => null,
  selectionFor: () => ({ ref: '' }),
  fmtTokens: (n) => String(n),
};

/** The open project, or the live run's folder when a card is being painted. */
const projectDir = () => wired.currentProject?.()?.directory || wired.currentRun?.()?.dir || '';
const modelFor = (role) => {
  try { return wired.selectionFor(role)?.ref || ''; } catch { return ''; }
};

/** Boot-time restore; tests call this with their own storage. */
export function loadRateMemory(storage) {
  return loadRoleRates(storage);
}

/** Hand this module the five things that live in app.js. Called once, at boot. */
export function rateViewWiring(fns) {
  Object.assign(wired, fns);
}

// Tokens per second, from the stream itself.
//
// The only interval that excludes everything that is not writing is the one
// between the first piece of a step and its last. The engine's own timestamps do
// not give that: `time.created` is stamped before the engine assembles the
// request, so a turn the model server clocked at 72.8 tok/s reads 28 here once
// the transcript is 97k tokens, and the error grows as the run does. Measured
// 27 Oct against the provider's own log.
//
// One step is still a noisy sample — a small tool-call step is mostly overhead —
// so the card shows the run's average: every measured step's written tokens over
// the sum of those steps' streaming windows. It settles within a few steps and
// then barely moves, which is what a rate on a card is for.
const deltaWindow = new Map(); // sessionId -> { first, last }
const usageTotals = new Map(); // dirKey -> tokens written so far in this run
const sessionTotals = new Map(); // sessionId -> tokens written so far, whoever owns it
const sessionRates = new Map(); // sessionId -> { tokens, ms, at } — a rate that keeps
const stepStarts = new Map(); // sessionId -> when the engine opened the step
const stepTools = new Set(); // sessions whose step has a tool call (not pure writing)

/**
 * The engine has opened a new step. The rate uses this only as a sanity bound:
 * a provider that buffers the whole step can make the delta window a small
 * fraction of the real writing time.
 */
export function noteStepStart(sessionId, at = Date.now()) {
  if (!sessionId) return;
  stepStarts.set(sessionId, at);
  stepTools.delete(sessionId);
}

/** The denominator for a step's rate. See the measurement below. */
export function writingWindowMs(windowMs, stepMs, toolStep = false) {
  const w = Number(windowMs) || 0;
  const s = Number(stepMs) || 0;
  if (!w) return 0;
  // A window under half the step is not a measurement of the writing; it is the
  // part of the step a buffered stream happened to expose. A tool's own running
  // time is the exception, and keeps its shorter window.
  if (!toolStep && s > w * 2) return s;
  return w;
}

/**
 * Add one step's writing to a session's tally and keep the resulting rate.
 *
 * The Architect's own session is measured here too: its usage event is the same one a
 * worker sends, and before this only the worker's went anywhere, so the Architect card
 * could show a window and never a speed (16 Nov).
 */
function measureSession(sessionId, ev, { consumeWindow = true } = {}) {
  if (!sessionId) return null;
  const tokens = ev.raw?.data?.tokens;
  if (!tokens) return null;
  const written = (Number(tokens.output) || 0) + (Number(tokens.reasoning) || 0);
  const w = deltaWindow.get(sessionId);
  // The worker's own path reads the same window after this, so it is left in place for
  // it to consume: deleting it here made the card's sample vanish (16 Nov).
  if (consumeWindow) deltaWindow.delete(sessionId);
  const prev = sessionTotals.get(sessionId);
  // A total that went backwards is a session that started again (or a stream that was
  // reset): this step is the new baseline, not a sample from a negative gap.
  if (prev === undefined || written < prev) {
    sessionTotals.set(sessionId, written);
    stepStarts.delete(sessionId);
    stepTools.delete(sessionId);
    return null;
  }
  sessionTotals.set(sessionId, written);
  if (written === prev) return null;
  const started = stepStarts.get(sessionId);
  const toolStep = stepTools.has(sessionId);
  stepStarts.delete(sessionId);
  stepTools.delete(sessionId);
  // The delta window is the model's writing time, but some servers buffer a whole
  // step and release it at the end: the window then covers only the last burst,
  // while the step took twenty minutes. When the window is less than half the step
  // and no tool ran, the step's own clock is the honest denominator. A tool step
  // keeps the delta window, because the tool's execution is not model writing.
  const stepMs = started ? Math.max(0, Date.now() - started) : 0;
  const ms = writingWindowMs(w ? w.last - w.first : 0, stepMs, toolStep);
  if (!ms || ms < 400) return null;
  const step = written - prev;
  const rec = sessionRates.get(sessionId) || { tokens: 0, ms: 0, at: 0 };
  const tally = addSample({ tokens: rec.tokens, ms: rec.ms }, { written: step, ms });
  rec.tokens = tally.tokens;
  rec.ms = tally.ms;
  rec.at = Date.now();
  sessionRates.set(sessionId, rec);
  return rec;
}

/**
 * The words for a rate, or nothing while there is no sample yet.
 *
 * Deliberately blind to the reading's age: a figure the operator has seen should not
 * disappear because a turn went quiet (16 Nov). A stale reading is marked in the
 * tooltip, not removed from the line.
 */
export function rateText(rec) {
  // A provider's own counter may be below the tally's floor (a slow local model
  // still writes a real 20 tok/s), so a stored rate wins over one derived from a tally.
  if (Number(rec?.tps)) return `${Math.round(Number(rec.tps))} tok/s`;
  const tps = Array.isArray(rec?.samples) && rec.samples.length ? recentRateOf(rec.samples) : rateOf(rec);
  return tps ? `${tps} tok/s` : '';
}

/** The last rate this session was measured at, however long ago that was. */
export function sessionRate(sessionId) {
  return sessionRates.get(sessionId) || null;
}

/** The provider behind a model ref, from the page's own config. */
function providerFor(ref) {
  const id = String(ref || '').split('/')[0];
  if (!id) return null;
  return (state.config?.engine?.opencode?.providers || [])
    .find((p) => String(p?.id || '') === id) || null;
}

/**
 * A model whose provider is a cloud endpoint: it has no local server to ask for
 * a rate, and its stream's usage event carries per-step tokens rather than a
 * session total. Its speed comes only from the engine's finished steps.
 */
function isCloudModel(ref) {
  const provider = providerFor(ref);
  return Boolean(provider) && !isLocalServer(provider);
}

/** Is a person holding this session — a question or a permission card? */
const waitingOn = (sessionId) => Boolean(sessionId) && (
  (state.forms || []).some((form) => form.sessionId === sessionId) ||
  (state.permissions || []).some((perm) => perm.sessionId === sessionId));

/**
 * The roles a live provider poll is for: whoever is working, on a server this
 * machine owns. A cloud model has no such endpoint; its rate comes from the stream.
 */
function liveTargets() {
  const out = [];
  const dir = projectDir();
  const add = (role, model) => {
    if (!role || !model || out.some((t) => t.role === role)) return;
    const provider = providerFor(model);
    if (!provider || !isLocalServer(provider)) return;
    out.push({ role, dir, model, provider });
  };
  const run = wired.currentRun();
  if (run) {
    if (!waitingOn(run.workerId)) add(run.role, run.model || modelFor(run.role));
  } else if (state.sessionId && !waitingOn(state.sessionId) && (state.busy === true || isBusy(state.sessionId))) {
    add('architect', modelFor('architect'));
  }
  return out;
}

let lastTarget = null;

/**
 * Ask a local server for its own speed, and keep it on the card.
 *
 * The ladder is the server's (src/provider-live.js): the live rate while it is
 * generating, then the last finished request, then the recent median. This function
 * only records the answer; a reading already on the card is never cleared by a poll
 * that has nothing newer to say.
 */
export async function pollLiveRate({ final = false } = {}) {
  const targets = liveTargets();
  if (targets.length) lastTarget = targets[0];
  // The final poll happens as the turn ends, when nothing is "working" any more: it
  // asks the same provider once more for the request that just finished.
  const list = final && lastTarget ? [lastTarget] : targets;
  if (!list.length) return false;
  let painted = false;
  for (const target of list) {
    let out = null;
    try {
      out = await api('GET', `/api/providers/live?id=${encodeURIComponent(target.provider.id)}`);
    } catch { out = null; }
    if (!out?.ok) continue;
    const tps = Number(out.tokPerSec) || 0;
    if (!tps) continue;
    rememberRoleRate(target.dir, target.role, target.model, {
      tps,
      at: Date.now(),
      source: String(out.tokSource || ''),
      phase: String(out.livePhase || ''),
    });
    painted = true;
  }
  if (painted) paintRates();
  return painted;
}

// Steps already measured from the transcript: a load re-reads the whole chat, and the
// same step must not be added twice.
const measuredSteps = new Set();

/** Tokens and time across a window of steps, for the store's legacy fields too. */
function totalsOf(samples) {
  let tokens = 0;
  let ms = 0;
  for (const s of samples) {
    tokens += Number(s?.written) || 0;
    ms += Number(s?.ms) || 0;
  }
  return { tokens, ms };
}

/** Write a role's rolling window of finished steps. */
function storeStepSamples(dir, role, model, samples, at = Date.now()) {
  const totals = totalsOf(samples);
  rememberRoleRate(dir, role, model, {
    tokens: totals.tokens,
    ms: totals.ms,
    samples,
    at,
    source: 'step',
  });
}

/** Remember one measured step against its role in the recent-steps window. */
function rememberStep(dir, role, model, step, { id = '', at = 0 } = {}) {
  const prev = getRoleRate(dir, role, model);
  // A provider's own reading is a rate, not a step window: a measured step starts its own.
  const base = prev && !Number(prev.tps) && Array.isArray(prev.samples) ? prev.samples : [];
  const samples = addRecentStep(base, { id, written: step.written, ms: step.ms, at });
  if (samples === base) return false;
  storeStepSamples(dir, role, model, samples, at || Date.now());
  return true;
}

/**
 * The speed of every finished step in the chat, from the engine's own record.
 *
 * Called after the transcript is loaded. The usage event is not the source here: its
 * tokens are per step on a cloud provider and it can arrive too rarely to seed a
 * rate, so the message's own `tokens` and `firstToken`/`streamed` are read instead.
 * Ids are remembered, because a reload re-reads the whole conversation.
 */
export function noteTranscriptRates(messages, { sessionId = '' } = {}) {
  if (!Array.isArray(messages) || !messages.length) return 0;
  if (sessionId && state.sessionId && sessionId !== state.sessionId) return 0;
  const dir = projectDir();
  const role = 'architect';
  const model = modelFor(role);
  let added = 0;
  for (const m of messages) {
    if (!m?.id || m.type !== 'assistant' || measuredSteps.has(m.id)) continue;
    const step = stepRateOf(m.raw?.tokens, m.raw?.time);
    if (!step) continue;
    measuredSteps.add(m.id);
    if (rememberStep(dir, role, model, step, { id: m.id, at: Number(m.created) || Date.now() })) added += 1;
  }
  if (measuredSteps.size > 4000) measuredSteps.clear();
  if (added) paintRates();
  return added;
}

/**
 * A worker step's rate, sent by the runner (`src/runs.js`).
 *
 * The page never loads a worker's own transcript, so the number has to come to it as
 * an event — the same per-step tokens and window, measured where the transcript is.
 */
export function noteRunRate({ dir = '', role = '', model = '', written = 0, ms = 0, stepId = '', tps = 0, at = 0 } = {}) {
  if (!dir || !role) return false;
  const stamp = Number(at) || Date.now();
  if (Number(written) > 0 && Number(ms) > 0) {
    const prev = getRoleRate(dir, role, model);
    const base = prev && !Number(prev.tps) && Array.isArray(prev.samples) ? prev.samples : [];
    const samples = addRecentStep(base, { id: stepId, written: Number(written), ms: Number(ms), at: stamp });
    if (samples === base) return false;
    storeStepSamples(dir, role, model, samples, stamp);
    paintRates();
    return true;
  }
  // A single-step rate from an older runner (before the recent window): keep it
  // working until the server is restarted, rather than dropping the reading.
  const value = Number(tps) || 0;
  if (!value) return false;
  rememberRoleRate(dir, role, model, { tps: value, at: stamp, source: 'step' });
  paintRates();
  return true;
}

export function noteDelta(ev) {
  if (!ev.sessionId) return;
  // A tool call's arguments are output too, but the tool's execution is not
  // writing. Mark the step so its shorter window is not replaced by wall time.
  if (ev.type === EV.toolInputStarted || ev.type === EV.toolInputEnded) stepTools.add(ev.sessionId);
  const w = deltaWindow.get(ev.sessionId) || { first: 0, last: 0 };
  const now = Date.now();
  if (!w.first) w.first = now;
  w.last = now;
  deltaWindow.set(ev.sessionId, w);
}

/** A finished run's rate is history: the next run starts its own. */
export function resetRate(run) {
  if (!run) return;
  const key = wired.dirKey(run.dir);
  state.rates.delete(key);
  usageTotals.delete(key);
}

/**
 * Forget the per-step baseline and the open window, keeping the tally already shown.
 *
 * The stream dropped, so the `usage.updated` events that keep the baseline current were
 * lost with it. The next one would subtract a total from several steps ago: two steps'
 * tokens divided by one step's streaming time, which reads as double the speed — and as
 * 1000+ tok/s when the gap was longer (13 Nov). After this, the next event is a new
 * baseline and no sample is taken from the gap.
 */
export function forgetUsageSamples() {
  usageTotals.clear();
  deltaWindow.clear();
  stepStarts.clear();
  stepTools.clear();
  // The shown rate stays: it is the last thing the model was measured at, and the
  // operator asked for it to keep until a new one is measured (16 Nov).
  sessionTotals.clear();
}

/**
 * The open session's usage event: the Architect's **speed**, never its context.
 *
 * A worker's usage is read by the runner from the worker's own transcript; the
 * Architect's own never went anywhere, so its card had no speed at all until this
 * (16 Nov). But the event is the engine's *session* counter — `tokens.input`,
 * `cache.read` and `output` are running totals for the whole session (the engine keeps
 * them in its session record, `session_v2.tokens_*`) — so the sum is not the size of
 * the step's prompt. Reading it as one made the card flicker between the truth and a
 * running total: 53K/524K from the step's own message, 230K from this event, back and
 * forth on every reload (6 Dec, a 512K model with 460K of cache read in the session).
 * `measureSession` is right to subtract one total from the next — a rate is a delta —
 * and the context is taken where a step states it: `lastPromptOf`, from the transcript.
 */
export function noteArchitectUsage(ev) {
  const tokens = ev.raw?.data?.tokens;
  if (!tokens) return;
  // A cloud provider's usage event carries the step's own tokens, not the
  // session's running total, so subtracting one event from the next is wrong.
  // Its speed comes only from the finished steps in the transcript.
  if (isCloudModel(modelFor('architect'))) return;
  const measured = measureSession(ev.sessionId, ev);
  if (measured) rememberRoleRate(projectDir(), 'architect', modelFor('architect'), measured);
  paintRates();
}

/**
 * A context figure cannot be larger than the window it is a fraction of.
 *
 * Some providers report `cache.read` as a running total for the session rather than this
 * step's cached prefix — a 27B on 12 Nov reported five million against a 262K window, which
 * cannot be a prompt: the engine compacts long before that. When the sum exceeds the
 * window, the honest number is the step's fresh `input`, and never more than the window.
 */
export function withinWindow(used, limit) {
  const value = Number(used) || 0;
  const cap = Number(limit) || 0;
  if (!cap) return value;
  return value > cap ? cap : value;
}

/**
 * How much of the prompt came from the provider's cache.
 *
 * The usage fields are `input` (fresh tokens this step) and `cache.read` (the prefix the
 * provider served from its cache), so the prompt is their sum and the share is
 * `read / (input + read)`. A cloud model with prompt caching reports both; a local one
 * reports them when its server does (llama.cpp with cache reuse, LM Studio's KV reuse),
 * and nothing when it does not — in which case there is no share to show, and nothing is
 * invented.
 *
 * It is refused when the sum exceeds the window: that is the signature of a provider
 * reporting `cache.read` as a running session total rather than this step's prefix (a 27B
 * did exactly that on 12 Nov, 5.0M against a 262K window), and a percentage built on it
 * would be fiction.
 */
export function cacheShare(input, cached, limit = 0) {
  const fresh = Math.max(0, Number(input) || 0);
  const read = Math.max(0, Number(cached) || 0);
  const total = fresh + read;
  const cap = Number(limit) || 0;
  if (!total || cap < 0) return { ok: false, pct: 0, fresh, read, total };
  if (cap && total > cap) return { ok: false, pct: 0, fresh, read, total };
  // No cache figure at all: the provider does not report one.
  if (!read) return { ok: false, pct: 0, fresh, read, total };
  return { ok: true, pct: Math.round((read / total) * 1000) / 10, fresh, read, total };
}

/**
 * The Architect's own transcript is being compacted, or has been.
 *
 * The card cannot know the new size the moment the summary lands: the compaction's own
 * usage is the prompt it *summarised* — measured 13 Nov, 167,193 tokens for a context that
 * came out at 10,121 on the next step. Showing that number would be the same lie in a new
 * place, and keeping the old one is worse: the operator watched a card read 205K/205K after
 * the conversation had been cut down. So the card says what is true while it waits —
 * "compacting" then "compacted" — and the next step's message puts the real figure back.
 */
export function noteArchitectCompaction(sessionId, phase) {
  if (!state.sessionId || sessionId !== state.sessionId) return;
  if (phase === 'start') {
    state.archCtx = { ...(state.archCtx || {}), sessionId, used: 0, fresh: 0, cached: 0, pending: 'compacting', at: Date.now() };
  } else if (phase === 'end') {
    state.archCtx = { ...(state.archCtx || {}), sessionId, used: 0, fresh: 0, cached: 0, pending: 'compacted', at: Date.now() };
  } else if (phase === 'failed') {
    // A failed compaction did not replace the context. Let the next transcript read
    // restore the last real prompt size; until then do not claim it was compacted.
    state.archCtx = { ...(state.archCtx || {}), sessionId, used: 0, fresh: 0, cached: 0, pending: '', at: Date.now() };
  }
  paintRates();
}

/** The same number, from the transcript: the open session's newest prompt. */
export function lastPromptOf(messages) {
  const list = messages || [];
  const last = [...list].reverse().find((m) => m.type === 'assistant' && m.raw?.tokens);
  // A compaction newer than the last step means the context is not the one that step
  // reported. Its own usage is the prompt it summarised (measured 13 Nov: 167,193 for a
  // context that came out at 10,121), so there is no honest number to print — only the
  // fact. The card says "compacted" until the next step reports the real size.
  const pack = [...list].reverse().find((m) => m.type === 'compaction');
  if (pack && (!last || Number(pack.created) > Number(last.created))) {
    const view = compactionView(pack);
    if (compactionVisible(pack) && view.status === 'running') {
      return { sessionId: state.sessionId, used: 0, fresh: 0, cached: 0, pending: 'compacting', at: Date.now() };
    }
    if (compactionVisible(pack) && view.status === 'completed') {
      return { sessionId: state.sessionId, used: 0, fresh: 0, cached: 0, pending: 'compacted', at: Date.now() };
    }
    // An admitted-but-not-active compaction and a failed one changed nothing. The
    // previous prompt's size is still the honest context figure.
  }
  const t = last?.raw?.tokens;
  if (!t) return null;
  return {
    sessionId: state.sessionId,
    used: (Number(t.input) || 0) + (Number(t.cache?.read) || 0),
    fresh: Number(t.input) || 0,
    cached: Number(t.cache?.read) || 0,
    at: Date.now(),
  };
}

export function noteWorkerUsage(ev) {
  const run = wired.currentRun();
  if (!run || !ev.sessionId || ev.sessionId !== run.workerId) return;
  const tokens = ev.raw?.data?.tokens;
  if (!tokens) return;
  // A cloud worker is measured by the runner from the engine's finished steps and
  // sent as `run.rate`; its usage event is per-step and would only corrupt that.
  if (isCloudModel(run.model || modelFor(run.role))) {
    deltaWindow.delete(ev.sessionId);
    return;
  }
  measureSession(ev.sessionId, ev, { consumeWindow: false });
  const total = (Number(tokens.output) || 0) + (Number(tokens.reasoning) || 0);
  const key = wired.dirKey(run.dir);
  // The window belongs to the step this usage figure is about, so it is taken
  // whatever the outcome: a step that wrote nothing must not leave its timings
  // behind to be paired with the next step's tokens.
  const w = deltaWindow.get(ev.sessionId);
  deltaWindow.delete(ev.sessionId);
  const prev = usageTotals.get(key);
  usageTotals.set(key, total);
  // The first step of a run has no earlier total to subtract, and a page opened
  // mid-run starts here; the next step is the first one it can measure.
  if (prev === undefined || total <= prev) return;
  const written = total - prev;
  const ms = w ? w.last - w.first : 0;
  if (!ms || ms < 400) return;
  const rec = state.rates.get(key) || { role: run.role, tokens: 0, ms: 0, at: 0 };
  const tally = addSample({ tokens: rec.tokens, ms: rec.ms }, { written, ms });
  rec.role = run.role;
  rec.tokens = tally.tokens;
  rec.ms = tally.ms;
  rec.at = Date.now();
  state.rates.set(key, rec);
  // The card's memory, not the runner's tally: a later role/model keeps its own.
  rememberRoleRate(run.dir, run.role, modelFor(run.role) || run.model || '', rec);
  paintRates();
}

export function paintRates(now = Date.now()) {
  // No page, no painting: callers in a test process hold the state above, and must not
  // need a DOM to exercise it (13 Nov).
  if (typeof document === 'undefined') return;
  const run = wired.currentRun();
  const rate = run ? state.rates.get(wired.dirKey(run.dir)) : null;
  const dir = projectDir();
  // The Architect is not a delegated run, so no `runs` record describes it. Its
  // window comes from the usage event its own session sends, and the window size
  // from the model on its card — the same pair, in the same corner.
  const arch = state.archCtx?.sessionId === state.sessionId ? state.archCtx : null;
  const archLimit = arch ? Number(wired.modelByRef(wired.selectionFor('architect').ref)?.context) || 0 : 0;
  for (const card of document.querySelectorAll('#topology .role-card')) {
    const el = card.querySelector('.role-rate');
    if (!el) continue;
    const role = card.dataset.role;
    const model = modelFor(role);
    const stored = state.roleRates?.get(roleRateKey(dir, role));
    if (stored && model && stored.model && stored.model !== model) {
      // A new model is a new reading. Do not let the old model's number reappear if
      // the operator changes back.
      clearRoleRate(role, dir);
    }
    const bits = [];
    // Only this role's last reading. The active worker's session is not every
    // worker's: reading it for every card made all four workers show Designer's
    // 110 tok/s while only Designer was writing (16 Nov).
    let own = getRoleRate(dir, role, model);
    if (!own && run && rate && rate.role === role) own = rate;
    const words = rateText(own);
    let rateTip = '';
    if (words) {
      bits.push(words);
      // Where the number came from, in the tooltip: a live reading and a finished
      // request's average are both true, but they are not the same thing.
      const how = own?.source === 'live'
        ? `live${own.phase ? `, ${own.phase}` : ''}`
        : own?.source === 'last'
          ? 'from the last finished request'
          : own?.source === 'recent'
            ? 'recent average'
            : own?.source === 'step'
              ? 'average of recent steps'
              : 'measured from the stream';
      rateTip = `Speed: ${words} (${how}).`;
    }
    // The window, in the corner the operator already looks at: "27k/60k ctx". It
    // is the pair that explains a slowdown (a full window is re-read every turn)
    // and the compaction that follows. Shown even when the rate has gone stale —
    // the fill of the window is true whether or not the model is writing.
    let tip = '';
    // How much of the prompt the provider's cache served, on the line (20 Nov — the operator
    // missed it after 13 Nov moved it into the tooltip only, because "(100% cache)" was eaten
    // by the ellipsis on a worker's narrow card). So the length follows the room: Multi's four
    // cards get the bare number, Single's one wide card gets the word with it.
    const single = state.mode === 'single';
    const cacheBit = (share) => (share.ok ? `${share.pct}%${single ? ' cache' : ''}` : '');
    if (card.dataset.role === 'architect' && Number(arch?.used) > 0) {
      const archUsed = withinWindow(arch.used, archLimit);
      const share = cacheShare(arch.fresh, arch.cached, archLimit);
      if (arch.pending) {
        // The number would be a lie: the context was just summarised and the next step
        // has not reported its size yet (13 Nov).
        bits.push(`${arch.pending === 'compacting' ? 'compacting…' : 'compacted'}${archLimit ? ` / ${wired.fmtTokens(archLimit)}` : ''} ctx`);
        tip =
          arch.pending === 'compacting'
            ? 'The engine is summarising this conversation to make room.'
            : 'The conversation was compacted; its new size arrives with the next step.';
      } else {
        // The figure and, beside it, what the cache served. Both are on the line again (20
        // Nov): the operator missed the share after 13 Nov kept it only in the tooltip. Multi
        // gets the bare number because four narrow cards ate "(100% cache)" (measured 173px
        // wanted, 154 available); Single's one wide card gets the word as well.
        bits.push(`${wired.fmtTokens(archUsed)}${archLimit ? `/${wired.fmtTokens(archLimit)}` : ''} ctx`);
        const shareBit = cacheBit(share);
        if (shareBit) bits.push(shareBit);
        tip =
          `The Architect's last prompt: ${arch.used} tokens` +
          (archLimit ? ` of ${archLimit}` : '') +
          (share.ok ? ` — ${share.pct}% from the provider's cache (${share.fresh} fresh, ${share.read} read)` : '');
      }
    } else if (run && run.role === card.dataset.role && (Number(run.ctx) > 0 || run.ctxPending)) {
      // A worker's compaction follows the same rule as the Architect's: no size until the
      // next step reports one (13 Nov).
      const runUsed = withinWindow(run.ctx, run.ctxLimit);
      const share = cacheShare(run.ctxFresh, run.ctxCached, run.ctxLimit);
      if (run.ctxPending) {
        bits.push(`${run.ctxPending === 'compacting' ? 'compacting…' : 'compacted'}${run.ctxLimit ? ` / ${wired.fmtTokens(run.ctxLimit)}` : ''} ctx`);
        tip = run.ctxPending === 'compacting'
          ? "The engine is summarising this worker's conversation to make room."
          : "The worker's conversation was compacted; its new size arrives with the next step.";
      } else {
        // Same line, same rule as the Architect's card (13 Nov) — and the same share on it,
        // in the short form Multi's narrow cards have room for (20 Nov).
        bits.push(`${wired.fmtTokens(runUsed)}${run.ctxLimit ? `/${wired.fmtTokens(run.ctxLimit)}` : ''} ctx`);
        const shareBit = cacheBit(share);
        if (shareBit) bits.push(shareBit);
        tip =
          `Prompt ${withinWindow(run.ctx, run.ctxLimit)} tokens of ${run.ctxLimit || 'an unknown window'}` +
          (share.ok ? ` — ${share.pct}% from the provider's cache (${share.fresh} fresh, ${share.read} read)` : '') +
          (run.ctxRoom ? `; Synapse compacts near ${run.ctxRoom}` : '');
      }
    }
    // Two readings on one line, separated by air rather than a dot: "128 tok/s
    // 27k/60k ctx" reads as two values, where a dot between them read as the
    // punctuation of a sentence.
    const text = bits.join('   ');
    if (el.textContent !== text) el.textContent = text;
    const fullTip = [rateTip, tip].filter(Boolean).join(' ');
    if (el.title !== fullTip) el.title = fullTip;
  }
}
