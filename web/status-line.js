// The bottom-left status block: the engine, the last event, the local model.
//
// Three lines that answer "is anything wrong?" without opening a log. Each says a fact
// and a time, and the time is the point: an engine that is ready and an event four
// minutes old is a different situation from both being current.
import { state } from './state.js';
import { esc, relTime, ago, versionTag, shortSpan } from './format.js';
import { $ } from './dom.js';
import { api, serverNow } from './api.js';
import { toast } from './toast.js';
import { providerSyncNote } from './provider-sync-note.js';
import { stepBar } from './transcript.js';
import { providerLabel } from './provider-list.js';
import { modelByRef, architectSelection, currentRun } from './run-view.js';
import { isBusy } from './projects.js';
import { isLocalServer } from './settings-data.js';
import { renderKeep } from './run-menu.js';

// ── status ──────────────────────────────────────────────────────
export async function refreshStatus() {
  try {
    state.status = await api('GET', '/api/status');
    state.power = state.status?.power || null;
    state.workspace = state.status?.engine?.workspace || '';
    // The page got an answer, so the server is running; the app overrides this the
    // moment it says otherwise, and a failed fetch below leaves it alone.
    state.server = { state: 'running', reason: '' };
  } catch (err) {
    state.status = { engine: { ready: false, kind: 'engine' }, bootError: err.message };
    state.power = null;
  }
  renderStatus();
  renderKeep();
  noteProviderSync();
}

// The boot asked every provider what it serves. One that did not answer kept its old
// list, which is fine — a local server the operator has not launched yet, or a
// provider with a bad minute — but the operator should know which lists are old,
// because a stale list is how a role ends up on a model that no longer exists.
// Said once per page load, not on every status poll.
let syncNoted = false;
function noteProviderSync() {
  if (syncNoted) return;
  const sync = state.status?.providerSync;
  if (!sync) return;
  syncNoted = true;
  const note = providerSyncNote(sync);
  if (note) toast(note.title, note.body);
}

export function renderStatus() {
  const engine = state.status?.engine || {};
  const ready = Boolean(engine.ready);
  const failed = Boolean(state.status?.bootError);
  // The app knows one thing the server cannot tell it: that it is not running.
  // That answer wins — a stopped server is not "starting", and saying so is the
  // whole point of the red dot.
  const server = state.server?.state;
  const down = server === 'stopped' || server === 'failed';
  // A page that cannot reach its server cannot ask the engine anything either. The
  // last answer is a fact from before the cut, so the row says `unknown` rather than
  // showing a green dot beside DISCONNECTED — the one thing worse than a missing
  // reading is a stale one printed as if it were current.
  const cut = state.link === 'offline';

  $('engineDot').className = 'status-dot ' + (down ? 'err' : cut ? 'idle' : failed ? 'err' : ready ? 'ok' : 'warn');
  // `opencode v2.1.0`: the v is the version's own, not a word.
  $('engineState').textContent = down
    ? server
    : cut
      ? 'unknown'
      : ready
        ? `${engine.kind} ${versionTag(engine.version)}`.trim()
        : failed ? 'failed' : 'starting';

  // The version this page is actually talking to. It is set from the server's
  // answer, not from anything the window read at launch, so a restart moves it
  // without closing the window.
  const version = String(state.status?.version || '').trim();
  const onDisk = String(state.status?.sourceVersion || '').trim();
  const note = $('statusVersion');
  if (note) {
    let text = '';
    let title = '';
    if (cut) {
      // A page that cannot reach its server has no version to report: the number is a
      // fact from before the drop. The one thing it does know is that it is cut off,
      // and that is what the line says until the link is back (web/connection.js).
      text = 'DISCONNECTED';
      title = 'This page has lost Synapse. It reconnects by itself; the controls wait until it does.';
    } else {
      // The server reads its version once at boot, so a page reload cannot change it.
      // When the files are newer than the process, say so: otherwise Ctrl+F5 looks
      // like it did nothing (9 Nov).
      const pending = onDisk && version && onDisk !== version;
      text = version ? `v${version}${pending ? ` → v${onDisk}` : ''}` : '';
      title = pending ? `A newer build is on disk. Restart Synapse to run v${onDisk}.` : '';
    }
    note.classList.toggle('is-offline', cut);
    // Written only when it changes: this cell is a polite live region, and rewriting
    // the same version on every poll would make a screen reader say it on every poll.
    if (note.textContent !== text) note.textContent = text;
    if (note.title !== title) note.title = title;
  }

  // There is no separate "Event stream" row any more: this dot is the stream's
  // state, and the age on its label is the evidence. A row that said "connected"
  // next to a clock that keeps resetting said the same thing twice.
  $('eventDot').className = 'status-dot ' + (state.streamLive ? 'ok' : 'idle');
  renderLastEventAge();
}

