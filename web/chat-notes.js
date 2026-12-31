// The lines the page adds to a chat that are not messages: an alarm, a worker's
// lease, and a failure that has to outlive its toast.
//
// All three are page state kept beside the transcript rather than in it — none of
// them is a message the engine ever sent — and renderTranscript draws them in the
// same place, in the same order. One file because they answer one question: what did
// the harness notice that the conversation does not say?
import { state } from './state.js';
import { esc, hhmmss, parseToolInput } from './format.js';

// Three things this file needs from app.js: which project is on screen, the key that
// identifies a folder, and a role's display name. Wired at boot.
const wired = {
  currentProject: () => null,
  dirKey: (dir) => String(dir || '').toLowerCase(),
  roleLabel: (role) => role,
};

/** Hand this module the three things that live in app.js. Called once, at boot. */
export function chatNotesWiring(fns) {
  Object.assign(wired, fns);
}

/** The alarms that belong in this conversation: this session's, or this project's
 *  when a delegated worker was the one that named the harness. */
export function alarmsHere() {
  const dir = wired.currentProject()?.directory;
  return state.alarms.filter(
    (a) => !a.sessionId || a.sessionId === state.sessionId || (a.dir && dir && wired.dirKey(a.dir) === wired.dirKey(dir)),
  );
}

/**
 * A model touched Synapse itself, said in the chat.
 *
 * Amber, like a compaction, because it is the same kind of news: something the
 * harness noticed about the run rather than a step in it. The command is cut to one
 * line and the full text is in the tooltip and the log — the operator cannot act on
 * it, so what they need is to know it happened, not to read it.
 */
/**
 * What an alarm is called, in the operator's words.
 *
 * It used to be one sentence chosen by testing `what` for "write" or "edit", so
 * every alarm whose text was not literally that — "WROTE INSIDE .project OUTSIDE ITS
 * FOLDER", "CHANGED DURING A WORKER RUN" — was titled "A model named Synapse in a
 * tool call". Beside a file name it read as nonsense, and on 10 Nov the operator
 * asked what these strange white errors were. Each kind now says what it is, and an
 * unknown kind still gets a sentence rather than a shouted constant.
 */
export function alarmTitle(what) {
  const kind = String(what || '').trim();
  if (/^WRITE INSIDE THE HARNESS$/i.test(kind)) return 'Something tried to write inside Synapse';
  if (/OUTSIDE ITS FOLDER/i.test(kind)) return 'A worker wrote outside its own folder';
  if (/CHANGED DURING A WORKER RUN/i.test(kind)) return "Synapse's own files changed while a worker ran";
  // The same diff with no tool call behind it: this repository is edited while runs
  // are live, so the line says what the evidence is instead of implying the worker
  // (13 Nov — four of our own files were announced as tampering).
  if (/CHANGED WITH NO TOOL CALL/i.test(kind)) return 'The harness changed during a run, and no tool call in that run named Synapse';
  if (/shell command naming/i.test(kind)) return 'A model named Synapse in a tool call';
  return kind ? 'The harness noticed something' : 'The harness noticed something';
}

