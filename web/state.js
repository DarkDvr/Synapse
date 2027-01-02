// The page's one store.
//
// It was a 160-line object literal at the top of app.js, which is where everything
// that reads it also lived. It is its own module now so the screens that come out of
// app.js next (settings, transcript, composer, rail) can share the same object
// without importing the file that wires the event handlers.
//
// It stays one mutable object on purpose: no framework, no subscriptions, no copy.
// A screen reads what it needs and the render functions are called by name.

export const state = {
  status: null,
  // What we know about the engine's own version: current, latest, where the
  // newer one was seen. `updating` is the one operation in the whole UI that
  // stops the engine, so it is a state of the app, not of a button.
  update: null,
  updating: false,
  // Synapse's own release, and the unified update dialog: which target is busy,
  // and the console lines both updaters append to.
  synapseUpdate: null,
  updateBusy: null, // 'engine' | 'synapse' | null
  updateLog: [],
  config: null,
  models: [],
  workspace: '',
  projects: [],
  sessionId: null,
  messages: [],
  // Painted chat steers and the engine steer ids already accounted for, per session.
  // Kept apart from `messages` so a waiting line is drawn only above the thinking
  // pane, never merged into the middle of the turn. Switching chats leaves each
  // session's pair in this store; see `steerStore` in web/steer.js.
  steerStores: new Map(),
  // The renderer's own step while a picture is drawing, or null. The rail row and the
  // imagegen card read this one field, so they cannot disagree (9 Dec).
  comfyProgress: null,
  // What the renderer is doing, from the health poll: 'starting' | 'queued' | 'generating' |
  // 'idle' | null before the first answer. The imagegen card reads it (9 Dec).
  comfyPhase: null,
  // A start the operator asked for from the rail, while ComfyUI is still coming up. The
  // chip is disabled and the row says "starting" until it answers, and the flag gives up
  // after a minute so a start that died does not leave a dead disabled chip (10 Dec).
  comfyStarting: false,
  comfyStartingAt: 0,
  // The open project's running browser download, while one is fetching bytes: the tool
  // card draws its bar from here (9 Dec).
  downloadLive: null,
  // The cursor for the page before the oldest loaded message. `loadedEarlier`
  // says the transcript now holds more than the newest page, so a poll must merge
  // rather than replace it.
  earlierCursor: null,
  loadedEarlier: false,
  // The open chat's compaction lifecycle: the admitted job, when its first summary
  // delta actually began (the clock the card shows), and terminal results by message
  // id so a stale transcript read cannot put a finished card back to running. Owned
  // by web/compaction-lifecycle.js; reset with the chat and on reconnect.
  compaction: { startedId: '', activeSince: new Map(), terminal: new Map() },
  // Whether the server would allow removing the last exchange, and where its
  // boundary is. It arrives with the transcript; the server checks again when the
  // operator confirms.
  removeInfo: null,
  // The open session's project plan file: its parsed contents, any problems in
  // it, and when it last changed.
  planState: null,
  // Runs that finished on screen before their result reached the plan response.
  // Keyed by the plan node and by role, with the result's callId, so the clocks
  // keep counting without ever billing a run twice. Reset when the chat changes.
  work: null,
  // What the engine can load and what the role settings expect (GET /api/skills).
  skillsInfo: null,
  // The four automation switches for the open project — Keep Building,
  // Auto-Permissions, Auto-Answer, Auto-Shutdown. They live in the session's
  // metadata (src/automation.js); this is the copy the cog draws.
  automation: { keepBuilding: true, autoPermissions: false, autoAnswer: false, autoShutdown: false },
  permissions: [],
  // When this window last gained focus. A click that brings an unfocused window
  // forward lands on the page too, and an answer must be a click on a window the
  // operator was already using — see the permission handler (30 Oct).
  focusAt: 0,
  // When each permission card was first drawn, and which ones the operator has
  // already been told about a wake click. See wakeClick().
  permSeen: new Map(),
  permWakeOk: new Set(),
  busy: false,
  // A stop is in force — the operator pressed Stop, or the server said so. The page
  // draws the notice from this and never decides for itself that a stop is over (see
  // `stop.done`). The first press is graceful: the AI finishes the step, then ends; a
  // second press is the hard interrupt (see interrupt()).
  stopping: false,
  stoppingPhase: null,
  stoppingReason: null,
  // The done-chime's memory: was work live on the last look, and should this end be
  // silent because the operator stopped it. Shared with live-runs.js, which sees
  // `run.stopping` before the working state does.
  workWasLive: false,
  workEndQuiet: false,
  busySessions: new Set(),
  busySince: new Map(),
  // The project-lock answer, and the chat that asked for it. The poll answers for the
  // open chat; a switch leaves the previous chat's answer in hand for up to a poll, and
  // reading it as this chat's work played the finished-work chime for a project finished
  // hours earlier (14 Nov).
  busyInfo: null,
  busyInfoSession: null,
  toolsInFlight: new Set(),
  // What a tool is doing right now, in words, while it runs. A tool call emits nothing
  // until it finishes, so a 20-second page load in the chat looked like a dead turn — the
  // operator could not tell whether to wait (11 Nov). Set from the call's own input.
  liveTool: null,
  // Whether the engine reports any live session in the open session's project.
  // A hidden worker counts: that is the state where the Architect looks idle and
  // Stop used to be disabled while the run was still working.
  canStop: false,
  activeHere: 0,
  // Delegated work in flight, keyed by directory: one worker per project, so a
  // project has at most one entry. The cards and the live path are drawn from
  // this, and `GET /api/runs` is what a page opened mid-run starts from.
  runs: new Map(),
  // Tokens per second for each project's live run: the tokens a step wrote over
  // the time between its first and last streamed piece, which is what the model's
  // own log calls speed. Empty the moment there is nothing to measure.
  rates: new Map(),
  // The last measured rate for each role, per project, keyed `${dir}\0${role}`.
  // It outlives the run and the page: the operator asked for the figure to stay
  // until that role's model changes or a newer step measures it (16 Nov).
  roleRates: new Map(),
  // Files the operator attached to the message they are writing: { id, name, mime,
  // size, data }, where `data` is base64 without the data: prefix. Cleared on a
  // successful send, kept on a failed one.
  attachments: [],
  // Unsent words and files, per project id, so switching projects does not lose them
  // (web/drafts.js). Memory only: a reload forgets them on purpose.
  drafts: new Map(),
  // The open session's own last prompt, for the corner of the Architect's card: it
  // is not a delegated run, so nothing in `runs` describes it. Kept with the
  // session id that sent it, so switching sessions cannot show the old one's size.
  archCtx: null,
  // What each worker has said and done, keyed `${dir}|${task}|${startedAt}`. A
  // worker runs in its own session, so nothing of its own ever reached this
  // transcript: the chat sat idle for nine minutes and then a report appeared.
  // The trace is shown light grey while it runs and folds to one line at the end.
  traces: new Map(),
  // The open session's own live step, in the same shape as a run's trace. The
  // Architect streams its thinking like a worker does, but it has no run record —
  // so without this its panel sat empty and the whole wall arrived when the step's
  // message was rebuilt (seen 2 Nov). `key` is `sess:<sessionId>` and is what the
  // panel is found by, exactly as a run's is.
  sessionTrace: { key: '', stream: null },
  // Signature of what the role cards are showing, so a poll that learned nothing
  // does not re-measure the wrapper and jiggle the chat.
  roleSig: '',
  forms: [],
  // This chat's place in the local server's queue, from GET /api/pending: the
  // waiting post is drawn from it, and it survives a switch or a reload (20 Nov).
  lease: null,
  // The message just sent while that queue waits. The server's queued copy is the
  // durable source; this local copy bridges the moment before the next poll and a
  // running server that predates the queued message being carried in /api/pending.
  queuedSend: null,
  // This chat's place in the machine-wide resource queue: what it is waiting for and
  // who currently holds those resources. Also server-owned, so it survives reloads.
  resourceWait: null,
  // Form ids already announced since this page loaded, so a waiting question is
  // announced once rather than on every poll.
  announcedForms: new Set(),
  // Permission request ids already checked for taskbar attention while their card
  // is only in a transcript the operator has not opened.
  announcedPermissions: new Set(),
  // Permission decisions by tool-call id, for the chip on a tool card. Filled
  // from the stream while a session is open and fetched once when it is opened.
  permissionDecisions: new Map(),
  decisionsFor: null,
  // Bumped when a decision arrives, so the transcript's render signature notices
  // a chip that changed without any message changing.
  decisionSeq: 0,
  // 'single' (one Architect, all tools, no delegation) or 'multi' (delegation
  // allowed, role cards revealed). New sessions start single; the toggle
  // switches the open session live.
  mode: 'single',
  // The open project's Single-mode persona, and the project it was read for. It
  // is never part of the global config; `personaFor` is how a switch cannot show
  // the previous project's name for a frame.
  persona: null,
  personaFor: null,
  // The one yellow Synapse note a persona with real instructions can leave in
  // the chat when Single becomes Multi, with the Compact action. It clears on a
  // send, another chat, a switch back to Single, or as soon as a compaction
  // starts; a conversation compacted since its last message has nothing to warn.
  modeNote: null,
  // A compact in flight: the chip says "Compacting…" and refuses a second click.
  // The chat is about to be replaced, so nothing else may be sent meanwhile.
  compacting: false,
  // A deliberate project switch is covering the transcript while its chat loads.
  // Transcript draws and sending wait for the winning request; see chat-switch.js.
  switching: false,
  // Until when a first click on the chip is still a confirmation (three seconds).
  compactUntil: 0,
  streaming: false,
  streamLive: false,
  // Can this page reach Synapse? 'connecting' until the first hello, 'live' while
  // the stream is open, 'offline' once it has been gone for longer than a reconnect
  // (web/connection.js). Every control that would make a request consults it.
  link: 'connecting',
  // The one-line answer to "what is it doing right now": the resumable state built
  // by web/waiting.js. It lives here, not on a message, because the line must
  // survive a transcript redraw and must clear when the chat changes.
  wait: null,
  // Latest resource SSE snapshot (monotonic revision) and the last granting
  // view, so an older pending HTTP answer cannot restore a stale queue count.
  resourceSnapshot: null,
  resourceRevision: -1,
  // When the last engine event arrived, so the sidebar can say "10s" instead of
  // just naming it, and which session it came from: a clock that ages beside an
  // event from a session the operator has deleted is describing something that
  // no longer exists. And the stopwatches for the open session (see tickClocks).
  lastEventAt: 0,
  lastEventSessionId: null,
  // Things a model did to Synapse itself. They used to be a modal dialog, which
  // was one click to dismiss and impossible to act on; the log has the detail, so
  // the chat gets a line and the operator gets on with their work.
  alarms: [],
  // Worker leases: a worker's own estimate of a long command, with a live clock in
  // the chat. Keyed `${dir}|${task}`.
  leases: new Map(),
  // The timers that are armed right now, as the server knows them (GET /api/timers):
  // the rail's glyph and the Cancel / Add Note chips on the call are drawn from this,
  // because the call in the transcript cannot say whether it was cancelled. `timerRecent`
  // is what became of the ones that left the list — a call id and `woke`/`cancelled` —
  // so a card can say which, instead of counting down for ever.
  timers: [],
  timerRecent: [],
  clocks: null,
  collapsed: new Set(),
  // True once the first project list has arrived; see loadProjects.
  collapsedInit: false,
  // Keys of reasoning blocks and tool cards the operator has opened. The
  // transcript is rebuilt on every poll, so expansion state has to live outside
  // the DOM or it dies with the next render.
  open: new Set(),
  // How many nodes (reasoning blocks and tool calls) each post shows before the rest
  // go behind its "Load Earlier" chip: a post starts at 20, and each press of the chip
  // adds 20. Keyed by post, so one long turn can be opened without opening the others.
  nodeShown: new Map(),
  // The nodes of each post that are still happening (a live timer, lease or download), and
  // the ones that have just stopped and are fading out. Keyed by post, then by node.
  nodePinned: new Map(),
  nodeLeaving: new Map(),
  // A shutdown countdown the server is running: `{ at, automated }`, or null. It is a
  // node in the chat — not a message — because the server owns the clock and the page
  // only draws it (1 Dec). Not `state.power`: that is the status line's own read of
  // `/api/status`, and sharing the name made every status poll draw a shutdown node.
  shutdownNode: null,
  renderSig: '',
  // A render was held back because the operator is holding a selection in the chat
  // (see selectionInChat in web/transcript.js). Cleared when the selection is
  // released, and the conversation catches up then.
  renderPaused: false,
  // How many draws were held back while the chat was paused — what the pause bar counts.
  heldDraws: 0,
  // Until when a fold or the thinking pane owns the markup (a timestamp, 0 when nothing
  // is moving). A redraw in that window would replace the element mid-animation, so it
  // waits and draws once when the animation is done (web/transcript.js).
  renderHoldUntil: 0,
  // True after the second Stop — "stop now". The turn's end then leaves the
  // conversation exactly as it is instead of closing the folds (app.js). It does not
  // freeze the chat: a Stop ends the work, it does not stop the conversation (21 Nov).
  hardStop: false,
  // A provider failure shown on a role's card, keyed `${dirKey}|${role}`: red
  // *text*, never a border, and cleared when that role works again.
  roleErrors: new Map(),
  // Signature of what the question panel is showing, so a poll does not rebuild
  // it and discard answers the operator has already given.
  askSig: '',
  // Server clock minus this page's, in ms (see api()): every countdown compares
  // a server timestamp with "now", and a remote PC runs on its own clock.
  clockSkew: 0,
  // Which question of the form is on screen. A five-question form is five pages,
  // because the ones below the fold were being missed entirely.
  askPage: 0,
  // What the countdown beside the question's title is counting to: { here,
  // autoAnswer, wait, dueAt }. `dueAt` is the server's clock, in epoch ms.
  askNote: null,
  view: 'none', // none | session
  // Settings is a draft, not the file: `setDraft` is a copy of the config that
  // the panes edit, `settingsTab` is the open pane, and the provider editor's
  // own state (which row is selected, whether the key is revealed, what the last
  // Refresh List said) lives here because the pane is re-rendered, not patched.
  settingsTab: 'general',
  setDraft: null,
  settingsSnapshot: null,
  setProvSelected: null,
  setKeyRevealed: false,
  setProvFetch: null,
  // The PROHIBITED list as the server sees it (built-ins and added paths). The
  // settings draft edits the *state* of an entry, never this list.
  protection: null,
};
