# The desktop app, and what it is allowed to touch

`Synapse.exe` is the app: a WPF window around a WebView2 page, and the only thing the
operator launches. This note is the rule it obeys about the machine, the parts it
installs for itself, and the traps that cost time.

## 1. A good tenant

The machine is borrowed. Synapse may read what is on it and may run what it finds
(an existing Node, engine or `git`), but **the only place it may write is its own
folder and the projects root beside it.**

| Never | Because |
|---|---|
| `winget install`, MSI, any installer | it changes the machine, needs elevation, and leaves something Synapse cannot uninstall |
| a global npm install | it lands in `%APPDATA%\npm`, outside the folder, and survives deleting Synapse |
| editing `PATH`, now or in the registry | the change outlives the app and changes what every other program finds |
| writing `%APPDATA%`, `~/.config`, `%LOCALAPPDATA%` | these are the user's, and a portable folder that scatters state is not portable |
| asking the operator to install a prerequisite | the app is meant to be copied and run |

The test for a new dependency: **if this folder is deleted, is the machine exactly as
it was?** If not, it is installed wrongly.

## 2. What it needs, and where each part lives

| Part | Lives in | How it gets there |
|---|---|---|
| Node | `bin\node\node.exe` | `vendor-node.ps1`, or the fetch in `src\npm-check.js` |
| npm | `bin\node\node_modules\npm` | same download; only used for engine updates |
| Engine | `bin\opencode\opencode.exe` | `vendor-engine.ps1`, or the update flow |
| Git | `bin\git\cmd\git.exe` | MinGit, once, when the machine has none (`src\git.js`) |
| .NET packages | `vendor\nuget-packages` | carried with the folder and used by `shell\build.ps1`, so `dotnet build` needs no network |
| Fonts | `web\vendor\fonts.css` | vendored, never a CDN |
| WebView2 runtime | the machine | ships with Windows 11 and nearly every Windows 10 box through Edge. Not ours to install: if it is missing the app says so and stops |