export function renderAlarm(a) {
  if (a.prohibited) {
    // One entry, one line, and the rest behind it. The alarm names the tool and the
    // target; opening it shows the refused call in full and who asked. The harness
    // message that used to follow it said the same thing in a paragraph (12 Nov).
    //
    // The line is cut where the chat ends, never at a character count: a 90-character
    // cap left a third of the pane empty and ended the command mid-word (13 Nov). The
    // summary is `nowrap` with an ellipsis, so the browser does the cutting at the
    // width the operator actually has, and the full text is still in the hover.
    //
    // The fold carries a key, so a render — the thinking pane appending, a poll —
    // puts it back the way the operator left it instead of snapping it shut.
    const target = (a.paths || []).join(' | ');
    const firstLine = target.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
    const who = String(a.note || '');
    const key = `alarm:${Number(a.at) || 0}:${a.action}`;
    const detail = [
      ...(a.paths || []).filter(Boolean).map((p) => `<div class="chat-alarm-call">${esc(String(p))}</div>`),
      who ? `<div class="chat-alarm-who">${esc(who)}</div>` : '',
    ].join('');
    return `<details class="chat-alarm is-prohibited" data-k="${esc(key)}"${state.open.has(key) ? ' open' : ''}>
    <summary title="${esc(`PROHIBITED: ${a.action} ${target}${who ? ` ${who}` : ''}`)}">
      <span class="chat-alarm-mark">⛔</span>
      <span class="chat-alarm-text">PROHIBITED · ${esc(a.action)}${firstLine ? ` · ${esc(firstLine)}` : ''}</span>
    </summary>
    <div class="chat-alarm-body" data-fold-body>${detail || '<div class="chat-alarm-call">no path recorded</div>'}</div>
  </details>`;
  }
  // The amber alarm is the same shape and the same rule: the line runs to the chat's
  // edge and is cut there, and the whole of it is in the title.
  const title = alarmTitle(a.what);
  const detail = (a.paths || []).join(' | ');
  return `<div class="chat-alarm" title="${esc(`${title}: ${detail}${a.note ? ` — ${a.note}` : ''}`)}">
    <span class="chat-alarm-mark">⚠</span>
    <span class="chat-alarm-text">${esc(title)}${detail ? ` · ${esc(detail)}` : ''}</span>
  </div>`;
}

/**
 * A worker's lease: its own estimate of how long a long command will take, with a
 * clock in the chat that counts down. Granted, extended, expired, or ended by the
 * run finishing.
 */
export function noteLease(ev) {
  const key = `${wired.dirKey(ev.dir)}|${ev.task || ''}`;
  // `kind` on a `run.note` is the note's type ("lease"), so the lease's own state
  // arrives as `leaseKind` (granted, extended, expired).
  const what = String(ev.leaseKind || ev.kind || '');
  if (what === 'granted' || what === 'extended') {
    state.leases.set(key, {
      dir: ev.dir || null,
      task: ev.task || '',
      role: ev.role || '',
      until: Number(ev.until) || 0,
      minutes: Number(ev.minutes) || 0,
      reason: String(ev.reason || ''),
      extended: Boolean(ev.extended),
      expired: false,
      at: Date.now(),
    });
  } else if (what === 'expired') {
    const lease = state.leases.get(key);
    if (lease) lease.expired = true;
  }
}

export function leasesHere() {
  const dir = wired.currentProject()?.directory;
  return [...state.leases.values()].filter(
    (lease) => !lease.dir || !dir || wired.dirKey(lease.dir) === wired.dirKey(dir),
  );
}

/** The lease a trace (or the session itself) is holding, by the key `noteLease` wrote. */
export function leaseFor({ dir, task = '' } = {}) {
  return state.leases.get(`${wired.dirKey(dir)}|${task || ''}`) || null;
}

/**
 * The lease a chat's own turn is holding, read from the call that asked for it.
 *
 * A chat turn is not a run, so nothing ever sends a note for its lease: the model calls
 * `synapse-lease_lease`, the card for that call posts like any other tool call, and the
 * timer was simply missing (21 Nov — "it says there's a lease again, I don't see it").
 * The call *is* the lease: minutes from the moment it was made, so the card can count
 * down without the server having to agree with the model about anything.
 *
 * `messages` is the open session's transcript; the newest such call wins, because a
 * second call is an extension.
 */
export function leaseOfMessages(messages, at = 0) {
  let found = null;
  for (const m of Array.isArray(messages) ? messages : []) {
    for (const part of m?.parts || []) {
      if (part?.type !== 'tool' || !/(^|[_:])lease$/i.test(String(part.name || '').trim())) continue;
      const input = parseInput(part.input) || parseInput(part.title) || {};
      const minutes = Number(input.minutes);
      if (!Number.isFinite(minutes) || minutes <= 0) continue;
      const when = Number(part.created) || Number(m.created) || 0;
      if (at && when && when > at) continue;
      found = {
        dir: wired.currentProject()?.directory || null,
        task: '',
        role: '',
        minutes,
        reason: String(input.reason || '').trim().slice(0, 200),
        until: when + minutes * 60_000,
        extended: Boolean(found),
        expired: false,
        at: when,
      };
    }
  }
  if (!found) return null;
  found.expired = Boolean(found.until) && found.until <= Date.now();
  return found;
}

