// A model's own alarm. The `timer` tool records a request — "wake me in ten
// minutes and tell me to check the download" — and this module is the thing that
// keeps it and wakes the session when it is due.
//
// The call is the record, as the lease's is, but a timer has to act. At its time
// Synapse sends a **synthetic** message into the session: the harness speaking,
// with the model's own comment, which starts a new turn. The operator's words are
// never invented here, and the wake is labelled so a model cannot mistake it for
// the operator changing their mind.
//
// The transcript is read once per finished turn (`afterTurn` in src/index.js), so
// an idle chat costs nothing — no polling, no clock. The armed set is written to
// one file, because an overnight wait has to survive a restart.
import fs from 'node:fs';
import path from 'node:path';

// The tool's own ceiling (src/mcp/timer-server.js). A timer longer than this is a
// request the harness cannot keep honestly.
const MAX_MS = 24 * 60 * 60 * 1000;
// A timer that came due while Synapse was off is delivered late, which is useful
// for a few hours and noise after that: a download checked by a chat two days old
// is not a fact the operator wants a turn spent on.
const LATE_AT_BOOT_MS = 6 * 60 * 60 * 1000;
// A worker's wake that comes due while another role is executing waits for that
// turn to end. Short enough to be prompt, long enough not to poll hard.
const ROLE_WAIT_MS = 2000;

/** The engine namespaces an MCP tool, so `synapse-timer_timer` ends in `_timer`. */
const TIMER_RE = /(^|[_:])timer$/i;

export const isTimerTool = (name) => TIMER_RE.test(String(name || '').trim());

/** A tool part's arguments, as an object, whatever the engine sent. */
function argsOf(part) {
  const input = part?.input;
  if (input && typeof input === 'object' && !Array.isArray(input)) return input;
  const text = String(input ?? part?.title ?? '').trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    // Arguments that are not JSON are arguments nobody wrote: no timer, no wake.
    return {};
  }
}

/**
 * "22:15" — the time a wake lands, for a log line or a refusal the operator reads.
 *
 * Local time on purpose: it is the clock on their wall, and every other place that
 * mentions a wake (the card, the rail, the chips) says it that way too.
 */
