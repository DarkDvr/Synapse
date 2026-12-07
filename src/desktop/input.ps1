# input.ps1 - the mouse and keyboard half of the screen lease.
#
# One action per call, one JSON object back, so the Node side stays a caller. Every
# coordinate is **relative to the window the lease named**: (12, 40) is twelve pixels
# into that window, not a place on the desktop, so a click cannot wander into the
# operator's chat or tray because a number was taken from a screenshot of another size.
#
# The harness may not be the only hand on the mouse. Before it acts it says where it
# left the cursor (`-LastX -LastY`); if the cursor is somewhere else, a person moved it,
# and the call is refused rather than clicking at coordinates that no longer mean what
# the model was looking at. That is the dust-on-the-sensor problem: a real hand moves
# tens of pixels, a jitter moves one or two.
#
# Nothing here takes the screen by itself. The lease is the permission, and it lives in
# the harness (src/desk.js); this file only does what it is told, once.
param(
  [Parameter(Mandatory = $true)][ValidateSet('focus', 'cursor', 'move', 'click', 'drag', 'scroll', 'type', 'key')]
  [string]$Action,
  [int64]$Hwnd = 0,
  [int]$X = 0, [int]$Y = 0, [int]$X2 = 0, [int]$Y2 = 0,
  [string]$Text = '', [string]$Keys = '', [int]$Dy = 0,
  [int]$LastX = 0, [int]$LastY = 0,
  [switch]$Dry
)
$ErrorActionPreference = 'Stop'

