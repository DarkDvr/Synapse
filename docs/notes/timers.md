# Timers — a model's own alarm

`synapse-timer_timer` is how a model asks to be woken later: *"check the download in
ten minutes"*, *"look at the queue every ten minutes overnight"*. A model cannot sleep
inside a tool call — the call either returns or the turn waits forever — so the wake is
a message the harness sends into the session afterwards, and that message starts a new
turn.

## What a timer is not

- **Not a pause.** The tool call returns one receipt at once; it does not sleep, block
  or end the turn by itself. After every tool result the engine asks the model again,
  and only a response with **no tool calls** ends the turn. Until then `observe` has
  not armed anything. The receipt says the receipt is not the sleep and tells the
  model to make no further tool calls, because a model that reads it as "wait here"
  keeps working inside the same turn. The bundled `timer-stop` engine plugin also
  enforces it: after a successful timer call, the next model request for that
  session is given no tools at all, so the model can answer in words but cannot
  call timer again. That suppression belongs to that one request; the wake opens
  the next turn with every tool available again.
- **Not a repeating alarm.** Nothing repeats on its own: the wake tells the model to
  call `timer` again if it wants another wait. A model that expects a second wake waits
  for one that never comes, and an overnight poll that silently stops is worse than one
  that was never set.
- **Not for a job that already notifies.** A background shell command sends its output
  to the chat when it finishes. The tool description and the harness brief therefore
  say not to set a timer for one that is still running. The description used to offer
  "a download or a build still running" as its example, which invited exactly that.
- **Not a run feature.** A chat turn and a worker's turn both set them, and both are
  woken the same way.

## Why a model can call it again and again (26 Dec)

Yuliya's local Architect was waiting for a background PowerShell job that was already
going to notify it. At 16:48:23 it called `timer` for 3 minutes; after the receipt it
called `read`, then `timer` again. By 16:49:01 it had made **six timer calls in one
turn** (3, 4, 4, 5, 6 and 6 minutes), interleaved with two `read` calls, `execute`,
`shell` and a browser read. Its own reasoning repeatedly said "end the turn"; it also
said the receipt was a timer and kept calling tools because the tool result had given
it another step.

None of those six calls was armed while that turn ran. At 16:49:03 a `synthetic` row
appeared, but it was the **background shell's result** (`metadata.source = "shell"`),
not a timer wake. The model used it to fix the job, finished its answer at 16:52:34,
and the engine wrote `idle` at 16:52:44. Only then did `observe` arm the newest call
(16:55:01); the other five were recorded as `replaced`. The wake at 16:55:01 was
delivered and the model answered that the work was already finished and stopped at
16:55:05.

So the timer did not fire repeatedly: the model was stacking calls that could not
fire. The scheduler was not at fault. The tool description now says it returns a
receipt rather than sleeping, that only stopping tool calls ends the turn, and that
a running background job should not get a timer. The brief carries the same three
facts, and the receipt repeats the first two. The plugin above makes the first one
structural instead of relying on the model to obey: once a timer call succeeds, its
next step has no tools to call.

## The call is the record

`src/mcp/timer-server.js` is stateless, like the lease. It validates the request and
answers with a receipt: the span, the local time the wake lands, and the end-of-turn
rule. Nothing is scheduled there — a server that dies with the engine cannot own a
clock that has to survive a restart.

The harness reads the call out of the transcript **once per finished turn**: `afterTurn`
in `src/index.js` has already fetched the messages for the census and the plan check,
and hands them to `src/timers.js`. An idle chat therefore costs nothing — no polling, no
per-second work.

**Any way the turn ended counts, not only a clean one.** A model that asked to be woken
and was then stopped, or whose provider failed, still meant it, and its card still
promises a wake. Arming only on success is how the 13 Dec loop lost its last timer: the
operator pressed Stop, the call was never read, and the model woke to nothing.

## One wait per chat, and the cards that lose

A session holds one wait: a turn that calls `timer` more than once means the later call.
The others will never fire — but a card counts down from its own `minutes`, so on 13 Dec
a turn with nine calls (each a minute longer than the last) left eight cards counting to
wakes that could not happen, all of them reading "wake in", and the operator saw a column
of timers that meant nothing.

When `observe` arms the newest call it records every other call of that turn as
**replaced**, so those cards say so and stop counting. That is the same word a call gets
when a later one displaces it (`arm`); the difference is only who noticed.