export function clockOf(ms) {
  const d = new Date(Number(ms) || 0);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** "10 minutes", "2 hours", "3 days": a span in words, for the log and the wake. */
export function humanSpan(ms) {
  const n = Math.max(0, Number(ms) || 0);
  const s = Math.round(n / 1000);
  if (s < 90) return `${s} second${s === 1 ? '' : 's'}`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  if (h < 36) return `${h} hour${h === 1 ? '' : 's'}${rest ? ` ${rest} minute${rest === 1 ? '' : 's'}` : ''}`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? '' : 's'}`;
}

/**
 * What the harness says when it wakes a session. It says three things: whose words
 * these are (not the operator's), what was asked for, and that nothing goes on by
 * itself — a model that reads a wake as a repeating alarm waits for one that never
 * comes. A note the operator added is quoted as theirs, and the sentence that says
 * "the operator has not said anything" is not said beside it.
 */
export function wakeText(rec, at = Date.now()) {
  const late = Math.max(0, at - (Number(rec?.due ?? rec?.at) || 0));
  // Why it is late is only known on one path: a wake re-armed at boot for a timer that
  // came due while Synapse was off. Any other lateness has its own cause (a turn that
  // outlasted the wait, an engine that was busy), and naming the wrong one is a
  // sentence the model reads as fact — it was told "Synapse was not running" while
  // Synapse had been running for half an hour (13 Dec).
  const lateNote =
    late >= 60_000
      ? ` It came due ${humanSpan(late)} ago${rec?.lateAtBoot ? ', while Synapse was not running' : ''}: this is late.`
      : '';
  const comment = String(rec?.comment || '').trim() || 'you asked to be woken';
  const note = String(rec?.note || '').trim();
  const where = note
    ? `Synapse woke you at the time you asked for, and the operator left this note for the wake:\n\n` +
      `${note}\n\n` +
      'The note is theirs, and it is guidance for this turn.'
    : 'Synapse woke you at the time you asked for. The operator has not said anything, so carry on ' +
      'from where the work stands.';
  return (
    `[harness] Your timer is up: ${comment}.${lateNote}\n${where} ` +
    'Nothing repeats on its own: if you want another wait, call timer again with the next interval.'
  );
}

/**
 * @param {object} deps
 * @param {object} deps.engine  the running engine (`synthetic`, `getMessages`)
 * @param {object} [deps.log]   the `app` channel
 * @param {string} deps.file    where the armed set is kept across a restart
 * @param {(sessionId: string) => boolean} [deps.retired]  is this session a run that is over?
 * @param {(dir: string) => boolean} [deps.workerBusy]  is a worker run active in this project?
 * @param {(rec: object) => Promise<boolean>} [deps.otherRoleActive]  is another role of the
 *   project executing a turn right now?
 * @param {(ev: object) => void} [deps.notify]  tell the page the armed set changed
 * @param {(req: object) => Promise<object|null>} [deps.waitForServer]  take the local
 *   server's one-turn lease before a wake, waiting in the queue; null means the wait
 *   was cancelled
 * @param {(sessionId: string) => void} [deps.releaseServer]  give the lease back when
 *   the wake never became a turn
 * @param {() => number} [deps.now]  injectable clock, for the tests
 */
export function createTimers({ engine, log, file, retired = null, workerBusy = () => false, otherRoleActive = null, notify = null, watch = null, localServerFor = () => null, waitForServer = null, releaseServer = null, now = () => Date.now() } = {}) {
  const armed = new Map(); // sessionId -> { sessionId, dir, callId, comment, note, due, at, askedAt, handle }
  // What became of the ones that left the armed set, by call id: `woke` or `cancelled`.
  // The page needs it to tell "cancelled" from "waiting for the turn to end" — a call
  // that is not armed yet and one that was cancelled look identical in the transcript,
  // and the operator saw a cancelled timer still counting down because of it (29 Nov).
  const recent = new Map(); // callId -> { state, at }
  const RECENT_MAX = 50;

  function remember(callId, state) {
    const key = String(callId || '');
    if (!key) return;
    recent.set(key, { callId: key, state, at: now() });
    while (recent.size > RECENT_MAX) recent.delete(recent.keys().next().value);
    // Written with the armed set: a cancelled timer that came back after a restart
    // would be the same bug the operator reported with a restart in front of it.
    save();
  }

  /** The page draws the rail's glyph and the chips on the call from this list. */
  function changed(type) {
    try {
      notify?.({ kind: 'timer', type: `timer.${type}`, timers: list(), recent: recentList() });
    } catch {
      // A page that cannot be told is not a reason to lose the timer.
    }
  }

  function recentList() {
    return [...recent.values()];
  }

  function read() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const timers = Array.isArray(parsed?.timers) ? parsed.timers : [];
      // What ended, so a cancelled timer is not armed again by a later turn (see
      // observe). Older files have no record; they are read as "nothing ended".
      const history = Array.isArray(parsed?.recent) ? parsed.recent : [];
      return { timers, recent: history };
    } catch {
      // No file yet, or one that a kill left half-written: nothing was armed.
      return { timers: [], recent: [] };
    }
  }

  function save() {
    try {
      const timers = [...armed.values()].map(({ sessionId, dir, callId, comment, note, due, at, askedAt, internal }) => ({
        sessionId, dir, callId, comment, note, due, at, askedAt, internal,
      }));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ version: 2, timers, recent: recentList() }, null, 2)}\n`, 'utf8');
    } catch (err) {
      log?.warn(`could not save the timers: ${err.message}`);
    }
  }

  function schedule(rec) {
    const delay = Math.max(0, (Number(rec.at) || 0) - now());
    rec.handle = setTimeout(() => { fire(rec.sessionId, rec.callId); }, Math.min(delay, MAX_MS));
    // A pending wake must not keep a stopping server alive.
    rec.handle.unref?.();
  }

  /** Another role is executing; try this worker's wake again once its turn ends. */
  function scheduleRoleWait(rec) {
    if (rec.handle) clearTimeout(rec.handle);
    rec.handle = setTimeout(() => { fire(rec.sessionId, rec.callId); }, ROLE_WAIT_MS);
    rec.handle.unref?.();
    if (!rec.waitingForRole) {
      rec.waitingForRole = true;
      log?.info(`timer in ${rec.sessionId}: another role is executing; the wake waits for its turn to end`);
    }
  }

  /** Arm, replace or re-arm one session's timer. One wait at a time, like a lease. */
  function arm(entry) {
    const due = Number(entry.due ?? entry.at) || now();
    const at = Math.max(now(), Math.min(due, now() + MAX_MS));
    const prev = armed.get(entry.sessionId);
    if (prev?.handle) clearTimeout(prev.handle);
    // The call that loses its place says so on its own card: it used to keep counting
    // down to a wake that had been moved to a newer call (30 Nov).
    if (prev && prev.callId && prev.callId !== String(entry.callId || '')) remember(prev.callId, 'replaced');
    const rec = {
      sessionId: String(entry.sessionId),
      dir: String(entry.dir || ''),
      callId: String(entry.callId || ''),
      comment: String(entry.comment || '').slice(0, 200),
      // A note the operator added before the wake (see addNote). It survives a
      // restart with the timer, because it is the one thing here written by hand.
      note: String(entry.note || '').slice(0, 500),
      due,
      at,
      askedAt: Number(entry.askedAt) || 0,
      // A worker's session is retired with its run; its timer must not outlive it.
      // A chat's timer may wait between its own turns, but not across a worker run.
      internal: entry.internal === true,
      // Set on the first deferral while another role is executing, so the log says
      // it once instead of on every retry.
      waitingForRole: false,
      // Only the boot re-arm sets this: it is the one path that knows the timer came
      // due while Synapse was off, and the wake says so. Not saved — it describes this
      // particular arming, not the timer.
      lateAtBoot: entry.lateAtBoot === true,
      handle: null,
    };
    armed.set(rec.sessionId, rec);
    schedule(rec);
    save();
    const rest = at - now();
    log?.info(
      `timer in ${rec.sessionId}: wakes in ${humanSpan(rest)}` +
        `${rec.comment ? ` — ${rec.comment}` : ''}`,
    );
    changed('armed');
    return rec;
  }

  function drop(sessionId, why = '') {
    const key = String(sessionId || '');
    const rec = armed.get(key);
    if (!rec) return false;
    if (rec.handle) clearTimeout(rec.handle);
    armed.delete(key);
    save();
    if (why) log?.info(`timer in ${key} dropped: ${why}`);
    changed('dropped');
    return true;
  }

  /**
   * End one armed timer because the role or run it belonged to is no longer waiting
   * for it. This is not a cancel by the operator and not a wake: the card says
   * "expired", and no message is sent.
   */
  function expireRecord(rec, why = '') {
    if (!rec || armed.get(rec.sessionId) !== rec) return false;
    if (rec.handle) clearTimeout(rec.handle);
    armed.delete(rec.sessionId);
    remember(rec.callId, 'expired');
    if (why) log?.info(`timer in ${rec.sessionId} expired: ${why}`);
    changed('due');
    return true;
  }

  /** The run that owned this session is over (or its role has handed over). */
  function expire(sessionId, why = '') {
    return expireRecord(armed.get(String(sessionId || '')), why);
  }

  /** Every timer in a project expires when another role takes a turn there. */
  function expireDir(dir, why = '') {
    const key = String(dir || '').replace(/[\\/]+$/, '').toLowerCase();
    if (!key) return 0;
    let dropped = 0;
    for (const rec of [...armed.values()]) {
      if (String(rec.dir || '').replace(/[\\/]+$/, '').toLowerCase() !== key) continue;
      if (expireRecord(rec, why)) dropped += 1;
    }
    return dropped;
  }

  /**
   * The operator's Cancel chip. The call id is the guard against a stale chip: a
   * second timer in the same session replaces the first, and a chip drawn for the
   * first must not cancel the second.
   *
   * A call that is not armed can still be cancelled: the turn that asked has not
   * finished yet (the chips appear while the card counts), or its turn ended while
   * the harness was not listening. The "no" is recorded rather than dropped, because
   * `observe` reads the call again after every turn and would otherwise arm exactly
   * the wake the operator just refused — the 30 Nov report, arriving from the other
   * side (13 Dec: the operator wanted a stop on a timer that had not armed yet).
   */
  function cancel(sessionId, callId = '') {
    const rec = armed.get(String(sessionId || ''));
    const id = String(callId || '');
    if (!rec) {
      if (!id) return { ok: false, reason: 'that timer is not running any more' };
      const known = recent.get(id);
      if (known) {
        const what = known.state === 'woke' ? 'already fired' : `already ${known.state}`;
        return { ok: false, reason: `that timer ${what}` };
      }
      remember(id, 'cancelled');
      log?.info(`the operator cancelled a timer in ${sessionId} before it was armed`);
      changed('cancelled');
      return { ok: true, comment: '', due: 0, pending: true };
    }
    if (id && rec.callId && rec.callId !== id) {
      return { ok: false, reason: 'a newer timer replaced that one' };
    }
    // Remembered first: the drop broadcasts the list, and the page needs to know
    // this one was cancelled rather than merely not armed yet.
    remember(rec.callId, 'cancelled');
    drop(rec.sessionId, 'the operator cancelled it');
    return { ok: true, comment: rec.comment, due: rec.due };
  }

  /** The operator's Add Note chip. An empty note clears the one that was there. */
  function addNote(sessionId, callId = '', note = '') {
    const rec = armed.get(String(sessionId || ''));
    if (!rec) return { ok: false, reason: 'that timer is not running any more' };
    if (callId && rec.callId && rec.callId !== callId) {
      return { ok: false, reason: 'a newer timer replaced that one' };
    }
    rec.note = String(note || '').trim().slice(0, 500);
    save();
    log?.info(
      rec.note
        ? `timer in ${rec.sessionId} carries an operator note: ${rec.note.slice(0, 120)}`
        : `the operator cleared the note on the timer in ${rec.sessionId}`,
    );
    changed('noted');
    return { ok: true, note: rec.note };
  }

  function dropDir(dir) {
    const key = String(dir || '').replace(/[\\/]+$/, '').toLowerCase();
    if (!key) return 0;
    let dropped = 0;
    for (const rec of [...armed.values()]) {
      if (String(rec.dir || '').replace(/[\\/]+$/, '').toLowerCase() !== key) continue;
      if (drop(rec.sessionId)) dropped += 1;
    }
    return dropped;
  }

  async function fire(sessionId, callId = '') {
    const key = String(sessionId);
    const rec = armed.get(key);
    if (!rec) return false;
    // A later call replaced this one, so this wake has already been superseded.
    if (callId && rec.callId && rec.callId !== callId) return false;
    // A worker's run can be over before its timer came due: waking the session
    // then starts a turn nobody is watching. The harness cuts those, so do not
    // start one — and say "expired" rather than "woke", because nothing was sent.
    if (retired?.(rec.sessionId)) {
      armed.delete(key);
      save();
      log?.info(`timer in ${rec.sessionId} dropped: the run it belonged to is over`);
      remember(rec.callId, 'expired');
      changed('due');
      return false;
    }
    const anotherRole = async () => {
      if (!otherRoleActive) return false;
      try {
        return (await otherRoleActive(rec)) === true;
      } catch { /* an engine that cannot answer is not evidence of another role */ return false; }
    };
    // A timer belongs to the role that set it and must not send a wake into another
    // role's turn. A chat's timer is spent when that happens; a worker's active run is
    // still waiting for its wake, so it tries again when the other turn ends.
    if (await anotherRole()) {
      if (!rec.internal) {
        expireRecord(rec, 'another role is executing in the project');
        return false;
      }
      scheduleRoleWait(rec);
      return false;
    }
    // Which window this wake's turn gets, and whether it has to take a turn's place on
    // a local server. Read before the send so the clock starts when the turn does. A
    // worker's session is already watched by the run that owns it — a second watcher
    // there would be two voices in one turn.
    let server = null;
    let internal = false;
    try {
      const session = await engine.getSession(rec.sessionId);
      server = localServerFor(session?.model || '');
      internal = session?.internal === true;
    } catch { /* a session that cannot be read falls back to the cloud window */ }
    // A local server takes one turn at a time, and a wake is a turn. Wakes used to
    // start theirs with no lease at all, so a chat woken on a local model ran beside
    // another project's turn and both crawled — and no queue could see it, which is
    // how a busy private project came to be invisible (14 Dec: `engine-notes` has
    // said "runs and wakes wait in the queue" since 20 Nov; only runs did). The wake
    // takes its place in the same queue an operator's message does, and stays armed
    // while it waits, so a restart cannot lose a wake that has not been sent.
    if (server && waitForServer) {
      log?.info(`timer in ${rec.sessionId}: waiting for ${server.label} before the wake`);
      const handle = await waitForServer({
        serverKey: server.key,
        label: server.label,
        sessionId: rec.sessionId,
        holder: `${path.basename(String(rec.dir || '')) || 'a chat'} - timer`,
        dir: rec.dir || '',
      }).catch(() => null);
      // Nothing came back, or this timer was cancelled, replaced or dropped while it
      // waited (Stop on a queued turn does exactly that): the wake goes with it.
      if (!handle || armed.get(key) !== rec) {
        if (handle) releaseServer?.(rec.sessionId);
        if (armed.get(key) === rec) {
          armed.delete(key);
          save();
          remember(rec.callId, 'cancelled');
          changed('cancelled');
        }
        return false;
      }
      if (retired?.(rec.sessionId)) {
        armed.delete(key);
        save();
        log?.info(`timer in ${rec.sessionId} dropped: the run it belonged to is over`);
        remember(rec.callId, 'expired');
        changed('due');
        releaseServer?.(rec.sessionId);
        return false;
      }
      // The other role may have started while this wake waited for the local server.
      if (await anotherRole()) {
        releaseServer?.(rec.sessionId);
        if (rec.internal || internal) scheduleRoleWait(rec);
        else expireRecord(rec, 'another role is executing in the project');
        return false;
      }
    }
    armed.delete(key);
    save();
    remember(rec.callId, 'woke');
    changed('due');
    const startedAt = now();
    try {
      await engine.synthetic(rec.sessionId, wakeText(rec, now()), { description: 'timer' });
      log?.info(`timer in ${rec.sessionId} woke it${rec.comment ? `: ${rec.comment}` : ''}`);
      // A wake starts a turn nobody typed. Without a watcher, a model that never
      // answers leaves the chat "waiting" for ever (6 Dec).
      if (!internal) {
        try { watch?.(rec.sessionId, rec.dir || '', startedAt, { local: Boolean(server) }); } catch { /* the wake already landed */ }
      }
      return true;
    } catch (err) {
      // The wake never became a turn: the server must not stay held by it.
      releaseServer?.(rec.sessionId);
      log?.warn(`could not wake ${rec.sessionId} for its timer: ${err.message}`);
      return false;
    }
  }

  /**
   * Every other timer call in this turn that will never wake, said so once.
   *
   * A chat has one timer, and a turn may ask for several — the model that stacked
   * nine calls in one turn on 13 Dec left eight cards counting down to wakes that
   * could not happen, because `observe` arms only the newest call. They were not
   * "due" and not "replaced" as far as the page knew, so they sat there for ever.
   *
   * Only this turn's calls: a call from an earlier turn already has its ending, and
   * relabelling history because its record aged out of `recent` would be a new lie.
   */
  function replaceOthers(list, keepId, sessionId) {
    const keep = String(keepId || '');
    if (!keep) return;
    const calls = [];
    let keepAt = -1;
    let keepMsg = -1;
    for (let i = 0; i < list.length; i += 1) {
      const message = list[i];
      for (const part of message?.parts || []) {
        if (part?.type !== 'tool' || !isTimerTool(part.name)) continue;
        const id = String(part.id || '');
        if (!id) continue;
        calls.push({ id, msg: i });
        if (id === keep) { keepAt = calls.length - 1; keepMsg = i; }
      }
    }
    if (keepAt < 0) return;
    // Where the turn that made the winning call began: the message after the last
    // `idle` before it. Only calls inside it lost the same wait.
    let turnStart = 0;
    for (let i = 0; i < keepMsg; i += 1) if (list[i]?.type === 'idle') turnStart = i + 1;
    const orphans = calls
      .slice(0, keepAt + 1)
      .filter((c) => c.msg >= turnStart && c.id !== keep && !recent.has(c.id))
      .map((c) => c.id);
    if (!orphans.length) return;
    for (const id of orphans) recent.set(id, { callId: id, state: 'replaced', at: now() });
    while (recent.size > RECENT_MAX) recent.delete(recent.keys().next().value);
    save();
    log?.info(
      `timer in ${sessionId}: ${orphans.length} earlier call(s) in this turn will not wake - the newest one won`,
    );
  }

  /**
   * Read a finished turn for a timer it set, and arm it.
   *
   * Called once per turn (src/index.js). The newest call wins: a model that sets a
   * second timer in one turn means the later one. A call that already has a wake
   * after it is spent, so a later turn that finds the same call again does nothing.
   *
   * Only the turn that just ended is read, never the whole transcript. The transcript
   * is every turn the chat ever had, and a compaction rewrites it while keeping the
   * tail — the retained messages can hold a timer call from an hour ago that never got
   * armed. The compaction's own turn then ends with an `idle`, and that turn sets no
   * timer, so scanning everything armed that old call and woke the chat 41 minutes
   * late, straight after a compaction (13 Dec, reported as "compaction resurrected a
   * timer"). A turn is the run of messages after the second-to-last `idle`.
   */
  function observe(sessionId, messages, { dir = '', internal = false } = {}) {
    const list = Array.isArray(messages) ? messages : [];
    let end = -1;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i]?.type === 'idle') { end = i; break; }
    }
    let from = 0;
    for (let i = end - 1; i >= 0; i -= 1) {
      if (list[i]?.type === 'idle') { from = i + 1; break; }
    }
    let call = null;
    for (let i = from; i < list.length; i += 1) {
      const message = list[i];
      for (const part of message?.parts || []) {
        if (part?.type !== 'tool' || !isTimerTool(part.name)) continue;
        const args = argsOf(part);
        const minutes = Number(args.minutes);
        if (!Number.isFinite(minutes) || minutes <= 0) continue;
        const at = Number(part.created) || Number(message.created) || 0;
        call = {
          callId: String(part.id || `${message.id}:${part.name}`),
          comment: String(args.comment || '').trim().slice(0, 200),
          minutes,
          at,
        };
      }
    }
    if (!call) return null;
    // A call that has already ended is finished with — cancelled by the operator,
    // replaced by a newer one, woken, or expired with its run. Without this the next
    // turn read the same call out of the transcript and armed it again: a cancelled
    // timer came back 40 minutes later and woke the chat (30 Nov, reported as "the
    // glyph is still on the project and the chips are still on a cancelled timer").
    const ended = recent.get(String(call.callId || ''));
    if (ended) {
      log?.info(
        `timer in ${sessionId} not armed: that call was already ${ended.state}`,
      );
      return null;
    }
    // A worker's session belongs to one run. Once that run is over, or once another
    // role is executing in its project, this call must not arm a wake that would
    // start a turn nobody owns. The turn can still end normally; the card says expired.
    if (retired?.(sessionId)) {
      remember(call.callId, 'expired');
      log?.info(`timer in ${sessionId} not armed: the run it belonged to is over`);
      return null;
    }
    if (!internal && workerBusy(dir)) {
      remember(call.callId, 'expired');
      log?.info(`timer in ${sessionId} not armed: a worker run is active in the project`);
      return null;
    }
    const base = call.at || now();
    const woken = list.some(
      (m) =>
        m?.type === 'synthetic' &&
        String(m.description || '') === 'timer' &&
        (Number(m.created) || 0) > base,
    );
    if (woken) return null;
    const due = base + call.minutes * 60_000;
    // A call whose time passed long ago is history — a compaction can leave the call
    // and drop the wake that answered it, and re-arming it would spend a turn on a
    // wait from another day. The same six hours the boot uses.
    if (now() - due > LATE_AT_BOOT_MS) return null;
    const existing = armed.get(String(sessionId));
    if (existing && call.callId && existing.callId === call.callId) return existing;
    // Only one of them can fire, and this is the one: the rest of this turn's calls
    // say so on their own cards instead of counting down to a wake nobody will get.
    replaceOthers(list, call.callId, sessionId);
    return arm({
      sessionId,
      dir,
      callId: call.callId,
      comment: call.comment,
      due,
      askedAt: base,
      internal,
    });
  }

  /**
   * Re-arm what survives a restart. A session the engine no longer has is dropped:
   * its wake would be a message into nothing.
   */
  async function boot() {
    const saved = read();
    // What ended before the restart: kept, so a turn that finishes tomorrow cannot
    // read a cancelled timer back out of the transcript and arm it again.
    for (const rec of saved.recent) {
      const id = String(rec?.callId || '');
      if (!id) continue;
      recent.set(id, { callId: id, state: String(rec.state || ''), at: Number(rec.at) || 0 });
    }
    while (recent.size > RECENT_MAX) recent.delete(recent.keys().next().value);
    // A boot that runs before the engine is up cannot tell a session that is gone
    // from one it cannot ask about yet, so it does not guess: it keeps them and lets
    // the wake fail loudly if the session really is gone.
    const askable = engine.status ? Boolean(engine.status()?.ready) : true;
    let kept = 0;
    for (const rec of saved.timers) {
      if (!rec?.sessionId || !Number(rec.due ?? rec.at)) continue;
      const due = Number(rec.due ?? rec.at);
      if (now() - due > LATE_AT_BOOT_MS) {
        log?.info(
          `timer in ${rec.sessionId} dropped at boot: it came due ${humanSpan(now() - due)} ago`,
        );
        continue;
      }
      // A worker's session is single-use and belongs to a run that does not survive
      // a restart. Keeping its timer would let a dead role wake later, including
      // while another role is turning. The mode is also checked from the engine for
      // timers saved before this field existed.
      if (rec.internal === true) {
        remember(rec.callId, 'expired');
        log?.info(`timer in ${rec.sessionId} dropped at boot: a worker run does not survive a restart`);
        continue;
      }
      if (askable) {
        try {
          await engine.getMessages(rec.sessionId);
        } catch {
          // The engine says this session does not exist, so a wake would be a
          // message into nothing; the timer is dropped rather than kept hopefully.
          log?.info(`timer in ${rec.sessionId} dropped at boot: the session is gone`);
          continue;
        }
        let sessionInfo = null;
        try {
          if (typeof engine.getSession === 'function') sessionInfo = await engine.getSession(rec.sessionId);
        } catch { /* keep the old answer when the session cannot be read */ }
        if (sessionInfo?.internal === true) {
          remember(rec.callId, 'expired');
          log?.info(`timer in ${rec.sessionId} dropped at boot: a worker run does not survive a restart`);
          continue;
        }
      }
      arm({ ...rec, internal: false, lateAtBoot: now() - due >= 60_000 });
      kept += 1;
    }
    if (saved.timers.length) log?.info(`timers after restart: ${kept} of ${saved.timers.length} kept`);
    save();
    return kept;
  }

  function stop() {
    for (const rec of armed.values()) if (rec.handle) clearTimeout(rec.handle);
    armed.clear();
  }

  /** What is armed, for the page and the tests. No handles. */
  function list() {
    return [...armed.values()].map(({ sessionId, dir, callId, comment, note, due, at }) => ({
      sessionId, dir, callId, comment, note, due, at,
    }));
  }

  /** What the page draws: what is armed, and what became of the ones that are not. */
  function state() {
    return { timers: list(), recent: recentList() };
  }

  return { observe, arm, fire, cancel, addNote, drop, dropDir, expire, expireDir, boot, stop, list, state };
}
