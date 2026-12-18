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
let loading = { phase: 'fetch', received: 0, total: 0, count: 0, measured: false, progress: 0 };

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Paint the loader's one sentence from the stage the page is actually in.
 *
 * The fetch reports compressed-wire size through Content-Length, so its bar is
 * real received bytes rather than a timed guess. Once the page is in hand there
 * is no further engine progress to quote: it says how many messages it is laying
 * out and leaves the same bar complete. A page with no length keeps the moving
 * bar instead of inventing a percentage.
 */
function paintLoaderNote() {
  const detail = $('chatLoaderDetail');
  if (!detail) return;
  if (loading.phase === 'receive') {
    detail.textContent = loading.measured
      ? `Receiving the latest messages · ${Math.round(loading.progress * 100)}%`
      : 'Receiving the latest messages…';
  } else if (loading.phase === 'preparing') {
    detail.textContent = loading.count
      ? `Preparing ${plural(loading.count, 'message')}…`
      : 'Preparing the conversation…';
  } else if (loading.phase === 'drawing') {
    detail.textContent = loading.count
      ? `Laying out ${plural(loading.count, 'message')}…`
      : 'Laying out the conversation…';
  } else {
    detail.textContent = 'Fetching the latest messages…';
  }
  const meter = $('chatLoaderMeter');
  const fill = $('chatLoaderMeterFill');
  if (meter) {
    meter.classList.toggle('is-measured', loading.measured);
    if (loading.measured) meter.setAttribute('aria-valuenow', String(Math.round(loading.progress * 100)));
    else meter.removeAttribute('aria-valuenow');
  }
  if (fill) {
    fill.style.transform = loading.measured ? `scaleX(${Math.max(0, Math.min(1, loading.progress)).toFixed(3)})` : '';
  }
}

/** A new wait starts at its first sentence; a reused curtain does not keep the old target's. */
function resetLoaderNote() {
  loading = { phase: 'fetch', received: 0, total: 0, count: 0, measured: false, progress: 0 };
  paintLoaderNote();
}

/** Real bytes of the transcript fetch, as the browser reports them while reading. */
export function noteChatTransfer(received, total) {
  if (!active) return;
  const got = Math.max(0, Number(received) || 0);
  const size = Math.max(0, Number(total) || 0);
  loading.phase = 'receive';
  loading.received = size ? Math.min(got, size) : got;
  loading.total = size;
  loading.measured = size > 0;
  loading.progress = size > 0 ? loading.received / size : 0;
  paintLoaderNote();
}

/** The fetch has finished: name the messages now being set out, or the drawing. */
export function noteChatLoadStage(phase, { count = 0 } = {}) {
  if (!active) return;
  if (phase !== 'preparing' && phase !== 'drawing') return;
  loading.phase = phase;
  loading.count = Math.max(0, Number(count) || 0);
  if (loading.measured) loading.progress = 1;
  paintLoaderNote();
}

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
  resetLoaderNote();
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
