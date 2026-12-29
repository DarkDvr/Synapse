# Shared machine resources: the Resource Arbiter

One process owns the machine's scarce resources: the Synapse server. `src/resource-arbiter.js`
is the only ledger allowed to say yes. A caller does not ask "is VRAM free?" and act on
the answer; two callers can read the same free answer. It asks for a lease on everything it
needs, waits if any resource is owned, acts only after the grant, and gives back an opaque
token when it is done.

## What is actually scarce

**RAM and VRAM are the limited pools. CPU time and GPU compute are shared.** More work on a
CPU or GPU chip simply takes longer; neither chip is claimed as an exclusive resource.

**Screen and keyboard/mouse are exclusive operator resources.** There is one person using
the machine, one pointer and one focus. A screen grant owns both names.

## Contract

- **Resources are named exclusively.** The catalogue is `ram`, `vram`, `screen` and `input`
  (keyboard and mouse). A lease owns every requested name or none. Local model turns and
  imagegen batches claim the shared `HEAVY_RESOURCES` bundle, `ram + vram`; a screen grant
  claims `SCREEN_RESOURCES`, `screen + input`. These named bundles live beside the catalogue
  so server, desk, local lease and the imagegen MCP process cannot drift.
  Only own catalogue names are accepted (never inherited names such as `__proto__` or
  `constructor`), and holds are bounded to 24 hours so an extreme value cannot overflow a timer.
- **Atomic multi-resource requests, FIFO per resource.** A request cannot jump an earlier
  request that wants any of the same resources, without blocking unrelated work. A RAM+VRAM
  request therefore cannot be starved by repeated RAM-only requests, and screen work does
  not wait behind memory work.
- **Tokens are private capability.** The holder receives a random opaque token. Snapshots,
  SSE notices and the desk never include it. Only `release(token)` or expiry ends the lease.
  A generated token is never allowed to overwrite an active one; a repeating random source
  is detected and a distinct fallback token is derived. If an HTTP grant cannot be delivered
  because the client disconnected first, the server releases that undelivered token itself.
- **Expiry is the backstop.** Holders are released by normal finally paths (turn idle, batch
  completion/failure, cancellation, process shutdown). If the owning process disappears or a
  caller hangs, the per-grant timer releases it and the next waiter starts. Imagegen batches
  ask for a short renewable hold (five minutes, renewed every minute while the independent
  MCP process is alive; a dead or frozen process therefore recovers within five minutes).
  `POST /api/resources/renew` restarts a live lease's timer from now. Local turns and desk
  grants use a bounded multi-hour hold. Every hold is bounded to 24 hours per grant/renewal.
  An operator's STOP of the image renderer is stronger and immediate:
  `imagegenStop` calls `resourceArbiter.revokeOwner('imagegen', …)` in the same click, so
  the image tool's leases end at once instead of waiting for the dead MCP's heartbeat.
- **The queue survives views.** Requests, grants and waiting posts are server memory, not page
  state. A closed laptop cannot own a lease. A browser reload asks `/api/pending` again.
- **The queue is bounded.** At most 256 requests (configurable `maxQueue` on the arbiter) wait
  at once; excess requests get `{ok:false, code:'busy'}` without displacing admitted waiters.

## Who calls what

| consumer | request | when acquired | when released | integration |
|---|---|---|---|---|
| local model project | `ram + vram` | **at send time**, so it takes its machine-wide FIFO place immediately even while its per-server local-model slot is still busy; after grant and slot it becomes active, and if ComfyUI is running and idle at the configured imagegen address it politely asks ComfyUI to unload its image models before the prompt starts | project done (error, terminal plan, Keep Building off with Architect done), operator stop/cancel, launch failure, or hold expiry | `createLocalLease({ resourceArbiter, beforePrompt, projectScoped: true })`; the hook never gates the turn or inspects GPU counters; the per-server turn detaches between turns while the project's grant stays parked |
| imagegen batch | `ram + vram` | after the operator allows the render card, before Glia is unloaded or ComfyUI is started/touched | after every job, renderer recovery/free, and any host restore in `finally`; a cancelled HTTP wait leaves the queue | imagegen MCP process POSTs `/api/resources/request`, renews every minute, stops its timer, and releases `/api/resources/release`; when the batch is done and Keep Warm is off, `/free` asks ComfyUI to unload its image models before Glia returns |
| desk/screen tool | `screen + input` | after its existing operator permission/timed ask, when the desk takes the screen; a request whose resources are held waits in the arbiter queue | Take Back, call finished, run end, timed expiry, or desk release | `createDesk({ resourceArbiter })` queues timed asks and shell permission grants; the engine reply waits for the grant |

