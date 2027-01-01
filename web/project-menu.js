// The project menu: rename, move, open the folder, start a new chat, delete — the ⋯
// on a row, a right-click on the row, and Shift+F10.
//
// One menu for the ⋯ button, a right-click and Shift+F10, because a project has one
// set of actions and three ways to ask for them. Deleting a project is the only
// destructive thing in the rail, so it asks, and it says what will happen to the
// folder rather than to the conversation.
//
// Three things come from app.js and are wired at boot: the dialog, the empty view,
// and the slug a project name becomes.
import { state } from './state.js';
import { esc, fmtBytes } from './format.js';
import { $ } from './dom.js';
import { api } from './api.js';
import { toast } from './toast.js';
import { openError } from './dialog.js';
import {
  loadProjects,
  openProjectChat,
  openProjectFolder,
  renderTree,
  newestSession,
  sessionWorking,
  projectChatOpen,
  forgetProjectState,
} from './projects.js';
import { chatBody } from './mode.js';
import { projectOf, waitingIn, dirKey } from './run-view.js';
import { ago } from './format.js';

const missing = (name) => () => {
  throw new Error(`project-menu.js: ${name} was not wired at boot`);
};
const wired = {
  openDialog: missing('openDialog'),
  showNothing: missing('showNothing'),
  slug: missing('slug'),
  openSession: missing('openSession'),
};

/** Hand this module the four things that live in app.js. Called once, at boot. */
export function projectMenuWiring(fns) {
  Object.assign(wired, fns);
}

// ── the project menu ────────────────────────────────────────────
// One menu, opened from the row's "⋯", a right-click, or Shift+F10. The rail
// keeps only a name and a state dot; Browse, Cmd, Rename and Delete live here so
// they stop competing with the name for width.
export let menuProjectId = null;

export function closeProjectMenu() {
  menuProjectId = null;
  const el = $('projectMenu');
  if (el) el.hidden = true;
}

export function openProjectMenu(id, x, y) {
  const p = state.projects.find((q) => q.id === id);
  const el = $('projectMenu');
  if (!p || !el) return;
  menuProjectId = id;
  // Move only among visible peers: an archived project is not a neighbour of an
  // active one, so the ends are the ends of that project's own list.
  const peers = state.projects.filter((q) => Boolean(q.archived) === Boolean(p.archived));
  const at = peers.findIndex((q) => q.id === id);
  const first = at <= 0;
  const last = at < 0 || at >= peers.length - 1;
  const chat = newestSession(p);
  // A project with no chat has nothing to clear; opening the project makes its
  // first chat. Leaving New Chat live there would only create one without saying so.
  const noChat = !chat && p.sessionsKnown !== false;
  el.innerHTML = `
    <button type="button" class="project-menu-item" data-menu-action="browse" role="menuitem">Browse</button>
    <button type="button" class="project-menu-item" data-menu-action="cmd" role="menuitem">Cmd</button>
    <span class="project-menu-sep" aria-hidden="true"></span>
    <button type="button" class="project-menu-item" data-menu-action="newchat" role="menuitem"${noChat ? ' disabled' : ''}>New Chat…</button>
    <span class="project-menu-sep" aria-hidden="true"></span>
    <button type="button" class="project-menu-item is-toggle${p.private ? ' is-on' : ''}" data-menu-action="private" role="menuitemcheckbox" aria-checked="${p.private ? 'true' : 'false'}" title="No log lines or records outside this project's folder">
      <span>Private</span><span class="project-menu-mark" aria-hidden="true">${p.private ? '✓' : ''}</span>
    </button>
    <button type="button" class="project-menu-item" data-menu-action="archive" role="menuitem">${p.archived ? 'Unarchive' : 'Archive'}</button>
    <span class="project-menu-sep" aria-hidden="true"></span>
    <button type="button" class="project-menu-item" data-menu-action="up" role="menuitem"${first ? ' disabled' : ''}>Move Up</button>
    <button type="button" class="project-menu-item" data-menu-action="down" role="menuitem"${last ? ' disabled' : ''}>Move Down</button>
    <span class="project-menu-sep" aria-hidden="true"></span>
    <button type="button" class="project-menu-item" data-menu-action="rename" role="menuitem">Rename</button>
    <button type="button" class="project-menu-item is-danger" data-menu-action="delete" role="menuitem">Delete…</button>`;
  // Place it before it can be seen. The menu is `position: fixed` with no offsets
  // until it is measured, and its static position is the top-left of the page: taking
  // it out of `hidden` first let one frame paint there before the offsets landed.
  el.style.visibility = 'hidden';
  el.hidden = false;
  el.style.left = '0px';
  el.style.top = '0px';
  const box = el.getBoundingClientRect();
  el.style.left = `${Math.min(Math.max(8, x), window.innerWidth - box.width - 8)}px`;
  el.style.top = `${Math.min(Math.max(8, y), window.innerHeight - box.height - 8)}px`;
  el.style.visibility = '';
  el.querySelector('button')?.focus();
}

