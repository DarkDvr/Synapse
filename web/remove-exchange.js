// Remove the last exchange: the operator's last prompt and the answer to it.
//
// There is exactly one deletion, and it is a suffix: the engine's revert boundary
// takes the last operator message and everything after it. The button sits in the
// last message's own header, left of Reuse, and appears only when the server says
// the last exchange is a clean one; hovering it tints the posts red, and a second
// click within three seconds commits.
// The files, the plan and every worker session stay.
import { state } from './state.js';
import { $ } from './dom.js';
import { esc } from './format.js';
import { api } from './api.js';
import { toast } from './toast.js';
import { chatAtBottom, scrollChatToBottom } from './chat-scroll.js';

/** How long a first click stays a confirmation, the same three seconds Compact uses. */
export const REMOVE_CONFIRM_MS = 3000;
/** The height slide after the server has committed; long enough to read, short enough not to wait. */
export const REMOVE_ANIMATION_MS = 500;

let confirmUntil = 0;
let confirmTimer = 0;
let busy = false;

const missing = (name) => () => {
  throw new Error(`remove-exchange.js: ${name} was not wired at boot`);
};
const wired = { loadMessages: missing('loadMessages') };

export function removeExchangeWiring(fns) {
  Object.assign(wired, fns);
}

function transcript() {
  return $('transcript');
}

/**
 * Is there no exchange this chat could ever remove? Then there is no control at all.
 *
 * Two things are permanent: the server saying the boundary is not clean (a steer, a
 * compaction, a refusal inside the turn), and a Multi-mode chat, where removing one
 * exchange is not the model of what happened.
 */
function removeRefused() {
  if (!state.removeInfo?.available) return true;
  if (state.mode !== 'single') return true;
  if (!state.sessionId) return true;
  if (!state.removeInfo.messageID) return true;
  return false;
}

/**
 * Why the control is disabled right now, or null when it can be used.
 *
 * Everything here is temporary, and it is spoken rather than hidden: after a Stop the
 * control vanished for a poll or two and the operator was left guessing whether the
 * feature had broken (4 Dec). A control that says what it is waiting for beats a control
 * that disappears.
 */
export function removeBlocked() {
  if (busy) return 'The last exchange is being removed.';
  // Removing is a request to the server; the chip says so instead of failing it.
  if (state.link === 'offline') return 'The page is disconnected.';
  const messages = state.messages || [];
  if (!messages.length || !messages.some((m) => m.id === state.removeInfo?.messageID)) return 'The chat is still loading.';
  if (state.streaming || state.compacting) return 'Wait for the answer to finish.';
  if (state.stopping) return 'Waiting for the chat to stop.';
  if (state.busy || state.busyInfo?.busy || state.busySessions?.has(state.sessionId) || state.canStop) {
    return 'Wait for the turn to finish.';
  }
  if (state.forms?.length || state.permissions?.length || state.lease) return 'Answer the card over the chat first.';
  if (state.runs?.size) return 'A delegation is running.';
  if (messages.some((m) => String(m?.id || '').startsWith('local-'))) return 'A message is still being sent.';
  return null;
}

/** Can this chat offer the one deletion right now? */
function ready() {
  return !removeRefused() && !removeBlocked();
}

function setHighlight(which) {
  const box = transcript();
  if (!box) return;
  box.classList.toggle('is-remove-preview', which === 'preview');
  box.classList.toggle('is-remove-confirm', which === 'confirm');
}

/**
 * What else the delete would take, in the operator's words.
 *
 * A turn can contain harness notes — a background shell's mirror, an Auto-Answer,
 * a worker's report. They go with the exchange because the engine's revert is a
 * suffix, so the button says so instead of hiding them. (They used to make the button
 * disappear entirely, which took the one deletion away on exactly the busy turns an
 * operator wants to undo — reported 29 Nov.)
 */