/** A tool part's arguments arrive as an object, JSON, or an MCP query string. */
function parseInput(input) {
  return parseToolInput(input);
}

/**
 * The countdown a lease puts on the tool call that asked for it.
 *
 * A card that says "completed" while the worker still holds the operator's screen says nothing
 * about how long the screen is gone. The clock does, in front of the target: the same element
 * the lease line uses (`data-lease-until`), so the page's one-second ticker keeps it honest
 * without a rebuild (20 Nov).
 */
export function leaseClock(tool, lease) {
  if (!lease || lease.expired) return '';
  if (!/(^|[_:])lease$/i.test(String(tool?.name || '').trim())) return '';
  const until = Number(lease.until) || 0;
  if (!until) return '';
  const left = hhmmss(Math.max(0, until - Date.now()));
  return `<span class="tool-lease-clock" data-lease-until="${until}" title="The lease on your screen ends in ${esc(left)}">${esc(left)}</span>`;
}

/**
 * The clock on the call itself — in the conversation, where the call is an ordinary tool
 * card. When the time is up it says so instead of vanishing: a card that asked for thirty
 * minutes and now shows nothing reads as a bug, and the operator asked for "same format,
 * just this one has a timer".
 *//**
 * The lease as a chip on the run's own head line.
 *
 * The line in the stream is the *event* — it posts where the call happened and moves up with
 * the rest, which is right. The head is the *state*: a lease is in force right now, and a
 * state that has rolled into "12 earlier steps" is a state the operator cannot see. They
 * looked for it four times in one day, so the countdown also sits where the run's name is.
 */
export function leaseChip(lease) {
  if (!lease || lease.expired) return '';
  const until = Number(lease.until) || 0;
  if (!until) return '';
  if (until <= Date.now()) return '';
  const reason = String(lease.reason || '').trim();
  const role = wired.roleLabel(lease.role) || 'Worker';
  const left = hhmmss(until - Date.now());
  return `<span class="trace-lease" data-lease-until="${until}" title="${esc(`${role} holds a lease${reason ? ` — ${reason}` : ''}; the stall clock is off until it ends`)}">⏱ ${esc(left)}</span>`;
}

export function callLeaseClock(tool, lease) {
  if (!lease) return '';
  if (!/(^|[_:])lease$/i.test(String(tool?.name || '').trim())) return '';
  const until = Number(lease.until) || 0;
  if (!until) return '';
  if (until <= Date.now()) {
    return '<span class="tool-lease-clock is-ended" title="The time this call asked for has passed">ended</span>';
  }
  return leaseClock(tool, lease);
}

/**
 * The countdown on a `timer` call — the model's own alarm.
 *
 * A timer is the one call that asks for something at a later time. Its card says
 * "completed" the moment the request lands, which reads as a no-op: nothing has
 * happened yet, and nothing will for another ten minutes. The clock is the same
 * element the lease uses (a `data-…` timestamp the page's one ticker rewrites every
 * second), so the card counts down without a rebuild.
 *
 * Three ends, and they are not the same thing: the timer **woke** the session, the
 * operator **cancelled** it, or it is still armed and counting. `gone` is the server's
 * record of the first two; without it a cancelled timer kept counting down and then
 * sat at "due" for ever (29 Nov).
 */