/** 10s, 2m, 3h: a unit that never makes you do arithmetic, rounded down. */

export function renderLastEventAge() {
  const label = $('lastEventLabel');
  if (!label) return;
  label.textContent = state.lastEventAt
    ? `Last event (${shortSpan(Date.now() - state.lastEventAt)})`
    : 'Last event';
}

/** Is this provider a server on this machine? True for `local` and for
 *  `llamacpp`, which is the same kind of thing speaking a slightly different
 *  dialect about itself — and for any address that points at this machine,
 *  whatever type the row was given. A custom runtime added as "openai" with a
 *  localhost URL answers here like any other; before this the type won and the
 *  sidebar said nothing was running while it served every turn (4 Nov).
 *  Mirrors providerType() in src/providers.js — the UI has no imports from the
 *  server, so the rule is written once here too. */

/** The badge beside this provider's models.
 *
 * There is one badge for every server on this machine, whichever dialect it speaks.
 * A `llamacpp` server is a local LLM exactly as an LM Studio one is — the difference
 * is which endpoint answers "what is your window", not what kind of thing it is —
 * so labelling it separately split the model picker into a second LOCAL-looking
 * section for no reason the operator cares about. */

/**
 * The sidebar's Local LLM row: which local model servers are answering right now.
 *
 * It used to count them — "2 servers · 9 models" — which describes the shape of
 * the config and nothing the operator can act on. They turn a server on and want
 * to know Synapse can see it, so the row names the ones that answer: "Strata,
 * Bionic". The count is in the tooltip, where it costs nothing.
 *
 * One dot, four meanings, and each is a different colour on purpose:
 *   grey   - nothing is registered here
 *   red    - registered, and none of it answers
 *   green  - answering, and nothing is using it
 *   yellow - answering, and serving a turn right now
 */
export async function renderLlmStatus() {
  const row = $('llmRow');
  const out = $('llmState');
  if (!row || !out) return;
  const dot = row.querySelector('.status-dot');
  const paint = (state, text, title) => {
    if (dot) dot.className = `status-dot ${state}`;
    if (out.textContent !== text) out.textContent = text;
    if (row.title !== title) row.title = title;
  };

  const providers = Array.isArray(state.config?.engine?.opencode?.providers)
    ? state.config.engine.opencode.providers
    : [];
  const local = providers.filter(isLocalServer);
  if (!local.length) {
    paint('idle', 'not set', 'No local model server is registered. Add one in Settings > Providers.');
    return;
  }

  let servers = [];
  try {
    servers = (await api('GET', '/api/providers/health')).servers || [];
    state.llmAsked = true;
  } catch {
    // Asking failed, so the row must not guess. Grey and "unknown" is the honest
    // reading: it is what a server that cannot answer the question looks like,
    // and it is not a claim about any model server.
    paint('idle', 'unknown', 'Cannot ask Synapse which local servers are answering right now. The Engine row says whether the engine is answering right now.');
    return;
  }
  const up = servers.filter((s) => s.up);
  const down = servers.filter((s) => !s.up);
  const count = `${local.length} server${local.length === 1 ? '' : 's'}, ` +
    `${local.reduce((n, p) => n + (Array.isArray(p.models) ? p.models.length : 0), 0)} models`;
  const detail = servers
    .map((s) => `${s.name}: ${s.up ? 'answering' : 'not answering'}`)
    .join('\n');

  if (!up.length) {
    // Red is a claim that something that should answer does not. Before the row
    // has had one answer at all it cannot make that claim: a server still loading
    // its model, or one busy enough to be slow for a moment, is not down.
    if (!state.llmAsked) {
      paint('idle', 'asking…', `${count}\n${detail}`);
      return;
    }
    paint('err', 'no answer', `${count}\n${detail}\nA configured server that does not answer fails its turn.`);
    return;
  }

  // Yellow only when the server doing the work is one of these: a cloud turn must
  // not make the local row look busy.
  const working = Boolean(currentRun()) || isBusy(state.sessionId);
  const busyRef = currentRun()?.model || architectSelection()?.ref || '';
  const busyId = String(busyRef).split('/')[0];
  const serving = working && up.some((s) => s.id === busyId);

  paint(
    serving ? 'live' : 'ok',
    up.map((s) => s.name).join(', '),
    `${count}\n${detail}` + (serving ? '\nServing a turn right now.' : ''),
  );
  if (down.length && out) out.title = `${out.textContent} (${down.length} not answering)`;
}

