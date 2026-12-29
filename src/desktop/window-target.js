// The window a `take_control` request names, resolved to the title the operator reads.
//
// A tool may pass an hwnd from `windows` instead of a title match. The handle is enough
// to act on, but it is not what the operator calls the window: the card and the lease
// reply said "window 329316" until this lookup was added (27 Dec).
import { pickWindow, windowByHwnd, windowName } from './windows-list.js';

export async function windowFor(args = {}, { listWindows }) {
  let hwnd = Number(args.hwnd) || 0;
  let chosen = null;
  if (hwnd) {
    const listed = await listWindows('');
    if (!listed.ok) return listed;
    chosen = windowByHwnd(listed.all || [], hwnd);
    if (!chosen) {
      return {
        ok: false,
        text: `No window has the handle ${hwnd}. Call \`windows\` again and use a handle from the list — its title names the window on the card.`,
      };
    }
  } else if (args.match) {
    const listed = await listWindows(args.match);
    if (!listed.ok) return listed;
    chosen = pickWindow(listed.all || [], args.match);
    if (!chosen) return { ok: false, text: `No window matches “${String(args.match).trim()}”. Call windows to see what is open.` };
    hwnd = Number(chosen.hwnd) || 0;
  }
  if (!hwnd) return { ok: false, text: 'Name the window: an hwnd from `windows`, or a `match` on its title.' };
  return { ok: true, hwnd, title: windowName(chosen), process: String(chosen?.process || '').trim() };
}