export function timerClock(part, timer = null, gone = null) {
  if (!/(^|[_:])timer$/i.test(String(part?.name || '').trim())) return '';
  const input = parseToolInput(part?.input) || parseToolInput(part?.title) || {};
  const minutes = Number(input.minutes);
  const base = Number(part?._at) || Number(part?.created) || 0;
  if (!Number.isFinite(minutes) || minutes <= 0 || !base) return '';
  const comment = String(input.comment || '').trim();
  const state = String(gone?.state || '');
  if (state === 'cancelled') {
    return '<span class="tool-lease-clock is-ended" title="Cancelled — nothing will fire for this call">cancelled</span>';
  }
  if (state === 'woke') {
    return '<span class="tool-lease-clock is-ended" title="The timer fired and Synapse woke the session">woke</span>';
  }
  // A newer call took the wait over, so this card must not keep counting down to it.
  if (state === 'replaced') {
    return '<span class="tool-lease-clock is-ended" title="A newer timer call replaced this one — this wake will not happen">replaced</span>';
  }
  // The run or role it belonged to stopped waiting for it, so nothing was sent.
  if (state === 'expired') {
    return '<span class="tool-lease-clock is-ended" title="The run or role it belonged to stopped waiting for it, so nothing was sent">expired</span>';
  }
  const at = base + minutes * 60_000;
  // Armed, or not yet armed because the turn it was set in is still running: both are
  // a wait that is still going to happen, so both count down. A call that is neither
  // armed nor recorded, and whose time went by, is not going to fire at all: the same
  // turn set a later call that won, or the turn ended without the wait being read. It
  // said "due" for ever and read as a wake that was about to arrive (13 Dec).
  if (!timer && at < Date.now() - 60_000) {
    return (
      '<span class="tool-lease-clock is-ended" title="Its time passed and no wake was sent — ' +
      'the chat has one timer, and a later call or a turn that never finished took this one out">missed</span>'
    );
  }
  const left = hhmmss(Math.max(0, at - Date.now()));
  const text = at > Date.now() ? `wake in ${left}` : 'due';
  const title = `The model asked to be woken in ${hhmmss(minutes * 60_000)}` +
    `${comment ? ` — ${comment}` : ''}. Synapse sends the wake message itself.` +
    (timer ? '' : ' Not armed yet — the turn it was set in is still running.');
  return `<span class="tool-lease-clock" data-timer-at="${at}" title="${esc(title)}">${esc(text)}</span>`;
}

/**
 * The lease as the tool card it is, in the stream where the calls are.
 *
 * A worker's lease call never reaches the trace — the page's tool notes are the polled
 * shell calls, and an MCP call that takes forty milliseconds falls between two polls — so
 * the run posts this card itself, at the moment the lease is granted. It is an ordinary
 * line in the timeline: newest, so it appears just above the thinking pane, and it moves
 * up with everything else as the run goes on (21 Nov, asked for exactly that).
 *
 * `past` is a lease that a later call replaced: it keeps its estimate and loses the clock,
 * because one lease is ticking at a time.
 */
