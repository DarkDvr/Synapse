// The dock: what the operator writes, what they attach, and the three buttons that
// act on a turn — Send (or Steer while it is working), Stop, and the run menu.
//
// It is the one part of the page the operator touches every minute, so its rules are
// about what must not happen: a message that failed is a red line in the chat and not
// a toast, Stop is gentle first, and a steer is never silently dropped.
//
// Four things come from app.js and are wired at boot: reload the messages, refresh the
// cards that are waiting, redraw the compact chip and the project rail.
import { state } from './state.js';
import { esc, fmtBytes, shortName, cleanImageSrc, projectImageUrl, projectTextUrl } from './format.js';
import { clipPreviewText, isTextAttachment, previewTextFromBase64 } from './text-preview.js';
import { $ } from './dom.js';
import { namePasted } from './attach-names.js';
import { api } from './api.js';
import { toast } from './toast.js';
import { addChatError } from './chat-notes.js';
import { chatScroller, animateScroll } from './chat-scroll.js';
import { currentProject, currentRun, roleLabel, currentForm, selectionFor, modelByRef, permissionsHere, inChat } from './run-view.js';
import { renderTranscript, attachmentImage, attachmentText } from './transcript.js';
import { traceOf, steerLine } from './traces.js';
import { steerStore } from './steer.js';
import { clearModeNote } from './mode-note.js';
import { renderRemoveChip } from './remove-exchange.js';

const missing = (name) => () => {
  throw new Error(`composer.js: ${name} was not wired at boot`);
};
const wired = {
  loadMessages: missing('loadMessages'),
  refreshPending: missing('refreshPending'),
  renderCompactChip: missing('renderCompactChip'),
  renderTree: missing('renderTree'),
  holdWait: missing('holdWait'),
};

// One send leaves the page at a time. The composer is cleared before the request
// returns, but the attachments stay until the server accepts them: a second click on
// Send (or a held Ctrl+Enter) used to post those attachments again, race the first
// turn, and leave a permanent "Message not sent" card for a message that was sent
// (28 Dec).
let sending = false;

/** Hand this module the five things that live in app.js. Called once, at boot. */
export function composerWiring(fns) {
  Object.assign(wired, fns);
}

// ── composer ────────────────────────────────────────────────────
/**
 * Where a message would go while the project is busy.
 *
 * A steer is not a second conversation: it joins the turn already running and is
 * read at the next step. Only the computer that started the work may send one —
 * the server records the driver and enforces the same rule, so this is the
 * honest face of it rather than the guard.
 */
function steerTarget() {
  if (state.compacting) return null;
  const busy = state.busyInfo;
  const live = currentRun();
  if (!live && !busy?.busy) return null;
  // A card is not something to steer; answer it first.
  if (busy?.state === 'waiting') return null;
  if (live?.retry) return null;
  // The run itself is the target. `workerId` need not have reached this page:
  // the server holds it, and `runs.steer` refuses only while the worker is
  // starting.
  if (live?.role) return { kind: 'worker', role: live.role, task: live.task };
  if (busy?.kind === 'run' && busy.role) return { kind: 'worker', role: busy.role };
  if (busy?.kind === 'turn') return { kind: 'architect' };
  return null;
}

/**
 * The composer. While a question is waiting the session genuinely cannot read a
 * message — the engine's turn is blocked on the answer — so the box says so
 * rather than letting a message be typed into nothing.
 */
export function renderComposer() {
  const hasSession = Boolean(state.sessionId);
  // A chat switch has replaced the state before its transcript is on screen. Let the
  // operator keep typing, but nothing may leave the box until the switch settles.
  const switching = Boolean(state.switching);
  const asking = Boolean(currentForm());
  // A permission card blocks the composer exactly as a question does: the turn
  // cannot read a message while it waits on the operator, and a half-dead composer
  // invites a click that goes nowhere (3 Nov). Only this chat's cards do: another
  // project waiting is not this chat's block, and freezing this composer for it
  // was the bug (20 Nov).
  const awaitingPermission = permissionsHere().length > 0;
  const blocked = asking || awaitingPermission;
  const held = Boolean(state.busyInfo?.busy) || Boolean(currentRun());
  // A message waiting for a busy local server is not "working" and not blocked: this
  // chat's turn has not started. Stop is its way out (21 Nov).
  const queued = Boolean(state.lease?.waiting);
  // The stop's own life is the server's: it clears when the project is quiet (or
  // when the operator speaks), not when this page guesses from the run cards. The
  // old guess is what made the notice vanish while the engine kept retrying.
  const target = steerTarget();
  // Any question in this chat blocks this composer, whoever asked it: the
  // operator's attention is the thing the run is waiting on, and a worker's question
  // in the same project is no different from the Architect's in that respect. A
  // question in another project is that project's, and does not reach this box.
  //
  // No sentence explains it. One used to sit above the controls ("fever-tracker is
  // working — started from 192.0.2.115"), and the operator asked for it to go:
  // it took a line off the chat to say what the rail's dot and the role cards
  // already say. A dead Send with no explanation was accepted in exchange.
  const sendBtn = $('sendBtn');
  // A page that cannot reach its server cannot send, steer or stop: every one of
  // those is a request. The same state closes the box and the four controls around
  // it, and it is one predicate, not six guesses (web/connection.js).
  const offline = state.link === 'offline';
  sendBtn.disabled = offline || switching || sending || (state.busy && !hasSession) || blocked || state.compacting || (held && !target);
  // The same click, a different promise: while work is running the button says
  // Steer and wears the live path's yellow border. Anyone may press it.
  sendBtn.textContent = target ? 'Steer' : 'Send';
  sendBtn.classList.toggle('is-steer', Boolean(target));
  // Stop has to work while a worker is running or waiting out a retry, when the
  // open session is idle — that is exactly when it is the only way out. `canStop`
  // is the engine's answer for this project, so a hidden worker enables it even
  // when no run record is left.
  $('stopBtn').disabled = offline || switching || !hasSession || !(state.busy || currentRun() || state.canStop || state.compacting || Boolean(state.lease?.waiting));
  const input = $('promptInput');
  if (input) {
    // The box stays open while the link is down. A minute without a server is a
    // minute the operator may want to write in, or copy out of; disabling it took
    // the words out from under them as well as the Send (6 Dec). Nothing can leave
    // the box — Send is dead — but composing is theirs.
    input.disabled = blocked;
    input.placeholder = asking
      ? 'Answer the question to continue'
      : awaitingPermission
        ? 'Resolve the permission to continue'
        : target?.kind === 'worker'
          ? 'Steer'
          : target?.kind === 'architect'
            ? 'Message the Architect — seen mid-turn'
            : held && currentRun()?.retry
              ? 'Waiting on the provider — Stop or wait'
              : held
                ? 'Working — Stop to take over'
                : queued
                  ? 'Waiting for the local server — Stop to cancel'
                  : 'CTRL+Enter to send';
  }
  // A pending question takes the whole composer, not just the text box: Attach, the
  // mode switch and the run menu are all "start something else", and a half-dead
  // composer invites a click that goes nowhere. Stop stays live — it is the way out
  // of a question nobody can answer, and the engine treats it as the immediate stop.
  for (const id of ['attachBtn', 'modeToggle', 'runBtn']) {
    const el = $(id);
    if (el) el.disabled = offline || blocked || switching;
  }
  // A drop target is only honest while the box can take a file. A question or a
  // permission card closes the composer, so it also closes the chat's drop target.
  if (!composerAcceptsFiles()) hideDropHint();
  renderStopState();
  wired.renderCompactChip();
  renderRemoveChip();
}

