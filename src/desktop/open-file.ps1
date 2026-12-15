# open-file.ps1 - open a project file and bring its window to the front.
# A picture is launched in Edge (`-Viewer` plus `-Url`) because the Photos association on
# this machine spun forever on a valid PNG (16 Dec); other files use their association.
#
# Why this exists: the server is a hidden child process, so when it asks Explorer to
# open a file Windows does not give the launched app the right to take the foreground.
# The picture opens behind Synapse and the operator has to click its taskbar button.
# Explorer still opens the file, and then this helper asks the window that appeared (a
# new top-level window, the started process's main window, or an existing window whose
# title changed to this file) to come forward. Nothing is found by process name.
param(
  [Parameter(Mandatory = $true)][string]$Path,
  [string]$Viewer = '',
  [string]$Url = ''
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Path)) { exit 1 }

if (-not ('SynapseOpen.Win32' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

namespace SynapseOpen {
  public static class Win32 {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    public class WindowInfo { public long Hwnd; public int Owner; public string Title; }

    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool altTab);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();

    public static WindowInfo[] Windows() {
      var list = new List<WindowInfo>();
      EnumWindowsProc cb = (h, l) => {
        if (!IsWindowVisible(h)) return true;
        var sb = new StringBuilder(512);
        if (GetWindowText(h, sb, sb.Capacity) <= 0) return true;
        RECT r;
        if (!GetWindowRect(h, out r)) return true;
        if (r.Right - r.Left < 80 || r.Bottom - r.Top < 40) return true;
        uint owner;
        GetWindowThreadProcessId(h, out owner);
        list.Add(new WindowInfo { Hwnd = h.ToInt64(), Owner = (int)owner, Title = sb.ToString().Trim() });
        return true;
      };
      EnumWindows(cb, IntPtr.Zero);
      return list.ToArray();
    }

    public static void Focus(long hwndLong) {
      IntPtr hwnd = new IntPtr(hwndLong);
      if (hwnd == IntPtr.Zero) return;
      // Restore it if the app opened minimised, and make sure it is shown.
      ShowWindow(hwnd, 9); // SW_RESTORE
      ShowWindow(hwnd, 5); // SW_SHOW
      IntPtr fg = GetForegroundWindow();
      uint fgOwner;
      uint fgThread = GetWindowThreadProcessId(fg, out fgOwner);
      uint me = GetCurrentThreadId();
      bool attached = false;
      if (fgThread != 0 && fgThread != me) attached = AttachThreadInput(me, fgThread, true);
      try {
        BringWindowToTop(hwnd);
        bool ok = SetForegroundWindow(hwnd);
        if (!ok) {
          // The foreground lock can refuse a background caller even when attached.
          // Briefly marking the window topmost raises its z-order; dropping topmost
          // puts it back in the normal order.
          SetWindowPos(hwnd, new IntPtr(-1), 0, 0, 0, 0, 0x0003); // HWND_TOPMOST, NOSIZE|NOMOVE
          SetWindowPos(hwnd, new IntPtr(-2), 0, 0, 0, 0, 0x0003); // HWND_NOTOPMOST
          SetForegroundWindow(hwnd);
        }
      } finally {
        if (attached) AttachThreadInput(me, fgThread, false);
      }
      SwitchToThisWindow(hwnd, true);
    }
  }
}
'@
}

$before = @{}
foreach ($w in [SynapseOpen.Win32]::Windows()) {
  $before[[string]$w.Hwnd] = [string]$w.Title
}

$launched = $null
try {
  if ($Viewer -and $Url) {
    # A picture goes to Edge: the Photos association spun on a valid PNG (16 Dec).
    $launched = Start-Process -FilePath $Viewer -ArgumentList @('--new-window', $Url) -PassThru -ErrorAction SilentlyContinue
  } else {
    $launched = Start-Process -FilePath $Path -PassThru -ErrorAction SilentlyContinue
  }
} catch { }

$base = [System.IO.Path]::GetFileNameWithoutExtension($Path)
$deadline = (Get-Date).AddMilliseconds(4500)
$found = [long]0
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 150
  if ($launched) {
    try {
      $launched.Refresh()
      if (-not $launched.HasExited) {
        $handle = $launched.MainWindowHandle
        if ($handle -ne [IntPtr]::Zero) { $found = $handle.ToInt64(); break }
      }
    } catch { }
  }
  $now = [SynapseOpen.Win32]::Windows()
  foreach ($w in $now) {
    $key = [string]$w.Hwnd
    if (-not $before.ContainsKey($key)) { $found = [long]$w.Hwnd; break }
  }
  if ($found -ne 0) { break }
  # An app may reuse an existing window for the new document; its title changes to the
  # file's name. Only a title that differs from before is treated as the arrival.
  if ($base.Length -ge 2) {
    foreach ($w in $now) {
      $key = [string]$w.Hwnd
      if ($before.ContainsKey($key) -and $w.Title -ne $before[$key] -and
          $w.Title.IndexOf($base, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
        $found = [long]$w.Hwnd
        break
      }
    }
  }
  if ($found -ne 0) { break }
}

if ($found -ne 0) { [SynapseOpen.Win32]::Focus($found) }