A cloud chat model does not hold RAM/VRAM while it thinks: it is not running locally. Its
imagegen tool claims both memory pools when it is about to produce an image. A local model
project holds RAM+VRAM for its active turn. The holder is never force-stopped to make room.
If a model is merely resident but no turn holds the lease, imagegen can still unload it as
before after acquiring the resources.

The imagegen batch claims **once for all jobs**. It does not release between the three pictures
and it keeps both pools through unload, renderer startup, stuck-render recovery, cleanup and
restore. A denied card or a failed reservation happens before any host model is touched.
Permission does **not** start the renderer. The tool asks for RAM/VRAM first; only after the
grant does it call the harness's renderer-start operation, unload the local model, wait for
ComfyUI and render. The tool's start operation is idempotent and is checked after every
grant, even if the renderer was up when permission was answered: the operator may have
stopped it or it may have failed while the batch waited. Permission defers launch; only the
granted batch ensures the renderer is up. The tool's
long permission/queue POSTs use Node's `http.request` with no inactivity timeout, not built-in
`fetch`: undici's hidden five-minute response-header timeout cut a legitimately queued render
off with only `fetch failed`, even though the caller supplied a six-hour deadline.

All heavy requests therefore share one arrival order. If five local-model projects are sent
before a cloud project's imagegen request, the four not yet active local turns already hold
their places in the arbiter queue; the later imagegen tool cannot overtake them. The
per-server local-model queue still decides which local turn is active; the arbiter queue
decides who gets the memory next.

### Project ownership across Multi work

