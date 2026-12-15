# Handover for the next chat

Updated 15 Dec 2026, 11:14 (+03:00) after the imagegen and project-delete work. This
file was first added at 11:07 by the short model-identity chat. It is the developer
handover, not a Synapse project handover. Read `AGENTS.md` first — it is the authority.

## Where things stand

- Repository: `F:\dev\Synapse`, branch `main`, in sync with `origin/main`. The last code
  commit is `e64b2e5` (15 Dec, 01:30 +03:00), version 1.142.2; tags go up to `v1.142.2`.
  The later docs commits (this file among them) are `git log`-only.
- **Synapse 1.142.2 was running at handover time**: UI `http://127.0.0.1:8700`, engine
  `8720`, pid in `data\synapse.pid`, booted 15 Dec 11:13 +03:00 (`logs\app.log` has the
  line). It includes the imagegen and project-delete fixes below. Do not restart, stop or
  kill it.
- The worktree has one modification: `config/synapse.config.json`, the operator's own
  edits (providers and model list, role refs, permissions, browser sites, imagegen,
  automation/UI). It is tracked; do not revert it and do not fold it into another commit
  unless the operator says. Provider keys are in `data/provider-keys.json`.
- Last code work:
  - `57b949e` (v1.142.0): imagegen batching — up to three calls from one step share one
    permission card, one local-model unload/reload and a warm image renderer.
  - `837966c` (v1.142.1): each batched call answers as its own render finishes, so each
    card reports its own status; the engine still hands the model all results at the end of
    the step, and the final result carries the shared handoff.
  - `e64b2e5` (v1.142.2): deleting a project no longer removes an engine instruction blob
    that a live session still references; it fails closed if the reference tables cannot
    be read.
  - `52429f8`: SeedVR2 bypassed in the live Krea2 workflow (see imagegen notes).
  Details: `docs/notes/imagegen.md`, `docs/notes/project-chat.md`.
- Live imagegen state: `data\comfy\synapse_krea2_turbo_api.json` has the SeedVR2 nodes
  pruned (backup: `...before-seedvr2-off.json`); the fallback create graph and the edit
  workflow still enable SeedVR2. Four LORA rows remain, all off unless a call asks. This
  is data state, not in git.

## Model identity (if asked)

The session identifies itself only as `deepseek-v4.1-flash`; no build stamp is exposed, so
build numbers cannot be proven from inside a chat. The operator's config has both
"DeepSeek V4.1 Flash 1214" and "DeepSeek V4.1 Flash 1017" labels; a label is not proof.
Do not state a build number.

## Open work

- No code task was in flight; the operator's next request decides.
- **Instruction-blob cleanup follow-up (discussed, not requested).** The v1.142.2 fix is
  reference-safe; the purge still uses the deleted folder's text to nominate candidates
  for the privacy cleanup. It can no longer remove a referenced blob. A cleaner
  ownership-based cleanup was offered but not built: capture the deleted project's chat
  instruction hashes before deleting its chats, then remove only those hashes that remain
  unreferenced. Do not implement it unless the operator asks.
- **The ns2 test project was deliberately not repaired.** Its core instruction blob had
  been deleted, so compaction failed; the operator said it was a test. Leave it alone if
  it still shows `Instruction blob not found`. Prevent recurrence, not that session.
- Two lease gaps are still open: the tool probe (`src/probe.js`) and
  `discoverToolsetForModel` prompt a local model without the server's lease (14 Dec).
- Parked findings: `docs/notes/findings.md`; ideas: `docs/notes/backlog.md`; chat defects:
  `docs/notes/chat-inventory.md`.

## Things to respect from the first minute

- Run the suite only through `bin\node\node.exe scripts\checks.mjs`. It turns every
  project's Auto-Shutdown off and leaves it off, so do not run it casually on a docs-only
  change.
- Never restart, stop or kill Synapse; never match processes by name. Web-only changes
  need a page reload, not a rebuilt `Synapse.exe`.
- The local engine, the models it serves and their projects belong to the operator: do not
  edit, configure, restart or tune them from here.
- Finished work is a commit; feature and fix work also bumps, tags and pushes. A GitHub
  release is the operator's call.

## First steps

1. Read `AGENTS.md`.
2. Run `git status`; expect only the operator's `config/synapse.config.json` change.
3. Confirm the running build from `logs\app.log` (currently 1.142.2); do not restart it.
4. Ask the operator what to work on. If they want a suggestion, name the oldest finding
   or backlog item rather than picking one.

TLDR: Synapse 1.142.2 is running (UI 8700, engine 8720), and the repository is on `main`
apart from the operator's uncommitted config. Recent work: imagegen batching and per-call
card status, plus a project-delete fix that no longer removes instruction blobs a live
session references. The purge's folder-path candidate search remains; a deeper
ownership-based cleanup was offered but not built. The ns2 test project was left
unrepaired on purpose. Read `AGENTS.md`, confirm `git status`, then ask what comes next.
