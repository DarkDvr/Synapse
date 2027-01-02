# One chat per project — the scope

A project is one conversation. No session list, no General, no choice between "new"
and "continue". **Compact** condenses the model's context in place, writes a handover
and leaves the conversation on screen. All five phases were built on 27 Oct; manual
compaction became in-place on 27 Nov.

## The end state

- The rail is a **list of projects**. Clicking one opens its chat. The row carries a
  red dot only when its chat is stalled, a `?` when it waits on the operator, and a
  `⋯` that opens Browse, Cmd, New Chat, Private, Archive, Move, Rename and Delete
  (right-click on the row and Shift+F10 open the same menu).
- No New Session, no session titles, no rename-a-session, no General section.
- The chat has a compact chip in its top-left, floating like the scroll buttons and
  hidden whenever a compaction cannot run. Two clicks: the second, within 3 seconds,
  asks to compact the context; the chat stays.
- Compact: the engine writes a summary, Synapse keeps it in the project document, and
  the same chat gains one tool-card row at the point of compaction. No session is
  replaced.
- On first run: no projects, and a landing state that says to make one.

## Decided

1. **One project, one chat.** The engine still has one session per chat; compact
   condenses that session instead of replacing it.
2. **General is removed.** No default project, no auto-created project, no
   undeletable project.
3. **The transcript stays.** Old messages remain in the session and the chat; the
   project document remains the durable, dated record of that conversation.
4. **Compact is the manual form of the engine's automatic compaction.** Both condense
   the model's context inside the same conversation; neither is a reset.
5. **The handover is the engine's summary**, not one we write.
6. **Mode is chosen at send, not on toggle.**
7. **The conversation's memory is durable and dated**: the operator's words verbatim,
   the decisions answered, the last handover — in the project document.
8. **One file**: `project.md` holds the head, the handover, the Notes and the Log.
9. **"Always Allow" grants survive a compact.** The session is the same, so no grant
   has to be carried anywhere.
10. **A persona is Single-only and project-only.** It lives in
    `.project\persona.json`, never in the config, the project document or the records
    commit. Multi ignores it; the Multi brief only says that a Single-mode persona is on
    file and is not in force. The card reads `Vekra (Architect)` in Single and
    `Architect` in Multi; the transcript header stays `Architect`. The ✎ is the same
    role-settings dialog in both modes, but not the same choice: in Multi it ticks the
    skills the Architect may load, while in Single it **lists** every skill the machine
    has (a chat loads any of them, so there is nothing to tick) and its instruction box
    is the project persona. Saving it in Single writes the persona only — the Architect's
    Multi skill list is left as it was. A project without one has no voice in
    Single: the global Architect instructions stay Multi-only. Leaving Single for Multi
    with a persona that has real instructions leaves one yellow Synapse note with a
    Compact action; a name with no instructions changes no behaviour and earns no note.
    The note goes away on the next send, the next chat, a switch back to Single, or as
    soon as a compaction starts. It also stays away when the conversation has already
    been compacted since its last message, and an empty chat has nothing to recommend.
    The next brief carries the mode. A private project hides the persona from a LAN view
    with the rest of its files;
    a non-private project serves it to either view, exactly like its conversation.

**Archive is a registry flag, not a folder move.** `archivedAt` lives in
`data/projects.json`; the project, its chat, plan and sessions stay exactly where
they are. The rail filters archived projects into a closed **Archived** section at
the bottom. A working or waiting project cannot be archived, and the open project
is closed when it is archived. Unarchive restores it to the active list.

## How compaction works

The engine can be asked to compact at any time; `engine.compact()` is queued at the
next step boundary and is safe from inside a run. A completed compaction row carries
`status`, `reason`, `model` and a `summary` in a fixed shape — Objective,
Requirements, Decisions, Work State (Completed, Active, Blocked). That summary is the
handover, and it is text we can read.

