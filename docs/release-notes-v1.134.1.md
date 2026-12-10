# Synapse 1.134.1

The harness learned to make pictures, and the chat learned to size itself.

## Image generation

- **A prompt becomes a picture in the project.** A new `imagegen` tool renders through
  ComfyUI, and the picture lands in the project's own `.project\art` — art, not a
  record, so it never enters the repository. The renderer starts itself, runs hidden,
  and its console is a row in the chat.
- **Every render is a permission.** The card says what will be drawn and at what size;
  one render runs at a time and a second one says *Queued*.
- **The rail carries the renderer.** `START` brings ComfyUI up from here without
  loading a model or sending one a request, so the same server serves your browser;
  `STOP` puts it down. While it starts, the chip says so and gives up after a minute
  rather than pretending.
- **The workflow is the authority on size.** A resolution is picked, not invented, and
  the workflow's own ceiling wins. The free-VRAM minimum is a setting, and the briefs
  say when a picture is worth remaking and when to stop.

## The chat

- **One text size.** `Settings → Chat` sets the chat's type once, and everything that
  speaks in it follows: the composer, tool rows, the question card, the permission card
  — which is also the screen-lease and imagegen card — down to their buttons.
- **Tables are as wide as their content.** A table shrinks to its widest cell and stops
  at the edge instead of filling the column.
- **Tool rows say what happened in one yellow word**, with a bar where the work can be
  measured and nothing where it is done; a live row is the size of its own line.
- **The post has a shape again**: a break where the turn really ends, the work block
  closed by a rule, the answer under a thin grey line.
- **The composer** is one height, its hint four points smaller than the typing size,
  and the typing box speaks the chat's size.

## Steering

A message sent while a turn runs joins that turn at its next step, inside the post and
above the answer, so a model can be corrected mid-work instead of waited out. It shows
as pending, then delivered with the time it was sent, and a waiting one can be taken
back.

## Compaction, and a loop that would not end

- **Background summaries are the operator's choice, off by default.** They were
  producing compactions nobody asked for.
- **The compaction row is settled by the transcript**, not by the engine's event pair,
  so it stops claiming a size it does not have: *compacting…*, then *compacted*, then
  the next step's real number. It happens while the answer is read, and at the moment
  the workflow stops.
- **A step that copies one sentence and never calls a tool is stopped.** It is
  interrupted, nudged once, and the chat says which sentence repeated. It has its own
  switch, on by default; the older pace line stays off.

## Waiting, speed and context

- The waiting line counts the prompt being read, a second at a time, and reads the
  server's own percentage — Glia's where it has one, llama.cpp's console fraction where
  it does not.
- Speed comes from a ladder: the stream first, a cloud step's own report second. A
  reading is never erased by the next one.
- The context figure comes from the step's own message, never from the session total.

## Thinking, and one sound

- A model's thinking control is what its provider says it has: no levels is a dot, one
  level is a switch, more are chevrons. A saved level the model does not have is
  replaced by one it does.
- One finish makes one sound, in the app window, and two finishes within two and a half
  seconds are one finish.

## Providers, models, and the rest

- Choosing a model never sends it a prompt, and a loaded row's running context is the
  model's own window.
- Glia's state words are read from its manual, and the rail's update chip is Synapse's,
  not the engine's.
- **The screen lease.** Clicking and typing on the operator's desktop is a timed lease
  they grant, five minutes at a time, with one line for the brief.
- **A refusal is not an interruption and not a finish.** It names the path and the
  project folder, and the work carries on.
- **DISCONNECTED is a state in the STATUS block**: the box stays open, with the one
  control that brings the server back, and a restarting server says *Restarting
  Synapse* rather than *Disconnected*.

## Updating

Existing install: download `Synapse-1.134.1-win-x64.zip` (about 6 MB) and extract it
over your Synapse folder, or use Settings → Update when it offers this release. It
replaces program files only; your config, chats and projects are untouched.

New install: download `Synapse-full-win-x64.zip` (about 277 MB), extract it anywhere
writable — not under Program Files — and run `Synapse.exe`.

Check the download against `SHA256SUMS`.