**The vendored copy is preferred, always.** `start` resolves `bin\node\node.exe`
first and falls back to `PATH` only for a dev checkout, and says which it used; the
engine does the same for `bin\opencode`. `bin\`, `vendor\` and `node_modules\` are
not in git — caches that travel with a copied folder.

## 3. npm is for one thing

**Settings → Check for Updates**, which installs `@opencode/cli` and copies the binary
over the vendored one. The app is plain Node with zero packages.

Three facts that were wrong before this note existed: `bin\node\npm.cmd` did not work
(the script was copied without `node_modules\npm`); the missing-npm path installed
Node machine-wide with winget, the exact thing rule 3 forbids; and the fix is local —
`ensureLocalNpm()` downloads the Node zip for the version already in `bin\node` and
extracts only `node_modules\npm` into it. Because that npm's global prefix *is*
`bin\node`, `npm install -g` lands inside the folder.

At boot (`src/npm-check.js`): ours is used silently; this machine's is used with one
line saying so; missing, it is fetched in the background; a failed fetch is one
warning, recorded in `data\npm-attempt.json` and not retried for six hours. No prompt
— the app starts the server hidden, so a question would sit unanswered.

## 4. The shell

**Process model.** The shell spawns `bin\node\node.exe src\index.js` with
`SYNAPSE_SUPERVISED=1`, no window, all streams redirected — stdin closed immediately so
a prompt cannot block invisibly. The engine is that child's child. Nothing is matched
by process name: the shell stops what it holds a handle to, and
`Kill(entireProcessTree)` is the fallback after eight seconds.

**Exit codes are the contract.**

| Code | Means | Shell does |
|---|---|---|
| 2 | restart me | respawns and reloads the page |
| 3 | close the whole app — a staged update is waiting | raises `QuitRequested`; `update-apply.mjs` replaces the files and starts it again |
| 0 | stopped on purpose | stays stopped |
| anything else | it died | shows the last useful line and the console; no respawn loop |

**Updates use code 3.** The server downloads and stages a release, starts
`update-apply.mjs` detached and exits 3. The helper waits for both pids, backs up the
program files under `data\backups\`, overlays the stage and starts `Synapse.exe`. The
stage never contains `data\`, `config\` or the projects folder. A failed copy restores
the backup and still starts the old version.

**A crash leaves things running, so the next start adopts them.** A kill from Task
Manager once left the server, the engine and four MCP children alive, still holding
8700 and 8720, and the next launch failed with `EADDRINUSE`. `ServerHost.Start()` now
reads `data\synapse.pid`, proves the pid is still our executable inside this folder, and
asks `/api/status`; a live answer means the server is **adopted**, not killed, so the turn
it is running survives the window coming back. Only when there is no live server does it
fall back to the old cleanup, server first because its tree holds the engine. A stale pid
or a half-started server is not adopted.

**Never build over a running window.** Windows locks `Synapse.exe`, and a fresh unsigned
exe trips SmartScreen (and can be blocked outright). `shell\build.ps1` therefore fails
while Synapse is running: close the window, build, then launch. A web-only change needs
no build at all — `web/` is served from disk, so a page reload is enough. The shell binary
in the folder is the known-good one; replacing it is the operator's decision.

**The exe must stay Medium integrity.** A workspace root can be labelled Low (22 Dec,
originally 30 Oct). Copying a newly published exe straight into that root gives the exe
the Low label too; when launched it cannot create its single-file bundle directory under
`%TEMP%\.net\Synapse`, fails with `Error code: 5` before any window, and SmartScreen
can flag it as an unknown Low binary. `shell\build.ps1` publishes to `data\shell-dist`
(Medium) and moves `Synapse.exe` into the root, as `update-apply.mjs`'s `moveIntoPlace`
already did after v1.2.3. If staging a build by hand, copy it under `data\` first and
move it into place; never `Copy-Item` it directly into the root. Check with
`icacls Synapse.exe` — it should say `Medium Mandatory Level`, not `Low`.

**The console is in the window.** `logger` mirrors the `app` channel and every warning
or error to stdout; the shell captures that into `logs\console.log` and a ring buffer
and serves it to the page over the WebView2 channel. The page never reads a file and
never asks the server — the console has to work when the server is stopped. There is
one writer of that file, the shell, so the server's fatal-before-logger errors still
land somewhere. The panel is `min(1180px, 100%)` by `76vh`, wraps rather than scrolling
sideways, is selectable, and polls the tail every 750 ms. It carries Start, Restart
and Stop beside Close, with one of them always disabled.

**The app stops and starts; the window stays.** Stop Server from the tray warns first
in Synapse's own WPF dialog, because the page may already be down; consent `POST`s
`/api/shutdown` so the engine is stopped rather than orphaned. The server refuses that
request — and `/api/restart` — while work is live, and the shell shows the refusal instead
of falling through to its kill fallback. A deliberate stop or a crash does not swap the
window to the boot panel — the Engine row goes red and the console is one click away. When
the server comes back the shell reloads the page, because everything on it was fetched
from a server that no longer exists. `web/offline.html` carries a Start Server button,
shown only while the server is stopped or has failed.

**Exit Synapse always confirms once and then exits.** The tray item is always enabled.
Choosing it brings the window forward and asks `ShellPrompt.Ask` (default Cancel);
choosing Exit does not ask the server, so there is no "Synapse Is Working" refusal and
no timeout. `ServerHost.ForceStop()` kills the server's entire process tree — engine,
MCP children and running project scripts — cleans up any detached server/engine pid
further inside this folder, and stops the ComfyUI wrapper recorded in
`data\comfy\spawned.json` (only a renderer Synapse launched; a hand-started one has no
marker). `FinishExit` then disposes quietly and shuts down. The server's exit code 3 for
a staged update stays a separate automatic `QuitForUpdate`, never asking the Exit
confirmation. Stop Server and Restart keep their guarded refusal paths.

**Every shell prompt is an opaque WPF window with ClearType.** `ShellPrompt.xaml` uses
`TextOptions.TextFormattingMode="Display"`, `TextRenderingMode="ClearType"`,
`RenderOptions.ClearTypeHint="Enabled"` and a solid dark background; the native
`System.Windows.MessageBox` rendered its GDI text blurry beside the page and is no
longer used in the shell. The emits stay in source until `Synapse.exe` is rebuilt; a
web-only reload cannot change WPF code.

## 5. The window

No frame; `WindowChrome` keeps the resize borders and a maximised window that fits the
work area.

- **The title bar is the shell's.** A page's scrollbar spans the page viewport, so a
  bar inside the page is a bar the scrollbar draws over. The bar is
  `CaptionHeight="36"`, so dragging, double-click, the system menu and snap layouts
  are the frame's own; the buttons are XAML with Segoe Fluent glyphs and
  `IsHitTestVisibleInChrome`. The page has no `padding-top`: `100vh` is already the
  room under the bar.
- **The WebView is inset by the resize border, because a child window takes the
  mouse.** With it full-bleed, `WindowFromPoint` at every edge returned Chromium's
  window, and forwarding the hit-test through the WebView is impossible — its windows
  belong to another process, and `SetWindowLongPtr` answers **error 5**. The 6px
  strips are painted in the colours the page *renders* there (the rail declares
  `#191B1F` and paints `#111417`), measured within 1–3 units of their neighbours.