1. The operator confirms.
2. The chip shows "Compacting…", and the chat immediately gains a running
   `Compacting` tool card at the bottom from the click itself, before the request has
   even answered. `engine.compact(session)` then waits for a completed compaction with
   a `summary` — 30–120 s on a big context, and nothing else can be sent meanwhile.
   The click's clock runs on that row; when the engine's own compaction message lands,
   it takes over the row without doubling it or resetting the clock. A failed or
   cancelled request removes the stand-in with its toast.
3. Write the summary into the project document; append a compacted line to the Log.
4. Leaving the same session in place, reload its transcript. The engine's compaction
   row is the only new card; the chat, draft and scroll stay.
5. Broadcast `project.compacted` with `inPlace: true`; other views reload the same
   chat.

**Failures, in the order they can happen.** No handover → nothing is written and the
operator sees the error (504); the engine refusing to compact → 502; a working project
→ 409; nothing to compact → 400. There is no silent discard — the handover is the
point.

**The transcript is a window, not the whole store.** The first load is the newest 80
engine messages (`MESSAGE_PAGE_SIZE`, `src/transcript-page.js`); 80 keeps recent turns
in view while bounding the poll and render. When the engine returns an older `cursor`
(with `order=desc` that is `cursor.next`), the chat shows a **Load Earlier** button at
the top; it fetches that page, prepends it and moves the scroll by the added height.
Once earlier pages are loaded, a poll merges the newest page with the older messages
instead of replacing them. The cursor and merge are why a weeks-old chat stays
bounded on screen without silently dropping what the operator just loaded.

**Only the browser's copy is trimmed.** A normalized engine message carries `raw`
beside the fields the page draws. That duplicate was most of the download: 6.2 MB for
one chat's newest 200 messages, 22 MB for 60 image-heavy messages. `api.messages`
now sends `raw` with only the parts the page reads — `status`, `tokens`, `time`,
`error`, `files`, `metadata` — while server-side callers keep the complete record.
Measured on the real chats, that cuts the payload by 61–99% without changing a
visible message; the smaller 80-message window then takes the render down with it.

There is no new session and no `synapse.compacted` post for this path. Legacy chats
created by the old replacement compact still show their start post from metadata; the
handover lives in `project.md` for the brief.

## New Chat is not Compact (1 Jan)

The project menu has **New Chat…** for the other thing the operator sometimes wants:
a clean conversation in the same project. It asks first and says what stays. The
project keeps its folder, files, plan, `AGENTS.md` and docs; the engine session is
replaced, so the old messages, tool outputs, assistant framing and hidden subagent
sessions do not come back. The mode and the four automation switches cross to the
replacement chat, because they describe the project, not the conversation. **The
project document is conversation memory and goes with the conversation:** retaining
the old request, decisions, notes, handover and log here made New Chat half a reset
and left stale decisions in the brief. The plan and the project's own docs are what
the new chat is briefed from, so this is a clean model context with durable project
knowledge — not a blank project.

The server takes `.project/project.md` away — and the legacy `requirement.md` and
`decisions.md` if either is still live — before the replacement is briefed, so the
old memory cannot enter through `ensureProjectDoc()`. The files are held as a
byte-for-byte snapshot while the replacement is created and the old sessions are
removed. A failed replacement restores them beside the old conversation; only
success discards the snapshot. The next request creates a fresh `project.md` with
only its own words. Archived files and reports are not removed. The whole project's
knowledge belongs in `AGENTS.md` and its docs, which stay.
**Always Allow** grants move to the replacement too, as they do through a compact:
consent is about a file or a command, not about the transcript.

The server refuses while anything in the folder is running, waiting on a card, or
has a local message queued. It creates the replacement first and deletes the old
conversations only after it exists; if one refuses to go, the new chat is withdrawn
and the old one remains. The page drops the old chat's traces, rates, leases and
alarms (they are keyed by folder, so the folder staying a project would otherwise
carry them across) and leaves an unsent draft in the composer.

## Compacting while you read (10 Dec)

The engine compacts when a prompt crosses its own ceiling, and that is always the
first request of a turn the operator just started: they press Send and wait 30–120
seconds for a summary they did not ask for. The turn's **end** is the moment to pay
for it instead — the answer is on screen, the chat is idle, and nobody is waiting on
the model.