function notesLine() {
  const notes = Number(state.removeInfo?.notes) || 0;
  if (!notes) return '';
  return ` ${notes === 1 ? 'One harness note' : `${notes} harness notes`} in that turn ${notes === 1 ? 'goes' : 'go'} too.`;
}

/** The delete control, in the header of the one post it can remove. */
export function removeButtonHtml(message, remove) {
  if (!remove || message?.type !== 'user' || removeRefused()) return '';
  const id = String(message.id || '');
  if (!id || id !== state.removeInfo.messageID) return '';
  const confirming = Date.now() < confirmUntil;
  const tail = notesLine();
  // Disabled rather than absent while something temporary is in the way, with the
  // reason in its own tooltip: a control that disappears teaches nothing (4 Dec).
  const blocked = removeBlocked();
  const base =
    `The files, the plan and any worker work stay.${tail}`;
  const title = blocked
    ? `${blocked} ${base}`
    : confirming
      ? `Click again to remove your last message and its response. ${base}`
      : `Remove your last message and its response from this chat. ${base}`;
  const label = blocked
    ? `Remove the last exchange — ${blocked}`
    : confirming
      ? 'Confirm removing the last exchange'
      : 'Remove the last exchange';
  const armed = confirming && !blocked;
  return `<button type="button" class="msg-remove${armed ? ' is-confirm' : ''}${blocked ? ' is-blocked' : ''}"` +
    ` data-remove-msg="${esc(id)}"${blocked ? ' disabled aria-disabled="true"' : ''} title="${esc(title)}"` +
    ` aria-label="${esc(label)}">${armed ? 'Remove Exchange?' : 'Remove Exchange'}</button>`;
}

/** Update the one in-post button when the page's state changes under it. */
export function renderRemoveChip() {
  const buttons = [...document.querySelectorAll('#transcript [data-remove-msg]')];
  if (!buttons.length) return;
  if (busy) {
    for (const btn of buttons) {
      btn.hidden = false;
      btn.disabled = true;
      btn.classList.add('is-confirm');
      btn.textContent = 'Removing…';
      btn.title = 'The exchange is being removed. The files and the plan stay.';
      btn.setAttribute('aria-label', 'Removing the last exchange');
    }
    return;
  }
  const blocked = removeBlocked();
  if (blocked) {
    // The same sentence the fresh markup carries: the control stays where it is and
    // says what it is waiting for, instead of vanishing for a poll and coming back
    // (4 Dec, right after a Stop).
    for (const btn of buttons) {
      btn.hidden = false;
      btn.disabled = true;
      btn.classList.remove('is-confirm');
      btn.classList.add('is-blocked');
      btn.textContent = 'Remove Exchange';
      btn.title = `${blocked} The files, the plan and any worker work stay.`;
      btn.setAttribute('aria-label', `Remove the last exchange — ${blocked}`);
    }
    confirmUntil = 0;
    clearTimeout(confirmTimer);
    setHighlight(null);
    return;
  }
  if (removeRefused()) {
    for (const btn of buttons) {
      btn.hidden = true;
      btn.disabled = false;
      btn.classList.remove('is-confirm');
    }
    confirmUntil = 0;
    clearTimeout(confirmTimer);
    setHighlight(null);
    return;
  }
  const confirming = Date.now() < confirmUntil;
  const tail = notesLine();
  for (const btn of buttons) {
    btn.hidden = false;
    btn.disabled = false;
    btn.classList.toggle('is-confirm', confirming);
    btn.textContent = confirming ? 'Remove Exchange?' : 'Remove Exchange';
    btn.title = confirming
      ? `Click again to remove your last message and its response.${tail} The files, the plan and any worker work stay.`
      : `Remove your last message and its response from this chat.${tail} The files, the plan and any worker work stay.`;
    btn.setAttribute('aria-label', confirming ? 'Confirm removing the last exchange' : 'Remove the last exchange');
  }
}

/** The first look: show exactly what the delete would take. */
export function previewRemoveExchange() {
  if (busy || Date.now() < confirmUntil || !ready()) return;
  setHighlight('preview');
}

