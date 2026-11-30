# Read one window, or run a program where nobody can see it.
#
# The rule this file exists for: a capture must never show the operator anything. Moving a
# window after it appears is too late (measured 30 Nov — a launched app flashed on screen
# for a second), and showing one to photograph it is worse. So the two ways here are the
# two that are invisible by construction:
#
#   capture  - PrintWindow renders the window into a bitmap where it stands. Nothing moves,
#              nothing is raised, no focus is taken. Some apps (Chromium, WinUI, exclusive
#              fullscreen) answer with a black rectangle; the answer says so rather than
#              pretending.
#   launch   - the program is started on a Windows desktop of its own (the same trick
#              SynaBrowse uses): no monitor is attached to that desktop, so the window
#              cannot appear on the operator's, even for a frame. It is photographed there
#              and killed.
#
# The JSON answer is one line. `colours` and `dark` are the evidence that the bitmap is a
# picture and not a black refusal.
#
# It is launched by src/mcp/screen-server.js. Arguments are paths and ids only.

param(
  [Parameter(Mandatory = $true)][ValidateSet('list', 'capture', 'launch')][string]$Action,
  [int]$Hwnd = 0,
  [string]$Out = '',
  [string]$Exe = '',
  [string]$AppArgs = '',
  [int]$WaitMs = 6000
)

$ErrorActionPreference = 'Stop'

# The answer is JSON on a pipe, and a pipe has no console: Windows PowerShell falls back
# to the OEM code page, which turns every non-Latin title into question marks — a window
# called "Яндекс Музыка" arrived as "?????? ??????" (measured under the engine, 30 Nov).
# Setting the pipe's encoding here is what keeps the operator's own windows readable.
$utf8 = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8

Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public class SynapseScreen {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION {
    public IntPtr hProcess, hThread;
    public int dwProcessId, dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }

  public delegate bool EnumProc(IntPtr h, IntPtr l);

  [DllImport("user32.dll")]
  public static extern bool EnumWindows(EnumProc cb, IntPtr l);

  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool EnumDesktopWindows(IntPtr desktop, EnumProc cb, IntPtr l);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);

  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr h);

  [DllImport("user32.dll")]
  public static extern bool IsIconic(IntPtr h);

  [DllImport("user32.dll")]
  public static extern bool GetWindowRect(IntPtr h, out RECT r);

  [DllImport("user32.dll")]
  public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr devmode, int flags, uint access, IntPtr sa);

  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool CloseDesktop(IntPtr desk);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CreateProcess(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);

  [DllImport("kernel32.dll")]
  public static extern bool CloseHandle(IntPtr h);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint WaitForSingleObject(IntPtr h, uint ms);

  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr h, int cmd);
}
'@

function Write-Json([hashtable]$Value) {
  $Value | ConvertTo-Json -Compress -Depth 4
}

# Walk the windows of one desktop and keep the ones a person would call a window.
function Get-Windows([IntPtr]$Desktop) {
  $found = New-Object System.Collections.ArrayList
  $callback = [SynapseScreen+EnumProc] {
    param($h, $l)
    $title = New-Object System.Text.StringBuilder 512
    [void][SynapseScreen]::GetWindowText($h, $title, 512)
    $text = $title.ToString()
    if (-not $text) { return $true }
    $rect = New-Object SynapseScreen+RECT
    if (-not [SynapseScreen]::GetWindowRect($h, [ref]$rect)) { return $true }
    $w = $rect.Right - $rect.Left
    $t = $rect.Bottom - $rect.Top
    $pidValue = [uint32]0
    [void][SynapseScreen]::GetWindowThreadProcessId($h, [ref]$pidValue)
    $process = ''
    try { $process = (Get-Process -Id $pidValue -ErrorAction Stop).ProcessName } catch { $process = '' }
    [void]$found.Add(@{
      hwnd = [int]$h
      title = $text
      process = $process
      pid = [int]$pidValue
      w = $w
      h = $t
      visible = [SynapseScreen]::IsWindowVisible($h)
      minimized = [SynapseScreen]::IsIconic($h)
    })
    return $true
  }
  if ($Desktop -eq [IntPtr]::Zero) { [void][SynapseScreen]::EnumWindows($callback, [IntPtr]::Zero) }
  else { [void][SynapseScreen]::EnumDesktopWindows($Desktop, $callback, [IntPtr]::Zero) }
  return $found
}

# How much of the picture is real: distinct colours, and the share of near-black.
#
# A black rectangle is what PrintWindow answers when an app refuses, and it is
# indistinguishable from a legitimately black page by size alone. Sampling every few
# pixels is enough to tell the two apart in a few milliseconds.
function Measure-Picture([System.Drawing.Bitmap]$Bitmap) {
  $colours = @{}
  $dark = 0
  $total = 0
  $stepX = [Math]::Max(1, [Math]::Floor($Bitmap.Width / 90))
  $stepY = [Math]::Max(1, [Math]::Floor($Bitmap.Height / 90))
  for ($y = 0; $y -lt $Bitmap.Height; $y += $stepY) {
    for ($x = 0; $x -lt $Bitmap.Width; $x += $stepX) {
      $c = $Bitmap.GetPixel($x, $y)
      $colours[$c.ToArgb()] = 1
      $total += 1
      if ($c.R -lt 12 -and $c.G -lt 12 -and $c.B -lt 12) { $dark += 1 }
    }
  }
  return @{ colours = $colours.Count; dark = $(if ($total) { [Math]::Round($dark / $total, 3) } else { 1 }) }
}

