// The screen badge: a worker is using this PC's mouse and keyboard, and this is how
// the operator takes it back.
//
// The permission lasts the run, not one command, so the badge has to be reachable at
// any moment — it is the only way out short of stopping the run.
import { state } from './state.js';
import { esc } from './format.js';
import { $ } from './dom.js';
import { api } from './api.js';
import { toast } from './toast.js';
import { roleLabel } from './run-view.js';

/**
 * The screen lease badge: who has the operator's mouse, keyboard and focus.
 *
 * Shown from the server's answer, not from an event, so a page opened mid-lease
 * or a stream that dropped still tells the truth. Take Back is the one control:
 * the work keeps running, it just cannot take the screen again without asking.
 *
 * A lease a tool asked for carries its deadline (`until`), and the badge counts it
 * down: "0:14 left" is the difference between a loan and a claim on the machine.
 */
let ticker = 0;

function clockText(ms) {
  const left = Math.max(0, Math.ceil(Number(ms) / 1000));
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} left`;
}

function stopTicker() {
  if (ticker) clearInterval(ticker);
  ticker = 0;
}

export function renderDesk() {
  const badge = $('deskBadge');
  if (!badge) return;
  stopTicker();
  const desk = state.desk;
  if (!desk) {
    badge.hidden = true;
    return;
  }
  const who = [desk.role ? roleLabel(desk.role) : '', desk.task || ''].filter(Boolean).join(' · ');
  const project = String(desk.dir || '').split(/[\\/]/).filter(Boolean).pop() || '';
  const actor = who || (desk.reason ? 'A model' : 'A worker');
  const what = desk.window ? ` in ${desk.window}` : '';
  $('deskBadgeTitle').textContent = 'Screen in use';
  const paint = () => {
    const left = desk.until ? clockText(desk.until - Date.now()) : '';
    $('deskBadgeWho').textContent =
      `${actor} may use your mouse and keyboard${project ? ` (${project})` : ''}${what}.` +
      (desk.reason ? ` ${desk.reason}` : '') +
      (left ? ` · ${left}` : '');
  };
  paint();
  badge.hidden = false;
  if (desk.until) ticker = setInterval(paint, 1000);
}

export async function takeBackScreen() {
  try {
    await api('POST', '/api/desk/release', { why: 'the operator took it back' });
  } catch (err) {
    toast('Could Not Take the Screen Back', err.message);
    return;
  }
  state.desk = null;
  renderDesk();
  toast('Screen Taken Back', 'The AI cannot take your mouse or keyboard again without asking.');
}