export async function send() {
  if (state.switching || sending) return;
  const input = $('promptInput');
  const text = input.value.trim();
  const files = state.attachments.slice();
  if (!text && !files.length) return;

  // The box and the Send button are already closed while the link is down; this is
  // the same rule where the request would leave, so a click that somehow arrives
  // cannot lose the operator's words to a server that is not there.
  if (state.link === 'offline') {
    return;
  }

  // A role without a model cannot run a turn: the engine would refuse the prompt, or
  // a worker would be briefed and never start. Say it before the message leaves the
  // box, and keep the draft — the operator has to choose a model, not retype.
  const pick = selectionFor('architect');
  if (pick?.ref && !modelByRef(pick.ref)) {
    return;
  }

  // One project, one conversation. The server refuses too; this keeps the draft
  // in the box instead of losing it to a round trip. The exception is the
  // operator who started the work: a message sent while it runs is guidance for
  // the turn, not a second conversation.
  const busy = state.busyInfo;
  const target = steerTarget();
  if (busy?.busy && target) return sendSteer(text, files, target);
  if (busy?.busy) {
    const who = busy.driver?.name ? ` (started from ${busy.driver.name})` : '';
    toast(
      'Project Busy',
      busy.state === 'waiting'
        ? `${busy.project} is waiting for an answer${who}. Answer the card or stop it first.`
        : `${busy.project} is busy${who}. Answer its question or stop it before sending.`,
    );
    return;
  }

  if (!state.sessionId) {
    toast('No project open', 'Pick a project on the left.');
    return;
  }

  sending = true;
  renderComposer();
  try {
    // The persona note was about the switch; the next message is the conversation
    // moving on. It belongs above this message, not after it.
    clearModeNote();
    input.value = '';
    autoGrow(input);
    // No optimistic "busy" mark here. It used to colour the rail on the same click, but
    // it is a claim the engine has not made: the next poll replaces the busy list, the
    // chat drops from "working" to "idle", and the watcher played the finished-work
    // chime for a message that was still waiting to be sent — or was refused (20 Nov).
    // The engine's own `execution.started` is what marks the chat working.
    try {
      await ensureSession();
      state.streaming = true;
      state.busy = true;
      renderComposer();
      state.messages.push({
        id: 'local-' + Date.now(),
        type: 'user',
        text,
        created: Date.now(),
        files: files.map((f) => ({ name: f.name, mime: f.mime })),
        // Until the reload brings the engine's own message back, Reuse needs the
        // bytes too; the raw shape would carry them, so keep the same here.
        _files: files.map((f) => ({ name: f.name, mime: f.mime, data: f.data })),
      });
      renderTranscript();
      // Sending is a statement of intent to read the answer: put the newest message
      // in view, and again after the turn's messages land.
      scrollChatToEnd();
      // The harness is compacting this chat in the background, so the server will hold
      // this message until the new context exists. The line says so; without it the
      // chat showed the operator's own words and then nothing for a minute.
      if (state.busyInfo?.compacting) wired.holdWait(state.sessionId);
      const sent = await api('POST', `/api/sessions/${encodeURIComponent(state.sessionId)}/messages`, {
        text,
        // The mode is this message's, applied by the server before the prompt, so
        // clicking the toggle and then sending is one decision rather than two
        // requests that can disagree.
        mode: state.mode,
        // The bytes go with the message, in the engine's own shape, so the file is
        // the operator's message rather than something the harness put on disk.
        files: files.map((f) => ({ name: f.name, mime: f.mime, data: f.data })),
      });
      if (sent?.queued) {
        // It is in the local server's queue, not in the engine yet. The operator's words
        // stay visible, visibly marked queued, from the server-backed pending snapshot
        // (plus this local copy until the next poll so the echo never blinks out). The
        // `local-` entry itself goes: the transcript reload would erase it, and a plain
        // sent-looking post that disappears is the bug from 20 Nov.
        state.queuedSend = {
          sessionId: state.sessionId,
          text,
          files: files.map((f) => ({ name: f.name, mime: f.mime })),
          at: Date.now(),
          confirmed: false,
        };
        state.messages = (state.messages || []).filter(
          (m) => !(String(m.id).startsWith('local-') && m.type === 'user' && m.text === text),
        );
        renderTranscript();
      }
      // The server has accepted it, so the project is busy now: read that state at
      // once and hold Send and the mode switch, rather than waiting for the poll.
      wired.refreshPending();
      // Only after the server has taken them: a failed send must not eat the files.
      state.attachments = [];
      renderAttachments();
      await wired.loadMessages();
      scrollChatToEnd();
    } catch (err) {
      // A refused send is not a lost message: the server said the project is busy (or
      // a local server is taking one turn at a time), so the words go back in the box
      // exactly as they were. Any 409 keeps them — the sentence says why.
      if (err.status === 409) {
        input.value = text;
        state.attachments = files;
        renderAttachments();
        autoGrow(input);
        if (err.body?.busy) state.busyInfo = err.body.busy;
      }
      // The send failed, so the work the rail was told about is not happening.
      state.busySessions.delete(state.sessionId);
      // The local echo is not a message: the engine never got it, and switching chats
      // reloads it away while "Message not sent" stays. It goes with the failure that
      // explains it, and the words are back in the composer (20 Nov).
      state.messages = (state.messages || []).filter(
        (m) => !(String(m.id).startsWith('local-') && m.type === 'user' && m.text === text),
      );
      wired.renderTree();
      // In the conversation, in red, and kept: this is the message they just lost.
      addChatError({ title: 'Message not sent', detail: err.message });
      // A failed send re-renders so the line is where the message would have been.
      state.streaming = false;
      renderTranscript();
      toast('Send failed', err.message);
    } finally {
      state.streaming = false;
      renderComposer();
    }
  } finally {
    sending = false;
    renderComposer();
  }
}

/**
 * Send the operator's guidance into the work that is already happening.
 *
 * A worker steer is invisible in the Architect's transcript — the worker has its
 * own session — so the run trace carries the line (see `run.steer`). An Architect
 * steer is a real user message in the conversation it is working in, and comes
 * back through `loadMessages` with the `[steer]` marker stripped by the renderer.
 */
