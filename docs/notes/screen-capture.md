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

## What is not built yet

- **Whole-screen capture.** It is the operator's screen by definition; it needs its own
  card, and it is the one that can show what they are working on. Not built.
- **Rung 3 as a card** — "this app will not render off-screen; may I look at your screen?" —
  and the hand-off that goes with it.
- **Reading a window's controls.** UI Automation can list an app's controls, values and
  buttons with no picture at all, which is what a text-only model needs. The next step, and
  the honest one for models without vision.
- **Driving** the UI — mouse, keys, focus — which is the desk lease's job and the operator's
  decision.