**The rule.** At the end of a turn, look at the chat's own recent turns: if the
newest one added more tokens — **plus half again**, because the next turn is never
smaller than the last — than are left before `engineCompactAt` (the engine's own
trigger, `src/runs.js`), the next turn cannot fit, so compact now. Growth is read
from the transcript's token counts, never guessed, and the ceiling is the engine's
own number — nothing here is a percentage of a window or a figure copied from a
model. The half-again is the only guess in the rule, and it leans towards
compacting: one summary too early costs a summary, and a turn that crosses the
ceiling costs the operator a minute at the keyboard.

- The figure is the largest growth of the last three finished turns **since the
  latest compaction**. The last turn alone is not enough: a chat one tool-heavy
  turn from the ceiling can end on a two-line reply. A compaction starts a new
  context, so turns before it are discarded; reusing one would make a fresh
  context look due for another compaction straight away (2 Jan: a 314K turn from
  before a manual compaction was still driving the estimate at 117K).
- A turn is the stretch between two `idle` markers, and its growth is its newest
  prompt minus the one it started from.
- **A turn is not measured** when it is the first in the chat (nothing to compare
  with), when it is the first after a compaction (it becomes the new baseline), or
  when the engine compacted inside it (the two prompts belong to different
  contexts). A compaction newer than the last step reports no size at all, so the
  chat is left alone until the next turn. A failed compaction is not a boundary:
  the context did not change.
- Every shape of "we cannot see it" is a no: no finished turn, no prompt size, no
  window for the model.

**The two modes.** Single: the chat is the whole thing, so a turn that ends is a
chat that is idle. Multi: **Keep Building is the answer** — on, the Architect is told
to keep executing the plan and there is no idle moment to use; off, the turn that
just ended is the end of the work until the operator speaks. It is read as
`session.auto`, the effective value, which is always `false` in Single
(`docs/notes/engine-notes.md`). No other evidence is gathered: a second opinion on a
fact the runner owns is where the bugs came from (10 Dec). The only other wait is the
machine — a local server takes one turn at a time, and another chat's message in its
queue is the operator waiting.

**When it runs — the moment, not a timer.** The runner is the one thing that knows
whether a turn handed work to anyone: it has just read the turn for delegation
requests and started, or refused, every one of them. So `handleTurn` tells the API
when a chat turn ends **with no delegation request at all** (`runs.setWorkIdle`), and
the API asks the decision once, there. A turn that delegated offers nothing, so a run
that just started is never compacted around. No schedule, no retries: a no is a no,
and the next turn end asks again.

**What the chat shows — the point of the feature.** The chat stays usable while it
runs:

- The engine's frames for that session are not relayed (`src/server.js`). Without
  that, a page draws the compaction as a turn: the rail marks the project working,
  Stop lights up, the composer locks, the waiting line counts a turn nobody started.
- `/api/pending` and `/api/busy` leave the session out of the active list and answer
  `compacting: true` instead, so the composer, the mode switch and the rail all stay
  idle. The Compact chip reads `Compacting…`, and the chat has one running
  `Compacting` tool-shaped row at its end from the start event itself (18 Dec). The
  two say the same thing; the chat no longer has a state the chip alone reports.
  The row is a stand-in, like a manual Compact's click row: it gives way to the
  engine's completed message when that is loaded, never doubles it, and starts its
  clock at the event's `at` (the server also carries `compactingAt` on `/api/busy`).
  A page opened mid-compaction starts the row from that bus answer, and a failed
  compaction has its row removed when the authoritative poll says it is no longer
  running. Neither path changes the composer.
- A message sent meanwhile is **held by the server** until the summary is in
  (`sendMessage` waits on `settled`). The engine's compaction is a turn of its own, so
  a prompt sent into it joins the summary; the wait is the one the compaction was
  moved here to save. The line says `Compacting the context before your message…`.
- The row is drawn at the end **without stealing the reader's place**. It appears and
  becomes `Compacted` in place: `project.compacted` carries `quiet: true`, and the
  page loads the finished engine message while the transcript's scroll anchor holds
  someone who is reading further up. If a send is being held, that send's own load
  performs the refresh after the server accepts the message, so the operator's
  painted words are not replaced mid-wait.