export function projectMenuAction(id, action) {
  if (!id) return;
  if (action === 'browse') openProjectFolder(id, 'browse');
  else if (action === 'cmd') openProjectFolder(id, 'cmd');
  else if (action === 'newchat') startNewChat(id);
  else if (action === 'private') toggleProjectPrivate(id);
  else if (action === 'archive') toggleProjectArchive(id);
  else if (action === 'up') moveProject(id, -1);
  else if (action === 'down') moveProject(id, 1);
  else if (action === 'rename') renameProject(id);
  else if (action === 'delete') removeProject(id);
}

/**
 * Replace the project's conversation while keeping the project.
 *
 * The operator asked for the same thing most harnesses offer: a new chat in the
 * same project. It is not Compact — a compact condenses this conversation and keeps
 * it on screen; this deletes its messages and its project document, and starts a
 * clean context from the project's own records (plan, AGENTS.md, docs and files).
 * Nothing is carried from the old transcript. The mode and the four automation
 * switches come across, because they are project settings rather than conversation
 * history.
 */
export async function startNewChat(id) {
  const p = state.projects.find((x) => x.id === id);
  if (!p) return;
  const chat = newestSession(p);
  const wasOpen = projectChatOpen(p);
  closeProjectMenu();
  const ok = await wired.openDialog({
    title: 'New Chat',
    message: chat
      ? `Start a new chat in "${p.name}"? Its conversation and project document are cleared and cannot be recovered. The plan, AGENTS.md, project docs and the rest of the folder stay — the new chat starts from those, not from the old messages.`
      : `Create the first chat in "${p.name}"?`,
    confirmLabel: 'New Chat',
    danger: Boolean(chat),
  });
  if (!ok) return;
  try {
    const res = await api('POST', `/api/projects/${encodeURIComponent(id)}/new-chat`);
    const nextId = res?.session?.id;
    if (!nextId) throw new Error('the server did not return the new chat');
    // The old conversation's traces, leases, rates and alarms are keyed by folder,
    // so the folder staying a project would otherwise carry them above the new chat.
    forgetProjectState(p.directory);
    await loadProjects({ keepOpen: true });
    // The unsent draft is the operator's, not the old chat's: keep the box exactly
    // as it is. Opening the project's chat normally would stash and refill the
    // project's draft, and the old session is already gone from the project list.
    if (wasOpen) await wired.openSession(nextId, { keepDraft: true, animate: true });
  } catch (err) {
    // This is a request the operator just made and it failed, like deleting a
    // project; say why in the error popup rather than adding a new toast title.
    openError('Could Not Start a New Chat', err.message);
    await loadProjects({ keepOpen: true }).catch(() => {});
  }
}

/**
 * Private: the marker lives in the project's own folder, and the server stops writing
 * anything about it to the logs or the records (15 Nov). The menu is the only place the
 * state is shown, because a badge in the rail would be a trace of its own.
 */
export async function toggleProjectPrivate(id) {
  const p = state.projects.find((q) => q.id === id);
  if (!p) return;
  try {
    const res = await api('POST', `/api/projects/${encodeURIComponent(id)}/private`, { private: !p.private });
    p.private = Boolean(res?.project?.private);
    closeProjectMenu();
    renderTree();
  } catch (err) {
    toast('Private Failed', err.message);
  }
}

/**
 * Archive hides a project from the active rail. It never touches the folder, the
 * chat, the plan or the sessions; the project menu's Unarchive brings it back.
 */
export async function toggleProjectArchive(id) {
  const p = state.projects.find((q) => q.id === id);
  if (!p) return;
  const chat = newestSession(p);
  if (!p.archived && chat && (sessionWorking(chat.id) || waitingIn(p.directory))) {
    closeProjectMenu();
    return;
  }
  const wasCurrent = projectChatOpen(p);
  closeProjectMenu();
  try {
    const res = await api('POST', `/api/projects/${encodeURIComponent(id)}/archive`, { archived: !p.archived });
    const archived = Boolean(res?.project?.archived);
    p.archived = archived;
    await loadProjects({ keepOpen: true });
    if (archived && wasCurrent) wired.showNothing();
    renderTree();
  } catch (err) {
    toast('Could Not Archive The Project', err.message);
  }
}