The receipt says it too — *one timer per chat: calling again in this turn replaces this
one* — because the old one ended with "or as soon as this turn ends if that is later",
which read as a wait that had not been accepted. The model that stacked nine calls was
trying to convince a timer it thought had never armed.

## A compaction is a boundary

The transcript a finished turn is read from is the one the compaction left behind: the
summary plus the last N tokens of the conversation, word for word. That tail can still
hold a timer call from before the compaction — and a compaction is a turn of the engine's
own, so it ends with an `idle` and `afterTurn` reads the transcript again. On 13 Dec that
armed a call from 41 minutes earlier that had never been armed, and the chat was woken
straight after the compaction, with the wake claiming Synapse had been off.

`observe` now reads **only the turn that just ended** — the messages after the
second-to-last `idle` — so a call kept in the tail belongs to a turn that is over, and no
later turn can arm it.

An **armed** timer still fires across a compaction. The wake is a promise about the work
(a build, a download), not about the context: the world did not change because the
conversation was condensed, and dropping the wake would lose a check the model asked for.
What a compaction must not do is bring back a call whose turn is gone.

## The wake

`engine.synthetic(sessionId, text, { description: 'timer' })` — the harness speaking,
which the page draws as a **Synapse · timer** post and no chat template can mistake for
the operator. The text says three things:

1. whose words these are — *"the operator has not said anything"*;
2. what was asked for — the model's own comment, verbatim;
3. that it does not repeat — *"call timer again with the next interval"*.

A wake that lands after its time says it is late, and says **why only when the harness
knows**: a boot re-arm knows the machine was off, and says so. Any other lateness has its
own cause — a turn that outlasted the wait, an engine that was busy — and the old sentence
told the model "Synapse was not running then" while it had been running for half an hour
(13 Dec). A wrong reason is worse than none: the model reads it as fact.

**A wake is a turn, so it takes the local server's one-turn lease first.** It waits in the
same queue an operator's message does — `waitForServer` in `src/timers.js`, wired to
`localLease` in `src/index.js` — and its card stays armed while it waits, so a restart
cannot lose a wake that has not been sent. Its own `idle` gives the server back, like every
other turn's. Before 14 Dec it sent its prompt with no lease at all: a chat woken on a
local model ran beside another project's turn, both crawled, and the queue could not see
the woken chat — a busy private project that no check could find, because that project was
the one living on timers. `engine-notes` had promised "runs and wakes wait in the queue"
since 20 Nov; only runs did.

**A wake is a new turn even for the session that still holds the lease.** `localLease.acquire`
returns a session's existing lease for a second ask from that session, but a timer wake
fired while the same chat's long tool call held it inherited the busy turn's lease instead
of waiting (`newTurn: true` in `src/index.js`). The wake then sent its synthetic prompt into
the live turn and replaced its turn watcher with a clock starting at the wake's time; six
minutes later the watcher interrupted a healthy download as "No response from the model
within 360 seconds" (15 Dec). The timer now waits for the running turn to release the lease,
then starts its own watcher with the right start time.

## Waiting inside a run

`waitForIdle` in `src/runs.js` holds the turn open past its own `idle` while a timer is
pending: silence is expected until the time set, and then it waits up to a minute for
the wake to land before calling the silence a stall (the wake is sent the moment it is
due; the grace is for a busy engine). Without that hold, a worker that said "check back
in ten minutes" is judged finished the moment its turn ends, and the plan records a
report it never wrote.

The one thing that fires is `src/timers.js`, never the run loop: one clock, one wake.

## The role owns the timer (31 Dec)

A timer belongs to the role that set it, not only to a session id or a project. In
Single there is one chat, so the old behaviour is unchanged. In Multi:

- **A worker's timer ends with its run.** The run holds the project open while it waits
  for the wake (`waitForIdle`), but if the run ends — completed, failed, stopped or its
  check failed — the timer has no role left to wake. `run.finished` now names the worker
  session, and `timers.expire` drops its timer at once and records `expired`. `observe`
  also refuses to arm a timer for a session that is already retired. Boot drops every
  armed timer marked for an internal worker session (and checks the engine for timers
  saved before that mark existed), because a worker run does not survive a restart.
  The 31 Dec incident: Coder 1 set a ten-minute timer at 20:40; its run ended 18 s later;
  the timer stayed armed and on the rail until 20:50, when `fire` finally noticed the
  session was retired. It never woke the worker — the retirement guard already stopped
  that — but it promised a wake that could not happen and held Auto-Shutdown for ten
  minutes.