- **A maximised frameless window overhangs.** Measured 2574×1454 at (-7,-7) on a
  2560×1440 screen, which put the taskbar under the window; `MainWindow` answers
  `WM_GETMINMAXINFO` with the monitor's work area in physical pixels.
- **The stage follows the window:** `fitStageHeight()` runs on load and on every
  `resize`, or the page grows a scrollbar at the new size.
- **No scrollbar gutter on the page.** `scrollbar-gutter: stable` on `html` holds a
  10px column open whether or not anything scrolls; the panes that scroll inside keep
  their own reservation. `color-scheme: dark` so Chromium's own scrollbars and
  controls follow.
- **One instance per folder.** A second launch broadcasts "come forward" and exits,
  rather than losing the port race and showing a boot panel with `EADDRINUSE`.
- **The frame is put back after sleep, RDP or a display change** (14 Dec). `WindowChrome`
  removes the caption by answering `WM_NCCALCSIZE`, and measures its hit test — the 6px
  resize border and the 36px caption — in DIPs *when the chrome is applied*, which is at
  launch. A sleep, an RDP login or a resolution change replaces the compositor and may
  change the scaling; Windows then keeps the frame it computed for the old scale, so the
  caption reappears, the border stops answering the mouse, or the window paints as an
  empty surface. `MainWindow` hooks `WM_DPICHANGED`, `WM_DISPLAYCHANGE`,
  `WM_DWMCOMPOSITIONCHANGED` and the two resume broadcasts, and after WPF has taken the
  new scale it re-runs `SWP_FRAMECHANGED` (which re-runs `WM_NCCALCSIZE`), re-applies the
  chrome so the hit test is measured again, re-measures the page — the WebView is a child
  window positioned by layout — and redraws the window with its children. The healthy
  numbers, measured on the live window: `WS_CAPTION` absent, client rect equal to the
  window rect (2560×1400), DWM frame bounds the same, DPI 96. The old shell had none of
  this, which is why the symptom followed the compositor rather than the window.