/**
 * The rail's ComfyUI row: is the renderer up, and is it drawing?
 *
 * The same dot and the same three colours the Local LLM row uses — grey is not running,
 * green is running and idle, yellow is a picture in flight. The chip is the operator's own
 * hand in both directions: STOP closes the renderer on the spot, START brings it up, and
 * neither asks (9 Dec, and START on 10 Dec). Only the python inside the configured ComfyUI
 * folder is ever started or stopped.
 */
export async function renderComfyStatus() {
  const row = $('comfyRow');
  const out = $('comfyState');
  const chip = $('comfyChip');
  if (!row || !out) return;
  const dot = row.querySelector('.status-dot');
  let health = null;
  try {
    health = await api('GET', '/api/imagegen/health');
  } catch {
    health = null;
  }
  // Switched off is not "down": there is nothing to watch, so the row is not there.
  if (!health || health.enabled === false) {
    row.hidden = true;
    return;
  }
  row.hidden = false;
  const up = health.up === true;
  const busy = health.busy === true;
  // A start the operator asked for, still coming up. The chip says so and stays unclickable
  // until ComfyUI answers, so a second click cannot look like the first one did nothing.
  let starting = !up && state.comfyStarting === true;
  if (up) state.comfyStarting = false;
  // A start that never answers gives the chip back: a flag left on would keep a dead
  // STARTING on the rail for ever. ComfyUI boots in about twenty seconds; a minute is
  // generous, and a green row clears the flag long before this.
  if (starting && Date.now() - Number(state.comfyStartingAt || 0) > 60000) {
    state.comfyStarting = false;
    starting = false;
  }
  if (chip) {
    // The word is the state, not a progress bar: START while the renderer is down and
    // STOP while it runs. A start in flight is a disabled START and a row that says
    // "starting" — a wider STARTING pushed "not running" out of the rail's column.
    const word = up ? 'STOP' : 'START';
    const title = up
      ? 'Stop ComfyUI - closes it now, no confirmation'
      : starting
        ? 'ComfyUI is starting - the row turns green when it answers'
        : 'Start ComfyUI - starts the renderer and nothing else';
    chip.disabled = starting;
    if (chip.textContent !== word) chip.textContent = word;
    if (chip.title !== title) chip.title = title;
  }
  const paint = (state, text, title) => {
    if (dot) dot.className = `status-dot ${state}`;
    if (out.textContent !== text) out.textContent = text;
    if (row.title !== title) row.title = title;
  };
  // The renderer's own step, when its socket has said one. The card in the chat reads the
  // same field, so the row and the card cannot disagree.
  const step = health.progress && Number(health.progress.steps) > 0 ? health.progress : null;
  state.comfyProgress = up && busy ? health.progress || null : null;
  // One word for the card, from facts the server measured: the renderer is not answering
  // yet, it has work queued behind another render, it is drawing, or it is up and idle.
  state.comfyPhase = !up ? 'starting' : busy ? 'generating' : Number(health.queued) > 0 ? 'queued' : 'idle';
  // The imagegen card in the chat draws the same step, and a card only redraws when the
  // transcript's signature moves. The row kept up on its own clock while the bar sat on the
  // step it happened to be drawn at — "4 or 5 of 10, never lower or higher" (10 Dec). So the
  // poll says whether anything moved, and the caller redraws the transcript when it did.
  const stepNow = `${state.comfyPhase}:${step ? `${step.step}/${step.steps}` : ''}`;
  const changed = stepNow !== state.comfyStepSig;
  state.comfyStepSig = stepNow;
  // The imagegen card's own word, written here for the same reason the row is: a step has no
  // message behind it, so the transcript's signature never moves and the bar sat still (10 Dec).
  const cardWord = document.querySelector('[data-live="imagegen"]');
  if (cardWord) {
    if (up && busy) {
      const cleaning = String(step?.kind || '') === 'cleanup';
      const word = cleaning ? 'Cleanup' : 'Generating';
      const text = step ? `${word} ${stepBar(step.step / step.steps)}` : word;
      if (cardWord.textContent !== text) cardWord.textContent = text;
      if (step) cardWord.title = `${word} ${Math.round((step.step / step.steps) * 100)}%`;
    }
  }
  if (!up) {
    paint(
      'idle',
      starting ? 'starting' : 'not running',
      starting
        ? 'ComfyUI is starting. The row turns green when it answers.'
        : 'ComfyUI is not answering. START launches it; a render asks first.',
    );
  } else if (busy) {
    const cleaning = String(step?.kind || '') === 'cleanup';
    const what = step
      ? cleaning
        ? `cleanup ${Math.round((step.step / step.steps) * 100)}%`
        : `drawing ${step.step} / ${step.steps}`
      : 'drawing';
    paint('live', what, 'ComfyUI is drawing a picture right now.');
  } else {
    paint('ok', 'idle', 'ComfyUI is running and not drawing.');
  }
  return changed;
}