- **A chat timer does not survive into a worker run.** When a worker run starts in a
  project, that project's pending timers are expired. A chat timer is also not armed
  while a worker run is active, so the Architect's wait cannot wake it in the middle of
  a worker's turn.
- **A wake due during another role's turn does not fire into it.** A chat timer is
  expired. A worker's timer waits in two-second checks until the other role's turn ends,
  then sends its wake: the worker's run is still alive and waiting, and only the send is
  held back. The check uses the runner's live worker runs and the engine's active-session
  list, not a second clock.

## What else has memory

The other MCP tools were checked for the same kind of persistence: `lease` lives only in
that run's `waitForIdle` and never schedules anything; `delegate` is a request the runner
handles on the turn that ended; questions, forms and permissions block their own session;
imagegen, screen, browser, search and skills hold no future wake. A background shell's
completion is an engine synthetic message, and the harness already cuts any turn a retired
worker session starts from one (`execution.started` in `src/index.js`). The timer was the
one tool that armed a future wake, and its role scope is now explicit.

## Restart

The armed set is `data/timers.json`, so an overnight wait survives a restart.

- A timer that came due while Synapse was off is delivered **late**, and the wake says
  how late: a check two hours after a download finished is still worth a turn.
- Older than six hours, it is dropped and the app log says so. A wake for a chat two
  days old is noise nobody asked for, and it costs a turn.
- If the engine is not up yet when the boot runs, nothing is dropped: the boot cannot
  tell "gone" from "not answering yet", so the wake fails loudly instead of guessing.

## What ends a timer

- It fires. One wake per timer, then it is spent — a later turn that finds the same
  call again sees the wake after it and does nothing.
- A second call in one turn replaces the first: one wait per session, as with a lease.
  The replaced call's card says **replaced**, so it stops counting down to a wake that
  moved to a newer call.
- The folder is wiped or the conversation is deleted: `dropTimers` / `dropTimer` in
  `src/api.js`, before the wake could start a turn in a chat the operator just removed.
  Removing the last exchange drops the timer that exchange set — the card goes with the
  messages, and a wake with nothing to cancel it is worse than no wake.
- The run it belonged to is over: a worker's session is retired when its run ends, and
  its timer is dropped at once by `expire` rather than left counting until due. Waking
  it would start a turn nobody is watching (the harness cuts those). The card says
  **expired**, not "woke", because nothing was sent.
- **The operator cancels it, and that is final.** The armed set is not the last word:
  `observe` reads the newest timer call out of the transcript after *every* finished
  turn, so a cancelled call would be armed again by the next turn, and would wake the
  chat at its old due time. It did exactly that on 30 Nov — cancelled at 21:12, woken
  at 21:49, with the card still saying "cancelled". Every call that ends is recorded in
  `recent` (`cancelled`, `woke`, `replaced`, `expired`) and `observe` refuses a call
  with any record at all. `recent` is written to `data/timers.json` with the armed set,
  so a restart between the cancel and the next turn cannot resurrect it either.
- **A call can be cancelled before it is armed.** The turn may still be running, or it
  may have ended while the harness was not listening; either way the wake is still
  coming, so the chip is there and the refusal is recorded rather than dropped — the
  same anti-resurrection rule as above, from the other side (13 Dec: the operator had
  no way to stop a counting timer, which is what "cancel it myself" was about).
- A LAN view may not cancel or note a timer it is not shown: `GET /api/timers` hides a
  private project's, so `cancelTimer` and `timerNote` refuse one with 403.

## The card

The countdown rides the tool call itself: `timerClock` in `web/chat-notes.js` renders a
`data-timer-at` timestamp from the call's own `minutes`, and the page's one-second
ticker (`web/clocks.js`) rewrites it as **wake in 00:09:58**, then **due**.
It is plain yellow status text in the live word's slot, not a bordered chip: it is
read-only, and only Cancel and Add Note should look clickable.

A card has three ends, and they are not the same thing: it is **counting** (armed, or
set in a turn that has not finished yet), it **woke** the session, or the operator
**cancelled** it. The server remembers what became of a timer that left the armed list
(`recent` in `GET /api/timers`, keyed by call id), so a cancelled card says
"cancelled" and stops counting instead of sitting at "due" for ever — the report on 29
Nov was a cancelled timer that kept its countdown and its chips.