export function leaseCard(lease, line = '') {
  if (!lease) return '';
  const role = wired.roleLabel(lease.role) || 'Worker';
  const reason = String(lease.reason || '').trim();
  const at = esc(`${lease.dir}|${lease.task}`);
  const asked = lease.minutes ? hhmmss(Math.max(0, Number(lease.minutes) * 60_000)) : '';
  if (lease.past) {
    return `<div class="tool-card trace-card is-lease is-past" data-lease-card="${at}"${line}>
      <div class="tool-head" title="${esc(`${role} asked for ${asked || 'a lease'}${reason ? ` — ${reason}` : ''}`)}">
        <span class="status-dot idle" role="img" aria-label="lease"></span>
        <span class="tool-name">lease</span>
        <span class="tool-target">${esc(asked ? `${asked} — ` : '')}${esc(reason || 'a stretch of time for a long command')}</span>
      </div>
    </div>`;
  }
  if (lease.expired) {
    return `<div class="tool-card trace-card is-lease is-expired" data-lease-card="${at}"${line}>
      <div class="tool-head" title="${esc(`${role}'s lease ended; the stall clock is back`)}">
        <span class="status-dot warn" role="img" aria-label="lease ended"></span>
        <span class="tool-name">lease</span>
        <span class="tool-target">ended${reason ? ` · ${esc(reason)}` : ''} — asking whether it needs more</span>
      </div>
    </div>`;
  }
  const tip = `${role} asked for ${asked ? `a ${asked}` : 'a'} lease${reason ? ` — ${reason}` : ''}. ` +
    `Silence is not a stall until it ends.`;
  return `<div class="tool-card trace-card is-lease" data-lease-card="${at}"${line}>
    <div class="tool-head" title="${esc(tip)}">
      <span class="status-dot live" role="img" aria-label="lease held"></span>
      <span class="tool-name">lease</span>
      ${leaseClock({ name: 'lease' }, lease)}
      <span class="tool-target" title="${esc(reason)}">${esc(reason || 'holding the stall clock off')}</span>
    </div>
  </div>`;
}

export function renderLease(lease) {
  const role = wired.roleLabel(lease.role) || 'Worker';
  const reason = lease.reason ? ` · “${esc(lease.reason)}”` : '';
  if (lease.expired) {
    return `<div class="chat-lease is-expired" data-lease="${esc(`${lease.dir}|${lease.task}`)}">
      <span class="chat-lease-mark">⏱</span>
      <span class="chat-lease-text">Lease ended for ${esc(role)} — asking whether it needs more${reason}</span>
    </div>`;
  }
  const clock = hhmmss(Math.max(0, lease.until - Date.now()));
  const asked = hhmmss(Math.max(0, lease.minutes * 60_000));
  return `<div class="chat-lease" data-lease="${esc(`${lease.dir}|${lease.task}`)}">
    <span class="chat-lease-mark">⏱</span>
    <span class="chat-lease-text">${esc(role)} asked for ${lease.extended ? 'more' : `a ${asked} lease`} ·
      <span class="chat-lease-clock" data-lease-until="${Number(lease.until) || 0}">${esc(clock)}</span> left${reason}</span>
  </div>`;
}

/**
 * A failure, in the conversation, in red, and kept.
 *
 * Measured 25 Oct: a message with a picture was refused because the body was too
 * large, the panel said so in a toast that vanished in four seconds, and nothing
 * was left anywhere the operator could look. A toast is the right shape for "saved"
 * and the wrong shape for "your message was not sent": the reason is the thing they
 * need, and they need it after the toast is gone.
 */
const CHAT_ERRORS_KEY = 'synapse.chatErrors';
const CHAT_ERRORS_MAX = 20;

function chatErrorsAll() {
  try {
    const raw = JSON.parse(localStorage.getItem(CHAT_ERRORS_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function saveChatErrors(all) {
  try { localStorage.setItem(CHAT_ERRORS_KEY, JSON.stringify(all)); } catch { /* full storage must not break a turn */ }
}

export function addChatError({ title, detail }) {
  const id = state.sessionId || 'no-session';
  const all = chatErrorsAll();
  const list = Array.isArray(all[id]) ? all[id] : [];
  const entry = {
    at: Date.now(),
    sessionId: state.sessionId || null,
    title: String(title || 'Something failed'),
    detail: String(detail || '').slice(0, 20000),
  };
  // The same failure twice in a row is one line, not two: a retry that fails the
  // same way should not fill the conversation.
  const last = list[list.length - 1];
  if (!(last && last.title === entry.title && last.detail === entry.detail)) list.push(entry);
  all[id] = list.slice(-CHAT_ERRORS_MAX);
  saveChatErrors(all);
  return entry;
}

export function chatErrorsHere() {
  const id = state.sessionId || 'no-session';
  const list = chatErrorsAll()[id];
  return Array.isArray(list) ? list : [];
}

/** Take one failure card out of the chat, for good. The card says it is kept, not that
 *  it has to be: a refusal the operator has read and dealt with must not sit above an
 *  older message forever (28 Dec). */
export function removeChatError(at) {
  const id = state.sessionId || 'no-session';
  const all = chatErrorsAll();
  const list = Array.isArray(all[id]) ? all[id] : [];
  const stamp = Number(at);
  const next = list.filter((e) => Number(e.at) !== stamp);
  if (next.length === list.length) return false;
  if (next.length) all[id] = next;
  else delete all[id];
  saveChatErrors(all);
  return true;
}

/** One failure: what happened, the reason, and a way to take the whole thing away. */
export function renderChatError(e) {
  const detail = String(e.detail || '');
  const long = detail.length > 220 || detail.split('\n').length > 3;
  const shown = long ? `${detail.slice(0, 220).trimEnd()}…` : detail;
  return `<div class="chat-error" data-chat-error>
    <div class="chat-error-head"><span class="chat-error-mark">!</span><span class="chat-error-title">${esc(e.title)}</span></div>
    ${shown ? `<div class="chat-error-detail">${esc(shown)}</div>` : ''}
    <div class="chat-error-actions">
      ${long ? `<button type="button" class="chat-error-copy" data-copy-error="${esc(e.at)}">Copy Error</button>` : ''}
      <button type="button" class="chat-error-copy chat-error-dismiss" data-dismiss-error="${esc(e.at)}" title="Remove this error from the chat">Dismiss</button>
    </div>
  </div>`;
}
