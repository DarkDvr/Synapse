# Handover for the next chat

Updated 22 Dec 2026, 23:40 (+03:00). This is the Synapse developer handover, not a
project handover. Read `AGENTS.md` first — it is the authority.

## Where things stand

- Repository: `F:\dev\Synapse`, branch `main`, in sync with `origin/main`.
  Last app code commit: `2e5a5eb` (`fix: open project files from the foreground shell`,
  tag **v2.9.9**, pushed). No GitHub release was created; that is the operator's call.
- Working tree: only the operator-owned `config\synapse.config.json` is modified.
  Never revert, stage or edit it. Provider keys remain in `data\provider-keys.json`.
- **Synapse v2.9.9 is running.** At handover time the shell is pid 21712 (started
  23:32:51), title `Synapse`; it was launched after repairing the exe label below.
  Do not restart, stop or kill it yourself.
- **v2.9.9 shell at the root as `Synapse.exe`** (1,580,449 bytes, built
  22 Dec 22:38:15, version `2.9.9+2e5a5eb`, SHA-256
  `F758EAEB77E04CB24F1CC98A60ECF4CF43AAAF90E8A029585774888DCE2010E0`). The first
  staging copied it directly from `.project\shell-stage` into the Low-labelled
  workspace root with `Copy-Item`; the resulting **Low Mandatory Level** exe failed
  at launch with `.NET bundle Error code: 5` for `%TEMP%\.net\Synapse\<dir>`
  (and SmartScreen flagged it). The fix was the historical v1.2.3 pattern:
  copy bytes under `data\` (Medium), then move into the root. The root exe now
  reports `Medium Mandatory Level` via `icacls`, no `.old-*` remains, and the app
  started normally with `Synapse 2.9.9 starting` / `UI ready` in `logs\app.log`.
  `shell\build.ps1` was fixed to publish under `data\shell-dist` and move into
  place; never `Copy-Item` an exe directly into the root.
- Full suite at v2.9.9: **1,960 tests, 1,959 pass, 1 skipped, 0 fail** via
  `bin\node\node.exe scripts\checks.mjs`. Shell compiled cleanly to an isolated
  publish folder; the root binary was repaired through `data\` and then launched
  to confirm `UI ready` at v2.9.9.

## Recent completed work

### v2.9.9 — `2e5a5eb`: Open chip timing and foreground

The Open chip previously spawned a fresh Windows PowerShell process per click,
recompiling C# through `Add-Type` before opening anything, then a hidden background
helper polled up to 4.5 s and tried to force its window forward. That caused the
multi-second delay and inconsistent foreground/background behavior (Windows refuses
background processes the foreground lock; the heuristic could also miss a slow
viewer or match another window).

- `src/open-path.js`: exports `SHELL_OPEN_MARKER` (`[[open-path]]`) and
  `shellOpenMessage()`. When `SYNAPSE_SHELL_OPEN=1`, `openInExplorer` writes one
  JSON marker line to stdout instead of spawning the helper.
- `shell/ServerHost.cs`: starts the server with `SYNAPSE_SHELL_OPEN=1`, recognises
  the marker in `OnLine`, keeps it out of the console, raises `OpenPath(path, select)`.
  The env opt-in means a new server under an older shell keeps the PowerShell fallback.
- `shell/App.xaml.cs`, `shell/MainWindow.xaml.cs`, new `shell/PathLauncher.cs`:
  WPF foreground process launches `explorer.exe` (via `ArgumentList`, one argument;
  `/select,<path>` for reveal) after `AllowSetForegroundWindow(ASFW_ANY)`. This
  mirrors the operator's double-click and hands the foreground right to the viewer.
  The server still resolves the path inside the project; the project fence is unchanged.
- `tests/open-path.test.mjs` covers marker escaping, select semantics and the shell
  wiring; docs updated in `docs/notes/desktop-app.md`, `docs/notes/ui-lessons.md`,
  `docs/notes/imagegen.md`.
- Standalone server and older shell still use `src/desktop/open-file.ps1` fallback.

### v2.9.8 — `3303061`: four operator-reported fixes

1. **STOP on ComfyUI frees RAM/VRAM immediately.** `resourceArbiter.revokeOwner('imagegen', …)`
   in `src/resource-arbiter.js`; `imagegenStop` in `src/api.js` revokes leases at once;
   imagegen MCP heartbeat treats `renewed !== true` as revoked, passes claims into batch
   and render calls, and stops polling/restarting. `src/imagegen/batch.js` stops the
   remaining jobs, marks them stopped, releases local model and lease. `src/imagegen.js`
   and `src/imagegen/launch.js` fail fast when revoked and do not auto-restart an
   operator-stopped renderer. Launched ComfyUI wrapper records `data\comfy\spawned.json`.
2. **Tray Exit works.** `shell/App.xaml.cs`: Exit confirms once via own dialog then
   `Server.ForceStop()` and `FinishExit()`; never asks server for permission and never
   calls StopAsync. `QuitForUpdate` remains separate for staged updates.
   `ServerHost.ForceStop()` kills server tree, leftovers and Synapse-spawned ComfyUI
   only (verified launcher marker + wrapper identity/time), not hand-started renderers.
3. **Crisp native dialog.** New `shell/ShellPrompt.xaml(.cs)` replaces all
   `System.Windows.MessageBox` uses: opaque dark WPF window, ClearType/Display text,
   Segoe UI, custom buttons.
4. **No refusal popup on Exit** — covered by unconditional ForceStop above.

Details in `docs/notes/desktop-app.md`, `docs/notes/imagegen.md`,
`docs/notes/resources.md`.

### Imagegen memory cleanup question (answered, no code change)

All three live ComfyUI workflows have end cleanup nodes:

- Krea2 create and Moss V3: `VRAMCleanup` node `910:908` (`offload_model`,
  `offload_cache` true) on the path to save/preview.
- Qwen Image Edit 2.1: `VRAM_Debug` node `1223:1164` (`unload_all_models`,
  `empty_cache`, `gc_collect`) feeding `VRAMCleanup` node `1223:1148`.

In a batch of 3 with Keep Warm off (default): calls 1 and 2 run warm
(`src/imagegen/batch.js`), which disables final model offload in the graph copy;
call 3 runs cleanup, then `/free` is called once after the batch. With Keep Warm on
even the final `/free` is skipped. For Edit, warm still clears cache and runs GC
(`empty_cache`/`gc_collect` remain true on `VRAM_Debug`) but does not unload models.
No files were changed for this answer.

## Things to respect from the first minute

- Never edit or stage `config\synapse.config.json`; it is the operator's live config.
- Never restart, stop or kill Synapse unless the operator explicitly asks. Never kill
  or match processes by name; use owned pids/markers only.
- Do not edit, configure, restart or tune Glia, ComfyUI, Brain or their files unless
  explicitly asked. The imagegen workflows are the operator's private data under
  `data\comfy\`; `synapse_moss_v3_api.json` is untracked/private.
- Run the suite only through `bin\node\node.exe scripts\checks.mjs`; it turns
  Auto-Shutdown off and leaves it off. `web/` is served from disk; shell/server
  changes need the operator to restart. Never rebuild root `Synapse.exe` while the
  window is running; shell verification uses an isolated publish folder only.
- No npm dependencies; plain Node. Finished code work: bump `package.json`,
  `shell/Synapse.csproj`, `README.md`, run the suite, commit selected files by name,
  tag `vX.Y.Z`, push `main` and tag. A docs-only change is a docs commit and push
  with no version bump/tag. GitHub release only when the operator asks.
- Prior handover doc `docs/notes/handover.md` was retired earlier; this handover is
  deliberately at the repository root, so no `docs/notes` index entry is needed.

## Open items / next steps

1. Operator exits Synapse fully and relaunches when ready; verify rail/status shows
   v2.9.9 and test the Open chip (should open promptly and in front) and tray Exit.
2. If the Open chip still behaves like the old helper after relaunch, first check
   the running shell was actually relaunched from the new root `Synapse.exe` (not
   just Restart Server). The marker channel is opt-in and old shells stay on fallback.
3. No code task is in flight. Parked findings remain in `docs/notes/findings.md`;
   ideas in `docs/notes/backlog.md`. Ask the operator what comes next.

TLDR: Repository is clean on `main` at v2.9.9 (`2e5a5eb`, pushed/tagged); Synapse
v2.9.9 is now running from the root after moving the exe through Medium-integrity
`data\` (never copy into the Low root). Recent work fixed imagegen STOP cleanup,
tray Exit, crisp native dialogs, and slow/background Open-chip launches. Read
`AGENTS.md`, leave the operator config and live processes alone, ask what next.
