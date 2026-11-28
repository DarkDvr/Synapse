# Timers — a model's own alarm

`synapse-timer_timer` is how a model asks to be woken later: *"check the download in
ten minutes"*, *"look at the queue every ten minutes overnight"*. A model cannot sleep
inside a tool call — the call either returns or the turn waits forever — so the wake is
a message the harness sends into the session afterwards, and that message starts a new
turn.

## What a timer is not

- **Not a pause.** The turn ends now. The receipt says so, because a model that reads
  "wait ten minutes" as "sit here" has nothing left to say and stalls.
- **Not a repeating alarm.** Nothing repeats on its own: the wake tells the model to
  call `timer` again if it wants another wait. A model that expects a second wake waits
  for one that never comes, and an overnight poll that silently stops is worse than one
  that was never set.
- **Not a run feature.** A chat turn and a worker's turn both set them, and both are
  woken the same way.

## The call is the record

`src/mcp/timer-server.js` is stateless, like the lease. It validates the request and
answers with a receipt: the span, the local time the wake lands, and the end-of-turn
rule. Nothing is scheduled there — a server that dies with the engine cannot own a
clock that has to survive a restart.

The harness reads the call out of the transcript **once per finished turn**: `afterTurn`
in `src/index.js` has already fetched the messages for the census and the plan check,
and hands them to `src/timers.js`. An idle chat therefore costs nothing — no polling, no
per-second work.

## The wake

`engine.synthetic(sessionId, text, { description: 'timer' })` — the harness speaking,
which the page draws as a **Synapse · timer** post and no chat template can mistake for
the operator. The text says three things:

1. whose words these are — *"the operator has not said anything"*;
2. what was asked for — the model's own comment, verbatim;
3. that it does not repeat — *"call timer again with the next interval"*.

## Waiting inside a run

`waitForIdle` in `src/runs.js` holds the turn open past its own `idle` while a timer is
pending: silence is expected until the time set, and then it waits up to a minute for
the wake to land before calling the silence a stall (the wake is sent the moment it is
due; the grace is for a busy engine). Without that hold, a worker that said "check back
in ten minutes" is judged finished the moment its turn ends, and the plan records a
report it never wrote.

The one thing that fires is `src/timers.js`, never the run loop: one clock, one wake.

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
- The folder is wiped or the conversation is deleted: `dropTimers` / `dropTimer` in
  `src/api.js`, before the wake could start a turn in a chat the operator just removed.
- The run it belonged to is over: a worker's session is retired when its run ends, and
  waking it would start a turn nobody is watching (the harness cuts those).

## The card

The countdown rides the tool call itself: `timerClock` in `web/chat-notes.js` renders a
`data-timer-at` timestamp from the call's own `minutes`, and the page's one-second
ticker (`web/clocks.js`) rewrites it as **wake in 00:09:58**, then **due**. It is read
from the call rather than from server state, so a reload, a second view and a chat
whose turn was stopped all show the same thing — which is what the operator asked:
"same format, just this one has a timer".

## Limits, said plainly

- The smallest wait is 3 seconds and the longest is a day (the tool's own bounds).
- There is no cancel: a model can ignore a wake, and the operator can Stop the turn it
  starts, but neither clears the armed timer. A stale wake is one turn, not a loop.
- A timer holds no local model server: between the wait and the wake the session owns
  nothing, so another project may use the server and the wake queues behind it.
