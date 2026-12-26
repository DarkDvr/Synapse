// Minimizing is a WindowState of its own. Saving only when the window is literally
// Maximized writes maximized:false during a minimize, and showing it through the
// shell's own tray or single-instance path forced Normal. A maximized window then
// came back as its smaller normal rectangle.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const main = fs.readFileSync('shell/MainWindow.xaml.cs', 'utf8');
const app = fs.readFileSync('shell/App.xaml.cs', 'utf8');

function between(source, start, end) {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, `missing ${start}`);
  const to = source.indexOf(end, from + start.length);
  assert.notEqual(to, -1, `missing ${end}`);
  return source.slice(from, to);
}

test('minimizing keeps the last non-minimized state and the normal rectangle', () => {
  const save = between(main, 'internal void SaveWindowState()', '// ── maximising');
  assert.match(save, /var state = WindowState == WindowState\.Minimized \? _rememberedState : WindowState;/);
  assert.match(save, /var box = WindowState == WindowState\.Normal \? new Rect\(Left, Top, Width, Height\) : RestoreBounds;/);
  assert.match(save, /maximized = state == WindowState\.Maximized/);

  const changed = between(main, 'protected override void OnStateChanged', '// ── messages');
  assert.match(changed, /if \(WindowState != WindowState\.Minimized\) _rememberedState = WindowState;/);
  assert.ok(
    changed.indexOf('_rememberedState = WindowState') < changed.indexOf('SaveWindowState();'),
    'the remembered state is updated before it is written'
  );
});

test('showing from the tray restores the remembered state instead of forcing Normal', () => {
  const show = between(main, 'internal void ShowRemembered()', '    /// Open a project file');
  assert.match(show, /var state = _rememberedState;[\s\S]*?Show\(\);[\s\S]*?if \(WindowState != state\) WindowState = state;[\s\S]*?Activate\(\);/);

  const showWindow = between(app, 'internal void ShowWindow()', '// ── tray');
  assert.match(showWindow, /_window\.ShowRemembered\(\);/);
  assert.doesNotMatch(showWindow, /WindowState|Show\(\)/);

  const secondLaunch = between(app, 'IntPtr OnShowRequest', '// ── window');
  assert.match(secondLaunch, /Dispatcher\.Invoke\(ShowWindow\);/);
  assert.doesNotMatch(secondLaunch, /WindowState/);
});

test('maximizing uses the normal rectangle monitor while a window is still minimized off screen', () => {
  const proc = between(main, 'IntPtr WindowProc(', '        // The compositor or the display changed');
  assert.match(proc, /new NativeWindowPlacement \{ length = Marshal\.SizeOf<NativeWindowPlacement>\(\) \}/);
  assert.match(proc, /GetWindowPlacement\(hwnd, ref placement\)/);
  assert.match(proc, /MonitorFromRect\(ref placement\.normalPosition, MONITOR_DEFAULTTONEAREST\)/);
  assert.match(proc, /:\s*MonitorFromWindow\(hwnd, MONITOR_DEFAULTTONEAREST\)/);
  assert.doesNotMatch(proc, /var monitor = MonitorFromWindow/);
});
