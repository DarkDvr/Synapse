# Handover for the next chat

Updated 15 Dec 2026, 18:37 (+03:00) after the download Stop With Reason and timer
wake work. This is the developer handover, not a Synapse project handover. Read
`AGENTS.md` first - it is the authority.

## Where things stand

- Repository: `F:\dev\Synapse`, branch `main`, in sync with `origin/main`. The last code
  commit is `2840339` (15 Dec, 1.143.0); tags go up to `v1.143.0`. The handover update
  itself is a docs-only commit after that.
- **Synapse is not running at handover time.** `logs\app.log` ends with
  `2026-12-15T15:36:02.132Z [INFO ] Synapse stopped.` and UI `8700` is not answering.
  The operator stopped it; do not start, restart, stop or kill it yourself. When they
  launch it, the folder boots 1.143.0.
- The worktree has one modification: `config/synapse.config.json`, the operator's own
  edits (providers and model list, role refs, permissions, browser sites - currently
  including `civitai.red` and a `chrome-error:` entry - imagegen, automation/UI). It is
  tracked; do not revert it and do not fold it into another commit unless the operator
  says. Provider keys are in `data/provider-keys.json`.
- Last code work:
  - `2840339` (**v1.143.0**): **Stop With Reason on a running download** and the timer
    wake fix behind the TE interruption.
    - The TE download in `image-model` was cut by Synapse's no-response guard, not by the
      site or model. A timer due while the same chat was still downloading was handed
      the running turn's local-model lease as a reentrant acquire; it queued its
      synthetic wake and replaced the live turn watcher with one starting at the
      timer's time. Six minutes later that guard saw no fresh parts and interrupted the
      healthy turn. `src/local-lease.js` now takes `newTurn` for a timer wake and
      `src/index.js` passes it, so the wake waits behind the running turn and its
      watcher starts when the wake lands. `docs/notes/timers.md` records it.
    - A running download card (and its row in a grouped SynaBrowse card) wears a red
      **Stop With Reason** chip. It reuses the Reject With Reason dialog with Stop With
      Reason title/copy; Submit stays disabled until a reason is typed and both the
      dialog and the API refuse an empty reason. There is no plain stop button on the
      download node.
    - `POST /api/sessions/{id}/download/stop` in `src/server.js` / `src/api.js` writes a
      project-scoped request in `data\browser\stop` (`src/browser/stop-request.js`). The
      browser MCP server (`src/mcp/browser-server.js`) polls it while waiting for the
      download and calls `cancelDownload` (`src/browser/browser.js`). CDP mode cancels
      Chromium's download guid; WebView2 host mode stops the hidden host process to end
      the bytes (partial removed), and the next browser call starts a fresh host on the
      same profile. No shell binary was rebuilt. The waiting tool returns the operator's
      reason to the model as an error and the live row clears from the canceled report.
    - Suite: **1708 passed, 1 skipped, 0 failed**. Visual audit at 860px clean;
      specimen picture in
      `F:\dev\Synapse.Projects\image-model\.project\shots\download-stop-specimen-860.png`.
  - `7a21d17` (**v1.142.9**): `downloads/` is ignored by the project records VCS, so a
    multi-GB model file cannot stall a records commit and delay a send.
  - `6f24e87` (**v1.142.8**): the live download row shows bytes / total, percent and a
    measured speed; host progress lines merge into the existing record and the waiting
    call follows the newest record by id instead of timing out on a stale `0 B` copy.
  - Earlier: imagegen batching / per-call card status (`v1.142.0` / `v1.142.1`) and the
    project-delete instruction-blob fix (`v1.142.2`). Details: `docs/notes/imagegen.md`,
    `docs/notes/project-chat.md`, `docs/notes/browser.md`.
- Live project data: `image-model/.project/downloads` still holds the earlier partial TE
  transfers (`qwen3.5_9b_int8_convrot.safetensors` 5,123,719,150 bytes and
  `qwen3.5_9b_int8_convrot (1).safetensors` 1,347,209,135 bytes, last written 17:41
  local) plus the downloaded Krea/MOSS JSONs. Nothing was deleted or moved by the
  1.143.0 work; let the operator decide what to do with them.
- Live imagegen state remains as left earlier: `data\comfy\synapse_krea2_turbo_api.json`
  has the SeedVR2 nodes pruned (backup beside it); the fallback create graph and edit
  workflow still enable SeedVR2; four LORA rows remain off unless asked. Details:
  `docs/notes/imagegen.md`.

## Model identity (if asked)

The agent is not told a usable build stamp for the underlying model; do not claim a
model build number. The label in the operator's config is a label, not proof.

## Open work

- No code task was in flight; the operator's next request decides.
- **Host-mode Stop With Reason is intentionally blunt.** The WebView2 host binary has no
  cancel operation exposed to the provider, so stopping a host-mode download kills the
  hidden host process (the next browser tool call restarts it on the same profile). A
  gentler host cancel would need a host C# change and a shell/host rebuild; not built
  without the operator asking.
- **Instruction-blob cleanup follow-up (discussed, not requested).** The v1.142.2 fix is
  reference-safe; the purge still uses the deleted folder's text to nominate candidates
  for privacy cleanup. A cleaner ownership-based cleanup was offered but not built:
  capture the deleted project's chat instruction hashes before deleting its chats, then
  remove only hashes that remain unreferenced.
- **The ns2 test project was deliberately not repaired.** Its core instruction blob had
  been deleted, so compaction failed; the operator said it was a test. Leave it alone if
  it shows `Instruction blob not found`.
- **Two lease gaps remain open**: the tool probe (`src/probe.js`) and
  `discoverToolsetForModel` still prompt a local model without the server's lease
  (14 Dec; see `docs/notes/findings.md`).
- Parked findings: `docs/notes/findings.md`; ideas: `docs/notes/backlog.md`; chat
  defects: `docs/notes/chat-inventory.md`.

## Things to respect from the first minute

- Run the suite only through `bin\node\node.exe scripts\checks.mjs`. It turns every
  project's Auto-Shutdown off and leaves it off, so do not run it casually on a docs-only
  change.
- Never restart, stop or kill Synapse; never match processes by name. Web-only changes
  need a page reload, not a rebuilt `Synapse.exe`; backend changes need the operator to
  restart the app. Never rebuild `Synapse.exe` for web-only work.
- The local engine, the models it serves and their projects belong to the operator: do
  not edit, configure, restart or tune them from here.
- Finished code work is a commit; feature and fix work also bumps, tags and pushes. A
  docs-only change is a commit and push with no version bump or tag. A GitHub release is
  the operator's call.

## First steps

1. Read `AGENTS.md`.
2. Run `git status`; expect only the operator's `config/synapse.config.json` modification
   plus this handover commit already on `main`.
3. Check `logs\app.log` for the running version; Synapse was stopped at 15:36:02Z. Do
   not start or restart it yourself.
4. Ask the operator what to work on. If they want a suggestion, name the oldest finding
   or backlog item rather than picking one.

TLDR: Repository is on `main` in sync with origin at v1.143.0 (`2840339`); Synapse is
stopped and should be left for the operator to launch. Recent work fixed the timer-wake
lease bug that killed the TE download, and added Stop With Reason to running downloads
with required reasons, real cancellation and the reason delivered to the model. Config
still has the operator's uncommitted edits; one open follow-up is a gentler host-mode
cancel. Read `AGENTS.md`, check `git status`, and ask what comes next.