async function sendSteer(text, files, target) {
  const input = $('promptInput');
  // The chat this steer belongs to. A project switch can land while the POST is in
  // flight; the painted post and its answer id must stay with this session's store,
  // not follow `state.sessionId` into the chat the operator moved to.
  const sessionId = state.sessionId;
  const steer = steerStore(sessionId);
  clearModeNote();
  // The line is painted the moment the operator presses Steer, before the request.
  // The engine's steer prompt does not come back until the model reaches its next
  // step, so waiting for the answer left the chat unchanged for minutes — and with
  // only an attachment there was no sentence to notice missing, which is why it
  // read as a lost steer rather than a late one. `pending` is the breath; it ends
  // when the server says the model has taken the turn.
  let painted = null;
  let paintedTrace = null;
  let post = null;
  const chips = (files || []).map((f) => ({ name: f.name, mime: f.mime }));
  if (target?.kind === 'worker') {
    const trace = traceOf(currentRun());
    if (trace) {
      paintedTrace = trace;
      painted = {
        at: Date.now(),
        steer: true,
        text: steerLine(text),
        pending: true,
        files: chips,
      };
      trace.notes.push(painted);
      if (trace.notes.length > 60) trace.notes.splice(0, trace.notes.length - 60);
    }
  } else {
    // The engine only writes the operator's words into the transcript when it
    // delivers them, so the page paints the sentence now and keeps it until the
    // real message arrives (see loadMessages). No trailing space on a file-only
    // steer: that is the form the engine echoes back.
    post = {
      id: `local-steer-${Date.now()}`,
      type: 'user',
      // The server stamps the marker with the sending time; the local copy is painted
      // before that answer arrives, so it carries the same shape with the page's own
      // clock. The echo is matched on the sentence, so the two stamps need not agree.
      text: text ? `[steer ${new Date().toTimeString().slice(0, 8)}] ${text}` : `[steer ${new Date().toTimeString().slice(0, 8)}]`,
      created: Date.now(),
      pending: true,
      // The picture is part of the sentence here too: the chip is drawn from the
      // same files the send carried, so a steer reads exactly like a message.
      files: chips,
      _files: files.map((f) => ({ name: f.name, mime: f.mime, data: f.data })),
    };
    // Not a message: the transcript draws pending steers at the end itself, so a steer
    // can never be sorted into the middle of a turn and then move (9 Dec).
    steer.pending.push(post);
  }
  renderTranscript();
  scrollChatToEnd();

  // The line is on screen, so the box can let go of the draft. If the server
  // refuses it, the draft comes back rather than being eaten by a failed steer.
  const draft = { text, files };
  input.value = '';
  autoGrow(input);
  state.attachments = [];
  renderAttachments();
  try {
    const sent = await api('POST', `/api/sessions/${encodeURIComponent(sessionId)}/steer`, {
      text,
      files: files.map((f) => ({ name: f.name, mime: f.mime, data: f.data })),
    });
    if (painted) {
      // The runner's saved copies replace the name-only chips, so the hover works
      // as it does anywhere. The line stays pending until the worker reports that
      // the model reached it (run.steer delivered).
      if (Array.isArray(sent?.files) && sent.files.length) painted.files = sent.files;
      if (state.sessionId === sessionId) renderTranscript();
    }
    // The inbox id is the handle for taking it back. Kept on the painted line so the ✕
    // knows what to withdraw, and dropped when the echo arrives (12 Dec).
    if (post && sent?.inboxID) {
      post.inboxID = String(sent.inboxID);
      if (state.sessionId === sessionId) renderTranscript();
    }
    // An Architect steer stays pending here even after the request returns. The
    // request is an acknowledgement, not proof of the read: the engine's own
    // `[steer]` message is that proof, and loadMessages moves the line when it
    // sees it. (26 Nov: the request came back while the previous tool was still
    // streaming, so opening the next post here moved the steer too early.)
    if (sent?.target !== 'worker' && state.sessionId === sessionId) {
      await wired.loadMessages();
      scrollChatToEnd();
    }
  } catch (err) {
    // The line was a promise, and the promise was refused: take it back off rather
    // than leave a sentence that no worker ever read.
    if (painted) {
      // The trace the line was painted into, not whichever run is on screen now: a
      // project switch during the request must not strand the failed line on the old
      // trace (or try to remove it from the new project's).
      const at = paintedTrace ? paintedTrace.notes.indexOf(painted) : -1;
      if (at >= 0) paintedTrace.notes.splice(at, 1);
    }
    if (post) {
      steer.pending = steer.pending.filter((m) => m !== post);
    }
    if (state.sessionId === sessionId) renderTranscript();
    // Only restore if they have not typed or attached something new meanwhile.
    if (state.sessionId === sessionId && !input.value.trim() && !state.attachments.length) {
      input.value = draft.text;
      state.attachments = draft.files;
      renderAttachments();
      autoGrow(input);
    }
    if (err.status === 409 && err.body?.notBusy) {
      return;
    }
    toast('Steer Not Sent', err.message || 'The message did not reach the work.');
  } finally {
    if (state.sessionId === sessionId) renderComposer();
  }
}



/**
 * The attachments of a sent message, in the composer's own shape.
 *
 * The engine keeps the bytes on the operator's message (`raw.files[].data`), not
 * just the name the transcript shows. A message echoed locally before the
 * reload has them on `_files`. A file that somehow has no bytes is skipped
 * rather than attached empty — an empty attachment would be worse than none.
 */
function messageAttachments(message) {
  const raw = Array.isArray(message?.raw?.files) ? message.raw.files : [];
  const local = Array.isArray(message?._files) ? message._files : [];
  const files = raw.length ? raw : local;
  const out = [];
  for (const [index, file] of files.entries()) {
    let data = String(file?.data || '');
    let mime = String(file?.mime || 'application/octet-stream');
    // A `data:` URI is the other shape the engine may carry.
    if (!data && typeof file?.uri === 'string' && file.uri.startsWith('data:')) {
      const comma = file.uri.indexOf(',');
      if (comma >= 0) {
        mime = file.uri.slice(5, comma).split(';')[0] || mime;
        data = file.uri.slice(comma + 1);
      }
    }
    if (!data) continue;
    out.push({
      id: `reuse-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 6)}`,
      name: String(file?.name || `attachment-${index + 1}`),
      mime,
      size: Math.floor((data.length * 3) / 4),
      data,
    });
  }
  return out;
}

/**
 * Put a sent message back in the composer.
 *
 * The text replaces an empty box and is appended to a draft, so clicking Reuse
 * cannot silently throw away something the operator was already writing. The
 * attachments follow the same rule and stop at the message's total-size budget.
 */
export function reuseMessage(messageId) {
  const message = state.messages.find((m) => m.id === messageId && m.type === 'user');
  if (!message) return;
  const input = $('promptInput');
  if (!input) return;

  const text = String(message.text || '');
  const files = messageAttachments(message);
  const draft = input.value;
  if (!draft.trim()) input.value = text;
  else if (!draft.endsWith(text)) input.value = `${draft.replace(/\s+$/, '')}\n\n${text}`;
  autoGrow(input);

  const room = Math.max(0, ATTACH_MAX_COUNT - state.attachments.length);
  const taken = new Set(state.attachments.map((f) => `${f.name}\u0000${f.size}`));
  let used = attachmentBytes();
  const accepted = [];
  for (const file of files) {
    if (accepted.length >= room) break;
    if (taken.has(`${file.name}\u0000${file.size}`)) continue;
    if (file.size > ATTACH_MAX_BYTES) continue;
    if (used + file.size > ATTACH_TOTAL_BYTES) break;
    accepted.push(file);
    used += file.size;
  }
  if (accepted.length) state.attachments = [...state.attachments, ...accepted];
  renderAttachments();

  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}


