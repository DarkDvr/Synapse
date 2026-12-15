# Handover for the next chat

Written 15 Dec 2026, 11:07 (+03:00) at the end of a short chat that only answered
model-identity questions. This is the developer handover, not a Synapse project handover.
Read `AGENTS.md` first — it is the authority.

## Where things stand

- Repository: `F:\dev\Synapse`, branch `main`, in sync with `origin/main` at `e64b2e5`
  (15 Dec, 01:30 +03:00), version 1.142.2. This handover's own commit comes after that.
- Nothing is running: ports 8700 (UI) and 8720 (engine) refuse connections, and the pid in
  `data\synapse.pid` is dead. The last console entry is 15 Dec 01:28, an Architect turn in a
  project. Start `Synapse.exe` only when the operator asks.
- The working tree has one modification: `config/synapse.config.json`, the operator's own
  edits (providers and model list, role refs, permissions, browser sites, imagegen,
  automation/UI). It is tracked; do not revert it, and do not fold it into another commit
  unless the operator says to. Provider keys are not in it — they live in
  `data/provider-keys.json`.
- Last code work was imagegen and project delete: `57b949e` batches queued renders into one
  local-model handoff, `837966c` answers each batched call as its own render lands,
  `52429f8` bypasses SeedVR2 in the live Krea2 workflow, `e64b2e5` keeps instruction blobs a
  live session still references when a project is deleted. Details:
  `docs/notes/imagegen.md`, `docs/notes/project-chat.md`.

## The model-identity question

The chat was asked what model it runs and whether that build is 1017 or 1214. Answer: the
session identifies itself only as `deepseek-v4.1-flash`; no build stamp is exposed, so
neither number can be proven from inside a chat. The only clue is the operator's uncommitted
config, which now labels `oc-go/deepseek-v4.1-flash` as "DeepSeek V4.1 Flash 1214" (was
1017). That label is not proof; do not state a build number.

## Open work

- No code task was in flight; the operator's next request decides.
- Parked findings are in `docs/notes/findings.md`; ideas are in `docs/notes/backlog.md`.
  Two lease gaps are still open: the tool probe (`src/probe.js`) and
  `discoverToolsetForModel` prompt a local model without the server's lease (14 Dec).
- Chat defects and the direction for chat work are in `docs/notes/chat-inventory.md`.

## Things to respect from the first minute

- Run the suite only through `bin\node\node.exe scripts\checks.mjs`. It turns every
  project's Auto-Shutdown off and leaves it off, so do not run it casually on a docs-only
  change.
- Never restart, stop or kill Synapse; never match processes by name. Web-only changes need
  a page reload, not a rebuilt `Synapse.exe`.
- The local engine, the models it serves and their projects belong to the operator: do not
  edit, configure, restart or tune them from here.
- Finished work is a commit; feature and fix work also bumps, tags and pushes. A GitHub
  release is the operator's call.

## First steps

1. Read `AGENTS.md`.
2. Run `git status`; expect only the operator's `config/synapse.config.json` change.
3. Ask the operator what to work on. If they want a suggestion, name the oldest finding or
   backlog item rather than picking one.

TLDR: The repository is clean on `main` (1.142.2) apart from the operator's uncommitted
config, and nothing is running. Last work was imagegen batching and project-delete cleanup.
The model is only identifiable as `deepseek-v4.1-flash`; 1017 vs 1214 is unproven. Read
`AGENTS.md`, then ask what comes next.