/** Leaving the button takes the preview with it, unless a confirmation is waiting. */
export function endRemovePreview() {
  if (busy || Date.now() < confirmUntil) return;
  setHighlight(null);
}

/** The chip's click: first is a question, second within three seconds is the answer. */
export function removeExchangeClick() {
  if (busy || !ready()) return;
  if (Date.now() < confirmUntil) {
    void runRemoveExchange();
    return;
  }
  confirmUntil = Date.now() + REMOVE_CONFIRM_MS;
  setHighlight('confirm');
  renderRemoveChip();
  clearTimeout(confirmTimer);
  confirmTimer = setTimeout(() => {
    confirmUntil = 0;
    if (!busy) {
      setHighlight(null);
      renderRemoveChip();
    }
  }, REMOVE_CONFIRM_MS + 50);
}

/** Put the chip and the highlight back to idle when the chat changes. */
export function resetRemoveExchange() {
  busy = false;
  confirmUntil = 0;
  clearTimeout(confirmTimer);
  setHighlight(null);
  renderRemoveChip();
}

/**
 * Animate the posts out, then let the transcript reload from the engine.
 *
 * The height is measured first and written as a keyframe: CSS cannot animate to
 * `height: auto`, and a class that merely hid the posts would make the conversation
 * jump. The reduction of the scroll box is what makes what remains above slide down
 * to the composer. A reader with reduced motion gets the same removal without the
 * slide.
 */
function collapseExchange(nodes) {
  return new Promise((resolve) => {
    if (!nodes.length) return resolve();
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced || typeof nodes[0]?.animate !== 'function') return resolve();
    let left = nodes.length;
    const done = () => {
      left -= 1;
      if (left === 0) resolve();
    };
    for (const node of nodes) {
      const style = getComputedStyle(node);
      const height = node.getBoundingClientRect().height;
      // A measured height includes padding; make the box agree with it, or the first
      // frame grows taller before it starts to collapse.
      node.style.boxSizing = 'border-box';
      node.style.overflow = 'hidden';
      node.style.pointerEvents = 'none';
      const anim = node.animate(
        [
          {
            height: `${height}px`,
            opacity: 1,
            marginBottom: style.marginBottom,
            paddingTop: style.paddingTop,
            paddingBottom: style.paddingBottom,
            borderTopWidth: style.borderTopWidth,
          },
          {
            height: '0px',
            opacity: 0,
            marginBottom: '0px',
            paddingTop: '0px',
            paddingBottom: '0px',
            borderTopWidth: '0px',
          },
        ],
        { duration: REMOVE_ANIMATION_MS, easing: 'cubic-bezier(0.22, 0.61, 0.36, 1)', fill: 'forwards' },
      );
      anim.finished.then(done, done);
    }
  });
}

async function runRemoveExchange() {
  const sessionId = state.sessionId;
  if (!sessionId || busy) return;
  busy = true;
  confirmUntil = 0;
  clearTimeout(confirmTimer);
  setHighlight('confirm');
  renderRemoveChip();
  try {
    await api('POST', `/api/sessions/${encodeURIComponent(sessionId)}/remove-last`);
    if (state.sessionId !== sessionId) {
      // The operator moved on while the request was in flight; the new chat owns
      // the screen and its own reset already put this chip away.
      busy = false;
      return;
    }
    const wasAtBottom = chatAtBottom();
    const nodes = [...document.querySelectorAll('#transcript [data-remove-target]')];
    await collapseExchange(nodes);
    busy = false;
    state.removeInfo = { available: false };
    setHighlight(null);
    renderRemoveChip();
    await wired.loadMessages();
    if (wasAtBottom) scrollChatToBottom();
  } catch (err) {
    busy = false;
    confirmUntil = 0;
    setHighlight(null);
    renderRemoveChip();
    const why = String(err?.message || 'The exchange was left as it was.');
    toast('Could Not Remove', why);
  }
}