/** Read a picked file into the shape the message needs. */function readFileAsAttachment(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`could not read ${file.name}`));
    reader.onload = () => {
      const url = String(reader.result || '');
      const comma = url.indexOf(',');
      resolve({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name: file.name,
        mime: file.type || 'application/octet-stream',
        size: file.size,
        data: comma >= 0 ? url.slice(comma + 1) : '',
      });
    };
    reader.readAsDataURL(file);
  });
}

// One message may carry up to 48 MB in total (8 MB per file); the 24-file count
// is only a sanity cap so the strip cannot become a wall. Pasted data follows the
// same rules. A paste longer than ten lines (or 1,200 characters) becomes a text
// file instead of a wall in the box — the operator's DeepSeek-style cutoff.
const ATTACH_MAX_BYTES = 8 * 1024 * 1024;
export const ATTACH_TOTAL_BYTES = 48 * 1024 * 1024;
const ATTACH_MAX_COUNT = 24;
const PASTE_TEXT_MAX_LINES = 10;
const PASTE_TEXT_MAX_CHARS = 1200;

/** What the waiting attachments already weigh, in bytes. */
function attachmentBytes(list = state.attachments) {
  return (list || []).reduce((total, file) => total + (Number(file?.size) || 0), 0);
}

/** Is this paste better as a file than as text in the box? */
function pasteIsLarge(text) {
  if (!text) return false;
  const lines = text.split(/\r\n|\r|\n/).length;
  return lines > PASTE_TEXT_MAX_LINES || text.length > PASTE_TEXT_MAX_CHARS;
}

/** The in-memory text file a large paste becomes. No disk, so nothing to clean. */
function pastedTextFile(text) {
  const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '-');
  const taken = new Set((state.attachments || []).map((a) => a.name));
  let name = `pasted-text-${stamp}.txt`;
  let n = 2;
  while (taken.has(name)) name = `pasted-text-${stamp}-${n++}.txt`;
  return new File([text], name, { type: 'text/plain' });
}

/** Add files to the composer, with the size and count rules the picker uses. */
export async function addAttachmentFiles(files) {
  const added = await addFilesToList(state.attachments, files);
  if (added) {
    namePasted(state.attachments);
    renderAttachments();
  }
  return added;
}

/**
 * The same rules for any attachment strip: the composer's, and the question
 * panel's. A file that is too large, too many, or past the total budget is
 * refused with a toast; the rest still go. Never throws.
 */
export async function addFilesToList(target, files) {
  const list = target || [];
  let added = 0;
  let used = attachmentBytes(list);
  for (const file of files || []) {
    if (!file) continue;
    if (file.size > ATTACH_MAX_BYTES) {
      toast('File Too Large', `${file.name || 'That file'} is ${fmtBytes(file.size)}; the limit is 8 MB per file.`);
      continue;
    }
    if (list.length >= ATTACH_MAX_COUNT) {
      toast(
        'Too Many Files',
        `${ATTACH_MAX_COUNT} attachments is the limit for one message. The total size is the real limit; this is only the count cap.`,
      );
      break;
    }
    if (used + file.size > ATTACH_TOTAL_BYTES) {
      toast(
        'Attachments Too Large',
        `One message can carry ${fmtBytes(ATTACH_TOTAL_BYTES)} in total. This file would take it to ${fmtBytes(used + file.size)}; remove one or send it separately.`,
      );
      break;
    }
    try {
      const attachment = await readFileAsAttachment(file);
      list.push(attachment);
      used += attachment.size;
      added += 1;
    } catch (err) {
      toast('Could Not Read That File', err.message);
    }
  }
  return added;
}

/** The files in a clipboard event, whichever way the browser spells them. */
export function filesFromClipboard(dt) {
  if (!dt) return [];
  const files = [...(dt.files || [])];
  if (files.length) return files;
  for (const item of [...(dt.items || [])]) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile?.();
    if (file) files.push(file);
  }
  return files;
}

/** Can this chat take a dropped file right now? The composer is the same door.
 *  Offline the box is still open to type in, but nothing may be added to a message
 *  the page cannot send, and the paperclip is closed with it. */
export function composerAcceptsFiles() {
  const input = $('promptInput');
  return Boolean(state.sessionId) && Boolean(input) && !input.disabled && !state.compacting
    && state.link !== 'offline';
}

/** Show or hide the chat's drop target. */
function showDropHint(on) {
  const dock = $('chatDock');
  const hint = $('chatDrop');
  if (dock) dock.classList.toggle('is-drop-target', on);
  if (hint) hint.hidden = !on;
}

function hideDropHint() {
  showDropHint(false);
}

/** Does this drag carry files from the operating system? */
export function hasDragFiles(e) {
  return [...(e.dataTransfer?.types || [])].includes('Files');
}

/**
 * The whole chat is a drop target for files.
 *
 * A file dragged from Explorer is the same thing as a file picked with the paperclip
 * or pasted into the box: it is read into memory and travels with the next message.
 * The target is the dock, not the textarea, because the operator is looking at the
 * conversation when they drag — requiring them to hit a one-line box first is the
 * kind of aim the rest of the page does not ask for.
 *
 * It is only live while the composer is: a question or a permission card blocks the
 * same door a paste would go through, and a drop target that accepts a file the
 * chat cannot send would be a lie.
 */
export function installChatDrop() {
  const dock = $('chatDock');
  if (!dock) return;

  dock.addEventListener('dragenter', (e) => {
    if (!hasDragFiles(e)) return;
    e.preventDefault();
    if (composerAcceptsFiles()) showDropHint(true);
  });

  dock.addEventListener('dragover', (e) => {
    if (!hasDragFiles(e)) return;
    // Without this the WebView2 navigates to the dropped file and the app is gone.
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = composerAcceptsFiles() ? 'copy' : 'none';
  });

  dock.addEventListener('dragleave', (e) => {
    if (!hasDragFiles(e)) return;
    // Crossing from the transcript to the composer is not leaving the chat.
    if (e.relatedTarget && dock.contains(e.relatedTarget)) return;
    hideDropHint();
  });

  dock.addEventListener('drop', async (e) => {
    if (!hasDragFiles(e)) return;
    e.preventDefault();
    hideDropHint();
    if (!composerAcceptsFiles()) {
      if (state.link !== 'offline') {
        toast(
          'Chat Is Not Taking Files',
          state.sessionId
            ? 'Answer the question or permission on screen first.'
            : 'Open a project chat first.',
        );
      }
      return;
    }
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length) return;
    const added = await addAttachmentFiles(files);
    if (!added) return;
    $('promptInput')?.focus();
  });

  // Leaving the window without dropping, and a cancelled drag, both put the target
  // away; otherwise it would stay lit over a chat that is no longer being dragged to.
  window.addEventListener('dragend', hideDropHint);
  window.addEventListener('blur', hideDropHint);
  // A drop outside the chat is still a file the WebView would navigate to. The
  // page swallows it rather than replacing the app with a picture.
  document.addEventListener('dragover', (e) => {
    if (hasDragFiles(e)) e.preventDefault();
  });
  document.addEventListener('drop', (e) => {
    if (hasDragFiles(e) && !e.target.closest?.('#chatDock')) e.preventDefault();
  });
}

/**
 * Paste anything into the composer.
 *
 * Files and images become attachments; long text becomes a .txt attachment; short
 * text is left to the browser at the caret. Everything is read into memory and
 * travels as base64 with the message — no temp file is written, so there is
 * nothing left to clean up.
 */
