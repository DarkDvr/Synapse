// The one line that says what a waiting turn is doing.
//
// The page gets facts from several places — the engine's own events, a local
// server's live metrics, a tool that is running — and they are not all available
// for every model. This module is the one place that decides which fact is the
// best description of the moment. The rules are deliberately small:
//
//   * a fresher, more specific fact wins;
//   * a fact nobody supplies is simply absent, never invented;
//   * a turn's end clears the line.
//
// No DOM, no fetch, no provider names: `tests/waiting.test.mjs` can ask what the
// line says for every combination without a page.

/** The states the line can be in. Kept as strings: the state is data, not markup. */
export const WAIT = {
  idle: 'idle',
  connecting: 'connecting',
  connected: 'connected',
  waiting: 'waiting',
  loading: 'loading',
  queued: 'queued',
  prefill: 'prefill',
  thinking: 'thinking',
  writing: 'writing',
  retry: 'retry',
  holding: 'holding',
  error: 'error',
  reported: 'reported',
  working: 'working',
};

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

const clean = (text, max = 70) =>
  String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);

const count = (n) => String(Math.max(0, Math.round(num(n)))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

const seconds = (n) => {
  const s = Math.floor(num(n));
  return s >= 1 ? ` ${s}s` : '';
};

/**
 * A turn just started and the engine accepted it.
 *
 * A local server gets `connecting` until its metrics answer or fail: that is a
 * real connection being attempted. A cloud model gets `waiting`, because no
 * source can tell us more than "the request is with the provider".
 */
export function waitBegin({ sessionId = '', at = Date.now(), local = false, model = '' } = {}) {
  return {
    phase: local ? WAIT.connecting : WAIT.waiting,
    at,
    since: at,
    sessionId: String(sessionId || ''),
    // The model's own name, when the page knows it. The line says "Waiting for
    // Qwen4…", not "the model", and falls back to the generic words when the
    // catalog has not answered yet.
    model: clean(model, 34),
    detail: '',
    attempt: 0,
    retryAt: 0,
    read: 0,
    cached: 0,
    total: 0,
    prefillPct: 0,
    elapsed: 0,
  };
}

/**
 * Arrived at a live turn whose earlier events were missed. No engine event has
 * said what stage it is in yet, so say only what is certain: it is working.
 */
export function waitWorking({ sessionId = '', at = Date.now() } = {}) {
  return {
    phase: WAIT.working,
    at,
    since: at,
    sessionId: String(sessionId || ''),
    model: '',
    detail: '',
    attempt: 0,
    retryAt: 0,
    read: 0,
    cached: 0,
    total: 0,
    prefillPct: 0,
    elapsed: 0,
  };
}

/**
 * The engine accepted the request: the model is reading the prompt.
 *
 * This used to say "Thinking…", and that was not true. A step beginning means the
 * request reached the model, and a 45,000-token prompt on a local server is minutes of
 * prefill before a single reasoning token exists (8 Dec: the operator watched "Thinking…
 * 106s" on a 17,885-token prompt). "Reading the prompt" is what is happening, and the
 * server's own counter says how far it has got.
 */
export function waitStep(wait, at = Date.now()) {
  if (!wait || wait.phase === WAIT.idle) return wait || null;
  return {
    ...wait,
    phase: WAIT.prefill,
    at,
    detail: '',
    retryAt: 0,
    read: 0,
    cached: 0,
    total: 0,
    prefillPct: 0,
    elapsed: 0,
  };
}

/** The first reasoning token: only now is the model thinking. */
export function waitReasoning(wait, at = Date.now()) {
  if (!wait || wait.phase === WAIT.idle || wait.phase === WAIT.thinking) return wait || null;
  return { ...wait, phase: WAIT.thinking, at, detail: '', retryAt: 0, elapsed: 0 };
}

/** The first answer token: the reading and the thinking are behind it. */
export function waitWriting(wait, at = Date.now()) {
  if (!wait || wait.phase === WAIT.idle || wait.phase === WAIT.writing) return wait || null;
  return { ...wait, phase: WAIT.writing, at, detail: '', retryAt: 0, elapsed: 0 };
}

/**
 * A provider attempt failed and the engine will try again.
 *
 * `retryAt` is optional: an engine that does not say when the retry is due still
 * gets the reason, which is the part the operator can act on.
 */
export function waitRetry(wait, { at = Date.now(), retryAt = 0, detail = '', attempt = 0 } = {}) {
  if (!wait || wait.phase === WAIT.idle) return wait || null;
  return {
    ...wait,
    phase: WAIT.retry,
    at,
    retryAt: Number(retryAt) > at ? Number(retryAt) : 0,
    detail: clean(detail),
    attempt: num(attempt),
  };
}

/**
 * A live metric from a local server.
 *
 * The shape is already normalised by `src/provider-live.js`; this function only
 * decides whether it is more specific than what it has. A `retry` or `thinking`
 * state is not overwritten by a metric that is a moment behind the engine.
 */
export function waitMetrics(wait, metrics, at = Date.now()) {
  if (!wait || wait.phase === WAIT.idle) return wait || null;
  // `thinking` and `writing` are the engine's own certainties, later than any poll can
  // be; `retry` is a fact about a failure. A prefill metric is *more* specific than the
  // step's generic "the prompt is being read", so it refines that phase.
  if (wait.phase === WAIT.retry || wait.phase === WAIT.thinking || wait.phase === WAIT.writing) return wait;

  // No answer, or the route does not exist: stop claiming a connection we cannot
  // prove. The engine events still carry the turn; the line falls back to the
  // honest "waiting for the model".
  if (!metrics || metrics.ok === false || metrics.reachable === false) {
    return {
      ...wait,
      phase: WAIT.waiting,
      at,
      read: 0,
      total: 0,
      prefillPct: 0,
      elapsed: 0,
    };
  }

  const state = String(metrics.state || '').toLowerCase();
  const detail = clean(metrics.detail);
  const read = num(metrics.read);
  const cached = num(metrics.cached);
  const total = num(metrics.total);
  // The server's own percentage, when it computes one. Absent is absent: a null or a
  // zero is not "0% read", it is "no percentage to show".
  const prefillPct = Math.min(100, num(metrics.prefillPct));
  const generated = num(metrics.generated);
  let phase;
  // A server that says it cannot load, or says a word we do not know, is not
  // "connected" and not "loading": it said something, and the line repeats it.
  if (state === 'error') phase = WAIT.error;
  else if (state === 'reported') phase = WAIT.reported;
  else if (/load/.test(state)) phase = WAIT.loading;
  else if (/queue|wait/.test(state)) phase = WAIT.queued;
  else if (/prefill|prompt|read/.test(state) && (read > 0 || total > 0)) phase = WAIT.prefill;
  else if (read > 0) phase = WAIT.prefill;
  else if (read > 0 && total > 0 && read < total) phase = WAIT.prefill;
  else if (/generat|think|decode/.test(state) || generated > 0) phase = WAIT.thinking;
  else if (read > 0 && total > 0) phase = WAIT.prefill;
  else phase = WAIT.connected;

  return {
    ...wait,
    phase,
    // The clock keeps the moment the phase began. A poll arrives every second, and
    // taking its timestamp as the start reset the seconds to zero on every tick — the
    // line read "12s" once and then "1s" for ever.
    at: phase === wait.phase ? wait.at : at,
    detail: phase === WAIT.error || phase === WAIT.reported ? detail : '',
    read,
    cached,
    total,
    prefillPct,
    elapsed: num(metrics.elapsed),
  };
}

/**
 * The message is sent, and waiting for a compaction the harness started itself at
 * the end of the last turn (src/idle-compact.js).
 *
 * Nothing has been asked of the engine yet, so this is not "reading the prompt" and
 * must not be dressed as it: the operator's words are on screen and the model has
 * not seen them. The server holds the message until the new context exists, which is
 * the wait the compaction was moved out of the next turn to pay for.
 */
export function waitHolding(wait, at = Date.now()) {
  if (!wait || wait.phase === WAIT.idle) return wait || null;
  return {
    ...wait,
    phase: WAIT.holding,
    at,
    detail: '',
    retryAt: 0,
    read: 0,
    cached: 0,
    total: 0,
    prefillPct: 0,
    elapsed: 0,
  };
}

/** The turn ended; nothing may survive into the next one. */
export function waitEnd() {
  return null;
}

/**
 * The line, for one state.
 *
 * Only the latest state is ever returned. A fast sequence is allowed to flash by;
 * the line is for the moment that is stuck, not a history of the turn.
 */
export function waitingText(wait, now = Date.now()) {
  if (!wait || wait.phase === WAIT.idle) return '';
  const age = Math.max(0, Math.floor((Number(now) - (Number(wait.at) || Number(now))) / 1000));
  const elapsed = seconds(age);
  const model = clean(wait.model, 34);

  switch (wait.phase) {
    case WAIT.connecting:
      return model ? `Connecting to ${model}…${elapsed}` : `Connecting…${elapsed}`;
    case WAIT.connected:
      return `Connected — waiting for the prompt…${elapsed}`;
    case WAIT.loading:
      return model ? `Waiting for ${model} to load…${elapsed}` : `Model loading…${elapsed}`;
    case WAIT.queued:
      return model ? `${model} is queued…${elapsed}` : `Queued…${elapsed}`;
    case WAIT.prefill: {
      // Everything the server said, in one sentence, and nothing it did not say.
      //
      // * the read count, and the total only when the server knows it — llama.cpp
      //   reports the tokens in the slot and no total while it reads, because its
      //   `n_prompt_tokens` grows with the read and then with the answer (llamacpp.md);
      // * the reused prefix, named beside the read and never subtracted from it;
      // * the percentage — ours from the two counts when both are there, otherwise the
      //   server's own, which for llama.cpp is the engine's console fraction, present
      //   once the read has passed 3 s (Glia 2.9.1, `prefill_pct`);
      // * tokens a second, which is the read over this phase's own clock;
      // * the seconds, from the turn's clock and never from the manager's `age_s`.
      //
      // A zero and a null are both "not there": every part is added only when it has
      // something to say.
      const read = num(wait.read);
      const cached = num(wait.cached);
      const total = num(wait.total);
      const took = seconds(age);
      const rate = read > 0 && age >= 2 ? Math.round(read / age) : 0;
      const pct =
        total > 0 && read > 0 ? Math.round((read / total) * 100) : Math.round(num(wait.prefillPct));
      const bits = [];
      if (read > 0) bits.push(total > 0 ? `${count(read)} / ${count(total)} tokens` : `${count(read)} tokens`);
      if (cached > 0) bits.push(`${count(cached)} cached`);
      if (rate > 0) bits.push(`${count(rate)} tok/s`);
      const body = bits.join(', ');
      if (pct > 0 && body) return `Reading the prompt ${pct}% (${body})…${took}`;
      if (body) return `Reading the prompt ${body}…${took}`;
      return `Reading the prompt…${took}`;
    }
    case WAIT.retry: {
      const left = Number(wait.retryAt) > now ? Math.ceil((Number(wait.retryAt) - now) / 1000) : 0;
      const when = left > 0 ? `Retrying in ${left}s` : 'Retrying…';
      return wait.detail ? `${when} — ${clean(wait.detail)}` : when;
    }
    case WAIT.error:
      return model
        ? `${model} — server error${wait.detail ? `: ${clean(wait.detail, 70)}` : ''}${elapsed}`
        : `Server error${wait.detail ? ` — ${clean(wait.detail, 80)}` : ''}${elapsed}`;
    case WAIT.reported: {
      // The manager's own word for "nothing in memory": Glia says `idle` (it is up with
      // no engine at all) and `unloaded` (an engine with no model); `stopped` was its
      // old word for the first, kept for an install that still sends it (7 Dec). None
      // of them is an error and none is a connection: the next request starts the
      // engine and loads the model, which is what this line is waiting for.
      if (/^(stopped|unloaded|no model|idle)\b/i.test(String(wait.detail || ''))) {
        return `No model loaded${model ? ` (${model})` : ''} — waiting for it to start…${elapsed}`;
      }
      return `The server says “${clean(wait.detail, 80) || 'it is busy'}”${elapsed}`;
    }
    case WAIT.thinking:
      return `Thinking…${elapsed}`;
    case WAIT.working:
      return `Working…${elapsed}`;
    case WAIT.holding:
      // The harness's own compaction, which runs while the answer is read. The
      // message is with the server, not with the model, so the line says what it is
      // waiting for rather than counting a prefill that has not started.
      return `Compacting the context before your message…${elapsed}`;
    case WAIT.writing:
      return `Writing the answer…${elapsed}`;
    case WAIT.waiting:
    default:
      return model ? `Waiting for ${model}…${elapsed}` : `Waiting for the model…${elapsed}`;
  }
}