# One window into a PNG. Returns the bitmap's evidence, or $null when it cannot be made.
function Save-Window([int]$Handle, [string]$Path) {
  $rect = New-Object SynapseScreen+RECT
  if (-not [SynapseScreen]::GetWindowRect([IntPtr]$Handle, [ref]$rect)) { return $null }
  $w = $rect.Right - $rect.Left
  $h = $rect.Bottom - $rect.Top
  if ($w -lt 8 -or $h -lt 8) { return $null }
  foreach ($flags in @(2, 0)) {
    $bmp = New-Object System.Drawing.Bitmap $w, $h
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $dc = $g.GetHdc()
    $printed = [SynapseScreen]::PrintWindow([IntPtr]$Handle, $dc, [uint32]$flags)
    $g.ReleaseHdc($dc)
    $g.Dispose()
    $measure = Measure-Picture $bmp
    # PW_RENDERFULLCONTENT first; some apps only answer the plain WM_PRINT.
    if ($printed -and $measure.dark -lt 0.99 -and $measure.colours -gt 1) {
      $bmp.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
      $bmp.Dispose()
      return @{ ok = $true; w = $w; h = $h; colours = $measure.colours; dark = $measure.dark; flags = $flags }
    }
    $bmp.Dispose()
  }
  return @{ ok = $false; w = $w; h = $h; reason = 'the window rendered as a blank or black rectangle' }
}

switch ($Action) {
  'list' {
    $windows = Get-Windows ([IntPtr]::Zero)
    Write-Json @{ ok = $true; windows = @($windows) }
    exit 0
  }

  'capture' {
    if ($Hwnd -le 0) { Write-Json @{ ok = $false; error = 'no window handle' }; exit 1 }
    $result = Save-Window $Hwnd $Out
    if (-not $result) { Write-Json @{ ok = $false; error = 'the window has no usable rectangle (it may be gone)' }; exit 1 }
    $result.rung = 'printwindow'
    if ($Out) { $result.path = $Out }
    Write-Json $result
    exit 0
  }

  'launch' {
    if (-not $Exe) { Write-Json @{ ok = $false; error = 'no program to launch' }; exit 1 }
    $desktopName = 'SynapseScreen-' + [guid]::NewGuid().ToString('N').Substring(0, 10)
    $desk = [SynapseScreen]::CreateDesktop($desktopName, [IntPtr]::Zero, [IntPtr]::Zero, 0, 0x000F01FF, [IntPtr]::Zero)
    if ($desk -eq [IntPtr]::Zero) { Write-Json @{ ok = $false; error = 'could not create a hidden desktop' }; exit 1 }
    $si = New-Object SynapseScreen+STARTUPINFO
    $si.cb = [Runtime.InteropServices.Marshal]::SizeOf($si)
    $si.lpDesktop = $desktopName
    $pi = New-Object SynapseScreen+PROCESS_INFORMATION
    $cmd = '"' + $Exe + '"'
    if ($AppArgs) { $cmd += ' ' + $AppArgs }
    $ok = [SynapseScreen]::CreateProcess($Exe, $cmd, [IntPtr]::Zero, [IntPtr]::Zero, $false, 0, [IntPtr]::Zero, (Split-Path -Parent $Exe), [ref]$si, [ref]$pi)
    if (-not $ok) {
      [void][SynapseScreen]::CloseDesktop($desk)
      Write-Json @{ ok = $false; error = 'the program would not start' }
      exit 1
    }
    try {
      # It has no monitor, so waiting is free: nothing is on the operator's screen while
      # this runs, however many seconds it takes the app to draw.
      $deadline = [DateTime]::UtcNow.AddMilliseconds($WaitMs)
      $window = $null
      while (-not $window -and [DateTime]::UtcNow -lt $deadline) {
        Start-Sleep -Milliseconds 250
        $windows = Get-Windows $desk
        $window = $windows | Where-Object { $_.w -gt 120 -and $_.h -gt 80 -and $_.title } | Select-Object -First 1
      }
      if (-not $window) {
        Write-Json @{ ok = $false; error = 'the program opened no window with a title' }
        exit 1
      }
      $result = Save-Window $window.hwnd $Out
      if ($result -and $result.ok) {
        $result.rung = 'hidden-desktop'
        $result.title = $window.title
        $result.process = $window.process
        if ($Out) { $result.path = $Out }
        Write-Json $result
        exit 0
      }
      Write-Json @{ ok = $false; error = ($result.reason); title = $window.title }
      exit 1
    } finally {
      try { Stop-Process -Id $pi.dwProcessId -Force -ErrorAction SilentlyContinue } catch { /* already gone */ }
      if ($pi.hThread -ne [IntPtr]::Zero) { [void][SynapseScreen]::CloseHandle($pi.hThread) }
      if ($pi.hProcess -ne [IntPtr]::Zero) { [void][SynapseScreen]::CloseHandle($pi.hProcess) }
      [void][SynapseScreen]::CloseDesktop($desk)
    }
  }
}
