# Reading the operator's desktop — the capture ladder

`synapse-screen_windows` and `synapse-screen_capture_window` answer one question: *what is
on that app's screen?* — without ever putting anything on the operator's.

## The rule that shaped it

A window is visible the moment its program creates it. On 30 Nov a probe launched Notepad,
moved it to `-32000,-32000`, photographed it and put it back — and the operator saw it
**twice**: once when it appeared at its usual place before the move, and once when it was
restored. Moving a window "out of the way" is not a mechanism; it is a race you lose.

So there are exactly two ways here, and both are invisible **by construction**:

| rung | what it is | touches | verified by |
|---|---|---|---|
| **1 — in place** | `PrintWindow` renders the open window into a bitmap where it stands | nothing moves, no raise, no focus | the picture is not one flat, near-black rectangle |
| **2 — hidden desktop** | the program is started with `CreateProcess` + `lpDesktop` on a Windows desktop with no monitor attached, photographed there, and closed | nothing of the operator's: the window is not on their desktop at all | the same check, plus the program's own exit |
| **3 — ask** | the app refuses to draw itself: Chromium, WinUI, an exclusive-fullscreen game | whatever the operator agrees to | a card — not built yet |

`PrintWindow` is tried with `PW_RENDERFULLCONTENT` (2) first, then the plain `WM_PRINT`
(0), because some apps answer only the second. A **black rectangle is a refusal**, and the
answer says so rather than shipping a blank PNG: measured on a hidden window, `PrintWindow`
returns a single-colour bitmap (hidden windows do not render at all), and that is the same
thing a refusing app sends back.

## What the model gets

```
Captured 1190×300 of Untitled - Notepad (notepad) — started on a hidden desktop,
photographed, and closed — it never appeared on the operator's screen.
Picture: .project/shots/window-2026-11-30T14-12-03.png  (markdown: ![…](…))
Evidence: 38 colours, 4% near-black.
```

The rung is in the answer on purpose: a rung-1 capture is a live window; a rung-2 one is a
fresh start of that program. The path is project-relative, so the chat can show it.

## The permission, split

The card that used to be raised for *any* GUI program launch was called "Share Screen", and
that made it meaningless: building an app raised the same card as taking the operator's
mouse (30 Nov). There are two questions, and they now read as two:

- **`desk`** — a command that injects input or raises a window (`SendInput`, `SetCursorPos`,
  `SetForegroundWindow`, the app-check window tool, a script that does one of those). *"This
  would take your screen: the mouse, the keyboard and the focus of whatever you are
  doing."* This is the one that hands over the desk lease (`src/desk.js`). `app-check
  --method print` is the exception: it photographs the window where it stands and never
  leaves it, so it takes nothing and asks nothing.
- **`window`** — running the project's own GUI program. *"This runs a program that opens a
  window on your desktop. It does not take your mouse or keyboard."* No lease; the card is
  about a window appearing.

The new capture tools ask for **neither**: they take nothing.

## Input, on a timed lease

Clicking and typing are the screen tools' second half (7 Dec). They are not a permission
the operator gives once for a run: they are a **loan**, because a hand on the mouse is what
makes a click land on the wrong thing.

- **`take_control {seconds, reason, hwnd}`** asks, through the same permission card a
  screen-taking command raises: *"A model wants to use your screen. Your mouse and keyboard
  for about 20 seconds: clicking Install, then Close. Window: Glia."* Allow Screen is
  the answer. A new lease after that one ends asks again. While a lease is active for the
  same project and app, `take_control` with another window of that app moves the lease
  without another card and without adding time; the answer says how long is actually left.
  A different app needs the current lease to end or be released first.
- **The window is named by its title, never its handle** (27 Dec). A tool can ask with an
  `hwnd` from `windows` and no title; `windowFor` looks the handle up in the window list so
  the card and the lease reply say *Ambient Templates for Lighting Mods*, not
  *window 329316*. If the window has no title, the program names it; the card never asks
  the operator to recognise a number.
- **The pending poll must carry `screenAsk` through** (27 Dec). The flag labels the card,
  and `web/pending.js` now starts from every field the server sent: a field-by-field copy
  once dropped `screenAsk`, and then `run-view.js` hid the card. Four requests in one turn
  expired after 60 seconds with the model reporting "no answer — the request expired".
  The full copy also keeps `imagegenAsk` and `imagegenLaunch` for the image card's
  wording: its heading had said the Architect was asking, and it omitted the warning that
  ComfyUI would be started. The card heading also had its own role-only actor fallback, so
  a custom ask now uses the same "A model" attribution as the card's sentence.
- **The request card gets the shared "needs you" knock** (27 Dec). `screen-in` and
  `screen-out` are the lease pair: they play when the screen is actually taken and
  given back. The card that asks for it is a permission card, so it gets the same
  hollow knock every other blocked chat gets. Since 30 Dec the screen ask carries its
  project's directory, so that project is the one marked blocked and the knock follows
  the project that asked, not whichever chat is open.
- **Auto-Permissions arms the request too** (28 Dec). When the project's switch is on,
  `take_control`'s timed ask follows the same `automation.permissionsSec` wait as an
  engine permission card: the card shows the countdown and is allowed after it. A wait
  longer than the usual 60-second operator timeout is allowed to finish, a zero wait
  answers before a card is polled, and toggling the switch arms or disarms an open
  request. The project chat's saved switch is read after a restart, so the setting
  survives alongside the regular permission cards.
- **The lease is the seconds it asked for**, clamped to 5–120, and it ends by itself:
  `src/desk.js` holds the deadline, the badge counts it down (`0:14 left`), and
  `screen-in`/`screen-out` mark both ends. Take Back ends it early, from the same badge.
- **The reply keeps the clock visible.** `take_control` reports the seconds actually left
  (not the number requested when a lease is reused), and every successful input action
  ends with *"The lease has about N s left."* — the badge is for the operator, these
  sentences are for the model (30 Dec).
- **The tools that need it**: `click`, `move` (hover), `drag`, `scroll`, `type`, `key` —
  each refuses without the lease, and each answers with the reason (`the lease ended`,
  `the screen is not yours`) so a missed click is never mistaken for a broken tool.
- **Coordinates are the window's, not the screen's**: (12, 40) is twelve pixels into the
  window the operator granted, and the window is brought forward once when the lease
  starts. A number taken from a screenshot of another size cannot land in the operator's
  chat or tray.
- **A hand on the mouse ends it.** Every action passes where the harness last left the
  cursor; if it is more than 12 px from there, a person moved it — the action is refused,
  the lease is released, and the model is told *"the operator moved the mouse"* rather
  than clicking at coordinates that no longer mean what it was looking at. Twelve pixels
  is the dust-on-the-sensor line: a jitter is one or two, a hand is tens. **Keyboard
  input by the operator is not detected** — typing does not move the cursor — so the
  lease is the warning for that, and Take Back is the way out.
- **A script that clicks is nudged away from.** When a shell command takes the screen and
  no lease is held, the gate posts one short `[harness]` steer per session: the tools ask,
  a script takes the screen with no lease and no end. The card still appears — the nudge
  is information, not a refusal, because UIA element work is still the only way to some
  buttons.

### A screen card belongs to the project that asked (30 Dec)

`desk.asks()` built the screen card with `directory: ''`, and both the chat filter and
the attention watcher had a fallback: an ask with no project was drawn in whichever chat
was open. That fallback once existed to stop an unplaced ask being lost, but it put a
project's screen request into every other project's chat. The tool always knew the
project (`take_control` sends its working folder as `dir`); the card simply did not carry
it through. It does now. Browser handoff and imagegen cards already carried their
project's directory, so all three harness-owned asks now go only to their own project;
an ask with no directory is not drawn anywhere. The rail marks the asking project
waiting, and the card appears when the operator switches to it.

### A dialog that is replaced, not a new permission (29 Dec)

MO2's Quick Install opens a fresh dialog with a new window handle for every archive. A
lease names one window, so the model's keys hit the dead first handle (`that window is
gone`), and it called `take_control` again with each new handle. Each call asked the
operator again through `desk.ask` even though the project still held the lease; on this
machine Auto-Permissions allowed those repeat asks after five seconds. The clock did not
restart, but the reply still said "about 120 s" — the requested time, not the time left —
so the model planned a 100-second script on a lease that expired partway through. A late
answer to the screen card also fell through to the engine permission endpoint and logged
a 400, because `scr_…` is not an engine `per…` id.

The rules now: an active lease is reused for another window of the same project and app,
with no new card and no added time; the reply gives the seconds actually left. Input
tools follow a unique visible window with the same process and title when the old handle
disappears; otherwise the answer tells the model to call `take_control` with the new
handle, which reuses the lease. A different app is refused until the active lease ends or
is released. A late `scr_…` answer is treated as already resolved and is never sent to the
engine.

## What is not built yet

- **Clicking by UI Automation element name.** Pixel clicks are blind: if the app redraws,
  or the model reads a stale screenshot, a click can land on the wrong control *inside*
  the window it was given. Element-name clicking is the cure, and the next step.
- **Whole-screen capture.** It is the operator's screen by definition; it needs its own
  card, and it is the one that can show what they are working on. Not built.
- **Rung 3 as a card** — "this app will not render off-screen; may I look at your screen?" —
  and the hand-off that goes with it.
- **Reading a window's controls.** UI Automation can list an app's controls, values and
  buttons with no picture at all, which is what a text-only model needs. The next step, and
  the honest one for models without vision.
- **Driving** the UI — mouse, keys, focus — which is the desk lease's job and the operator's
  decision.

## What the two test rounds found (30 Nov)

Run through a real chat: 51 windows on this machine, a systray app (Glia), a WPF app
(Synapse), an Electron page (the harness GUI), a minimized app (Mod Organizer 2), and nine
deliberately broken calls. The tools never showed anything on the operator's screen — that
half held. What follows is what did not.

### Models were told the wrong thing

1. **Minimized windows are dropped from `windows`.** The size filter (`w≥120, h≥60`) cuts
   a minimized window to a 160×28 title bar, so MO2 — open, minimized, with its real title
   — was invisible: the model was told *"No windows with a title are open."*
2. **A minimized window that is captured is a false success.** `capture_window` on MO2
   returned a 160×28 PNG of its title bar with `ok`, 46 colours, and no warning.
3. **`match` picks by area, not by fit.** `match: "Synapse"` captured *"Synapse chat —
   DeepSeek Harness"* (a different application) instead of the window titled exactly
   `Synapse`. The model had to recover with an `hwnd`.
4. **An empty filtered list lies.** With a `match` that found nothing the answer said
   *"No windows with a title are open."* — there were 50.
5. **A handle that never existed is called a closed window.** `hwnd: 1` and `999999999`
   answered *"That window is gone: it closed between the list and the capture."*
   (`IsWindow(1)` is false; the two cases are distinguishable.)
6. **"exit 0" reached the operator.** A blank capture answered *"Could not photograph that
   window: exit 0."* — the helper reports `reason` for a blank bitmap, and the server read
   only `error`.
7. **Console programs cannot be launched.** `launch` on `cmd.exe /k` and `pwsh.exe` failed:
   the child inherits the helper's console, so its banner and prompt land in our stdout and
   corrupt the JSON, and no separate window is created. `cmd /k` printed
   `C:\Windows\System32>` into the answer.
8. **A bare program name is not diagnosed.** `launch: "notepad.exe"` answered *"the program
   would not start"*; the fix is "give the full path to the .exe".
9. **Non-Latin titles arrived as `?????? ??????`** — the pipe had no console, so Windows
   PowerShell wrote OEM. *Fixed during this round:* the helper sets UTF-8 on its own pipe,
   verified through the server (a window called "Яндекс Музыка" now reads correctly).
10. **`windows` is 51 rows of mostly junk** — `CiceroUIWndFrame`, `Window`, `Hidden
    Window`, `Program Manager`, five helper windows per app — with no visible-first sort,
    no de-duplication and no cap. The three windows a person would name were buried.

### The chat made it worse

11. **The card shows the raw MCP name**: `synapse-screen_capture_window`, where the browser
    gets "SynaBrowse · Open". A reader has to translate.
12. **An `hwnd` call has no target.** `toolTarget` reads only string arguments, so the card
    is `… | (blank) | Failed` — the one thing that would identify the window is missing.
13. **A failed capture shows only "Failed"**; the reason sits in the collapsed detail. The
    model's own answer usually explains it, but the card does not.

### A question, not a bug

14. **Nothing narrows which windows may be photographed.** Any session, including a worker
    running overnight, can capture any window on the desktop — a mail client, a bank page.
    That is a *look*, not a touch, and it never shows anything on the operator's screen; but
    whether a non-project window should need a card is the operator's call.
    


### Fixed in 1.92.3

Every one of the thirteen, and what the rule is now:

- **The list is the windows a person means.** Junk classes (`CiceroUIWndFrame`, `Hidden
  Window`, `Program Manager`, the `HwndWrapper` helpers) are dropped by class, one row per
  program and title, open first then minimized then hidden, capped at 30 with "add a match
  to narrow it". A minimized window is kept — its 160×28 rect is not a reason to hide it.
- **A minimized window is refused, not faked.** It would render as a 160×28 strip of
  buttons, so the answer says so and offers the two real routes: restore it (the operator's
  call) or `launch` the program on a hidden desktop.
- **`match` fits before it measures**: exact title, then a title that starts with the
  words, then contains, then the program name. `Synapse` now finds `Synapse`.
- **Each failure has its own sentence**: no such handle, the window closed, minimized,
  blank, no program at that path, and the site's refusal. "exit 0" cannot reach a reader:
  the helper's key for every refusal is `error`.
- **A console program launches.** `CREATE_NEW_CONSOLE` gives it a window on the hidden
  desktop instead of attaching it to the helper's console, which had put its prompt into
  our JSON. `cmd /k` is photographed today.
- **A bare program name is diagnosed** before anything starts: "give the full path to the
  .exe".
- **The card reads "Screen · Capture"**, carries `hwnd 67192` as its target, and a failed
  pill shows the first line of the reason on hover.

The one decision, not a defect: **photographing a window that is not the project's needs no
card** — it is a look, never a touch, and every capture is named in the chat (the card's
target is the window's title). If that should ask instead, it is one check in
`captureOne`.
