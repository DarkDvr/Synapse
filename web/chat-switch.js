// The short curtain between conversations.
//
// Opening a project starts its transcript fetch and covers the old chat at the same
// time. The cover is not tied to any one request: while it is up, newer clicks take
// over the same curtain, so a rapid run through the rail is one quiet wait rather
// than a row of half-finished fades. `state.switching` also holds transcript draws
// and sending until the winning chat has its data and is painted underneath.
import { state } from './state.js';
import { $ } from './dom.js';

export const CHAT_COVER_MS = 120;
export const CHAT_LOADER_AFTER_MS = 140;
export const CHAT_LOADER_MIN_MS = 150;

let active = false;
let coveredAt = 0;
let loaderAt = 0;
let loaderShownAt = 0;
let loaderMinMs = CHAT_LOADER_MIN_MS;
let loaderTimer = 0;
let reloadAfter = false;

const reducedMotion = () =>
  Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);

function showLoader() {
  if (!active || loaderShownAt) return;
  loaderShownAt = Date.now();
  $('chatDock')?.classList.add('is-waiting');
}

/** Start watching for a wait long enough to deserve the status. */
function watchLoader() {
  if (!active || loaderShownAt || loaderTimer) return;
  const wait = loaderAt - Date.now();
  if (wait <= 0) {
    showLoader();
    return;
  }
  loaderTimer = setTimeout(() => {
    loaderTimer = 0;
    if (active) showLoader();
  }, wait);
}

function stopLoaderWatch() {
  if (loaderTimer) clearTimeout(loaderTimer);
  loaderTimer = 0;
}

/**
 * Cover the transcript and lock its old content.
 *
 * Calling this again while the curtain is up keeps its original clock. A new click
 * may cancel an earlier target's pending paint, but it must not restart the fade or
 * make the loader blink.
 */
export function beginChatSwitch() {
  if (active) {
    watchLoader();
    return;
  }
  active = true;
  state.switching = true;
  const calm = reducedMotion();
  const now = Date.now();
  coveredAt = now + (calm ? 0 : CHAT_COVER_MS);
  loaderAt = now + (calm ? 0 : CHAT_LOADER_AFTER_MS);
  loaderMinMs = calm ? 0 : CHAT_LOADER_MIN_MS;
  loaderShownAt = 0;
  const dock = $('chatDock');
  dock?.classList.add('is-switching');
  dock?.classList.remove('is-waiting');
  dock?.setAttribute('aria-busy', 'true');
  const transcript = $('transcript');
  if (transcript) transcript.inert = true;
  const tools = $('chatTools');
  if (tools) tools.inert = true;
  watchLoader();
}

/**
 * The winning load has its data. Stop a loader that has not appeared yet, so a
 * switch that finished within the cover time never flashes it.
 */
export function chatSwitchReady() {
  if (!active || loaderShownAt) return;
  stopLoaderWatch();
}

/**
 * A background message reload arrived while the curtain was up. Remember to ask
 * once more when it lifts: the reload may be the one carrying the final post or
 * the turn's idle snapshot, and dropping it left a finished chat on the old page.
 */
export function deferChatReload() {
  if (active) reloadAfter = true;
}

/** The newest open owns the work now; discard a deferred reload from the old one. */
export function clearChatReload() {
  reloadAfter = false;
}

/** Take the pending reload exactly once, when the winning switch has finished. */
export function takeChatReload() {
  const wanted = reloadAfter;
  reloadAfter = false;
  return wanted;
}

/**
 * Resolve when the cover may be lifted: once the old chat has fully faded, and —
 * if the loader did appear — after its short minimum so it cannot blink.
 *
 * Callers must re-check their own request ticket after this resolves. The promise
 * belongs to the shared curtain; a later click does not cancel it, it supersedes
 * the caller.
 */
export function waitForChatSwitch() {
  if (!active) return Promise.resolve();
  const until = Math.max(coveredAt, loaderShownAt ? loaderShownAt + loaderMinMs : 0);
  const wait = Math.max(0, until - Date.now());
  if (!wait) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, wait));
}

/** Lift the curtain: the next frame fades the painted transcript in. */
export function finishChatSwitch() {
  if (active) {
    active = false;
    stopLoaderWatch();
  }
  // Clean up even when called twice: a stale class must never survive a switch.
  const dock = $('chatDock');
  dock?.classList.remove('is-switching', 'is-waiting');
  dock?.removeAttribute('aria-busy');
  const transcript = $('transcript');
  if (transcript) transcript.inert = false;
  const tools = $('chatTools');
  if (tools) tools.inert = false;
  state.switching = false;
}
