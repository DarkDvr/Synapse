// The rail: the projects, their chats, and the dot that says which one is working.
//
// A project IS a directory, and a project has one chat — there is no "new session"
// in the product, so this module is the whole of the navigation: which projects
// exist, which chat is open, which one is working, stalled, or waiting on an answer,
// and what a row says when the answer is "nothing yet".
//
// Four things come from app.js and are wired at boot: create a chat, open one,
// the status chip and the empty view.
import { state } from './state.js';
import { esc, hhmm } from './format.js';
import { $ } from './dom.js';
import { api } from './api.js';
import { toast } from './toast.js';
import { projectOf, runIn, dirKey, waitingIn } from './run-view.js';
import { pruneRoleRates, forgetRoleRates } from './role-rate-store.js';
import { timersIn } from './timers-ui.js';
import { queuedProjectFor } from './resource-wait.js';

const missing = (name) => () => {
  throw new Error(`projects.js: ${name} was not wired at boot`);
};
const wired = {
  createChat: missing('createChat'),
  openSession: missing('openSession'),
  setEventChip: missing('setEventChip'),
  showNothing: missing('showNothing'),
};

/** Hand this module the four things that live in app.js. Called once, at boot. */
export function projectsWiring(fns) {
  Object.assign(wired, fns);
}

// ── projects + sessions ─────────────────────────────────────────
export async function loadProjects({ keepOpen = false } = {}) {
  let answer;
  try {
    answer = await api('GET', '/api/projects');
  } catch (err) {
    // A failed read is not an empty rail: keep what the page already knew. Clearing
    // it here would make every project look chat-less, and the next click would
    // "helpfully" create a new empty session beside the real one (17 Dec).
    wired.setEventChip('projects unavailable');
    renderTree();
    return;
  }
  const sessionsKnown = answer?.sessionsKnown !== false;
  const prior = new Map((state.projects || []).map((p) => [p.id, p]));
  state.projects = (Array.isArray(answer?.projects) ? answer.projects : []).map((p) => {
    const old = prior.get(p.id);
    return {
      ...p,
      // An unknown session list is not evidence that there is no chat. Keep the
      // last known chats while the engine is starting or one list call failed.
      sessions: sessionsKnown ? (Array.isArray(p.sessions) ? p.sessions : []) : old?.sessions || [],
      sessionsKnown,
    };
  });
  // The rail has no expand/collapse any more: a project is one row that opens
  // its conversation. The old per-load collapse state is not needed.
  renderTree();
  pruneFolderState();
  if (!sessionsKnown) {
    wired.setEventChip('chats unavailable');
    return;
  }
  // The open session can be deleted from another tab, or by Synapse's own
  // scaffolding sweep. Left alone, the UI keeps a dead session open and every
  // control on it answers 404 — which is how a mode switch once reported
  // "Session not found". The list is only trusted while the engine is up: with
  // the engine down it is empty for a reason that has nothing to do with this
  // session, and closing the view would be wrong.
  //
  // `keepOpen` is for a load that is part of a replacement: a compact deletes
  // the old chat on purpose and opens a new one, so the moment the old id leaves
  // the list is not a moment to close the view. `state.compacting` is the same
  // rule one step earlier — the engine announces the old chat's deletion while the
  // compact is still running, and that announcement must not blank the page.
  if (
    !keepOpen &&
    !state.compacting &&
    state.sessionId &&
    state.status?.engine?.ready === true &&
    !findSession(state.sessionId)
  ) {
    wired.showNothing();
  }
}

export const findSession = (id) => {
  for (const p of state.projects) {
    const s = p.sessions.find((x) => x.id === id);
    if (s) return s;
  }
  return null;
};

/**
 * The same lookup, but only the operator's own conversation.
 *
 * A worker's session and the engine's subagent sessions are in the projects' session
 * lists (the server filters them, and a page loaded before that filter still holds
 * them), so "is this session still there" is not the same question as "may the page
 * open it as a chat". On 13 Nov the restored session was a subagent's and the page
 * showed its brief as the operator's own message.
 */
export const chatSession = (id) => {
  const s = findSession(id);
  return s && !s.internal && !s.raw?.parentID ? s : null;
};