A call that is neither armed nor recorded, whose time went by, says **missed**: the same
turn set a later call that won, or the turn ended without its call being read. Those
cards used to read "due" for ever, which looks like a wake about to arrive (13 Dec). An
armed call whose time has just come is still "due" — that one really is firing.

**The chat's redraw signature includes the timers.** It is what stops the transcript
being rebuilt on every poll, and it had not been told about `state.timers` or
`state.timerRecent`: cancelling a timer changed nothing else in the chat, so the
redraw was skipped and the chips stayed until the next 30-second poll. Anything the
chat draws from page state belongs in that signature.

## The operator's two chips

A timer's call carries **Cancel**, and **Add Note** once it is armed (`timerChips` in
`web/timers-ui.js`). They are drawn from the server's list (`GET /api/timers`), not from
the transcript: the call cannot say whether it was cancelled, and a timer that woke
leaves its call behind. Only a `timer` call wears them: a lease also passes `minutes`,
but it must not offer to cancel a wake it never set.

- **Cancel** (red) drops it. The wake does not happen, the app log records who did it,
  and the chip goes with the list. It is offered **while the wait is still going to
  happen** — armed, or counting in a turn that has not finished yet — so the operator can
  stop it at any point, not only after it arms. Add Note appears only on an armed timer:
  a note is stored on the timer, and there is nothing to store it on before that.
- **Add Note** opens one textbox — OK and Cancel, the ordinary dialog — and the note is
  sent **in the wake message, in the operator's words**, above the model's instruction
  to carry on. A wake with a note does not also say "the operator has not said
  anything". The chip turns yellow with a dot while a note is stored, so it is visible
  without opening it.
- Both name the call (`callId`), so a chip drawn for a timer that has since been
  replaced cannot cancel the newer one. The server answers "that timer is gone" and the
  page redraws from the truth.
- This is a stage rule, not a preference: the chips sit inside the card's clickable
  head, so the click handler treats them **before** the toggle. Without that, cancelling
  a timer also folds the card it is on.

## Auto-Shutdown cannot fire under a wake

A timer is work in the future: the wake starts a turn, and the sweep comes back when
that turn ends. A machine that powers off first does the work late, or not at all. So
`quiet()` in `src/auto-shutdown.js` counts **any armed timer** as work, whichever
project set it — the promise is to the machine, not to a folder.

- **Held while a timer is armed.** The sweep does not arm the countdown, and it drops
  one it had already armed (`cancelPowerOff`); the app log says which project's wake is
  holding it and at what time.
- **Released when the timer ends.** A wake, a cancel, a replacement, an expiry — all
  four empty the armed set, and the next sweep starts the idle clock from that moment.
  That is the operator's rule: cancel the last timer and the shutdown window opens.
- **A pause between roles is not work.** Between a worker's turn and the Architect's
  next one nothing is live, and the sweep sees an idle machine; only a turn, a question,
  a permission or a timer holds it.
- The sweep is ten seconds and the countdown is minutes, so the cancel is never late
  enough to matter.

## The rail's glyph

A project with an armed timer wears a small **yellow ⏱** in the rail
(`web/projects.js`), with the time and the model's comment on hover. The chat looks
idle while a timer waits — that is the point of a timer — so the rail is the only place
that can say something will wake by itself. It is drawn from the same
`GET /api/timers`; an SSE `kind:"timer"` event carries the new list on every change, and
a 30-second poll is the backstop for a page that missed one.

## Limits, said plainly

- The smallest wait is 3 seconds and the longest is a day (the tool's own bounds).
- The chips are on a **chat's** tool card. A worker's timer is shown in its trace but
  has no chip there; Stop ends the run, and the run ending drops the wake.
- A timer holds no local model server: between the wait and the wake the session owns
  nothing, so another project may use the server and the wake queues behind it.
- **A card that is not on screen is drawn again.** Compaction does *not* delete the
  transcript — measured on 30 Nov: a chat with a compaction at 19:02 still served the
  171 messages before it — so the card usually stays. But the call can be out of reach:
  an earlier page behind **Load Earlier**, a chat that was replaced, a transcript the
  engine trimmed. Since 1.92.7 the chat draws the armed timer itself when its call is not
  among the messages (`orphanTimerHtml` in `web/transcript.js`): the same comment, the
  same due time, the operator's note on the chip, and both chips working. Nothing is
  deleted and recreated on the server: the timer never moved, so there is nothing to
  restore — only a card to draw.