if (-not ('ScreenInput.Win32' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace ScreenInput {
  public static class Win32 {
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, int data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  }
}
'@
}

$LEFTDOWN = 0x0002
$LEFTUP = 0x0004
$WHEEL = 0x0800
$SW_RESTORE = 9
# A hand moves the cursor tens of pixels between two of the model's calls; a jitter
# moves one or two. Twelve is above the noise and below a deliberate move.
$DRIFT_PX = 12

function Out-Json([hashtable]$value) {
  ($value | ConvertTo-Json -Compress)
}

function Get-Rect([int64]$handle) {
  if ($handle -eq 0) { throw 'the lease named no window' }
  if (-not [ScreenInput.Win32]::IsWindow([IntPtr]$handle)) { throw 'that window is gone' }
  $r = New-Object ScreenInput.Win32+RECT
  if (-not [ScreenInput.Win32]::GetWindowRect([IntPtr]$handle, [ref]$r)) { throw 'the window has no rectangle' }
  if ($r.Right -le $r.Left -or $r.Bottom -le $r.Top) { throw 'the window has no size' }
  return $r
}

function Get-Cursor {
  $p = New-Object ScreenInput.Win32+POINT
  [void][ScreenInput.Win32]::GetCursorPos([ref]$p)
  [pscustomobject]@{ X = $p.X; Y = $p.Y }
}

# Where the model's point lands on the screen: the window's own corner plus its offset.
function Get-ScreenPoint($rect, [int]$px, [int]$py) {
  if ($px -lt 0 -or $py -lt 0 -or ($rect.Right - $rect.Left) -lt $px -or ($rect.Bottom - $rect.Top) -lt $py) {
    throw "point ($px,$py) is outside the window ($($rect.Right - $rect.Left)x$($rect.Bottom - $rect.Top))"
  }
  return [pscustomobject]@{ X = $rect.Left + $px; Y = $rect.Top + $py }
}

# Did a person move the mouse since the harness last put it somewhere? Only asked when
# the caller knows where it left it (a 0,0 sentinel means "nothing to compare").
function Assert-NotMoved {
  if ($LastX -eq 0 -and $LastY -eq 0) { return }
  $now = Get-Cursor
  $dx = $now.X - $LastX
  $dy = $now.Y - $LastY
  $moved = [math]::Sqrt($dx * $dx + $dy * $dy)
  if ($moved -gt $DRIFT_PX) {
    throw "the operator moved the mouse ($([math]::Round($moved)) px) - the screen is not ours any more"
  }
}

try {
  $rect = $null
  if ($Action -ne 'cursor' -and $Hwnd -eq 0) { throw 'the lease named no window' }
  if ($Action -ne 'cursor') { $rect = Get-Rect $Hwnd }

  switch ($Action) {
    'cursor' {
      $p = Get-Cursor
      Out-Json @{ ok = $true; action = 'cursor'; x = $p.X; y = $p.Y; leftX = $LastX; leftY = $LastY }
    }

    'focus' {
      if ($rect -eq $null) { $rect = Get-Rect $Hwnd }
      $h = [IntPtr]$Hwnd
      if ([ScreenInput.Win32]::IsIconic($h)) { [void][ScreenInput.Win32]::ShowWindow($h, $SW_RESTORE) }
      [void][ScreenInput.Win32]::SetForegroundWindow($h)
      Start-Sleep -Milliseconds 220
      Out-Json @{ ok = $true; action = 'focus'; x = $rect.Left; y = $rect.Top; width = ($rect.Right - $rect.Left); height = ($rect.Bottom - $rect.Top) }
    }

    'move' {
      Assert-NotMoved
      $target = Get-ScreenPoint $rect $X $Y
      if (-not $Dry) { [void][ScreenInput.Win32]::SetCursorPos($target.X, $target.Y) }
      Out-Json @{ ok = $true; action = 'move'; x = $target.X; y = $target.Y }
    }

    'click' {
      Assert-NotMoved
      $target = Get-ScreenPoint $rect $X $Y
      if (-not $Dry) {
        [void][ScreenInput.Win32]::SetCursorPos($target.X, $target.Y)
        Start-Sleep -Milliseconds 60
        [ScreenInput.Win32]::mouse_event($LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
        Start-Sleep -Milliseconds 40
        [ScreenInput.Win32]::mouse_event($LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
      }
      Out-Json @{ ok = $true; action = 'click'; x = $target.X; y = $target.Y }
    }

    'drag' {
      Assert-NotMoved
      $from = Get-ScreenPoint $rect $X $Y
      $to = Get-ScreenPoint $rect $X2 $Y2
      if (-not $Dry) {
        [void][ScreenInput.Win32]::SetCursorPos($from.X, $from.Y)
        Start-Sleep -Milliseconds 80
        [ScreenInput.Win32]::mouse_event($LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
        for ($i = 1; $i -le 10; $i++) {
          $px = [int]($from.X + (($to.X - $from.X) * $i / 10))
          $py = [int]($from.Y + (($to.Y - $from.Y) * $i / 10))
          [void][ScreenInput.Win32]::SetCursorPos($px, $py)
          Start-Sleep -Milliseconds 24
        }
        [ScreenInput.Win32]::mouse_event($LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
      }
      Out-Json @{ ok = $true; action = 'drag'; x = $to.X; y = $to.Y; fromX = $from.X; fromY = $from.Y }
    }

    'scroll' {
      Assert-NotMoved
      if (-not $Dry) {
        # The wheel goes where the pointer is: a scroll with no pointer set lands wherever
        # the operator left it, so the cursor is put on the window first.
        $centre = [pscustomobject]@{ X = $rect.Left + [int](($rect.Right - $rect.Left) / 2); Y = $rect.Top + [int](($rect.Bottom - $rect.Top) / 2) }
        [void][ScreenInput.Win32]::SetCursorPos($centre.X, $centre.Y)
        Start-Sleep -Milliseconds 40
        [ScreenInput.Win32]::mouse_event($WHEEL, 0, 0, ($Dy * 120), [UIntPtr]::Zero)
      }
      Out-Json @{ ok = $true; action = 'scroll'; dy = $Dy }
    }

    'type' {
      Assert-NotMoved
      Add-Type -AssemblyName System.Windows.Forms
      # Keys go to whatever has the focus: the leased window is brought forward first,
      # inside the lease, so a sentence cannot land in the operator's other app.
      [void][ScreenInput.Win32]::SetForegroundWindow([IntPtr]$Hwnd)
      Start-Sleep -Milliseconds 120
      if (-not $Dry) {
        # SendKeys reads + ^ % ~ ( ) { } [ ] as syntax; a model's sentence may contain any
        # of them, so each is wrapped. Newlines are a key, not a character.
        $safe = [regex]::Replace($Text, '([+^%~(){}\[\]])', '{$1}')
        $safe = $safe -replace "`r`n", '{ENTER}' -replace "`n", '{ENTER}' -replace "`t", '{TAB}'
        [System.Windows.Forms.SendKeys]::SendWait($safe)
      }
      Out-Json @{ ok = $true; action = 'type'; length = $Text.Length }
    }

    'key' {
      Assert-NotMoved
      Add-Type -AssemblyName System.Windows.Forms
      [void][ScreenInput.Win32]::SetForegroundWindow([IntPtr]$Hwnd)
      Start-Sleep -Milliseconds 120
      # "ctrl+shift+s" -> "^+s"; the model writes the words, SendKeys wants the symbols.
      $map = @{
        ctrl = '^'; control = '^'; alt = '%'; shift = '+'; win = ''; enter = '{ENTER}'; return = '{ENTER}';
        tab = '{TAB}'; esc = '{ESC}'; escape = '{ESC}'; space = ' '; backspace = '{BACKSPACE}'; delete = '{DELETE}';
        up = '{UP}'; down = '{DOWN}'; left = '{LEFT}'; right = '{RIGHT}'; home = '{HOME}'; end = '{END}';
        pageup = '{PGUP}'; pagedown = '{PGDN}'; f1 = '{F1}'; f2 = '{F2}'; f3 = '{F3}'; f4 = '{F4}'; f5 = '{F5}';
        f6 = '{F6}'; f7 = '{F7}'; f8 = '{F8}'; f9 = '{F9}'; f10 = '{F10}'; f11 = '{F11}'; f12 = '{F12}'
      }
      $parts = $Keys.ToLower() -split '\s*\+\s*'
      $prefix = ''
      $tail = ''
      for ($i = 0; $i -lt $parts.Count; $i++) {
        $part = $parts[$i].Trim()
        if (-not $part) { continue }
        $token = $map[$part]
        if ($null -ne $token) {
          if ($i -lt $parts.Count - 1) { $prefix += $token } else { $tail = $token }
        } else {
          $tail = $part
        }
      }
      if (-not $tail) { throw "no key in '$Keys'" }
      $combo = $prefix + $tail
      if (-not $Dry) { [System.Windows.Forms.SendKeys]::SendWait($combo) }
      Out-Json @{ ok = $true; action = 'key'; keys = $Keys }
    }
  }
}
catch {
  Out-Json @{ ok = $false; action = $Action; error = $_.Exception.Message }
  exit 0
}