export const isBusy = (sessionId) => state.busySessions.has(sessionId);
/**
 * Is anything being done on this session's behalf?
 *
 * The engine only knows about its own turns, and the Architect's turn ends the
 * moment it delegates: for the whole worker run that follows, the engine says
 * the session is idle. The rail then showed a yellow breathing dot while the
 * Architect was thinking and a dead one while a worker built the thing — the
 * exact opposite of when the work is happening. So a run the session started
 * counts as work too.
 */
export const sessionWorking = (sessionId) => {
  if (!sessionId) return false;
  if (isBusy(sessionId)) return true;
  // The engine's active list can be empty in the middle of a turn (measured);
  // the project lock is the second source, and it is the one the server refuses
  // on, so the rail must agree with it. The answer is tagged with the chat it was
  // asked about: another chat's lock is not this chat's work (14 Nov).
  if (sessionId === state.sessionId && state.busyInfo?.busy && state.busyInfoSession === sessionId) return true;
  const project = projectOf(sessionId);
  const run = project ? runIn(project) : null;
  return Boolean(run && (!run.architect || run.architect === sessionId));
};
const lastProgress = (sessionId) => state.busySince.get(sessionId) || 0;
// A running session that has produced nothing for this long is not "working",
// it is waiting on an upstream request that is never coming back. A tool that
// is genuinely still executing emits nothing either (measured: a 100s shell
// command logs one progress event and then silence), so an in-flight tool
// always counts as progress. Measured first-token latency on the free models
// reached 69s on a cold start, so the window has to clear that comfortably.
export const STALL_MS = 180000;
export const isStalled = (sessionId) =>
  isBusy(sessionId) &&
  !state.toolsInFlight.has(sessionId) &&
  Date.now() - lastProgress(sessionId) > STALL_MS;

/**
 * Is a tool still running anywhere in this chat's transcript?
 *
 * The poll seeds "a tool is in flight" from the transcript, so that a page reloaded in the
 * middle of a long command does not read as a stall. It used to look at the newest message
 * only — and the engine can append a message of its own (a note, a compaction line) after
 * the step that called the tool, so the one message that says "running" stops being the
 * last one, the seed finds nothing, and three quiet minutes paint Stalled over a command
 * that is working (3 Dec, a long scan over a modlist that the model had given a
 * three-minute timeout).
 */
export const toolRunning = (messages) =>
  (Array.isArray(messages) ? messages : []).some((m) =>
    (m?.parts || []).some(
      (p) => p?.type === 'tool' && /run|stream|pend|progress/i.test(String(p?.status || '')),
    ),
  );

/**
 * The one dot the rail still draws: a stalled session, in red, clickable to interrupt.
 *
 * It used to have three more states — amber breathing while working, green for "has a
 * conversation", grey for "never used". The animation already says "working" and the
 * row says the rest, so the operator asked for them out (15 Nov): the green circles
 * "have no reason to be there". Red stays, because a stopped upstream is the one thing
 * nothing else on the row shows.
 */
export function liveDot(sessionId, { clickable = true } = {}) {
  const title = `No response for over ${Math.round(STALL_MS / 1000)}s — click to interrupt`;
  if (!isStalled(sessionId)) return '';
  if (clickable) {
    return `<button class="tree-live on stalled" data-interrupt="${esc(sessionId)}" title="${title}"></button>`;
  }
  return '<span class="tree-live on stalled" title="Stalled"></span>';
}

// What a project is stopped on is asked by **directory**, not by the chat session:
// a worker is a hidden session in the same project, so asking by the chat missed the
// one case the mark is for. `waitingIn` (run-view.js) is the rule, and the row below
// is the rail's call (20 Nov).

// Every project is one conversation: there is no session list and no "New
// Session" row. Clicking a project opens its chat, and the chat is the newest
// session in that folder (a compact replaces it).
export function newestSession(project) {
  // Only the operator's own sessions count. A worker's session is marked internal;
  // a session the engine spawned for a model's `subagent` call carries a parent and
  // no mark of ours — on 13 Nov one was newer than the chat, so clicking the project
  // opened the subagent's transcript (its brief as "You", its interrupted step as the
  // Architect's). The server filters both out of `sessions`; this is the belt.
  const chat = [...(project?.sessions || [])].filter((s) => !s.internal && !s.raw?.parentID);
  // By creation, not by update: the engine touches `updated` for reasons that
  // have nothing to do with the conversation (a policy write at boot), and the
  // chat is the one made last — a compact makes a newer one.
  return (
    chat.sort(
      (a, b) => (b.created || b.updated || 0) - (a.created || a.updated || 0),
    )[0] || null
  );
}