export async function onComposerPaste(e) {
  const dt = e.clipboardData;
  if (!dt) return;

  const files = filesFromClipboard(dt);
  if (files.length) {
    e.preventDefault();
    await addAttachmentFiles(files);
    return;
  }

  const text = dt.getData('text/plain');
  if (text && pasteIsLarge(text)) {
    if (state.attachments.length >= ATTACH_MAX_COUNT) {
      // Do not swallow the paste when full: losing the operator's text would be
      // worse than a long box. The toast says why it stayed text.
      toast('Too Many Files', `${ATTACH_MAX_COUNT} attachments is the limit; the text was pasted instead.`);
      return;
    }
    e.preventDefault();
    const size = new Blob([text]).size;
    if (size > ATTACH_MAX_BYTES) {
      toast('Paste Too Large', `That text is ${fmtBytes(size)}; the limit is 8 MB per file.`);
      return;
    }
    if (attachmentBytes() + size > ATTACH_TOTAL_BYTES) {
      toast(
        'Attachments Too Large',
        `One message can carry ${fmtBytes(ATTACH_TOTAL_BYTES)} in total; the text was pasted instead.`,
      );
      return;
    }
    await addAttachmentFiles([pastedTextFile(text)]);
    return;
  }

  // Some apps copy an image as HTML with the bytes in a data: URI and no File.
  if (text) return;
  const html = dt.getData('text/html');
  const match = /<img[^>]+src=["'](data:image\/[a-z0-9.+-]+;base64,[^"']+)["']/i.exec(html || '');
  if (!match) return;
  e.preventDefault();
  try {
    const blob = await (await fetch(match[1])).blob();
    const ext = (blob.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
    await addAttachmentFiles([new File([blob], `pasted-image.${ext}`, { type: blob.type })]);
  } catch (err) {
    toast('Could Not Read The Pasted Image', err.message);
  }
}

/** What is in the box right now: the words and the files waiting to be sent. */
export function boxDraft() {
  return { text: $('promptInput')?.value || '', files: [...(state.attachments || [])] };
}

/**
 * Put a draft in the box: another project's unsent sentence and screenshots.
 *
 * The pair of `boxDraft` — one reads, one writes, and neither knows whose draft
 * it is. `app.js` keeps them per project (web/drafts.js) so switching chats does not
 * cost the operator what they had typed.
 */
export function fillDraft(draft = {}) {
  const input = $('promptInput');
  if (input) {
    input.value = String(draft?.text ?? '');
    autoGrow(input);
  }
  state.attachments = Array.isArray(draft?.files) ? [...draft.files] : [];
  renderAttachments();
}

/**
 * The attachments waiting to be sent, as panels above the box.
 *
 * They sit inside the composer rather than floating over the transcript: the
 * operator's own sketch had them overlaying the chat's last line, and in practice
 * that hides the sentence you are about to send. The strip takes its own row, so
 * nothing is covered and the box does not move when the first file is added.
 */
export function renderAttachments() {
  const strip = $('attachStrip');
  if (!strip) return;
  const list = state.attachments || [];
  strip.hidden = list.length === 0;
  const chips = list
    .map(
      (f) => {
        const image = /^image\//i.test(f.mime);
        const text = !image && isTextAttachment(f);
        // A picture or pasted text says more than its name, so the chip carries the
        // bytes for a preview; anything else keeps the tooltip that already showed
        // its name. No native title on previewable chips: it would cover the preview.
        const preview = image ? ' data-image="1"' : text ? ' data-text-preview="1"' : '';
        const tip = image || text ? '' : ` title="${esc(f.name)} · ${fmtBytes(f.size)}"`;
        return `<span class="attach-chip" data-attach="${esc(f.id)}"${preview}${tip}>
        <span class="attach-name">${esc(shortName(f.name))}</span>
        <button type="button" class="attach-x" data-detach="${esc(f.id)}" title="Remove ${esc(f.name)}" aria-label="Remove ${esc(f.name)}">✕</button>
      </span>`;
      },
    )
    .join('');
  // The total is the number that matters now that the count is only a sanity
  // cap; it sits under the chips rather than beside them so it never competes
  // with a filename.
  const total = `<span class="attach-total">${list.length} file${list.length === 1 ? '' : 's'} · ${fmtBytes(
    attachmentBytes(list),
  )} of ${fmtBytes(ATTACH_TOTAL_BYTES)}</span>`;
  strip.innerHTML = `${chips}${total}`;
}

/**
 * The content behind an attachment chip, on hover.
 *
 * One box for both pictures and pasted text, in the composer's attachments, the
 * conversation and a steer. The picture uses the panel's room (the operator asked
 * for previews that open up to the chat panel's width or height); text is a readable
 * pane capped in both dimensions, wrapping words and scrolling when it is longer.
 *
 * The frame is the **chat panel**, not the window and not the chip. A thumbnail beside
 * a chip was too small to read a screenshot in, and one anchored to a chip is anchored
 * to something that moves: a streaming turn scrolls the chat under the pointer, which
 * closes a chip-anchored preview before it can be looked at (the report was a steer
 * whose preview only appeared once the line had scrolled up). Anchored to the panel it
 * stays put, and a scroll only re-places it.
 */
export function showAttachPreview(id) {
  const f = (state.attachments || []).find((a) => a.id === id);
  if (!f) return;
  if (isTextAttachment(f)) {
    showInlineTextPreview({ kind: 'attach', id }, `attach:${id}`, f.data, f.name);
    return;
  }
  previewFor({ kind: 'attach', id }, `data:${f.mime};base64,${f.data}`, f.name);
}

/** The chip the open preview belongs to: re-found after a re-render, never held. */
let previewAnchor = null;
let previewTimer = 0;
// What the box is already showing. A live turn rebuilds the transcript dozens of times a
// minute, so a hover over the same chip arrives again and again; assigning `img.src` each
// time made the browser decode the picture again from nothing, and the box sat there with
// its name and an empty frame while a full-page screenshot loaded (2 Dec). The bytes in
// an attachment are fixed, so those need one load only. A /api/image URL names a project
// file, and that file can be rewritten at the same path between turns (20 Dec: the armor
// card preview); that URL must be checked again when the preview reopens. The fresh URL
// carries a request nonce because the old decoded picture otherwise stays in the element.
let previewSrc = '';
let previewLoading = false;
let previewRequest = 0;
let previewCheckedAt = 0;
const PREVIEW_RECHECK_MS = 1000;
let previewKind = '';
let previewTextKey = '';
let previewTextValue = null;
let previewTextSrc = '';
let previewTextLoading = false;
let previewTextHovered = false;
let previewTextLeaveTimer = 0;
const TEXT_PREVIEW_LEAVE_MS = 800;

/** The chat panel's own room, with a small inset so the preview never touches an edge. */
function previewFrame() {
  const dock = document.getElementById('chatDock');
  const r = dock ? dock.getBoundingClientRect() : null;
  const pad = 10;
  if (!r || r.width < 240 || r.height < 200) {
    // No measurement (a page not laid out yet, a test): fall back to the window, still
    // large, and never a negative box.
    return {
      left: 8,
      top: 8,
      width: Math.max(320, window.innerWidth - 16),
      height: Math.max(240, window.innerHeight - 16),
    };
  }
  return { left: r.left + pad, top: r.top + pad, width: r.width - pad * 2, height: r.height - pad * 2 };
}

/**
 * Turn the one preview box into a bounded reading pane for pasted text.
 *
 * Width follows the chat panel up to a comfortable reading measure; height is capped
 * inside the panel, and the <pre> scrolls both on its own when the paste is longer.
 * The box becomes interactive for text (so its scrollbar and scroll wheel work) and
 * goes back to click-through for a picture.
 */
function prepareTextBox(anchor, name) {
  const box = $('attachPreview');
  const img = $('attachPreviewImg');
  const text = $('attachPreviewText');
  const label = $('attachPreviewName');
  if (!box || !img || !text || !label) return null;
  clearTimeout(previewTextLeaveTimer);
  previewTextLeaveTimer = 0;
  if (previewLoading) previewSrc = '';
  previewLoading = false;
  previewKind = 'text';
  previewAnchor = anchor;
  img.onload = null;
  img.onerror = null;
  img.style.maxWidth = '';
  img.style.maxHeight = '';
  img.hidden = true;
  box.classList.add('is-text');
  text.hidden = false;
  const frame = previewFrame();
  const vw = Math.max(320, window.innerWidth);
  const vh = Math.max(240, window.innerHeight);
  const width = Math.max(180, Math.min(frame.width - 16, Math.floor(vw * 0.92) - 20, 720));
  const maxHeight = Math.max(120, Math.min(frame.height - 72, Math.floor(vh * 0.7), 560));
  box.style.width = `${width}px`;
  text.style.maxHeight = `${maxHeight}px`;
  label.textContent = name || '';
  return { box, text, label };
}

/** Paint one decoded (or failed) text pane. Short text needs no scrollbar. */
function showTextValue(anchor, value, name) {
  const parts = prepareTextBox(anchor, name);
  if (!parts) return;
  const { box, text, label } = parts;
  previewTextLoading = false;
  text.textContent = value.text || '(empty text)';
  text.scrollTop = 0;
  text.scrollLeft = 0;
  label.textContent = value.truncated
    ? `${name || 'pasted text'} — showing the first ${value.text.length} of ${value.chars} characters`
    : name || '';
  box.hidden = false;
  placePreviewBox();
}

/**
 * Open a pasted text attachment whose bytes are still on the composer or message.
 *
 * The same chip is re-hovered on every transcript redraw while a turn streams. If
 * its preview is already open, keep it (and the operator's scroll position) rather
 * than rebuilding the pane. The one-slot cache also makes reopening cheap.
 */
function showInlineTextPreview(anchor, key, data, name) {
  const box = $('attachPreview');
  clearTimeout(previewTextLeaveTimer);
  previewTextLeaveTimer = 0;
  if (box && !box.hidden && previewKind === 'text' && previewTextKey === key && previewTextValue) {
    previewAnchor = anchor;
    placePreviewBox();
    return;
  }
  previewRequest += 1;
  const cached = previewTextKey === key ? previewTextValue : null;
  const value = cached || previewTextFromBase64(data);
  previewTextKey = value ? key : '';
  previewTextValue = value;
  previewTextSrc = '';
  previewTextLoading = false;
  if (!value) {
    showTextValue(
      anchor,
      { text: 'This pasted text could not be read.', chars: 0, truncated: false },
      name,
    );
    return;
  }
  showTextValue(anchor, value, name);
}

/** Open a saved text attachment through `/api/text`, safely and only when asked. */
function showUrlTextPreview(anchor, url, name) {
  const box = $('attachPreview');
  if (!box || !url) return;
  clearTimeout(previewTextLeaveTimer);
  previewTextLeaveTimer = 0;
  if (previewKind === 'text' && previewTextSrc === url) {
    if (previewTextLoading || !box.hidden) {
      previewAnchor = anchor;
      if (!box.hidden) placePreviewBox();
      return;
    }
  }
  previewRequest += 1;
  const request = previewRequest;
  previewTextKey = '';
  previewTextValue = null;
  previewTextSrc = url;
  previewTextLoading = true;
  const parts = prepareTextBox(anchor, name);
  if (!parts) return;
  box.hidden = true;
  const failure = (status) => {
    if (status === 404) return 'the file is not there any more';
    if (status === 403) return 'the harness will not show that file';
    return 'could not be loaded';
  };
  fetch(url, { cache: 'no-store' })
    .then(async (res) => {
      if (request !== previewRequest) return null;
      return res.ok ? { value: clipPreviewText(await res.text()) } : { why: failure(res.status) };
    })
    .then((result) => {
      if (!result || request !== previewRequest) return;
      previewTextLoading = false;
      showTextValue(
        anchor,
        result.value || { text: result.why, chars: 0, truncated: false },
        name,
      );
    })
    .catch(() => {
      if (request !== previewRequest) return;
      previewTextLoading = false;
      showTextValue(anchor, { text: failure(0), chars: 0, truncated: false }, name);
    });
}

/** Show one picture, as large as the conversation allows. */
function previewFor(anchor, src, name) {
  const box = $('attachPreview');
  const img = $('attachPreviewImg');
  const text = $('attachPreviewText');
  const label = $('attachPreviewName');
  if (!box || !img || !label || !src) return;
  clearTimeout(previewTextLeaveTimer);
  previewTextLeaveTimer = 0;
  if (previewKind === 'text') previewRequest += 1;
  previewKind = 'image';
  previewTextKey = '';
  previewTextValue = null;
  previewTextSrc = '';
  previewTextLoading = false;
  box.classList.remove('is-text');
  box.style.width = '';
  if (text) {
    text.hidden = true;
    text.textContent = '';
    text.style.maxHeight = '';
  }
  img.hidden = false;
  previewAnchor = anchor;
  const frame = previewFrame();
  // The name line takes its own row under the picture, so the picture gets the rest.
  //
  // The inline size is also clamped to the box's own CSS cap (92vw, 1200px wide; 88vh
  // tall). An inline `max-width` outranks the stylesheet, so a 1440p screenshot in a
  // panel wider than 1200 got a 1400px image inside a 1200px box and spilled over the
  // screen edge (9 Dec).
  const vw = Math.max(320, window.innerWidth);
  const vh = Math.max(240, window.innerHeight);
  const imageWidth = Math.max(160, Math.min(frame.width - 16, Math.floor(vw * 0.92) - 18, 1182));
  const imageHeight = Math.max(120, Math.min(frame.height - 46, Math.floor(vh * 0.88) - 18));
  img.style.maxWidth = `${imageWidth}px`;
  img.style.maxHeight = `${imageHeight}px`;
  label.textContent = name || '';
  // A picture that is already decoded appears at once. A new one is shown when its bytes
  // are in — an empty frame with a title is what the operator photographed, and it reads
  // as a picture that never arrives (2 Dec).
  const projectFile = src.startsWith('/api/image?');
  const same = previewSrc === src;
  if (same && previewLoading) {
    if (!box.hidden) placePreviewBox();
    return;
  }
  if (same && (!projectFile || (box.hidden === false && Date.now() - previewCheckedAt < PREVIEW_RECHECK_MS))) {
    box.hidden = false;
    placePreviewBox();
    return;
  }
  previewSrc = src;
  previewLoading = true;
  previewCheckedAt = Date.now();
  const request = (previewRequest += 1);
  const show = () => {
    if (request !== previewRequest) return;
    previewLoading = false;
    box.hidden = false;
    placePreviewBox();
  };
  img.onload = show;
  img.onerror = () => {
    if (request !== previewRequest) return;
    previewLoading = false;
    // Say which kind of nothing this is. A chip outlives its file: a model's own tidy-up
    // can delete `.project/shots`, and then the picture behind an old answer is gone —
    // "could not be loaded" left the operator asking whether the message was too old for
    // the page (2 Dec). The route's status is the answer.
    const said = (why) => {
      label.textContent = name ? `${name} — ${why}` : why;
      show();
    };
    Promise.resolve()
      .then(() => fetch(src))
      .then((res) => {
        if (res.status === 404) said('the file is not there any more');
        else if (res.status === 403) said('the harness will not show that file');
        else said('could not be loaded');
      })
      .catch(() => said('could not be loaded'));
  };
  // The server already sends no-store. A changing URL is still needed: the preview <img>
  // keeps its old decoded bitmap when handed the same src after the file was overwritten.
  img.src = projectFile ? `${src}&_preview=${Date.now()}-${request}` : src;
}

/** Centre the open preview in the chat panel. */
function placePreviewBox() {
  const box = $('attachPreview');
  if (!box || box.hidden) return;
  const frame = previewFrame();
  const b = box.getBoundingClientRect();
  const left = Math.round(frame.left + Math.max(0, (frame.width - b.width) / 2));
  const top = Math.round(frame.top + Math.max(0, (frame.height - b.height) / 2));
  box.style.left = `${left}px`;
  box.style.top = `${top}px`;
}

export function hideAttachPreview() {
  const box = $('attachPreview');
  if (!box) return;
  box.hidden = true;
  previewAnchor = null;
  previewRequest += 1;
  clearTimeout(previewTextLeaveTimer);
  previewTextLeaveTimer = 0;
  previewTextHovered = false;
  previewKind = '';
  previewTextSrc = '';
  previewTextLoading = false;
  box.classList.remove('is-text');
  box.style.width = '';
  if (previewLoading) previewSrc = '';
  previewLoading = false;
  const img = $('attachPreviewImg');
  if (img) {
    img.onload = null;
    img.onerror = null;
    img.style.maxWidth = '';
    img.style.maxHeight = '';
    img.hidden = false;
  }
  const text = $('attachPreviewText');
  if (text) {
    text.hidden = true;
    text.textContent = '';
    text.style.maxHeight = '';
    text.scrollTop = 0;
    text.scrollLeft = 0;
  }
}

// When the chat last moved under the pointer. A mouseout inside this window is the
// floor moving, not the operator leaving: a streaming turn scrolls the transcript
// dozens of times a second, and closing on each one made the preview unreadable.
let lastPreviewMove = 0;
const PREVIEW_MOVE_GRACE_MS = 400;

/** The preview is still owed a reason to close: the chat moved, not the pointer. */
export function previewDeparture() {
  const box = $('attachPreview');
  if (!box || (box.hidden && !(previewKind === 'text' && previewTextLoading))) return;
  if (previewKind === 'text') {
    // A text preview owns a scrollbar and selectable words. Give the pointer time to
    // travel from the chip into the pane; entering the pane cancels this timer.
    clearTimeout(previewTextLeaveTimer);
    previewTextLeaveTimer = setTimeout(() => {
      previewTextLeaveTimer = 0;
      const open = $('attachPreview');
      if (!open || previewTextHovered) return;
      if (open.hidden && !(previewKind === 'text' && previewTextLoading)) return;
      hideAttachPreview();
    }, TEXT_PREVIEW_LEAVE_MS);
    previewTextLeaveTimer.unref?.();
    return;
  }
  if (Date.now() - lastPreviewMove < PREVIEW_MOVE_GRACE_MS) {
    // The chat moved under a still pointer. Keep the picture, keep it centred.
    placePreviewBox();
    return;
  }
  hideAttachPreview();
}

/**
 * Keep the preview on the panel as the chat moves, and close it when the operator
 * leaves.
 *
 * It is shown on hover and closed on `mouseleave`, and a mouseleave is only dispatched
 * when the pointer *moves* — so on 10 Nov a picture stayed open with its chip scrolled
 * long gone. Closing on every scroll fixed that and broke the other half: a streaming
 * turn scrolls by itself, so the preview flashed out before it could be read (the
 * operator's steer report, 29 Nov). Both are handled here: a scroll re-places the
 * preview and records the moment, and a departure inside the grace window is the
 * scroll, not the operator.
 *
 * Capture on the scroll listener because the transcript is its own scroller: scroll
 * does not bubble, so a listener on `window` would miss the one scroller that matters.
 */
export function installPreviewDismiss() {
  const moved = () => {
    const box = $('attachPreview');
    if (!box || box.hidden) return;
    lastPreviewMove = Date.now();
    placePreviewBox();
  };
  window.addEventListener('scroll', moved, { capture: true, passive: true });
  window.addEventListener('wheel', moved, { passive: true });
  // A resize or a layout change moves the chip without a scroll event at all.
  window.addEventListener('resize', moved, { passive: true });
  // Escape closes it. A click elsewhere closes a picture or text preview as before;
  // a click inside a text preview is for selecting words or dragging its scrollbar.
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideAttachPreview(); });
  document.addEventListener('pointerdown', (e) => {
    const box = $('attachPreview');
    if (previewKind === 'text' && box && box.contains?.(e.target)) return;
    hideAttachPreview();
  }, true);
  const box = $('attachPreview');
  if (box) {
    box.addEventListener('mouseenter', () => {
      if (previewKind !== 'text') return;
      previewTextHovered = true;
      clearTimeout(previewTextLeaveTimer);
      previewTextLeaveTimer = 0;
    });
    box.addEventListener('mouseleave', () => {
      if (previewKind !== 'text') return;
      previewTextHovered = false;
      previewDeparture();
    });
  }
}

