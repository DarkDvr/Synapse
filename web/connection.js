// DISCONNECTED: the page's own state when it cannot reach Synapse.
//
// The page is driven by one live stream, so when the stream goes, every control on
// the page is a promise the server cannot keep: a Send that fails, a Stop that
// reaches nothing, a role picker writing a config nobody receives. That is one fact,
// not a pile of disabled buttons, so it is one state — `state.link` — and everything
// that would talk to the server reads it.
//
// Two earlier answers were wrong. A card across the page interrupted typing
// mid-sentence for a Wi-Fi blip that healed itself, and it called a restart a
// disconnection (6 Dec). So there is no popup: the STATUS block says it, where the
// version normally sits, and the controls go quiet under it.
//
// A blip is not a state change either: nothing is disabled until the link has been
// gone for OFFLINE_GRACE_MS, which is longer than a reconnect takes. The operator
// keeps typing through the blip, and if it heals they never see the state at all.
//
// The message box is the one control that stays open: a minute without a server is a
// minute the operator may want to write in, or copy out of, and disabling it took the
// words out from under them along with the Send (6 Dec). Send and the rest wait.
import { state } from './state.js';
import { $ } from './dom.js';
import { renderStatus } from './status-line.js';
import { renderComposer } from './composer.js';
import { closeRunMenu } from './run-menu.js';

/** How long a missing stream is still "a blip", in milliseconds. */
export const OFFLINE_GRACE_MS = 3000;

let grace = null;

/** The stream opened, or the server said hello. Both mean the page is live. */
export function noteConnected() {
  if (grace) { clearTimeout(grace); grace = null; }
  if (state.link === 'live') return;
  state.link = 'live';
  render();
}

/** The stream dropped. Disable nothing yet: a reconnect is usually seconds away. */
export function noteDisconnected(waitMs = OFFLINE_GRACE_MS) {
  if (state.link === 'offline' || grace) return;
  state.link = 'connecting';
  grace = setTimeout(() => {
    grace = null;
    state.link = 'offline';
    render();
  }, waitMs);
}

/** Apply the state to the page. */
function render() {
  const down = state.link === 'offline';
  document.body.classList.toggle('is-offline', down);

  // Settings is a reading of the server's config and writes it back; neither is
  // possible offline. Nothing else ever sets this button's disabled flag.
  const settings = $('settingsBtn');
  if (settings) settings.disabled = down;

  // The rail is requests: the project list (a switch is a server read), Add, its
  // ⋯ menu, Settings, Update, Tools and the probe, and the LAN switch. They close
  // while the STATUS block stays readable.
  //
  // The console is *not* one of them. Its three buttons message the window, not the
  // server (app.js, `webview.postMessage`), and the Start Server one is the page's
  // own way back when the server was stopped from the tray — the one control a
  // disconnected page must keep.
  for (const el of document.querySelectorAll('.tree-block, .side-nav, .sidebar-tools, #remoteToggle')) {
    inert(el, down);
  }

  // The empty stage's one button is a project being made.
  const newProject = $('emptyNewProject');
  if (newProject) newProject.disabled = down;
  // A question panel is an answer on its way to the server: its buttons and its box
  // wait with the rest. It lives in the transcript, so it is closed on its own.
  inert($('askHost'), down);

  // The role cards are static markup: renderRoleActivity rewrites their classes and
  // renderEffort rewrites its own button's disabled flag, so a `disabled` written
  // here would be undone by the next paint. `inert` belongs to nobody else, and it
  // closes the picker, the effort button and the role's settings together.
  for (const card of document.querySelectorAll('#topology .role-card')) {
    inert(card, down);
  }

  // Composer, status block: their own renderers know how to say it. An open
  // automation menu belongs to a server that is gone, so it is put away rather than
  // left standing over a dead dock.
  if (down) closeRunMenu();
  renderComposer();
  renderStatus();
}

/** Close or reopen one region without touching its own flags. */
function inert(el, on) {
  if (!el) return;
  if (on) el.setAttribute('inert', '');
  else el.removeAttribute('inert');
}