**When it fails** nothing is written and nothing is lost: the engine refusing, a
 compaction with no handover, or Stop pressed during the hold all remove the running
 row on the next busy poll, leave the chat as it was, write one log line, and let the
 next turn compact where it always did.

**The switch** is Settings → Engine → Compaction → *Compact while you read the
answer* (`engine.opencode.compactionIdle`, on by default). Off, the engine's own
trigger is the only one and the wait lands on the next turn. It does nothing while
*Write summaries in the background* is on: the engine has already written that
summary, and a second one would be paid for twice.

`tests/idle-compact.test.mjs` pins the decision (including every "cannot see it"
shape) and the scheduler; `tests/waiting.test.mjs` pins the hold line.

## The state folder

Every project has one folder for everything the harness keeps about it: `.project`.
The plan, the role models (`roles.json`), the project document, the run log, reports,
shots, attachments and a private project's scratch live there. It is excluded from the
run's diff and from git, because it is state, not work.

It was called `.synapse` until 15 Nov 2026; the first boot with this version moves the
folder, rewrites the paths inside it, updates a project's `.gitignore` and adds the
new name to `.git/info/exclude` so a model's `git status` stays clean. A `.project`
**file** (an Eclipse project) cannot coexist with the folder: such a project is
reported and its state is not created.

## The project document

The document belongs to the conversation, not to the project. Compact keeps it and
replaces its Handover; New Chat clears it with the old messages. Durable knowledge
that must outlive a conversation goes in the project's `AGENTS.md` and its docs, not
in this file.

One file, `.project/project.md`, carrying the handover and replacing `requirement.md`
and `decisions.md`. Four sections delimited by HTML comment markers
(`<!-- synapse:current -->` …), because the Notes are the operator's prose and a `##`
inside them must not be read as a section:

```
## Current      <- rebuilt by Synapse from the Log, never by a model
Request:        the latest Multi message, verbatim, capped at 800 characters
Decisions in force:
- Question -> answer (stamp)   the latest answer to each question, capped
Updated:        the stamp of the last write

## Handover     <- the last compaction summary, replaced on each compact

## Notes        <- the operator's standing rules; preserved verbatim

## Log          <- append-only: every request, chat and answer, dated
### request · 27 Oct 2026, 16:20
### chat · 27 Oct 2026, 16:31        a Single-mode message: recorded, never the request
### decision · 27 Oct 2026, 16:40
- **Which chart?** -> Line, as agreed
```

- The brief quotes **Current** (1,800 chars) and **Notes** (900), and the handover as
  a **digest** of about 700 characters when it has recognisable sections — the whole
  thing, capped at 2,000, only when it does not. It names the file; the model reads the
  Log when it needs history. Single mode quotes Notes and nothing else.
- Synapse writes the file, atomically (temp + rename). No model restates the
  operator's words.
- The head is why the document exists: the brief used to quote the *first* 1,600
  characters of `requirement.md` — the project's original request — so a month-old
  brief opened with day one (verified on Fever Tracker, 27 Oct).
- Migration: existing `requirement.md` and `decisions.md` are imported into the Log in
  order, then copied to `.project/archive/` and removed. A project with only the old
  files still briefs from them until the first write.
- A file the operator has edited into something without markers is never overwritten:
  the write reports the error and leaves it alone.

## The project's AGENTS.md

`AGENTS.md` at the project root is the one file every session starts with: the
generated map of who may write where, and the notepad of durable facts. It replaced
`.project/facts.md`, which only the Architect ever opened.

- **The file's name is the delivery.** The engine reads `AGENTS.md` from the session's
  directory, so the map is in context before the first tool call — for the Architect
  and every worker — without a line of brief.
- **The block is generated from the rules.** `headerText` in `src/project-agents.js`
  builds it from the same constants as `roleWriteRules`, so the map cannot describe a
  fence the ruleset does not enforce.
