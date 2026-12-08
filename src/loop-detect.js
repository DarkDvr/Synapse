// Is this a loop, or is it work?
//
// A loop has one of two shapes, and both are cheap to see from the transcript that is
// already in hand:
//
//   1. **the same call, again** — the same tool on the same target, four times in a
//      window. The target includes an offset and a limit, so paging a long file is a
//      different target each time and stays quiet.
//   2. **the same answer, again** — the same tool returning byte-identical output three
//      times, whatever was asked. This is the case the target rule misses: a model that
//      re-reads one slice with `offset 34, limit 11`, then `offset 35, limit 10`, gets the
//      same paragraphs back and learns nothing. The digest is taken from the output, which
//      is the engine's own copy of the result — no extra call, no guessing.
//
// Both thresholds are deliberately high: a strike is a nudge into a live turn, so a false
// one costs the model a sentence, and the operator's rule was "do not cry wolf". Measured
// against the runs of 12–13 Nov: the 27B's re-read of one README slice (5 times, identical
// output) is caught by the digest rule; ordinary paging through a document is not.
//
// The window is 12 calls rather than 8: a model that loops every other call — read, grep,
// read, edit — slid out of the shorter window before the fourth repeat (13 Nov).

export const LOOP_WINDOW = 12;
export const SAME_TARGET_STRIKES = 4;
export const SAME_OUTPUT_STRIKES = 3;
// An output shorter than this proves nothing: "No files found" three times is a model
// trying three patterns, not a loop.
export const SAME_OUTPUT_MIN_CHARS = 240;

// A third shape, and the one the tool window cannot see: the model says the same
// thing over and over while every command it runs is slightly different. A long
// passage (18 words) that appears in five separate assistant turns is not an
// accident; it is a paragraph the model keeps coming back to instead of moving on
// (16 Nov: a worker spent ninety turns re-explaining one hash check and made a
// different shell probe each time, so no tool signature repeated). Five, not four:
// a model may quote its acceptance sentence three or four times while it works; the
// check command that trapped this one had reached five by turn 61.
export const REASON_WINDOW = 16;
export const REASON_SHINGLE = 18;
export const REASON_STRIKES = 5;


/** The tool calls that only read: a repeated answer from these is waste, not work. */
const READ_ONLY = new Set(['read', 'glob', 'grep', 'list', 'ls', 'search', 'webfetch', 'fetch', 'tree']);

/**
 * The tools that change a file. Their *target* is never evidence of a loop: a coder that
 * writes the same file five times is iterating — write, run the tests, fix, write again —
 * and that is the work, not a loop (13 Nov: five writes of one ANSWER.md struck a guard
 * that should have watched the model, not the file).
 */
const MUTATING = new Set(['edit', 'write', 'patch', 'create', 'applypatch', 'apply_patch', 'write_file', 'str_replace']);

/**
 * A command that returns byte-identical output every time it runs is a loop — polling a
 * build gives different text, re-running the same failing command gives the same text.
 */
const REPEATABLE = new Set([...READ_ONLY, 'shell', 'bash', 'cmd', 'powershell', 'pwsh']);

/**
 * The tools whose call means "move", not "ask for this again". A scroll with the same
 * delta from a new position lands somewhere else, so the same arguments are not the same
 * question: a model walking a long thread scrolls 400px five times and that is reading,
 * not looping (14 Nov: the guard struck on the fourth screenshot-and-scroll pair in
 * ornith-test-web-reddit). The signature carries the *result* as well, so a page that
 * cannot move — the same position back every time — still strikes.
 */
const MOVING = new Set(['scroll']);

/** A cheap, stable digest: enough to compare two answers, not a hash to store. */
export function digestOf(text) {
  const value = String(text ?? '');
  if (value.length < SAME_OUTPUT_MIN_CHARS) return '';
  let h = 5381;
  for (let i = 0; i < value.length; i += 1) h = ((h << 5) + h + value.charCodeAt(i)) | 0;
  return `${value.length}:${h}`;
}

/**
 * One tool call as the guard sees it.
 *
 * `sig` is what was asked, `digest` is what came back. Both are plain strings so a window
 * is a list of small objects and a test can build one by hand.
 */
export function toolSignature({ name, target, output, input } = {}) {
  const tool = String(name || '');
  const where = String(target ?? '');
  const moving = MOVING.has(tool.split('_').pop());
  const repeatable = REPEATABLE.has(tool);
  return {
    tool,
    target: where,
    sig: `${tool}\u0000${moving ? `${where}\u0000${String(output ?? '').slice(0, 400)}` : where}`,
    digest: repeatable ? digestOf(output ?? input ?? '') : '',
    mutating: MUTATING.has(tool),
    moving,
    repeatable,
  };
}

/**
 * Does this window hold a loop? Returns the shape that matched, or null.
 *
 * Pure: it takes the window, it does not keep one. The runner and the turn guard each keep
 * their own, so a worker's guard and the Architect's cannot see each other's calls.
 */
