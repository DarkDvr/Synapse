// A loop that never calls a tool.
//
// A model can go in circles without repeating one line. On 10 Dec a local 35B model streamed
// 79,568 characters of reasoning over 152 seconds: "Let me start by updating
// System_recovery.md." 35 times, "OK, I'm going to write the docs now. Let me do that." over
// and over, and not one tool call. The tail guard in `runs.js` looks at the last 320
// characters for a phrase held unchanged, and this loop was spread across the whole step —
// so it looked like thinking to every clock in the harness, and the operator had to press
// Stop after two and a half minutes.
//
// The signal here is narrower than "repetition", and that narrowness is the whole design.
// Healthy thinking repeats itself in intent — "let me check the config", "ok, now the docs",
// "actually, let me look at that file" — and a cloud model at full effort does it a lot. That
// is not a loop and must not be interrupted. What a loop does is copy one *whole sentence*,
// verbatim, many times over. So the rule is: a sentence at least a line long, back unchanged
// LOOP_REPEATS times inside a window of the reasoning. Intent phrases are short and they
// vary; a copied line does neither.
//
// Nothing here knows about sessions or engines: it is a text rule, so it can be tested on
// the loop that earned it and on real thinking that did not.

/** How many times one sentence must come back, verbatim, to be a loop. */
export const LOOP_REPEATS = 8;
/** A shorter line is a phrase, not a sentence: "Let me do it." is healthy thinking. */
export const LOOP_SENTENCE_MIN = 24;
/**
 * Only this much of the newest reasoning is looked at.
 *
 * A loop repeats inside a few thousand characters, so a window this wide catches every one
 * of them, and it bounds the work on a model that thinks for half a million characters: the
 * scan is O(window), not O(step).
 */
export const LOOP_WINDOW_CHARS = 40_000;
/** Scan once per this many new characters, not per delta: a delta is a handful of bytes. */
export const LOOP_SCAN_EVERY = 4_000;

/** The sentences of a piece of thinking, whitespace collapsed. */
export function sentencesOf(text) {
  return String(text || '')
    .split(/(?<=[.!?…])\s+|\n+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/**
 * The one sentence this text keeps coming back to, or null.
 *
 * Case and a trailing full stop are not what makes a loop: `key` folds both, and the
 * sentence reported back is the first spelling seen, so the note quotes the model's own
 * words.
 */
export function repeatedSentences(
  text,
  { minCount = LOOP_REPEATS, minLength = LOOP_SENTENCE_MIN } = {},
) {
  const counts = new Map();
  let best = null;
  for (const sentence of sentencesOf(text)) {
    if (sentence.length < minLength) continue;
    const key = sentence.toLowerCase().replace(/[.!?…]+$/, '').trim();
    const seen = (counts.get(key) || 0) + 1;
    counts.set(key, seen);
    if (seen >= minCount && (!best || seen > best.count)) best = { sentence, count: seen };
  }
  return best;
}

/**
 * A reasoning buffer that says when the thinking has stopped moving.
 *
 * `push(delta)` takes one delta at a time — that is what the engine streams — and answers
 * with the verdict once, then stays quiet: a loop is interrupted once, not once per delta.
 * `reset()` is for the caller that has acted on it and wants the next step judged on its own.
 */
export function createReasoningLoop({
  minCount = LOOP_REPEATS,
  minLength = LOOP_SENTENCE_MIN,
  windowChars = LOOP_WINDOW_CHARS,
  scanEvery = LOOP_SCAN_EVERY,
} = {}) {
  let text = '';
  let scanned = 0;
  let verdict = null;
  return {
    push(delta) {
      if (verdict) return verdict;
      const piece = String(delta || '');
      if (!piece) return null;
      text += piece;
      if (text.length > windowChars) {
        text = text.slice(-windowChars);
        scanned = Math.min(scanned, text.length);
      }
      if (text.length - scanned < scanEvery) return null;
      scanned = text.length;
      verdict = repeatedSentences(text, { minCount, minLength });
      return verdict;
    },
    /** The text kept so far, for a caller that wants to say how much was read. */
    get length() {
      return text.length;
    },
    reset() {
      text = '';
      scanned = 0;
      verdict = null;
    },
  };
}

/** The one line the operator is told, short enough to read on a toast. */
export function loopNote(hit) {
  const sentence = String(hit?.sentence || '').replace(/\s+/g, ' ').trim();
  const quoted = sentence.length > 90 ? `${sentence.slice(0, 87)}…` : sentence;
  return `it repeated "${quoted}" ${hit?.count || LOOP_REPEATS} times`;
}