/** Move a project up or down the rail. The order lives in the registry file. */
export async function moveProject(id, delta) {
  // Where every row was, so the rows that swap slide into place instead of
  // teleporting. Two lines of transforms, no dependency.
  const before = new Map(
    [...document.querySelectorAll('[data-project-row]')].map((row) => [
      row.dataset.projectRow,
      row.getBoundingClientRect().top,
    ]),
  );
  try {
    await api('POST', `/api/projects/${encodeURIComponent(id)}/move`, { delta });
    // Re-read rather than rearranging the local list: the rail is the registry,
    // and the reload brings every row and its state back with it.
    await loadProjects({ keepOpen: true });
  } catch (err) {
    toast('Could Not Move The Project', err.message);
    return;
  }
  for (const row of document.querySelectorAll('[data-project-row]')) {
    const was = before.get(row.dataset.projectRow);
    if (was === undefined) continue;
    const dy = was - row.getBoundingClientRect().top;
    if (Math.abs(dy) < 1) continue;
    row.animate([{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' }], {
      duration: 160,
      easing: 'cubic-bezier(.2, .8, .2, 1)',
    });
  }
}

/**
 * Delete a project: its folder, its plan and its chat, together.
 *
 * There used to be a pre-check here that refused while the project held
 * sessions, and that was the product's last lie: the server deletes the chat
 * with the project, so the dialog protected nothing and made a delete
 * impossible. The one consent that remains is real — the built app in `bin\`
 * is a deliverable, so deleting it is a separate tick.
 */
export async function removeProject(id) {
  const p = state.projects.find((x) => x.id === id);
  if (!p) return;
  // The folder goes with the project, so the dialog has to say what is in it. The
  // server answers from the disk rather than from the list's memory of it.
  let info = null;
  try {
    info = await api('GET', `/api/projects/${encodeURIComponent(id)}/delete-info`);
  } catch (err) {
    toast('Could Not Look At The Project', err.message);
    return;
  }
  const bin = info?.bin || { files: 0, bytes: 0 };
  const deliverables = bin.files > 0;
  const ok = await wired.openDialog({
    title: 'Delete Project',
    message:
      info?.exists === false
        ? `"${p.name}" is no longer a folder on disk. Remove the project from Synapse?`
        : `"${p.name}", its conversation and everything in its folder are deleted. The folder goes to the Recycle Bin, so it can be restored from there.`,
    confirmLabel: 'Delete',
    danger: true,
    fields: deliverables
      ? [
          {
            name: 'deliverables',
            type: 'check',
            value: false,
            label: `Delete the ${bin.files === 1 ? 'file' : `${bin.files} files`} in bin\\ as well`,
            hint:
              `${fmtBytes(bin.bytes)} of deliverables — the built app — in ${info.directory}\\bin. ` +
              'They go to the Recycle Bin with the rest of the folder; nothing is deleted for good.',
          },
        ]
      : [],
    afterRender: deliverables
      ? () => {
          const box = $('dialogBody').querySelector('input[data-flag="deliverables"]');
          const btn = $('dialogOk');
          const gate = () => { btn.disabled = !box?.checked; };
          box?.addEventListener('change', gate);
          gate();
        }
      : undefined,
  });
  if (!ok) return;
  // Close the chat before asking the server to delete. The page polls a shown chat,
  // and that poll reloads the engine's location and re-locks the folder the delete is
  // trying to move. A refused delete leaves the chat in the engine, so reopening the
  // project from the rail brings it back.
  if (projectOf(state.sessionId)?.id === id) wired.showNothing();
  try {
    await api('DELETE', `/api/projects/${encodeURIComponent(id)}`, {
      binConfirmed: Boolean(ok.deliverables),
    });
    await loadProjects();
  } catch (err) {
    // A refused delete used to be swallowed here, which looked exactly like the menu
    // doing nothing (31 Dec). Say why, and refresh the rail in case the folder still
    // went somewhere while the chat stayed behind.
    openError('Could Not Delete The Project', recycleReason(err.message));
    await loadProjects().catch(() => {});
  }
}

/** The server's words for a folder that would not go to the bin, in the operator's terms. */
export function recycleReason(message) {
  const text = String(message || 'the server did not say why');
  // "The process cannot access the file because it is being used" is the .NET wording,
  // and it says nothing about who holds it. The old sentence told the operator to close
  // the project's chat, which is not what holds a folder (a browser showing a file from
  // it, Explorer, or a scanner is) and cannot be done from the rail anyway (13 Nov).
  // The legacy recycle call also reports several failures as "This function is not
  // supported on this system"; that is another way of saying the folder would not move.
  if (/being used|holding the folder|in use|being used by another process/i.test(text)) {
    return 'Something else on the machine is still holding that folder — a dev server a model started there, a browser showing a file from it, or a scanner. Nothing was deleted; the project and its conversation are still here — try again in a moment.';
  }
  if (/not supported on this system|system call level is not correct/i.test(text)) {
    return 'Windows could not move that folder to the Recycle Bin — something may still be holding it open. Nothing was deleted; the project and its conversation are still here — close any program using the folder and try again.';
  }
  if (/denied/i.test(text)) return 'Windows would not let go of that folder — a file inside it may be open in another program. Close it and try again.';
  if (/not found|cannot find/i.test(text)) return 'The folder had already been moved or deleted.';
  return text;
}

export async function createChat(projectId) {
  const project = state.projects.find((p) => p.id === projectId);
  if (!project) return null;
  if (project.exists === false) return null;
  try {
    const { session } = await api('POST', '/api/sessions', chatBody(project.id));
    await loadProjects();
    // The caller owns navigation: with several projects clicked at once only the
    // newest one may open this session. A failed open changes nothing on screen.
    return session?.id || null;
  } catch { return null; }
}

export async function renameProject(id) {
  const p = state.projects.find((x) => x.id === id);
  if (!p) return;
  // The folder is editable here too: renaming it moves everything inside — the plan,
  // the document and the conversation — because a project *is* its folder. The path is
  // shown under the field as it is typed, so the move is never a surprise (12 Nov).
  const parts = String(p.directory || '').split(/[\\/]/);
  const folder = parts.pop() || '';
  const parent = parts.join('\\');
  const res = await wired.openDialog({
    title: 'Rename Project',
    message: '',
    fields: [
      { name: 'name', label: 'Project Name', value: p.name },
      {
        name: 'folder',
        label: 'Folder Name',
        value: folder,
        hint: `Will become ${parent}\\${folder}`,
      },
    ],
    confirmLabel: 'Save',
    afterRender: () => {
      $('dlg-name')?.select();
      const input = $('dlg-folder');
      const hint = document.querySelector('[data-hint-for="folder"]');
      const paint = () => {
        const next = (input?.value || '').trim() || folder;
        if (hint) hint.textContent = `Will become ${parent}\\${next}`;
      };
      input?.addEventListener('input', paint);
      input?.addEventListener('blur', paint);
      paint();
    },
  });
  if (!res) return;
  const name = res.name?.trim();
  const nextFolder = (res.folder ?? '').trim();
  const folderMoved = Boolean(nextFolder) && nextFolder !== folder;
  if ((!name || name === p.name) && !folderMoved) return;
  try {
    await api('PATCH', `/api/projects/${encodeURIComponent(id)}`, {
      name: name || undefined,
      folder: folderMoved ? nextFolder : undefined,
    });
    await loadProjects();
    // Everything moved with it; the chat came along because the engine's own rows
    // were moved, not because it was copied.
  } catch (err) {
    toast('Could Not Rename the Project', err.message);
  }
}

/**
 * The folder-history dialog's body: the path, the numbers as chips, and the old
 * goal as a quotation.
 *
 * The goal is shown in full and clamped by CSS to three lines *with an ellipsis*,
 * its text in the tooltip. It used to be sliced to 160 characters by the server,
 * which cut it mid-sentence with no ellipsis — the operator's word for it was "text
 * cuts off", and it read as a rendering fault rather than a summary.
 */
export function clashBody(info) {
  const mins = info.plan.mtime ? Math.max(1, Math.round((Date.now() - info.plan.mtime) / 60000)) : null;
  const ago = mins === null
    ? null
    : mins < 90 ? `${mins} min ago` : mins < 60 * 36 ? `${Math.round(mins / 60)}h ago` : `${Math.round(mins / 1440)}d ago`;
  const chips = [
    `${info.plan.tasks} task${info.plan.tasks === 1 ? '' : 's'}`,
    `${info.plan.done} done`,
    info.files ? `${info.files} file${info.files === 1 ? '' : 's'}` : null,
    ago ? `last touched ${ago}` : null,
  ].filter(Boolean);
  return (
    `<p class="clash-path" title="${esc(info.directory)}">${esc(info.directory)}</p>` +
    `<div class="clash-chips">${chips.map((c) => `<span class="clash-chip">${esc(c)}</span>`).join('')}</div>` +
    (info.plan.goal
      ? `<p class="clash-label">Its goal was</p>` +
        `<blockquote class="clash-goal" title="${esc(info.plan.goal)}">${esc(info.plan.goal)}</blockquote>`
      : '') +
    `<p class="clash-note">Re-using continues that plan where it left off. ` +
    `Deleting removes the folder, its conversation and everything inside it — that cannot be undone.</p>`
  );
}

export async function addProject() {
  const base = state.workspace || '';
  const res = await wired.openDialog({
    title: 'Add a project',
    message: 'A project is a folder. Its one conversation runs there, and Synapse creates the folder when it does not exist yet.',
    fields: [
      { name: 'name', label: 'Project name', placeholder: 'calendar' },
      { name: 'directory', label: 'Folder', placeholder: base ? `${base}\\calendar` : 'C:\\path\\to\\project' },
    ],
    confirmLabel: 'Add Project',
    afterRender: () => {
      const nameEl = $('dlg-name');
      const dirEl = $('dlg-directory');
      if (!nameEl || !dirEl) return;
      let touched = false;
      const suggest = () => (base ? `${base}\\${wired.slug(nameEl.value)}` : '');
      dirEl.addEventListener('input', () => { touched = true; });
      nameEl.addEventListener('input', () => { if (!touched) dirEl.value = suggest(); });
    },
  });
  if (!res) return;

  const name = res.name?.trim();
  let directory = res.directory?.trim();
  if (!directory) directory = base ? `${base}\\${wired.slug(name)}` : '';
  if (!directory) {
    toast('A folder is required', 'Give the project a folder to run in.');
    return;
  }
  try {
    // Look before creating. A folder that was a project once still holds everything
    // — and a reused name ("Test Project 1") resolves to the very same path — so
    // the operator is asked, not told, and nothing is created or deleted until
    // they answer.
    const info = await api('POST', '/api/projects/inspect', { directory });
    if (info.plan) {
      // Re-use is the safe answer and the usual one: a renamed or re-added folder is
      // meant to continue, not to restart. It is the primary action; deleting the
      // folder is the deliberate, dangerous alternative (12 Nov).
      const choice = await wired.openDialog({
        title: 'This folder was a project before',
        message: '',
        confirmLabel: 'Re-Use It',
        danger: false,
        extra: { label: 'Delete Folder And Start Fresh', result: 'wipe' },
        okResult: 'reuse',
        dismissable: false,
        tone: 'clash',
        afterRender: () => { $('dialogBody').innerHTML = clashBody(info); },
      });
      if (!choice) return; // cancelled: nothing created, nothing deleted
      if (choice === 'wipe') {
        // The old project is a folder *and* a conversation, and the page holds state
        // for both. They go before anything is made again under this path — otherwise
        // the new project opens the old chat and draws the old run's timer above it.
        const old = state.projects.find((p) => dirKey(p.directory) === dirKey(directory));
        try {
          await api('POST', '/api/projects/wipe', { directory });
          forgetProjectState(directory);
          if (old && projectOf(state.sessionId)?.id === old.id) wired.showNothing();
        } catch (err) {
          // A folder that will not clear is the end of the request: making the
          // project anyway is exactly how the old chat came back.
          toast('Could Not Clear The Folder', err.message);
          return;
        }
      }
    }
    const made = await api('POST', '/api/projects', { name: name || undefined, directory });
    await loadProjects();
    // A project is one conversation: adding it opens it, and the first open makes
    // the chat. There is no separate "start a session" step to remember.
    const created = made?.project || state.projects.find((p) => p.directory.toLowerCase() === directory.toLowerCase());
    if (created) await openProjectChat(created.id);
  } catch (err) {
    // The folder is already a project: open it rather than leaving the operator with
    // an error after they renamed a folder and asked to import it (12 Nov).
    const known = directory
      ? state.projects.find((p) => p.directory.toLowerCase() === directory.toLowerCase())
      : null;
    if (known) {
      await openProjectChat(known.id);
      return;
    }
    toast('Could not add the project', err.message);
  }
}