/** Where the route reads a chat chip's picture from: inside the open project,
 *  never a path the page made up. The server checks the folder again. */
function chatImageUrl(chip) {
  // An attached picture: the bytes are on the message's own record, so the chip
  // carries the message id and the file's index instead of a second base64 copy.
  const msgId = chip?.dataset?.msg;
  if (msgId) {
    const message = state.messages.find((m) => m.id === msgId);
    const image = attachmentImage(message, Number(chip.dataset.file || 0));
    return image ? `data:${image.mime};base64,${image.data}` : '';
  }
  const project = currentProject();
  const dir = project?.directory;
  // An invisible character in the link is generation noise, not a different file (8 Dec).
  const rel = cleanImageSrc(chip?.dataset?.src).replace(/^[\\/]+/, '');
  return projectImageUrl(dir, rel);
}

/** The content behind a chat chip: a picture or a pasted text, in the shared preview. */
export function showChatImagePreview(chip) {
  if (chip?.dataset?.textPreview) {
    const name = chip?.dataset?.alt || '';
    const msgId = String(chip?.dataset?.msg || '');
    const index = Number(chip?.dataset?.file || 0);
    if (msgId) {
      const message = state.messages.find((m) => m.id === msgId);
      const text = attachmentText(message, index);
      if (!text) return;
      showInlineTextPreview({ kind: 'msg', msgId, index }, `msg:${msgId}:${index}`, text.data, name || text.name);
      return;
    }
    const project = currentProject();
    const rel = cleanImageSrc(chip?.dataset?.src).replace(/^[\\/]+/, '');
    const url = projectTextUrl(project?.directory, rel);
    if (!url) return;
    showUrlTextPreview({ kind: 'src', src: rel }, url, name || rel.split('/').pop() || '');
    return;
  }
  const src = chatImageUrl(chip);
  if (!src) return;
  const msgId = String(chip?.dataset?.msg || '');
  const anchor = msgId
    ? { kind: 'msg', msgId, index: Number(chip?.dataset?.file || 0) }
    : { kind: 'src', src: String(chip?.dataset?.src || '') };
  const name = chip?.dataset?.alt || String(chip?.dataset?.src || '').split('/').pop() || '';
  previewFor(anchor, src, name);
}