`projectScoped: true` (the server's lease) makes the memory claim belong to the project, not
one engine turn. When an Architect turn ends, `releaseSession` detaches the local-server turn
but parks the same arbiter grant under the normalized project directory; `projectTurns` ensures
different servers/sessions of that project never run two local prompts together. The project's
worker, retry or report wake claims the parked grant without a second resource request and
without joining behind projects already waiting. `owned()` includes the parked project so the
rail/pending working state stays continuous.

`src/project-ownership.js` decides only when the project is done: an error, no `todo`/`doing`
plan row left (terminal plan), or Keep Building off with the Architect done. Running workers
and pending report-wake promises count as work. The runner tracks both from `handleTurn`
acceptance through the report wake; its `onRunsSettled` callback and engine turn-end handling
call `settleProject`; execution events without a location resolve their project from the
ending session record. A live report-wake Architect turn also prevents release. Permission
asks/refusals (`execution.interrupted`) are pauses, never done. Operator Stop, failed
prompt/wake and failed worker outcomes call `releaseProject` explicitly. Only then does the
arbiter grant the slot to the first waiting project.

### The local turn that calls imagegen

A local model calling its own `imagegen` tool is paused inside that running tool call while
it still owns RAM+VRAM. Treating that call as another project caused a self-deadlock: the
tool waited for the lease held by the very turn waiting for the tool result.

The arbiter now recognizes the one safe nested case: requester `imagegen`, holder
`local-model`, both with the same non-empty project directory, and every requested memory
pool owned by that holder. The imagegen child borrows the pools immediately (not through
the FIFO), the parent is marked suspended and its hold timer pauses, and other projects stay
queued. On child release the parent resumes with its remaining hold before FIFO waiters are
pumped. If the child crashes/expires, the parent resumes then; if the parent was released by
Stop meanwhile, the child finishes alone and then resources go to the next waiter. A nested
batch forces Keep Warm off so its last render frees the image model and restores Glia before
the paused local turn continues. `grants` carry `nested:true` only for this case.

## Memory belongs to Glia; killing belongs to the operator or a stuck renderer

**Synapse never kills ComfyUI to reclaim memory for a local turn (21 Dec).** A local model
holding most or all of VRAM is normal, and Glia dynamically allocates memory for its own
model. Synapse does not read ComfyUI's GPU counters, wait for memory to drop, or stop the
renderer to make room. The old `releaseComfyMemory`, `comfyMemoryReleased` and
`comfyMemory` check and `imagegen.releaseSec` are gone. High VRAM use — even a full buffer
— is not evidence that the renderer needs killing.

- **Before a local turn starts:** once the turn holds its arbiter grant and local slot,
  `beforePrompt` calls `freeIdleComfyModels` at the configured imagegen address. It asks ComfyUI's
  `/queue`; only a valid answer with both running and pending empty makes it POST `/free`
  (`unload_models` and `free_memory`) to ask ComfyUI to drop its models and cache. A
  renderer that is down, busy, unreadable, or refuses the request is left alone. The hook
  only logs a failed request; it never blocks the local prompt, waits for VRAM to change,
  or stops ComfyUI.
- **After imagegen work ends:** once the last job in a batch finishes (including a failed
  last render or a nested call), the tool asks ComfyUI to unload its image models with one
  `/free` request unless Keep Warm is on. That request happens before Glia's model is loaded
  back. A workflow's own cleanup nodes can unload the models before that request arrives;
  `/free` is harmless then. Keep Warm is the operator's explicit choice to leave ComfyUI's
  image model resident between batches; the next local turn may still ask an idle ComfyUI
  to unload it, but never stops it.
- **Stopping ComfyUI has two allowed callers:** the operator's **Stop** chip in Status
  (`imagegenStop`) and `restartComfy` when a render has exceeded its hard deadline or the
  renderer unexpectedly stops answering mid-render. Both use the install-folder-scoped
  selector in `stopComfy`, never a bare process name. A stopped renderer starts again only
  when the operator starts it or a granted imagegen batch needs recovery; there is no
  memory-driven kill. The operator Stop also revokes every live `imagegen` lease: a nested
  local parent resumes with its parked grant, otherwise the first queued project takes the
  pools. Recovery first refreshes its lease with `/api/resources/renew`; a revoked lease
  means the operator stopped it, so that batch reports `rendererDown` and never restarts it.

## API and UI

Host tools use loopback only:

- `POST /api/resources/request` — body `{resources, owner, holdMs, waitMs}`. The response is
  held open until granted, timed out or cancelled by client disconnect. A grant is
  `{ok:true, token, resources, owner, at, expiresAt}`; failures are `{ok:false, code, reason}`.
- `POST /api/resources/release` — body `{token, why}`; unknown or expired tokens are a no-op.
- `POST /api/resources/renew` — body `{token, holdMs}`; extends only a live lease and returns
  its new `expiresAt`. An unknown/expired token is refused.
- `GET /api/resources` — read-only snapshot: catalogue, each resource's current holder, leases,
  memory queue, `queueLimit`, and `localQueue` for turns waiting for their per-server local-model
  slot (their RAM/VRAM request was already reserved at send time). A LAN view sees a private project's owner redacted in
  both queues. Tokens never appear.
  Malformed JSON on a host write route is a 400 client error; it leaves the ledger unchanged.

Broadcasts use `kind:'resources'`: `resources.queued`, `resources.granted`, `resources.renewed`, `resources.released`,
`resources.resumed` and `resources.left`. They carry a snapshot for the rail/UI, never a token. A queued request
also schedules the pending poll and emits a short toast.

`GET /api/pending?session=...` adds `resourceWait`: this project's first queued request,
the holder and their resources, earlier waiters, `waiting.id` and `tasksAhead`. `tasksAhead` counts **distinct
projects**: every live lease using a requested pool identifies its project by directory (then session, then
request as fallback), as does each earlier queued request sharing those pools. A local turn and the imagegen
call nested inside it are two leases of the same active project, so they count once. One holder owning both RAM
and VRAM also counts once. Active holders and earlier waiting projects form one set of project identities. The chat draws a harness
waiting post (`.msg-wait`) that speaks only about this request: for RAM+VRAM it says
“Your request needs host PC's RAM and VRAM, so it was placed in queue until resources become
available. Tasks ahead of you: N.” The names follow what the request actually needs
(RAM/VRAM, or screen and keyboard/mouse); it does not name the holder. It
survives switching projects and reloading. A local-model turn queued for its server now has
that same resource request from send time, so it draws only this unified waiting node rather
than a second local-server waiting node for one message. A resource wait also blocks idle-turn settlement so a live
turn waiting for memory is not mistaken for finished. `GET /api/resources` is the
machine-wide read-only view.

The page has **one queue authority**: the latest public arbiter snapshot, updated by every
`resources.*` event and the four-second read-only refresh. `web/resource-wait.js`'s
`projectResourceWait(snapshot, project)` looks up this chat's request by session or normalized
project directory in that snapshot's `queue`, then computes `aheadCount` and `tasksAhead` from
the same object at render time. `tasksAhead` is the distinct project count among active
overlapping leases and earlier overlapping queue rows. There is no stored count to go stale.
If the request is absent because it was granted, removed or cancelled, the function returns
null and the whole waiting post disappears on that frame. If the snapshot is incomplete the
count is null and the sentence is omitted.

`state.resourceWait` is only a projection of that snapshot for pane signatures and a bootstrap
fallback before the first snapshot arrives. Pending polls still carry generation/revision
checks but their `resourceWait` is ignored whenever a live snapshot exists, so a slower HTTP
answer cannot overwrite the projection. Opening another chat clears the old projection; its
transcript derives directly from the same machine-wide snapshot and the newly opened
project's directory. A genuinely newer snapshot (the first one, or a higher revision)
invalidates pending polls in flight; a refresh that returns the same revision must not.

The rail reads its queue numbers from that same snapshot. `queuedProjectPositions` walks the
FIFO queue and numbers **distinct waiting projects** 1, 2, 3…; a project with more than one
queued request keeps its first request's position, and projects holding a lease are working,
not waiting. `queuedProjectFor(snapshot, directory)` matches the row to its entry. A queued
project paints `.has-work` so it wears the yellow working border and moving tape before its
turn is granted. Its queue number is `.tree-queue`: a small yellow tabular digit in a ring
 that spins around the stationary number (always spins, ignoring reduced motion). It sits in the old
stalled-dot slot and replaces that dot while the project is queued — never both. The queue
number disappears when its request leaves the snapshot; a still-stalled project then shows
its red dot again. Live resource events and the four-second read-only refresh both repaint
the rail; an unchanged markup string keeps the existing DOM so tape and ring animations do
not restart.
Every arbiter announcement increments a monotonic `revision`, present on its snapshot and on
`resourceWait`. The page keeps the newest live snapshot, stamps its immediate count with that
revision and ignores a pending answer older than the live snapshot. Any resource or turn-state
SSE event with a newer snapshot also invalidates an HTTP pending poll already in flight (even
before the debounced replacement starts); without that, the older answer could overwrite both
the new count and the optimistically added working sessions for several seconds. The same
condition applies to the four-second read-only refresh: invalidating on every tick discarded
the eight-second pending poll just before its busy/idle answer landed, so a finished chat kept
the last `busy:true` and the composer stayed on **Steer** (18 Dec). Only a newer snapshot may
make a pending poll stale. A stream reconnect clears the prior run's busy sessions, resource
snapshot and wait before asking the server again.

`GET /api/pending` also returns `starting`: sessions whose local-model turn the harness has already accepted and
whose arbiter grant is live, but which the engine has not yet listed active. A local turn spends its first seconds
waiting for the local slot and loading the model before `execution.started`. `localLease.owned()`
reports those accepted sessions, `busyFor()` includes them, and the page merges `starting` into `busySessions`.
Every `resources.granted` snapshot also carries the local-model lease's `sessionId`; the page adds that session to
the working set immediately, so the rail ant, Architect role card and Working/thinking post appear while the
local model loads instead of waiting many seconds for the engine or the pending poll.

The sidebar places ComfyUI directly below Local LLM. At the bottom, directly above the
**Tools in Use** and **Tool Probe** chips, one evenly stretched row holds four chips using
the STOP chip's small mono, rounded-border label style: **RAM**, **VRAM**, **SCREEN** and
**INPUT**. Colour is the state: **grey** means the ledger could not be read (or that pool is
missing from the answer), **green** means free, **yellow** means occupied. A failed poll
returns the chips to grey rather than presenting stale green/yellow state. The full holder,
waiting count and request labels stay in each chip's tooltip and accessible name.
`web/resource-status.js` polls the read-only snapshot and also refreshes on `resources.*`
events; it never acquires or releases anything and changes nothing when the snapshot is
unchanged. Clicking any chip opens a read-only **Machine Resources** dialog: **In use now**
is a two-column grid of pool tiles with a green/amber status dot, holder name and state;
**Waiting in line** shows the total and groups the queues. Memory/screen FIFO waiters are
numbered rows with their reason and a resource pill; projects waiting for their turn with
the local model have a separate heading, count, explanation and compact numbered rows with
a “Next up on” pill. Those local waiters have already reserved their RAM/VRAM place at send
time; this extra section explains that they are still waiting for their per-server local-model
turn, and they must not make the dialog say nothing is waiting. RAM/VRAM chip tooltips also include
them. Escape, the close button or clicking the backdrop closes the dialog; it updates from
the same poll.

## Screen permissions

- The timed screen tool (`desk.ask` → operator allows → `takeQueued`) waits FIFO on
  `screen + input` and starts its own clock only after the grant. It carries its project
  directory so the waiting post lands in the right chats.
- A `take_control` from the project already holding a timed lease for the same app is not
  another ask: it moves the lease to the named window without a card, without entering
  the queue, and without moving its deadline. (Different window handles for the same
  running app are how Qt/Win32 dialogs are recreated per step.) A different app is
  refused until the lease ends or is released.
- A screen-taking shell permission card is answered through the gate's `prepareAnswer`: the
  operator answer (or Auto-Permissions fire) removes the card and waits for `takeQueued`
  before replying to the engine, so the model can never act before the lease exists.
- Two views answering the same card share one pending grant. If the resources remain busy
  past the six-hour queue limit, the permission is rejected, not allowed without a lease.
- **Stopping the turn cancels its queued screen permission.** Both Stop paths tell the gate
  to abort that session's waiting grant before interrupting the engine; the arbiter removes
  the FIFO entry at once and a later release cannot hand the stopped turn a lease. The
  original screen-tool ask follows its HTTP caller too: closing or timing out the request
  withdraws an unanswered card and removes an allowed-but-queued ask from the line.
- **Stop Run on a permission card is a stop first, then a refusal.** The API arms the hard
  stop intent and interrupts before replying `reject` to the engine; it skips the ordinary
  refusal's synthetic "carry on another way" note. Plain Reject remains a refusal only.
  The UI sends this as one `permission` request with `stopRun:true`, so a delegated run being
  cancelled can no longer leave the visible permission unanswered and let the turn go on.
- A second unanswered screen card while one is still open is refused by the desk's one-card
  rule.

## Limits of this slice

- **RAM and VRAM are reserved as whole pools, not by the byte.** A local turn or imagegen
  batch owns both names for its whole act, so heavy jobs never overlap. Smaller jobs sharing
  memory by measured amounts would require amounts/capacity in this module rather than a
  second flag. Coarse whole-pool ownership is deliberate until those amounts are measured.
- **The arbiter is server memory.** Restart clears leases and queues. Startup discovers local
  model residency on demand as before; a cleared queue is intentional because no active turn
  survives the restart.
- **The ledger dialog shows current state, not history.** Per-request timestamps, durations
  and opaque lease ids remain available through the read-only API snapshot; the dialog
  deliberately lists only each pool's holder and the numbered queue.