- **Kept current by comparison.** Two markers delimit the block; on boot, on Add
  Project and before a session is created, Synapse regenerates it and rewrites only
  the block when its text differs. An unmarked file keeps every word: the block is
  prepended and the whole file becomes the notepad.
- **The notepad is the old facts file**, folded in and deleted once, including in a
  project that already had its own `AGENTS.md`.
- **One author.** The Architect keeps the notepad; every other role is denied `edit`
  on `AGENTS.md`, relative and absolute. The cap (6,000 **words**) applies to the
  notepad, not to the block.
- **The notepad is a map, not the manual.** The template tells the Architect to keep
  it under 6,000 words and to give a growing aspect, module or topic its own file under
  `docs/`, named in one line under `## Knowledge files`. The rule used to be "keep the
  facts in this one file", which made every project document a second, unindexed manual
  — read on every turn of every role (2 Dec). The cap is counted in words
  (`AGENTS_LIMIT_WORDS`), and the Architect's brief quotes it: *"Cap 6000 words; it is N
  now"*, with "move the detail into its own file" as the way back under.

## Scratch is the project's

Before 20 Nov it was `F:\dev\Synapse.Projects\_scratch` — a subfolder of the folder the
fence calls prohibited, with an exception carved out for it, 26.7 GB of debris, and a
brief that named a path inside a folder it told the model not to browse.

Now: `<project>\.project\scratch`, made at boot and on Add Project, with a
`.gitignore` (`*`) and a `temp` folder for a command that needs one. One writable
place, and every rule follows from it: `roleWriteRules` allows
`.project/scratch/**` for every role, `withProjectFence` needs no exception,
`SYNAPSE_SCRATCH_ROOT` is gone, and a finished task's scratch folder is removed while
a failed one is kept as evidence.

## Mode at send

The toggle changes only the page's pending choice: no API call, no engine state, no
toast. `sendMessage` carries `mode`; the server applies the ruleset only if it differs
from the session's, then briefs and prompts. One turn, one mode.

The applied mode is what the session is, so another view learns it from the session
record; the pending choice is per page and may differ until sent. The toggle stays
disabled while the project is busy. Compaction carries the applied mode into the new
session.

## One code path, two modes

Single and Multi share the chat, the cards, the composer, the permission panel and the
briefs; the difference is one thing — **Multi has runs**. A run is a delegated worker
with its own engine session, trace, plan row and `run.progress` events. Single has
none of that: the Architect's own turn *is* the work.

That asymmetry is where changes quietly fail. Anything written against a run has no
caller in Single, and nothing complains:

| if the change touches… | it reaches | because |
|---|---|---|
| `state.sessionId`, the transcript, the composer, permissions, questions | **both** | one chat, one panel, one set of cards |
| `state.runs`, `currentRun()`, `run.progress`, `traceForSession()`, `noteCompactionEvent()` | **Multi only** | a run is the only thing with a worker session |
| the briefs, roles, the plan, `briefSession()` | **Multi only** | Single's brief is one paragraph |
| the thinking pane, the chime, the taskbar blink, the clocks | **both**, from different data | the pane is fed by deltas either way; the card's number comes from the session in Single and the run in Multi |

So the question before any change is: **which session owns this, in each mode?** If the
answer is "the run", the other mode needs a session-level path or the change is half a
change. Two failures from one day, both the same mistake: a compaction line drawn only
inside a worker's trace (Multi said "Compacting", Single said nothing), and a thinking
pane whose duplicate check compared against the whole transcript (it vanished after a
tool call in Single, masked in Multi).

