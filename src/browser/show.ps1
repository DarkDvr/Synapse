# show.ps1 — tell the operator SynaBrowse is waiting, without interrupting them.
#
# The window is ours: a top-level Chromium window belonging to the process whose command
# line names the SynaBrowse profile. It is placed in the **second monitor's** working area
# — the primary only if there is no other — shown minimized on the taskbar for a hand-off,
# restored for a sign-in, its button blinked, and one chime played. Nothing is activated:
# the foreground window is the operator's before and after, and the report proves it.
#
# Two things that had to be learned (11 Nov):
#   - the placement is done with **SetWindowPlacement**, not SetWindowPos: a minimized
#     window restores to its `rcNormalPosition`, and SetWindowPos does not move that. That
#     is why the hand-off kept appearing on the main monitor;
#   - the window is found by **enumerating top-level windows** of our process, not through
#     `Process.MainWindowHandle`, which for Edge reported a handle that was not the window.
#
#   show.ps1                 ask for attention (the window stays minimized)
#   show.ps1 -Restore        bring it up for a sign-in, still on the second monitor
param(
    [string]$Marker = '',
    [string]$Sound = '',
    [switch]$Restore,
    [switch]$Focus,
    [switch]$Hide,
    [int]$WaitMs = 0
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
# Defaults belong to the copy that is running, never to this machine's install path.
# An explicit -Sound '' still means silence for the hide path.
if (-not $Marker) { $Marker = Join-Path $root 'data\browser\webview2' }
if (-not $Sound -and -not $PSBoundParameters.ContainsKey('Sound')) { $Sound = Join-Path $root 'web\sounds\hollow.wav' }
Add-Type -AssemblyName System.Windows.Forms
if (-not ('W.U' -as [type])) {
    Add-Type -Namespace W -Name U -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
[DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int index);
[DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int index, int value);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint attach, uint to, bool on);
[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
[DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
[DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT placement);
[DllImport("user32.dll")] public static extern bool SetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT placement);
[DllImport("user32.dll")] public static extern bool FlashWindowEx(ref FLASHWINFO info);
[DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr param);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, System.Text.StringBuilder text, int count);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, System.Text.StringBuilder text, int count);
public delegate bool EnumProc(IntPtr hWnd, IntPtr param);
[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
[StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
[StructLayout(LayoutKind.Sequential)] public struct WINDOWPLACEMENT {
  public int length; public int flags; public int showCmd;
  public POINT ptMinPosition; public POINT ptMaxPosition; public RECT rcNormalPosition;
}
public struct FLASHWINFO { public uint cbSize; public IntPtr hwnd; public uint dwFlags; public uint uCount; public uint dwTimeout; }
'@
}

# The taskbar itself, for one call: DeleteTab removes a window's button. This is the API
# whose whole job is taking a button off the taskbar, so it is worth trying after the
# window's style has been changed — Windows re-reads the style only when a window is hidden
# or shown, and a button the shell has already made otherwise stays (14 Nov).
if (-not ('W.Taskbar' -as [type])) {
    Add-Type -Namespace W -Name Taskbar -MemberDefinition @'
[ComImport, Guid("56FDF342-FD6D-11d0-958A-006097C9A090"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface ITaskbarList {
  void HrInit();
  void AddTab(IntPtr hwnd);
  void DeleteTab(IntPtr hwnd);
  void ActivateTab(IntPtr hwnd);
  void SetActiveAlt(IntPtr hwnd);
}
[ComImport, Guid("56FDF344-FD6D-11d0-958A-006097C9A090")]
public class CTaskbarList { }
private static ITaskbarList list;
public static void AddTab(IntPtr hwnd) {
  if (list == null) { list = (ITaskbarList)new CTaskbarList(); list.HrInit(); }
  list.AddTab(hwnd);
}
public static void DeleteTab(IntPtr hwnd) {
  if (list == null) { list = (ITaskbarList)new CTaskbarList(); list.HrInit(); }
  list.DeleteTab(hwnd);
}
'@
}

$fgBefore = [W.U]::GetForegroundWindow()

# Our browser: the processes whose command line names the SynaBrowse profile, skipping
# `--type=` children. The comparison normalises separators, because the same profile
# arrives as `F:\dev\...` from the app and `F:/dev/...` from a script.
#
# The match is the whole argument `--user-data-dir=<that profile>`, not "the command line
# mentions this folder somewhere". An Edge a person or Windows opened runs on its own
# profile; only Synapse launches Edge with this flag, so only Synapse's browser can ever be
# a candidate, and a process that merely named our folder in another argument is left
# alone (14 Nov: the operator asked what these rules could touch).
$markerKey = ($Marker -replace '\\', '/').ToLower()
$pattern = '--user-data-dir="?' + [regex]::Escape($markerKey) + '"?(\s|$)'
$pids = @(Get-CimInstance Win32_Process -Filter "Name = 'msedge.exe'" |
    Where-Object {
        $_.CommandLine -and
        $_.CommandLine -notmatch '--type=' -and
        (($_.CommandLine -replace '\\', '/').ToLower()) -match $pattern
    } | ForEach-Object { [uint32]$_.ProcessId })

# The window: a top-level Chromium window of one of those processes. A title is not
# required — a fresh about:blank window has none for a moment (14 Nov).
$found = New-Object System.Collections.ArrayList
$callback = [W.U+EnumProc]{
    param($hWnd, $param)
    $owner = [uint32]0
    [void][W.U]::GetWindowThreadProcessId($hWnd, [ref]$owner)
    if ($pids -notcontains $owner) { return $true }
    $class = New-Object System.Text.StringBuilder 256
    [void][W.U]::GetClassNameW($hWnd, $class, 256)
    if ($class.ToString() -ne 'Chrome_WidgetWin_1') { return $true }
    $title = New-Object System.Text.StringBuilder 512
    [void][W.U]::GetWindowTextW($hWnd, $title, 512)
    # Edge shows a "Restore pages" bubble as its own window, and it is not ours to touch.
    if ($title.ToString() -match 'Restore pages') { return $true }
    # An empty title is not "not our window": a fresh about:blank window has none for a
    # moment, and skipping it left it on the taskbar for good (14 Nov).
    $box = New-Object 'W.U+RECT'
    [void][W.U]::GetWindowRect($hWnd, [ref]$box)
    if (($box.Right - $box.Left) -lt 300) { return $true }
    [void]$found.Add($hWnd)
    return $true
}
# The window appears a moment after the process does, and until it is a tool window it
# has a taskbar button. -WaitMs lets the caller start this before the browser is ready and
# have it grab the window the instant it exists (12 Nov).
if ($WaitMs -gt 0) {
    $deadline = (Get-Date).AddMilliseconds($WaitMs)
    while ($found.Count -eq 0 -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 40
        [void]$found.Clear()
        [void][W.U]::EnumWindows($callback, [IntPtr]::Zero)
    }
}
[void][W.U]::EnumWindows($callback, [IntPtr]::Zero)
if ($found.Count -eq 0) { '{"error":"no SynaBrowse window"}' | Write-Output; exit 1 }
$hwnd = $found[0]

# How the window behaves.
#
# -Hide: no taskbar button and no Alt-Tab entry (WS_EX_TOOLWINDOW), parked off-screen but
# left *normal* — a minimized window stops compositing, and every screenshot then waits out
# its timeout (measured 12 Nov). Invisible, unlisted, still rendering.
#
# -Focus: the operator allowed a sign-in, so the window is an ordinary one again: no tool
# window, placed on the monitor they are looking at, and brought forward with the
# attach-to-foreground-thread trick Windows requires.
$GWL_EXSTYLE = -20
$WS_EX_TOOLWINDOW = 0x80
$WS_EX_APPWINDOW = 0x40000
$SWP_NOSIZE = 0x0001
$SWP_NOMOVE = 0x0002
$SWP_NOZORDER = 0x0004
$SWP_NOACTIVATE = 0x0010
$SWP_FRAMECHANGED = 0x0020
$SWP_SHOWWINDOW = 0x0040
$HWND_TOPMOST = [IntPtr](-1)
$HWND_NOTOPMOST = [IntPtr](-2)

$screens = [System.Windows.Forms.Screen]::AllScreens
$screen = $null
if ($Focus) {
    $fg = New-Object 'W.U+RECT'
    if ($fgBefore -ne [IntPtr]::Zero -and [W.U]::GetWindowRect($fgBefore, [ref]$fg)) {
        $cx = [int](($fg.Left + $fg.Right) / 2)
        $cy = [int](($fg.Top + $fg.Bottom) / 2)
        $screen = $screens | Where-Object { $cx -ge $_.Bounds.X -and $cx -le ($_.Bounds.X + $_.Bounds.Width) -and $cy -ge $_.Bounds.Y -and $cy -le ($_.Bounds.Y + $_.Bounds.Height) } | Select-Object -First 1
    }
}
if (-not $screen -and -not $Focus) { $screen = $screens | Where-Object { -not $_.Primary } | Select-Object -First 1 }
if (-not $screen) { $screen = [System.Windows.Forms.Screen]::PrimaryScreen }
$area = $screen.WorkingArea
$w = [Math]::Min(1200, [int]($area.Width * 0.72))
$h = [Math]::Min(860, [int]($area.Height * 0.86))
$x = $area.X + [int](($area.Width - $w) / 2)
$y = $area.Y + [int](($area.Height - $h) / 2)

if ($Hide) {
    # Hide, change the style, show again — Windows reads the taskbar bit when a window is
    # hidden or shown, so a window that was already visible keeps its button however many
    # times the style is set (14 Nov; see docs/notes/browser.md). Then DeleteTab, the one
    # call whose job is removing that button. The show is immediate and off-screen, so the
    # browser never stops compositing for longer than this loop takes.
    $tabbed = 0
    foreach ($win in $found) {
        [void][W.U]::ShowWindow($win, 0)   # SW_HIDE
        $ex = [W.U]::GetWindowLong($win, $GWL_EXSTYLE)
        [void][W.U]::SetWindowLong($win, $GWL_EXSTYLE, (($ex -bor $WS_EX_TOOLWINDOW) -band (-bnot $WS_EX_APPWINDOW)))
        [void][W.U]::SetWindowPos($win, [IntPtr]::Zero, -32000, -32000, $w, $h, $SWP_NOZORDER -bor $SWP_NOACTIVATE -bor $SWP_FRAMECHANGED)
        [void][W.U]::ShowWindow($win, 4)   # SW_SHOWNOACTIVATE: normal, so it keeps rendering
        try {
            [W.Taskbar]::DeleteTab($win)
            $tabbed += 1
        } catch { }   # no shell to ask: the style change is all there is
    }
    $state = 'hidden'
} else {
    $ex = [W.U]::GetWindowLong($hwnd, $GWL_EXSTYLE)
    [void][W.U]::SetWindowLong($hwnd, $GWL_EXSTYLE, (($ex -bor $WS_EX_APPWINDOW) -band (-bnot $WS_EX_TOOLWINDOW)))
    # A window behind a full-screen Synapse is invisible even when it is shown. Put it on
    # top while it takes the foreground, then let it settle back into the ordinary band.
    [void][W.U]::ShowWindow($hwnd, 9)   # SW_RESTORE
    [void][W.U]::SetWindowPos($hwnd, $HWND_TOPMOST, $x, $y, $w, $h, $SWP_SHOWWINDOW)
    [void][W.U]::ShowWindow($hwnd, 4)   # SW_SHOWNOACTIVATE
    # The hide path took the button off with DeleteTab; AddTab is the call that puts it back.
    try { [W.Taskbar]::AddTab($hwnd) } catch { }
    if ($Focus) {
        $current = [W.U]::GetCurrentThreadId()
        $fgThread = 0
        $fgWin = [W.U]::GetForegroundWindow()
        if ($fgWin -ne [IntPtr]::Zero) {
            $ignored = [uint32]0
            $fgThread = [W.U]::GetWindowThreadProcessId($fgWin, [ref]$ignored)
        }
        $attached = $false
        if ($fgThread -ne 0 -and $fgThread -ne $current) { $attached = [W.U]::AttachThreadInput($current, $fgThread, $true) }
        [void][W.U]::SetForegroundWindow($hwnd)
        [void][W.U]::BringWindowToTop($hwnd)
        if ($attached) { [void][W.U]::AttachThreadInput($current, $fgThread, $false) }
        # Seen above everything for a moment, then back to the normal band.
        Start-Sleep -Milliseconds 200
        [void][W.U]::SetWindowPos($hwnd, $HWND_NOTOPMOST, 0, 0, 0, 0, $SWP_NOMOVE -bor $SWP_NOSIZE -bor $SWP_NOACTIVATE)
    }
    $state = 'shown'

    # Blink the taskbar button so the operator notices without a sound alone. Only on the
    # show path: a hidden window has no button to blink, and asking the shell to flash one
    # is how "SynaBrowse is on my taskbar" starts (13 Nov).
    $flash = New-Object 'W.U+FLASHWINFO'
    $flash.cbSize = [Runtime.InteropServices.Marshal]::SizeOf($flash)
    $flash.hwnd = $hwnd
    $flash.dwFlags = 0x00000002 -bor 0x0000000C   # FLASHW_TRAY | FLASHW_TIMERNOFG
    $flash.uCount = 3
    $flash.dwTimeout = 0
    [void][W.U]::FlashWindowEx([ref]$flash)
}

try { if ($Sound) { $player = New-Object System.Media.SoundPlayer $Sound; $player.Play() } } catch { }
Start-Sleep -Milliseconds 900

# Where it really is: the rectangle Windows reports, and whether that lands in the monitor
# we asked for.
$rect = New-Object 'W.U+RECT'
[void][W.U]::GetWindowRect($hwnd, [ref]$rect)
$placeNow = New-Object 'W.U+WINDOWPLACEMENT'
$placeNow.length = [Runtime.InteropServices.Marshal]::SizeOf($placeNow)
[void][W.U]::GetWindowPlacement($hwnd, [ref]$placeNow)
$fgAfter = [W.U]::GetForegroundWindow()
[pscustomobject]@{
    hwnd       = $hwnd.ToInt64()
    screen     = $screen.DeviceName
    screens    = ($screens | ForEach-Object { $_.DeviceName }) -join ','
    asked      = @($x, $y, $w, $h)
    rect       = @($rect.Left, $rect.Top, ($rect.Right - $rect.Left), ($rect.Bottom - $rect.Top))
    state      = $state
    toolWindow = ((([W.U]::GetWindowLong($hwnd, $GWL_EXSTYLE)) -band $WS_EX_TOOLWINDOW) -ne 0)
    tabsRemoved = $tabbed
    normal     = @($placeNow.rcNormalPosition.Left, $placeNow.rcNormalPosition.Top, ($placeNow.rcNormalPosition.Right - $placeNow.rcNormalPosition.Left), ($placeNow.rcNormalPosition.Bottom - $placeNow.rcNormalPosition.Top))
    onScreen   = ($rect.Left -ge $area.X -and $rect.Top -ge $area.Y -and $rect.Right -le ($area.X + $area.Width))
    minimized  = [W.U]::IsIconic($hwnd)
    visible    = [W.U]::IsWindowVisible($hwnd)
    fgBefore   = $fgBefore.ToInt64()
    fgAfter    = $fgAfter.ToInt64()
    stoleFocus = ($fgBefore -ne $fgAfter)
} | ConvertTo-Json -Compress