- **Minimizing does not forget that the window was maximized** (26 Dec). WPF then
  reports `WindowState.Minimized`, not the state it came from, and its live geometry
  belongs to the minimized button; `RestoreBounds` still holds the normal rectangle.
  The old save tested `WindowState == Maximized`, wrote `maximized:false`, and the show
  paths forced `Normal`, putting the window back at its smaller normal rectangle. The
  shell now remembers the last non-minimized state: minimizing saves that flag with the
  normal bounds, and showing through the tray or a second launch restores the
  remembered state, Normal or Maximized.
  **`WM_GETMINMAXINFO` must not ask where a minimized window is** (26 Dec, second fix).
  Preserving the flag was not enough: restoring the window still gave 1920×1040 at
  (0, 0) on the 2560×1440 primary, whose work area is 2560×1400. WPF already reported
  Maximized, the Restore glyph and `IsZoomed=true`; only the rectangle was wrong.
  1920×1040 was the other monitor's work area. The shell's maximize handler called
  `MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST)`; while Windows was restoring a
  minimized window, the window was still at (−32000,−32000), so that lookup chose the
  wrong monitor and its work area became the maximized size. The handler now reads
  `GetWindowPlacement().rcNormalPosition` and calls `MonitorFromRect` on that: the
  normal rectangle still names the monitor the window belongs to. Restore and Maximize
  clicked by hand hid the fault because each click began with a real, on-screen
  rectangle. A built probe measured Normal 1400×900 → Maximized 2560×1400 → Minimized
  → restored 2560×1400 with the corrected handler.
- **The window remembers where it was** (`data\window.json`), and refuses a position
  where the title bar could not be grabbed.

## 6. The folder travels

Copy it to another PC, double-click `Synapse.exe`, and it works — on Windows with the
**.NET 10 Desktop Runtime**, the one thing it does not install for itself.

The release zip (`make-release.ps1`) is the program: `Synapse.exe`, `package.json`,
the updater, `src\`, `web\`, `skills\` and the seed config — no `data\`, no `logs\`, no
projects, no keys, no tests, no docs, no git. **Copying the folder** moves everything,
including this machine's answers, which is what makes it a clone.

The rule that makes the rest true: **a path that names a place on this machine is a
hint, never an instruction.**

- If the **drive or share** is not here, the value is cleared at boot
  (`repairMachinePaths`) and the copy that travels is used. If the drive is here and
  only the file is missing, the config is left alone — that is a typo to fix.
- `config.engine.opencode.home` falls back to `data\engine\opencode` unless its root
  exists, so a copy cannot create a drive it does not have.
- A project whose directory is gone is dropped from the registry at boot
  (`pruneMissing`), silently. The cost is that a project on an unplugged drive is
  forgotten; the folder can be added again, which adopts it.

The guard is `tests/portable-paths.test.mjs`. The rule for anything added later: ask
whether the value would still mean anything on a PC that has never seen this one.

## The taskbar blink

When the work ends and Synapse is not the focused window, its button flashes until the
operator comes back.

- the page posts `/api/attention`; the server writes `[[attention]] work finished`;
- `ServerHost.OnLine` recognises the marker, keeps it out of the console store, and
  raises `Attention`;
- `MainWindow.FlashTaskbar` calls `FlashWindowEx` with `FLASHW_ALL | FLASHW_TIMERNOFG`,
  which stops by itself when the window is activated, and does nothing when Synapse is
  in front or hidden in the tray.

It fires when: the work ends; the harness stopped a run; a permission card appears; a
sign-in or the screen is asked for; a question is asked; the auto-shutdown countdown
starts.

## Opening a project file in front

The Open chip and the context menu's Open File/Open Folder ask
`POST /api/projects/{id}/open-path`. The server resolves the path inside the project and,
when it is running under a shell that supports the channel (`SYNAPSE_SHELL_OPEN=1`), writes
`[[open-path]]{"path":"…","select":false}` to stdout instead of launching anything itself.
`ServerHost.OnLine` keeps that line out of the console, raises `OpenPath`, and the WPF
window launches `explorer.exe` from its foreground process after
`AllowSetForegroundWindow(ASFW_ANY)`. A viewer started by the hidden server or a PowerShell
helper is a background process and Windows often refuses it the foreground; launching from
the shell is the foreground handoff, not a timing guess. A standalone server, or a new
server under an older shell, keeps the `open-file.ps1` fallback.