/**
 * Drop the page state that belongs to folders that are no longer projects.
 *
 * A run's trace, its rate and its project-level alarms are keyed by folder, not by
 * session, so deleting a project and making the same folder a project again brought
 * the old runs back — a deleted project's "DESIGNER-1 · t1 · 3s" fold sat above a
 * brand-new conversation (13 Nov, fable_calc). The run log on disk is the history;
 * the rail is not a place to keep a dead folder's evidence.
 */
export function pruneFolderState() {
  const folders = new Set(state.projects.map((p) => dirKey(p.directory)));
  for (const [key, trace] of [...state.traces]) {
    if (trace.dir && !folders.has(dirKey(trace.dir))) state.traces.delete(key);
  }
  for (const key of [...state.rates.keys()]) if (!folders.has(key)) state.rates.delete(key);
  pruneRoleRates(folders);
  state.alarms = state.alarms.filter((a) => !a.dir || folders.has(dirKey(a.dir)));
}

/**
 * Drop everything the page knows about one folder, while the folder is still a
 * project — which is the moment the prune above cannot see.
 *
 * A wipe deletes a folder and makes it again under the same name in the same breath,
 * so "is this folder still a project" never answers no. The old project's runs, its
 * traces, its token rates, its role readings, its leases and its alarm lines were all
 * keyed by that path, and the new conversation would have drawn them above itself —
 * a deleted run's timer under a brand-new chat. The server clears the chat; this
 * clears what the page kept beside it.
 */
export function forgetProjectState(dir) {
  const key = dirKey(dir);
  if (!key) return;
  for (const [k, trace] of [...state.traces]) {
    if (dirKey(trace?.dir) === key) state.traces.delete(k);
  }
  for (const [k, lease] of [...state.leases]) {
    if (dirKey(lease?.dir) === key) state.leases.delete(k);
  }
  for (const k of [...state.roleErrors.keys()]) {
    if (String(k).startsWith(`${key}|`)) state.roleErrors.delete(k);
  }
  state.runs.delete(key);
  state.rates.delete(key);
  state.alarms = state.alarms.filter((a) => !(a?.dir && dirKey(a.dir) === key));
  forgetRoleRates(dir);
}

/** Has this project's conversation been used at all (as opposed to just opened)? */
export function projectUsed(project) {
  const chat = newestSession(project);
  if (!chat) return false;
  const t = chat.raw?.tokens;
  const tokens = (Number(t?.input) || 0) + (Number(t?.output) || 0) + (Number(t?.reasoning) || 0);
  return tokens > 0 || Number(chat.updated || 0) > Number(chat.created || 0) + 1000;
}

/** Is this project's chat the one already on screen? */
export function projectChatOpen(project) {
  const chat = newestSession(project);
  return Boolean(chat && state.view === 'session' && chat.id === state.sessionId);
}

// The Archived section is a rail preference, not project state: closed by default,
// and it survives the rail's frequent rebuilds for as long as this page is open.
let archivedOpen = false;