/** Put the newest message in view, and the cards above it.
 *
 *  Two scrollers can both be live: the transcript scrolls itself, and in the narrow
 *  layout the *page* scrolls as well (one column). The transcript goes to its end,
 *  and the page goes to the top of the role cards — so sending shows the newest
 *  message *and* the cards the work will appear in. In the wide layout the page does
 *  not scroll, so only the transcript moves.
 */
function scrollChatToEnd(smooth = true) {
  const el = chatScroller();
  if (el) {
    if (smooth) animateScroll(el, el.scrollHeight, 220);
    else el.scrollTop = el.scrollHeight;
  }
  const cards = $('topologyWrap');
  if (!cards) return;
  if (document.documentElement.scrollHeight <= window.innerHeight + 2) return;
  const to = Math.max(0, window.scrollY + cards.getBoundingClientRect().top - 8);
  if (smooth) animateScroll(null, to, 220);
  else window.scrollTo(0, to);
}

// A conversation is the project's. With nothing open there is nothing to send
// to: the landing panel asks for a project instead.
async function ensureSession() {
  if (state.sessionId) return state.sessionId;
  throw new Error('open a project first');
}

export async function interrupt() {
  // One request stops the project. The first press is graceful: the AI finishes
  // the step it is in and ends. The second press — or a press while a card is
  // waiting, where there is no step to finish — is the old immediate cut.
  if (!state.sessionId) return;
  const hard = state.stopping || state.busyInfo?.state === 'waiting';
  try {
    if (hard) {
      // Cut now. The page does not announce "Stopped" here: the server does, when
      // the project is really quiet (`stop.done`). Saying it on the click is how a
      // stop that did not take still looked successful.
      await api('POST', `/api/sessions/${encodeURIComponent(state.sessionId)}/interrupt`);
      state.stopping = true;
      // The second press is "stop now". The page records it so the turn's end does not
      // close the operator's folds or redraw over what they are reading
      // (`closeReasoningFolds` in app.js).
      //
      // It does not freeze the chat. A repeated Stop is the operator telling the work to
      // end, not asking for the conversation to stand still: freezing it here meant the
      // chat quietly stopped being the chat — a yellow glow, "Chat paused · N updates
      // waiting", and nothing new on screen until they found Continue (21 Nov).
      state.hardStop = true;
    } else {
      const r = await api('POST', `/api/sessions/${encodeURIComponent(state.sessionId)}/stop`);
      state.stopping = Boolean(r?.stopping);
    }
    renderComposer();
    // The engine takes a moment to close the turns; refresh once now and again
    // after it has had time, so a stop that did not take does not hide the button.
    wired.refreshPending();
    setTimeout(refreshPending, 1500);
  } catch (err) {
    if (!hard && err.status === 409 && err.body?.waiting) {
      // A card is waiting: there is no step to finish. Stop it now.
      try {
        await api('POST', `/api/sessions/${encodeURIComponent(state.sessionId)}/interrupt`);
        state.stopping = false;
        renderComposer();
        wired.refreshPending();
        return;
      } catch { /* fall through to the toast below */ }
    }
    toast('Stop failed', err.message);
  }
}