The fix is not to special-case Single at every call site. Decide at the top, and write
the answer down in the commit ("Single only, because…" / "both, and the session path is
new") and in the note that owns the feature.

## A card, a question and a stop belong to their chat

Once two projects can work at once, every piece of the page that waits on the operator
must say **which chat it is waiting in**. The first version kept that state globally: a
card from either project was drawn in whichever chat was open, any project's card
disabled the composer, a question from another project fell into this chat's panel,
"Stopping…" was one flag for the page, and the chime listened only to the chat on
screen.

The scope is **the project's folder** — the same key as `state.runs` and the records. A
chat is a directory; its Architect session and any worker sessions are the same chat.

- `web/run-view.js` answers "which chat is this ask in": `askDir()`, `inChat()`,
  `sameChat()`, `permissionsHere()`, `formsHere()`, `waitingIn()`. Every renderer and
  handler uses them.
- **A card is drawn only in its chat**, at the end of that chat's transcript, under the
  post it is about. Another project's card is never drawn here; its rail row carries
  `?`.
- **The composer is blocked by its own chat's cards and question only.**
- **The question panel belongs to the chat.** `currentForm()` takes this session's
  form, then a form from a worker in the same folder, and nothing else. Switching chats
  redraws the panel explicitly: it is moved, never rebuilt.
- **Stop is per chat.** Every `stop.*` and `run.stopping` event carries a folder; an
  event for another project does not set or clear this chat's notice.
- **Sounding it**: `web/attention.js` watches every chat and reports two transitions —
  a chat that finished, and a chat that became blocked — each after a grace, so a gap
  between tasks or a card the gate answers itself does not knock. A chat the operator
  stopped is quiet.
- **A sign-in card** is drawn by the browser's own server, which starts in the
  project's folder and sends its directory with the ask. An ask that cannot name a chat
  is drawn in the open chat rather than lost — the only case where that happens.

What this does not change: one worker per project, the screen lease, and the fact that
a project's work appears only in its own conversation.

## Three kinds of session

A project's folder holds three kinds of engine session, and only the first is the
operator's conversation:

1. **the chat** — Synapse made it; the title is the project's name; it carries
   `metadata.synapse.automation`;
2. **a worker's run session** — made by `src/runs.js`, marked
   `metadata.synapse.internal`, deleted when the run ends;
3. **the engine's own subagent** — made by the *model* through the engine's `subagent`
   tool. It carries no Synapse metadata at all, only `parentID`. Its title is whatever
   the model asked for.

The third was invisible until it wasn't. On 13 Nov one was created eleven seconds after
the chat, so it was the newest session — clicking the project opened the child, showed
the engine's subagent preamble as a **YOU** message, put its interrupted step under the
**Architect's** name, and a Stop cut the child instead of the chat.

- **A parented session is scaffolding.** `normalizeSession()` sets `internal` for a
  session with a `parentID` as well as for Synapse's mark, so it is never offered, never
  counted, and `newestSession()` filters it.
- **Page state keyed by folder dies with the folder.** `pruneFolderState()` drops
  traces, rates and project alarms when the folder is no longer a project — deleting
  and recreating a project at the same path once left the old run fold above the new
  conversation.

## A failed chat-list read is not an empty chat

The project list used to answer a failed `engine.listSessions()` with every project's
`sessions: []`. The page replaced its known list with that answer; a click on the
project then found no chat and called `createChat`, making a new, empty session beside
the real one. On 17 Dec a transient `fetch failed` during a private/public switch
caused exactly that: the old session was still in the engine (435 messages) while the
project's newest session was the new empty one, so it opened blank.

- **The server says whether it knows.** `/api/projects` returns `sessionsKnown`; it is
  false when the engine is not ready or listing sessions failed. Its projects still
  carry whatever the page knew before, never a false empty answer.
- **The page keeps its known chats when the answer is unknown.** `loadProjects()` merges
  the previous sessions when `sessionsKnown` is false and the request error leaves the
  old list alone. `openProjectChat()` re-reads once and refuses with “Chat Not Loaded”
  if the answer is still unknown. Only a known-empty project makes its first chat.
- The accidental zero-message session was removed from the engine; the original chat
  is openable again. A session is never deleted on an unproven guess: the accidental
  one had no messages and was not active.

**Open policy question:** should a chat be allowed to call the engine's `subagent` at
all? It has no run, no trace, no plan row and no report, and Single already denies the
tool. Denying it in Multi too would make the rule uniform; leaving it lets a model
explore in a way the operator cannot see.

## The folder is the identity

A project **is** its directory: the plan, the document and the run history live inside
it, and the conversation lives in the engine keyed by directory. So:

- **Discovery.** At boot `projects.discover()` scans the immediate children of the
  projects root and registers the ones the registry does not name. A leading underscore
  is the harness's namespace and is never adopted; dot folders, `$` folders and drive
  metadata are skipped; a junction back to the harness is refused and logged. A
  discovered project gets the same scaffolding as Add Project — `AGENTS.md`,
  `.project\plan.json`, `.project\scratch` — and an existing plan, name and created
  stamp are never touched. The boot line reports the count: `projects: 4 (2 found in the
  folder)`.
- **Rename is a move.** The engine lets go of the directory (`evictLocation` — a process
  whose working directory is the folder keeps it undeletable), the folder moves
  (`fs.rename`, four tries), the registry takes the new directory, and the engine's
  project row and its sessions are pointed at it (`moveProject`: `PATCH /api/project/{id}`
  plus one `UPDATE` of `session_v2.directory`). Refused while a session in that project
  is mid-turn, and refused for a name Windows cannot create.
- **Deleting takes everything**: the chat, the folder, the plan. It is refused while
  the project is working. The folder goes to the Recycle Bin **before** its sessions
  are deleted: a lock leaves the project and its conversation intact, and the page
  opens the error popup with the reason instead of doing nothing. The chat is closed
  in the page before the delete request, so its poll cannot reload the engine
  location the delete just evicted. **Every MCP server leaves the project folder at
  start-up** (to `data\`) after taking any project path it needs: a process whose
  working directory is inside a folder keeps it undeletable on Windows. Seven of the
  ten servers did not step out until 31 Dec 2026, when a recently used project failed
  in the Recycle Bin with "This function is not supported on this system" while
  projects whose servers were not running deleted. The legacy recycle call reports
  several lock failures badly; `recycleReason` explains that wording to the operator.
- **Wiping a folder is a cleanse, not only a delete.** "Delete Folder And Start Fresh"
  exists because a reused name resolves to the same path, so the folder, its plan and
  its conversation are all still there. Clearing only the files was not enough: a
  project *is* its directory, so the engine still held the old chat keyed to that path
  and the new project opened onto the conversation that had just been deleted (28 Nov).
  A wipe is one operation now: the folder, every session that ran in it (the chat, a
  worker's session, the model's own subagents), the engine's project row and the
  registry entry — and the page drops the runs, traces, rates, leases and alarms it
  kept for that folder, because a folder that is wiped and made again in the same
  breath never looks missing to the rail's usual prune.
  The folder delete is retried to a deadline (12 s) and then refused with 423 naming
  the path — a file another program is holding is the usual reason — and nothing is
  created on top of it. The session deletes are verified against the engine rather
  than assumed, for the same reason. A folder Synapse creates is checked for stale
  sessions first: one surviving chat is enough to hand the new project the old
  conversation, and a 423 is better than that.

## Private projects

The `⋯` menu has a **Private** switch below Cmd, after a divider. It is a marker file
in the project itself — `.project\private` — so the flag is part of the folder, never a
record about it. The menu shows a check mark; there is no badge in the rail, because a
badge would be a trace too.

With the marker on, Synapse writes nothing about the project outside its folder:

- **no log lines**, in any channel and not even in `debug.log`: the logger drops a line
  that names the project's folder or one of its sessions (`src/privacy.js`);
- **no census** (`toolStats.recordMessages` is skipped), **no trace reasons**, **no
  permission memory**, **no provider diary**.

**Switching it on also removes what is already there.** The toggle is not a promise
about the past: it (1) rewrites every `logs\*.log` and `data\provider-errors.log`,
dropping lines that name the project, its scratch folder or its sessions; (2) deletes
the project's trace reasons; (3) forgets its remembered permission answers; (4) drops
its census's recent errors (aggregate counts stay — they carry no project name); and
(5) registers the folder and sessions with the filter immediately. `console.log` is
owned by the shell, which holds it open without write sharing, so the server sends one
`[[purge-console]]` request on stdout and the shell rewrites its ring and the file.

**A LAN view does not see a private project at all.** The filter is server-side
(`fromLan`): the rail excludes it, `/api/runs`, `/api/pending` and the cards leave it
out, a guessed id answers 404, `/api/image` refuses its folder, and the event stream
drops any frame that names it for non-loopback clients.

What cannot be covered with this engine:

- **the engine's session store** holds the conversation, as it does for every chat.
  Deleting a project asks the engine to delete its sessions (measured 16 Nov: 18,790
  messages, no row left behind) and the next engine start runs a forced secure
  `VACUUM`, so the pages SQLite kept are rewritten too;
- **the shared browser profile** keeps the cookies of sites opened from a private
  project;
- **the projects registry** knows the name and folder — it has to, or the rail could not
  list it.

### What a delete leaves behind

A private project was created and deleted inside four minutes as a test, and three
things came back. Each is removed at delete now:

- **the engine's project row** — after the chats have gone through the engine's own API,
  `forgetProject` removes a folder-specific `project` row that owns no sessions, its
  `worktree` rows, and the shell output under `data\opencode\shell\<project id>`. It never
  removes the shared `global` row or any row that still owns a chat (18 Dec);
- **the engine's own log** (`log\opencode.log`) names the folder it booted for and the
  `cwd` of every shell command — the tool calls in plain words. `purgeEngineLog`
  rewrites those lines out, at the switch and again at delete;
- **the orphaned brief blob** — the text handed to a session is stored twice, as the
  session's entry and as a content-addressed blob; the blob survived a delete on 16 Nov,
  still naming the folder, and `forgetProject` removes one whose text names it. It only
  removes a blob no live session still references. Another project's own instructions can
  name the deleted folder; on 14 Dec taking such a blob broke that live session's
  compaction with "Instruction blob not found". Without the reference tables to prove a
  blob is an orphan, the delete leaves blobs alone.

What still survives a delete, and why: **the folder in the Recycle Bin** (that is the
undo, and it holds `project.md`, whose Log keeps every request verbatim), **the SQLite
pages** until the next engine start VACUUMs them, the **shared browser profile** and the
**projects registry**.

The lesson: "deleted" and "forgotten" are different words.

**The project row owns its chats (18 Dec).** A `session_v2` row references its project
row with `ON DELETE CASCADE`, so deleting a `project` row directly deletes every session
hanging off it and all of their messages. In the older engine every project's chat
belongs to one shared `global` project row, whose `worktree` names a single folder, and
more than one row can name the same folder. Synapse picked the first matching row by
path and deleted it. Deleting that one folder therefore deleted `global`, and SQLite
cascaded every project's conversation and messages away. The laptop showed the shape:
four linked sessions before; one session delete was requested, but all four vanished;
the next chats were created under a recreated `global` row. The store's next VACUUM
rewrote the pages, so the old chats were not recoverable from the database.

The purge now never deletes `global`, and never deletes another project row unless
`session_v2` proves it owns zero sessions. The check and the guarded `DELETE` happen in
one immediate write transaction; if the session table is absent or a row still owns a
session, the row is left and the log says so. Shared `shell\global` output is left for
the same reason: it can belong to live sessions in other projects. `worktree` rows still
go by directory because they do not own sessions. Leaving a path in the shared row is
the deliberate cost of not destroying live conversations.

## Invariants

- One conversation per project, and the server enforces it.
- The server decides; the UI mirrors. No reload for sync — a compact re-points the other
  view.
- The palette: yellow accent, green/amber/red semantic only, red for the two destructive
  controls (Stop, and the compact confirm).
- Synapse writes the operator's words and the facts; a model writes only the handover,
  and it is labelled as such.
- No project, product or model name in code, briefs or config.

## How this is tested

`bin\node\node.exe scripts\checks.mjs` after every change. A compact is the one flow
that swaps the open chat under the page, so it is tested from **two tabs** with the post
open — the second tab is the only witness to whether the broadcast re-points a view.
`docs.test.mjs` keeps this file linked from `AGENTS.md`.

## Rollback

Each phase is a commit; the only data migration is the project document, and it
archives the files it replaces. A bad phase is reverted with git and the archive
restored.