/** One project row, shared by the active list and the Archived section. */
function projectRow(p) {
  const chat = newestSession(p);
  const current = projectChatOpen(p);
  const queued = queuedProjectFor(state.resourceSnapshot, p.directory);
  // A project waiting in the arbiter queue is already in this machine's work:
  // it wears the same yellow working animation, with its turn number beside it.
  const working = Boolean(queued) || (Boolean(chat) && sessionWorking(chat.id));
  const waiting = waitingIn(p.directory);
  // A timer in this project will wake a session by itself, hours from now. The rail
  // is the one place that can say so while every chat in it looks idle.
  const timer = timersIn(p.directory)[0] || null;
  const timerNote = timer
    ? ` · wakes at ${hhmm(timer.due)}${timer.comment ? ` — ${timer.comment}` : ''}`
    : '';
  const waitNote =
    waiting === 'answer' ? ' · waiting on your answer' : waiting === 'decision' ? ' · waiting for your decision' : '';
  const queueNote = queued
    ? ` · waiting in queue: number ${queued.number} for ${queued.resourcesLabel}`
    : working
      ? ' · working'
      : '';
  const queueTitle = queued
    ? `Queue number ${queued.number} for ${queued.resourcesLabel}`
    : '';
  const stalled = chat && isStalled(chat.id) ? liveDot(chat.id, { clickable: false }) : '';
  const queueDot = queued
    ? `<span class="tree-queue${queued.number >= 100 ? ' is-wide' : ''}" role="img" title="${esc(queueTitle)}" aria-label="Queue number ${queued.number}">${queued.number}</span>`
    : '';
  const title = `${p.name}${p.private ? ' · private' : ''}${p.archived ? ' · archived' : ''}${queueNote}${waitNote}${timerNote}${p.exists === false ? ' · folder missing' : ''}`;
  return `<div class="tree-project${current ? ' is-current' : ''}${working ? ' has-work' : ''}">
    <div class="tree-row project${current ? ' is-current' : ''}${working ? ' has-work' : ''}${waiting ? ' has-question' : ''}${p.private ? ' is-private' : ''}${p.archived ? ' is-archived' : ''}" data-project-row="${esc(p.id)}">
      <button class="tree-open" data-project="${esc(p.id)}" title="${esc(title)}">
        <span class="tree-name">${esc(p.name)}</span>
      </button>
      <span class="tree-actions">
        ${timer ? `<span class="tree-timer" title="${esc(`A timer will wake this project at ${hhmm(timer.due)}${timer.comment ? ` — ${timer.comment}` : ''}`)}" aria-label="A timer will wake this project">⏱</span>` : ''}
        ${waiting ? `<span class="tree-wait" title="${waiting === 'answer' ? 'Waiting on your answer' : 'Waiting for your decision'}" aria-label="${waiting === 'answer' ? 'Waiting on your answer' : 'Waiting for your decision'}">?</span>` : ''}
        ${queued ? queueDot : stalled}
        <button class="tree-menu" data-menu-project="${esc(p.id)}" title="Project menu" aria-label="Project menu" aria-haspopup="menu">⋯</button>
      </span>
    </div>
  </div>`;
}

/** Open or close the Archived section. */
export function toggleArchiveSection() {
  archivedOpen = !archivedOpen;
  renderTree();
  document.querySelector('[data-archive-toggle]')?.focus();
}

export function renderTree() {
  const el = $('projectTree');
  if (!el) return;
  const active = state.projects.filter((p) => !p.archived);
  const archived = state.projects.filter((p) => p.archived);
  // An open archived project should not be hidden by a closed section.
  if (archived.some((p) => projectChatOpen(p))) archivedOpen = true;
  if (!archived.length) archivedOpen = false;
  let html = active.map(projectRow).join('');
  if (archived.length) {
    html += `<div class="tree-archive${archivedOpen ? ' is-open' : ''}" data-archive-section>
      <button type="button" class="tree-archive-head" data-archive-toggle aria-expanded="${archivedOpen ? 'true' : 'false'}" aria-controls="archivedProjects">
        <span class="tree-archive-chev" aria-hidden="true">›</span>
        <span class="tree-archive-label">Archived</span>
        <span class="tree-archive-count">${archived.length}</span>
      </button>
      <div class="tree-archive-body" id="archivedProjects"${archivedOpen ? '' : ' hidden'}>${archived.map(projectRow).join('')}</div>
    </div>`;
  }
  // The rail is rebuilt on every poll and every event. Writing identical markup
  // restarts the working row's yellow animation from zero, which the operator sees
  // as a stutter every few seconds (reported 21 Nov). The markup only changes when a
  // row does, so it is compared first — stored on the element, so a fresh page or a
  // test's new element always paints.
  //
  // The row you have open is the one thing that moves without the rail changing:
  // opening a project marks a different row current and nothing else. Rebuilding for
  // that would throw both rows away, and an element that has just been created cannot
  // animate — the new row would appear already stepped out and the old one would pop
  // back, which is the opposite of the deliberate 350ms slide. So when the marker
  // alone has moved, it is applied to the rows that are already there.
  const bare = html.replace(/ is-current/g, '');
  if (el._treeSig !== html) {
    const onlyMarkerMoved = el._treeBare === bare;
    el._treeSig = html;
    el._treeBare = bare;
    const rows = onlyMarkerMoved ? [...(el.querySelectorAll?.('[data-project-row]') || [])] : [];
    if (rows.length) {
      const open = state.projects.find((p) => projectChatOpen(p));
      const openId = open ? String(open.id) : '';
      for (const row of rows) {
        const on = row.dataset.projectRow === openId;
        row.classList.toggle('is-current', on);
        // The green arrow lives on the wrapper, so the marker is set twice.
        row.parentElement?.classList?.toggle('is-current', on);
      }
    } else {
      el.innerHTML = html;
    }
  }
  renderEmpty();
}