export function loopStrike(window, { sameTarget = SAME_TARGET_STRIKES, sameOutput = SAME_OUTPUT_STRIKES } = {}) {
  const calls = Array.isArray(window) ? window.filter(Boolean) : [];
  if (!calls.length) return null;
  const reached = (pick, threshold, skipMutating = false) => {
    const tally = new Map();
    for (const call of calls) {
      // A repeated write is iteration; a repeated read is a question asked twice.
      if (skipMutating && call.mutating) continue;
      const key = pick(call);
      if (!key) continue;
      const entry = tally.get(key) || { times: 0, tool: call.tool || '', target: call.target || '' };
      entry.times += 1;
      entry.tool = call.tool || entry.tool;
      entry.target = call.target || entry.target;
      tally.set(key, entry);
    }
    for (const [key, { times, tool, target }] of tally) if (times >= threshold) return { key, times, tool, target };
    return null;
  };
  // A command that returns a different answer is a new question, not the same call.
  // The target alone struck four runs of one test script after edits on 16 Nov; the
  // output had changed every time. Identical (or short, uninformative) answers still
  // strike on the same target.
  const same = reached(
    (c) => (c.repeatable && c.digest ? `${c.sig}\u0000${c.digest}` : c.sig),
    sameTarget,
    true,
  );
  if (same) return { kind: 'target', ...same };
  const digest = reached((c) => c.digest, sameOutput);
  if (digest) return { kind: 'output', ...digest };
  return null;
}

/** The words a passage is compared by: case, punctuation and line shape are not its meaning. */
function wordsOf(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Does the recent thinking repeat one long passage, across turns?
 *
 * The tool window catches the same command; this catches the same *explanation* when
 * every command is a slightly different probe. It looks for an 18-word shingle in at
 * least five distinct assistant turns within the last sixteen. Short phrases are
 * ignored — "let me check" is how a model talks, not what it is stuck on — and the
 * whole of the longest repeated passage is returned for the report.
 *
 * Pure: the runner keeps the window.
 */
export function repeatedReasoning(texts, {
  window = REASON_WINDOW,
  shingle = REASON_SHINGLE,
  strikes = REASON_STRIKES,
} = {}) {
  const recent = (Array.isArray(texts) ? texts : []).slice(-window);
  if (recent.length < strikes) return null;
  const seen = new Map();
  recent.forEach((text, turn) => {
    const words = wordsOf(text);
    if (words.length < shingle) return;
    const local = new Set();
    for (let i = 0; i + shingle <= words.length; i += 1) {
      const key = words.slice(i, i + shingle).join(' ');
      if (local.has(key)) continue;
      local.add(key);
      const turns = seen.get(key) || new Set();
      turns.add(turn);
      seen.set(key, turns);
    }
  });
  let best = null;
  for (const [key, turns] of seen) {
    if (turns.size < strikes) continue;
    if (!best || turns.size > best.turns.size) best = { key, turns };
  }
  if (!best) return null;
  return {
    kind: 'reasoning',
    turns: best.turns.size,
    phrase: best.key.length > 200 ? `${best.key.slice(0, 199)}…` : best.key,
  };
}

/**
 * How fast one step wrote, in tokens a second.
 *
 * The engine times every step itself — `firstToken` to `streamed` — and counts what it
 * produced (`tokens.output` plus `tokens.reasoning`). A step still streaming has no
 * `streamed` and is skipped; a short one proves nothing, so it is skipped too.
 */
export const RATE_MIN_TOKENS = 150;
/** The line the operator measured on this machine (8 Dec): ~140 tok/s thinking, 300+ looping. */
export const RATE_FACTOR = 2;
export const RATE_BASELINE_STEPS = 3;

export function stepRate(message) {
  const raw = message?.raw || message || {};
  const produced = (Number(raw?.tokens?.output) || 0) + (Number(raw?.tokens?.reasoning) || 0);
  const from = Number(raw?.time?.firstToken) || 0;
  const to = Number(raw?.time?.streamed) || 0;
  if (produced < RATE_MIN_TOKENS || !(to > from)) return 0;
  return produced / ((to - from) / 1000);
}

const medianOf = (values) => {
  const list = values.filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (!list.length) return 0;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
};

/**
 * Has this step started writing at twice the speed of the ones before it?
 *
 * A model that falls into repetition decodes faster, because the next token is obvious:
 * the operator measured it here — about 140 tokens a second while it thinks, over 300
 * when it loops (8 Dec). The baseline is the session's own recent median, so a fast model
 * is not called a loop and a slow one is not excused; three steps of history, so one
 * unusual step cannot set it.
 */
export function rateStrike(rates, { factor = RATE_FACTOR, baselineSteps = RATE_BASELINE_STEPS } = {}) {
  const list = (Array.isArray(rates) ? rates : []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  if (list.length < baselineSteps + 1) return null;
  const current = list[list.length - 1];
  const base = medianOf(list.slice(0, -1).slice(-baselineSteps * 2));
  if (!base || current < base * factor) return null;
  return { kind: 'rate', rate: current, baseline: base, factor: current / base };
}

/** What the model is told when its speed is the evidence. */
export function rateNudge(rate, baseline) {
  return (
    `You are writing at ${Math.round(rate)} tokens a second, where your own pace in this chat is ` +
    `${Math.round(baseline)}. That speed is repetition, not work: stop repeating it and do the next ` +
    'real step.'
  );
}
/**
 * What the model is told when it is nudged.
 *
 * It names the fault and says what not to do, because "try again" reads as "start over"
 * and a model that starts over wastes the turn it already paid for.
 */
export const LOOP_NUDGE =
  'You are repeating yourself: the same call, the same answer, or the same explanation is coming back without ' +
  'making progress. Do not repeat it and do not start over — use what you already have and ' +
  'do the next real step now.';
