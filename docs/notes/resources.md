# Shared machine resources: the Resource Arbiter

One process owns the machine's finite resources: the Synapse server. `src/resource-arbiter.js`
is the only ledger allowed to say yes. A caller does not ask "is the GPU free?" and act on
the answer; two callers can read the same free answer. It asks for a lease on everything it
needs, waits if any resource is owned, acts only after the grant, and gives back an opaque
token when it is done.

## Contract

- **Resources are named exclusively.** The current catalogue is `cpu`, `gpu`, `ram`, `screen`
  and `input` (keyboard and mouse). A lease owns every requested name or none. Local model
  turns and imagegen batches claim the shared `HEAVY_RESOURCES` bundle, `cpu + gpu + ram`;
  a screen grant claims `SCREEN_RESOURCES`, `screen + input`. These named bundles live beside
  the catalogue so server, desk, local lease and the imagegen MCP process cannot drift.
- **Atomic multi-resource requests, FIFO per resource.** A request cannot jump an earlier
  request that wants any of the same resources, without blocking unrelated work. A CPU+GPU+RAM
  request therefore cannot be starved by repeated CPU-only requests.
- **Tokens are private capability.** The holder receives a random opaque token. Snapshots,
  SSE notices and the desk never include it. Only `release(token)` or expiry ends the lease.
- **Expiry is the backstop.** Holders are released by normal finally paths (turn idle, batch
  completion/failure, cancellation, process shutdown). If the owning process disappears or a
  caller hangs, the per-grant timer releases it and the next waiter starts. Imagegen batches
  ask for two hours (a batch is at most three renders plus recovery/reload); local turns and
  desk grants use a bounded multi-hour hold. There is no renewal yet; increase or add renewal
  before a legitimate single hold can exceed its guard.
- **The queue survives views.** Requests, grants and waiting posts are server memory, not page
  state. A closed laptop cannot own a lease. A browser reload asks `/api/pending` again.

## Who calls what

| consumer | request | when acquired | when released | integration |
|---|---|---|---|---|
| local model turn | `cpu + gpu + ram` | after its local-server slot is reached, before its prompt can start | engine turn idle, stop/cancel, launch failure, or hold expiry | `createLocalLease({ resourceArbiter })`; pending local handle is not reported as holding the model |
| imagegen batch | `cpu + gpu + ram` | after the operator allows the render card, before Glia is unloaded or ComfyUI is started/touched | after every job, renderer recovery/free, and Glia restore in `finally`; a cancelled HTTP wait leaves the queue | imagegen MCP process POSTs `/api/resources/request` and releases `/api/resources/release` |
| desk/screen tool | `screen + input` | after its existing operator permission/timed ask, when the desk takes the screen; a request whose resources are held waits in the arbiter queue | Take Back, call finished, run end, timed expiry, or desk release | `createDesk({ resourceArbiter })` queues timed asks and shell permission grants; the engine reply waits for the grant |

A cloud chat model does not claim CPU/GPU while it thinks. Its imagegen tool claims them when
it is about to produce an image. A local model project holds CPU/GPU for its active turn; an
imagegen request arriving then waits in the arbiter and is shown in that project's chat. The
holder is never force-stopped to make room. If a model is merely resident but no turn holds
the lease, imagegen can still unload it as before after acquiring the resources.

The imagegen batch claims **once for all jobs**. It does not release between the three pictures
and it keeps the pair through unload, renderer startup, stuck-render recovery, cleanup and
restore. A denied card or a failed reservation happens before any host model is touched.

## API and UI

Host tools use loopback only:

- `POST /api/resources/request` — body `{resources, owner, holdMs, waitMs}`. The response is
  held open until granted, timed out or cancelled by client disconnect. A grant is
  `{ok:true, token, resources, owner, at, expiresAt}`; failures are `{ok:false, code, reason}`.
- `POST /api/resources/release` — body `{token, why}`; unknown or expired tokens are a no-op.
- `GET /api/resources` — read-only snapshot: catalogue, each resource's current holder, leases,
  and queue. A LAN view sees a private project's owner redacted. Tokens never appear.

Broadcasts use `kind:'resources'`: `resources.queued`, `resources.granted`, `resources.released`
and `resources.left`. They carry a snapshot for the rail/UI, never a token. A queued request
also schedules the pending poll and emits a short toast.

`GET /api/pending?session=...` adds `resourceWait`: this project's first queued request,
the holder and their resources, and how many requests are ahead. The chat draws a harness
waiting post (`.msg-wait`) with the resources, holder and queue position; it survives switching
projects and reloading. The local server's existing waiting post remains for the per-server
queue stage. A resource wait also blocks idle-turn settlement so a live turn waiting for the
GPU is not mistaken for finished. `GET /api/resources` is the machine-wide read-only view.

## Limits of this first slice

- **Screen tool asks and shell permission grants queue.** The timed screen tool (`desk.ask`
  → operator allows → `takeQueued`) waits FIFO on `screen + input` and starts its own clock
  only after the grant. It carries its project directory so the waiting post lands in the
  right chats. A screen-taking shell permission card is answered through the gate's
  `prepareAnswer`: the operator answer (or auto-permission fire) removes the card and waits
  for `takeQueued` before replying to the engine, so the model can never act before the
  lease exists. Two views answering the same card join that one pending grant. If the
  resources stay busy past the six-hour queue limit, the permission is rejected, not
  allowed without a lease. A second unanswered screen card while one is still open is
  still refused by the desk's one-card rule.
- **RAM is reserved exclusively, not by the byte.** A local turn or imagegen batch owns all
  three heavy names for its whole act (including renderer restore), so a future RAM-only
  request waits behind it and shows RAM in its queue card. Requests remain exclusive by
  resource name, not byte reservations: memory-heavy work is deliberately coarse and must
  not overlap. If smaller jobs need to share RAM, add measured amounts and capacity to this
  module rather than a second flag.
- **The arbiter is server memory.** Restart clears leases and queues. Startup discovers local
  model residency on demand as before; a cleared queue is intentional because no active turn
  survives the restart.
- **No UI panel for the full ledger yet.** The API snapshot is available; the chat waiting post
  and toast are the operator-facing parts implemented here.