/** The landing panel: it says what to do depending on whether any project exists. */
export function renderEmpty() {
  const note = $('emptyNote');
  if (!note) return;
  const active = state.projects.some((p) => !p.archived);
  const archived = state.projects.some((p) => p.archived);
  note.textContent = active
    ? 'Pick a project in the left rail to open its conversation.'
    : archived
      ? 'Every project is archived. Open Archived below the project list to restore one.'
      : 'A project is a folder. Make one and its conversation opens here.';
}

/** A project's one conversation. With no chat yet, the first open makes one. */

// The rail can receive any number of clicks before the first request answers.
// `openIntent` is the only order that matters: a continuation checks it after every
// wait, so an older click cannot come back and open its project over a newer one.
// Chat creation is still shared per project — repeated clicks never make two
// sessions — but each caller waits for that same answer and only the newest click
// is allowed to open it.
let openIntent = 0;
const creatingChats = new Map();

function createChatOnce(projectId) {
  if (creatingChats.has(projectId)) return creatingChats.get(projectId);
  const job = Promise.resolve()
    .then(() => wired.createChat(projectId))
    .catch(() => null)
    .finally(() => {
      if (creatingChats.get(projectId) === job) creatingChats.delete(projectId);
    });
  creatingChats.set(projectId, job);
  return job;
}

export async function openProjectChat(id) {
  const intent = ++openIntent;
  const stillWanted = () => intent === openIntent;
  // A curtain belongs to a visible chat being replaced. Opening the first project
  // from the landing page has no old conversation to release; let it appear directly.
  const animate = state.view === 'session' && Boolean(state.sessionId);
  let p = state.projects.find((x) => x.id === id);
  if (!p) return;
  if (p.exists === false) {
    toast('Folder Missing', `${p.directory} does not exist, so no conversation can run there.`);
    return;
  }
  let chat = newestSession(p);
  if (!chat && p.sessionsKnown === false) {
    // We do not know that this project has no chat — only that the last list read
    // failed. Ask once more, and never create a session from an unknown answer.
    await loadProjects({ keepOpen: true });
    if (!stillWanted()) return;
    p = state.projects.find((x) => x.id === id);
    if (!p || p.exists === false) return;
    chat = newestSession(p);
    if (!chat && p.sessionsKnown === false) {
      toast('Chat Not Loaded', 'Synapse could not read this project’s chats yet. Try again in a moment.');
      return;
    }
  }
  if (chat) {
    // Clicking the project that is already open is not a request to reload it:
    // re-opening cleared the draft and reset the transcript's scroll, and a
    // double-click (open folder) sent that click first. There is nothing to do.
    if (projectChatOpen(p)) return;
    await wired.openSession(chat.id, { animate });
    return;
  }
  if (p.sessionsKnown !== false) {
    const sessionId = await createChatOnce(p.id);
    // The project was made while the operator moved on. Keep the new session in the
    // project's list and its rail, but do not drag the open view back to it.
    if (!stillWanted() || !sessionId) return;
    await wired.openSession(sessionId, { animate });
  }
}

/**
 * Open a project's folder in Explorer, or a command prompt at it. The backend
 * spawns a detached GUI process; nothing here tracks it, and a failure is
 * reported rather than swallowed.
 */
export async function openProjectFolder(id, what) {
  try {
    await api('POST', `/api/projects/${encodeURIComponent(id)}/open`, { what });
  } catch (err) {
    toast(what === 'cmd' ? 'Could Not Open a Command Prompt' : 'Could Not Open the Folder', err.message);
  }
}