/** The upper-right notice and the red glow while a stop is running. The server
 *  says whether one is in force, and whether it has stopped taking effect. */
function renderStopState() {
  const notice = $('stopNotice');
  if (notice) notice.hidden = !state.stopping;
  document.body.classList.toggle('is-stopping', state.stopping);
  const text = $('stopNoticeText');
  if (text) {
    text.textContent = state.stoppingReason
      ? `Still running — ${state.stoppingReason}. Click Stop again to cut it now.`
      : 'The AI will finish this step, then stop. Click Stop again to stop now.';
  }
  const btn = $('stopBtn');
  if (btn) {
    btn.classList.toggle('is-stopping', state.stopping);
    btn.title = state.stopping
      ? state.stoppingReason
        ? `Still running — ${state.stoppingReason}. Click again to cut it now.`
        : 'Stopping — the AI is finishing this step. Click again to stop immediately.'
      : 'Stop the current run';
  }
}

/** Interrupt any session, from the rail — the way out of a stalled run. */
export async function interruptSession(sessionId) {
  try {
    await api('POST', `/api/sessions/${encodeURIComponent(sessionId)}/interrupt`);
    state.busySessions.delete(sessionId);
    state.busySince.delete(sessionId);
    wired.renderTree();
    wired.refreshPending();
  } catch (err) {
    toast('Could not interrupt', err.message);
  }
}

/** Can the browser size the composer from its text? Chrome 123 and later do, which
 *  is every WebView2 this app runs in. */
const fieldSized = typeof CSS !== 'undefined' && CSS.supports('field-sizing', 'content');

/**
 * The composer grows with what is typed in it, up to the ceiling the stylesheet
 * sets. Where the browser can do that itself (`field-sizing: content`) this clears
 * any inline height and stops — an inline height wins over the browser's own.
 *
 * The old way of measuring, `height:auto` → read `scrollHeight` → write it back,
 * looked harmless and was not. Between the two writes the composer is one line
 * tall, so the transcript above it is a line taller; the browser clamps the chat's
 * scroll offset to the shorter distance that taller box can now scroll, and the
 * clamp is *not* undone when the composer gets its height back. Measured on a
 * 131-message transcript: offset 3143 (the end) → 3110 while the box was 33px
 * short → still 3110 after it was restored, and still 3110 half a second later.
 * So typing past the first wrap left the conversation one line short of the end,
 * and the next thing that pinned the end (a render, a stream frame) put it back:
 * the small up-and-down the operator saw while typing, once per wrap and again
 * whenever something re-settled the chat.
 *
 * Engines without `field-sizing` go through that measurement still, with the
 * chat's offset held across it so the transient cannot clamp it.
 */
export function autoGrow(el) {
  if (!el) return;
  if (fieldSized) {
    if (el.style.height) el.style.height = '';
    return;
  }
  const chat = $('transcript');
  const top = chat ? chat.scrollTop : null;
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 150) + 'px';
  if (chat && top !== null && chat.scrollTop !== top) chat.scrollTop = top;
}
