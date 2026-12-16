// The identity and settling of a chat steer.
//
// A steer is painted locally when the operator presses Steer, before the engine has
// recorded anything. The engine's own `[steer]` message is the read receipt. This module
// matches the two without confusing a repeated sentence, or an older steer with the same
// words, for the current one.
import { state } from './state.js';

/**
 * The painted steers and their seen engine echoes for one chat.
 *
 * A steer belongs to the conversation it was sent to, not to whichever project is open
 * right now. Switching away used to clear the page's single overlay list, so returning
 * before the engine had read it showed neither the waiting post nor its breathing dot.
 * Keeping each session's list here makes a switch park it with that chat and bring it
 * back intact; the engine's echo still retires exactly one painted copy in that chat.
 */
export function steerStore(sessionId = state.sessionId) {
  const key = String(sessionId || '');
  if (!key) return { pending: [], echoes: new Set() };
  if (!(state.steerStores instanceof Map)) state.steerStores = new Map();
  let row = state.steerStores.get(key);
  if (!row) {
    row = { pending: [], echoes: new Set() };
    state.steerStores.set(key, row);
  }
  if (!Array.isArray(row.pending)) row.pending = [];
  if (!(row.echoes instanceof Set)) row.echoes = new Set(row.echoes || []);
  return row;
}

/** The sentence is the identity: the [steer 13:02:11] stamp and punctuation are not. */
export function steerMarker(message) {
  return String(message?.text || '')
    .replace(/^\[steer[^\]]*\]/i, '[steer]')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?]+$/, '')
    .toLowerCase();
}

/** Is this a user message the engine recorded for a steer? */
export function isSteerEcho(message) {
  return (
    message?.type === 'user' &&
    /^\[steer(?:\s+\d{2}:\d{2}:\d{2})?\]/i.test(String(message?.text || ''))
  );
}

/**
 * Remove the page's painted copies whose engine echo has arrived.
 *
 * One local copy is matched to one *new* engine echo, so two identical steers do not
 * consume a single receipt. `seen` remembers every engine steer message already accounted
 * for, so a freshly painted copy cannot match an older steer with the same words. The
 * engine's own message stays in the transcript and is lifted above a live pane by the
 * renderer while no assistant step follows it.
 *
 * Returns the copies still waiting for a receipt, and the next seen set. Nothing is mutated.
 */
export function settleSteerCopies(pending, messages, seen) {
  const known = new Set(seen instanceof Set ? seen : []);
  const fresh = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isSteerEcho(message) || !message.id) continue;
    const id = String(message.id);
    if (!known.has(id)) fresh.push(message);
  }
  const waiting = [];
  const used = new Set();
  for (const local of Array.isArray(pending) ? pending : []) {
    const marker = steerMarker(local);
    const match = fresh.findIndex((message, i) => !used.has(i) && steerMarker(message) === marker);
    if (match >= 0) used.add(match);
    else waiting.push(local);
  }
  // Even an echo with no local copy (a cancelled steer, another view's steer) is now
  // history, and must not match a steer painted later.
  for (const message of fresh) known.add(String(message.id));
  return { pending: waiting, seen: known };
}
