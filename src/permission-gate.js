// Answering the engine's permission requests from the policy.
//
// The engine blocks a tool and raises `permission.asked`. This turns that event
// into one of three outcomes: allow (reply `once`), deny (reply `reject`), or
// leave it — the operator's card. The policy is in permissions.js; this file is
// only the plumbing: which session asked, from which directory, and what to tell
// the engine.
//
// `once` is deliberate even for an allow. `always` writes a rule into the session
// that bypasses the policy for the rest of the run; the next identical call must
// be judged again, which is the point of having a policy.
//
// A session whose directory is not known is left to the operator. Guessing a
// working directory would judge the request against the wrong zone, and a wrong
// allow is worse than a prompt.
import os from 'node:os';
import { decide, grantKey, resolvePath, refusalNote } from './permissions.js';
import { readAutomation } from './automation.js';
import { normDir } from './paths.js';
import { adoptEngineCopy } from './shell-mirror.js';
import { isPrivateDir, isPrivateSession } from './privacy.js';
import { EV } from '../web/events.js';

export function createPermissionGate({
  engine,
  logger,
  root,
  home = os.homedir(),
  onDecision,
  // A refusal the policy made, which the caller may want to answer: the turn it ends is the
  // one a model cannot resume by itself (src/api.js watches it and asks it to carry on).
  onRefused,
  memory,
  // The enabled PROHIBITED list, read per request so a Settings change applies to
  // the next tool call without a restart.
  getProtection = null,
  // The screen lease (src/desk.js). A command that would take the operator's mouse,
  // keyboard or focus asks until this project holds it.
  desk = null,
  // How long an unanswered card waits before it is allowed once. Tests pass a
  // few milliseconds; the product reads `fullAuto.timeoutSec` (20 seconds by
  // default). `getTimeoutMs` wins when present so a Settings change applies to
  // the next ask without a restart. Zero is valid: no card is shown at all.
  permissionTimeoutMs = 20_000,
  getTimeoutMs = null,
  // True while the page is paused: the card's clock stops with the operator's reading, and
  // the countdown it shows is pushed forward by the same second so it resumes where it was.
  isHeld = () => false,
}) {
  const log = logger.channel('app');

  // A script that injects input is the slow way round the screen tools (7 Dec): it asks
  // for the screen with no lease and no ending, so a click can land in the middle of the
  // operator typing. One short steer per session, while the card is up — a model told
  // twice is being lectured.
  const nudgedScreens = new Map();
  function nudgeScreenTool(sessionId) {
    if (!sessionId || !engine?.prompt) return;
    const at = nudgedScreens.get(sessionId) || 0;
    if (Date.now() - at < 10 * 60_000) return;
    nudgedScreens.set(sessionId, Date.now());
    Promise.resolve(engine.prompt(
      sessionId,
      '[harness] To click or type, use `synapse-screen_take_control` (seconds + a one-line reason), then ' +
        '`click`/`type`/`key`/`drag`/`scroll`, then `release`: the operator gives a timed lease and can take it ' +
        'back. A script takes the screen with no lease and no end.',
      { delivery: 'steer' },
    )).catch(() => { /* the card is still the permission */ });
  }
  // sessionId -> { directory, role, task, title }. The directory never changes
  // for a session's life; the role and task make the console line readable.
  const sessions = new Map();
  // Requests left to the operator, and whether their session wants them answered
  // automatically. Every ask is held here, not only the ones whose switch is on,
  // so flipping the switch arms a card that is already on screen.
  const pendingAsks = new Map(); // requestId -> { request, info, entry, timer }
  const preparingDesk = new Map(); // requestId -> promise while its queued screen grant is pending
  const deskWaits = new Map(); // requestId -> { controller, sessionId } while queued for the screen
  // Requests the gate is judging right now. The engine lists a request as pending
  // the moment it raises it, and the page polls that list — so a request the
  // policy is about to answer itself (a write inside the project) would reach the
  // page as a card for one poll and vanish on the next. That flash is what "a
  // bunch of permissions appear and disappear" looked like in a run where every
  // call was allowed (30 Oct); `GET /api/pending` skips these ids.
  const answering = new Set();
  const autoPermissionsOn = new Set();
  // Auto-Permissions is the chat's standing decision, not the session's: a worker
  // asking for a shell command belongs to the same project as the Architect whose
  // switch the operator turned on. `true`/`false` here is the explicit answer for
  // that project and beats a worker's saved metadata; no entry means "ask the
  // session".
  const autoPermissionsDirs = new Map();

  /** The wait, read each time so a Settings change applies to the next ask.
   *  Zero is a real value: answer at once, with no card. */
  const waitMs = () => {
    const fallback = Number.isFinite(Number(permissionTimeoutMs)) ? Math.max(0, Number(permissionTimeoutMs)) : 20_000;
    if (!getTimeoutMs) return fallback;
    const ms = Number(getTimeoutMs());
    // A missing or broken setting must not silently become "allow at once".
    return Number.isFinite(ms) ? Math.max(0, ms) : fallback;
  };
  // Tool calls this session announced, newest last. The engine sends
  // `source:{id}` on some permission asks (edit, read) but not on shell asks —
  // measured 28 Oct on 2.1.2: the shell event has id, sessionID, action,
  // resources and save, and no source at all. The chip is keyed by the tool
  // call's own id, so a shell ask without this fallback could never draw one.
  // The ask always follows the call it belongs to, and a call blocks until it is
  // answered, so the newest unclaimed call of the same family is the right one.
  const recentTools = new Map(); // sessionId -> [{ id, name, input, at }]
  const claimedTools = new Set(); // `${sessionId}\0${toolCallId}`
  const TOOL_MEMORY_MS = 120_000;
  const TOOL_MEMORY_MAX = 24;

  // "Always Allow" means this exact request again in this session, decided by the
  // operator. It is deliberately not the engine's own `always`: that saves the
  // request's `save` patterns for the whole project, and for an edit those
  // patterns are `*` — one click would let the AI edit anything, including
  // Synapse. The real memory is on disk (`permission-memory.js`); the fallback
  // keeps the gate usable on its own, e.g. in tests.
  const fallback = new Set();
  const memoryKey = (sessionId, action, resources) =>
    `${String(sessionId || '')}\u0000${String(action || '').toLowerCase()}\u0000${(resources || [])
      .map(String)
      .join('\u0001')}`;

  /** Remember one request for this session. Only the operator's answer reaches
   *  here; the gate itself never widens what it may do. What "the request" is
   *  comes from `grantKey`: a path for a file action, the executable and the
   *  files it names for a shell command — so the same script with a different
   *  tail does not ask again, and a different file still does. */
  function remember(sessionId, action, resources) {
    if (!sessionId) return false;
    const dir = sessions.get(sessionId)?.directory || root;
    // A private project does not remember its answers: the memory file lives outside
    // the project and would name the session and the paths asked about (15 Nov). The
    // answer still holds for this gate run; it just is not written down.
    if (isPrivateSession(sessionId) || isPrivateDir(dir)) return false;
    const grant = grantKey({ action, resources, cwd: dir, projectRoot: dir, harnessRoot: root, home });
    if (memory) return Boolean(memory.remember(sessionId, action, grant));
    fallback.add(memoryKey(sessionId, action, grant));
    return true;
  }

  const wasRemembered = (sessionId, action, resources) =>
    memory
      ? Boolean(memory.has(sessionId, action, resources))
      : fallback.has(memoryKey(sessionId, action, resources));

  /** The request inside an engine event, whatever envelope it arrived in. */
  function requestOf(ev) {
    const raw = ev?.raw || {};
    const data = raw.data || raw.properties || raw;
    const req = data.request || data;
    return {
      requestId: data.requestID || data.id || req.requestID || req.id || null,
      sessionId: req.sessionID || data.sessionID || ev?.sessionId || null,
      action: String(req.action || req.title || '').trim(),
      resources: Array.isArray(req.resources) ? req.resources : [],
      // The tool call this request belongs to, for the chip on its card. Some
      // asks carry it; a shell ask on 2.1.2 does not, which is why `observe`
      // keeps the calls and `inferToolCall` fills it in.
      toolCallId: req.source?.id || null,
    };
  }

  const same = (a) => String(a || '').replace(/\\/g, '/').replace(/\s+/g, ' ').trim().toLowerCase();
  const toolFamily = (name) => {
    const n = String(name || '').toLowerCase();
    if (/^(edit|write|patch|create|multiedit|apply_patch)$/.test(n)) return 'write';
    if (/^(shell|bash|execute|run|terminal)$/.test(n)) return 'shell';
    if (n === 'read') return 'read';
    return n;
  };
  const actionFamily = (action) => {
    const a = String(action || '').toLowerCase();
    if (/^(edit|write|patch|create|multiedit)$/.test(a)) return 'write';
    if (/^(shell|bash|execute|run)$/.test(a)) return 'shell';
    if (a === 'read') return 'read';
    return a;
  };

  /** Remember the tool calls the session announces, so an ask without a source
   *  can still be pinned to the call it is blocking. */
  function observe(ev) {
    const type = String(ev?.type || '');
    if (![EV.toolInputStarted, EV.toolInputEnded, EV.toolCalled].includes(type)) return;
    const data = ev?.raw?.data || {};
    const sessionId = data.sessionID || ev?.sessionId || null;
    const id = data.id || data.callID || null;
    if (!sessionId || !id) return;
    let list = recentTools.get(sessionId);
    if (!list) {
      list = [];
      recentTools.set(sessionId, list);
    }
    let entry = list.find((x) => x.id === id);
    if (!entry) {
      entry = { id, name: '', input: null, at: Date.now() };
      list.push(entry);
    }
    if (data.name) entry.name = data.name;
    if (data.input && typeof data.input === 'object') entry.input = data.input;
    // `input.ended` carries the model's JSON as text; parsing it here means a
    // call is matchable even if `session.tool.called` never arrives.
    if (typeof data.text === 'string' && !entry.input) {
      try {
        const parsed = JSON.parse(data.text);
        if (parsed && typeof parsed === 'object') entry.input = parsed;
      } catch { /* a fragment, not a complete input; `called` will carry it */ }
    }
    entry.at = Date.now();
    if (list.length > TOOL_MEMORY_MAX) list.splice(0, list.length - TOOL_MEMORY_MAX);
  }

  /** How strongly a remembered tool call matches the ask's resources. */
  function matchScore(tool, resources) {
    const input = tool?.input && typeof tool.input === 'object' ? tool.input : {};
    const command = same(input.command || input.cmd || input.script || input.code || '');
    const path = same(input.filePath || input.path || input.file || input.file_path || '');
    let score = 0;
    for (const raw of resources || []) {
      const value = same(raw);
      if (!value) continue;
      if (command && command.includes(value)) score += 3;
      else if (command && value.includes(command)) score += 1;
      if (path && (path.endsWith(value) || value.endsWith(path))) score += 3;
    }
    return score;
  }

  /** The call an ask belongs to when the engine omitted `source`. */
  function inferToolCall(request) {
    const list = (recentTools.get(request.sessionId) || []).filter(
      (tool) => Date.now() - tool.at <= TOOL_MEMORY_MS,
    );
    if (!list.length) return null;
    const family = actionFamily(request.action);
    const candidates = list.filter(
      (tool) => !claimedTools.has(`${request.sessionId}\u0000${tool.id}`) && toolFamily(tool.name) === family,
    );
    if (!candidates.length) return null;
    let best = candidates[0];
    let bestScore = matchScore(best, request.resources);
    for (const tool of candidates.slice(1)) {
      const score = matchScore(tool, request.resources);
      // A resource match outranks recency; with none, the newest call wins.
      if (score > bestScore || (score === bestScore && tool.at >= best.at)) {
        best = tool;
        bestScore = score;
      }
    }
    return best.id;
  }

  /**
   * The directory the shell call actually runs in.
   *
   * The engine's shell tool takes its own `workdir`; the permission event does not
   * carry it. Judging `../docs/design.md` against the session root called a file
   * inside the project an escape into `Synapse.Projects` and refused it (25 Nov).
   * The call is in `recentTools`, so use the workdir it announced.
   */
  function workdirOf(request, info) {
    const list = (recentTools.get(request.sessionId) || []).filter(
      (tool) => Date.now() - tool.at <= TOOL_MEMORY_MS,
    );
    const tool = list.find((entry) => entry.id === request.toolCallId);
    const raw = tool?.input?.workdir || tool?.input?.cwd || tool?.input?.directory;
    if (!raw) return info.directory;
    const resolved = resolvePath(raw, info.directory, { home });
    return resolved && !resolved.unknown && resolved.path ? resolved.path : info.directory;
  }

  async function sessionOf(sessionId, directory) {
    const cached = sessions.get(sessionId);
    if (cached) {
      if (directory && cached.directory !== directory) cached.directory = directory;
      return cached;
    }
    let raw = null;
    try {
      raw = await engine.getSession(sessionId);
    } catch { /* the engine may have moved on; the event's directory may still do */ }
    const info = {
      directory: raw?.directory || directory || null,
      role: raw?.metadata?.synapse?.role || null,
      task: raw?.metadata?.synapse?.task || null,
      title: raw?.title || null,
      // Set on the session, so it survives a restart: an ask that arrives before
      // the operator's window has said anything about the switch still honours it.
      // `automation` is the record; the old `fullAuto` name is the fallback.
      autoPermissions: readAutomation(raw).autoPermissions,
    };
    if (info.directory) sessions.set(sessionId, info);
    return info;
  }

  const autoPermissionsEnabled = (sessionId, info) => {
    if (autoPermissionsOn.has(sessionId)) return true;
    if (info?.directory) {
      const chosen = autoPermissionsDirs.get(normDir(info.directory));
      if (chosen !== undefined) return chosen;
    }
    return info?.autoPermissions === true;
  };

  /** Arm a pending ask, if its session wants the timeout. A zero wait is not a
   *  timeout at all: the ask is answered on the next microtask, before a card can
   *  be painted. */
  function arm(p) {
    if (p.timer || p.queued || !autoPermissionsEnabled(p.request.sessionId, p.info)) {
      // Not armed: the card is the operator's, and nothing should count down.
      delete p.autoAt;
      return;
    }
    const wait = waitMs();
    p.wait = wait;
    // When it will be allowed, so the card can count down instead of stating a
    // number that never moves (3 Nov — the same reason the question head counts).
    p.autoAt = Date.now() + wait;
    if (!wait) {
      p.queued = true;
      queueMicrotask(() => {
        p.queued = false;
        fire(p);
      });
      return;
    }
    p.timer = setTimeout(() => fire(p), wait);
    p.timer.unref?.();
  }

  async function fire(p) {
    if (!pendingAsks.has(p.request.requestId)) return;
    if (isHeld()) {
      // Reading: the card is not allowed on the operator's behalf, and its clock waits.
      if (p.autoAt) p.autoAt += 1000;
      p.timer = setTimeout(() => fire(p), 1000);
      p.timer.unref?.();
      return;
    }
    // The switch may have been turned off during the wait: then the card is the
    // operator's again, and nothing is answered behind their back.
    if (!autoPermissionsEnabled(p.request.sessionId, p.info)) {
      if (p.timer) clearTimeout(p.timer);
      p.timer = null;
      return;
    }
    const wait = waitMs();
    pendingAsks.delete(p.request.requestId);
    // A desk card that was allowed by the switch hands the screen over, exactly as
    // the operator's own click does — and the lease still ends when the call does.
    if (p.deskAsk) {
      const granted = await waitDesk(p);
      if (granted.cancelled) return;
      if (!granted.ok) {
        try {
          await engine.replyPermission(p.request.sessionId, p.request.requestId, 'reject');
          onDecision?.({
            ...p.entry, effect: 'deny', asked: true, decided: true,
            decidedBy: wait > 0 ? 'timeout' : 'full-auto',
            reason: `The screen stayed busy: ${granted.reason || 'no grant was available'}`,
          });
          log.warn(`a ${wait > 0 ? 'timed-out' : 'full-auto'} screen permission was not granted: ${granted.reason || 'no grant'}`);
        } catch (err) {
          pendingAsks.set(p.request.requestId, p);
          p.timer = null;
          log.warn(`could not refuse an unavailable screen request: ${err.message}`);
        }
        return;
      }
    }
    try {
      await engine.replyPermission(p.request.sessionId, p.request.requestId, 'once');
      const where = [p.info.role, p.info.task].filter(Boolean).join(' ');
      onDecision?.({
        ...p.entry,
        effect: 'allow',
        // A zero wait never put a card in front of the operator; a timed-out
        // one did. The chip is green for the first and amber for the second.
        asked: wait > 0,
        decided: true,
        decidedBy: wait > 0 ? 'timeout' : 'full-auto',
        reason:
          wait > 0
            ? `No answer within ${Math.round(wait / 1000)} seconds — allowed once.`
            : 'Full auto answers immediately — allowed once.',
      });
      log.info(
        wait > 0
          ? `permission timed out${where ? ` (${where})` : ''}: ${p.request.action || 'tool call'} — no answer, allowed once`
          : `permission allowed immediately${where ? ` (${where})` : ''}: ${p.request.action || 'tool call'} — full auto, no card`,
      );
    } catch (err) {
      // The request stays pending when the reply fails, so the operator still
      // sees the card. That is the safe way for this to break.
      pendingAsks.set(p.request.requestId, p);
      p.timer = null;
      log.warn(`could not answer a ${wait > 0 ? 'timed-out' : 'full-auto'} ${p.request.action || 'tool'} request: ${err.message}`);
    }
  }

  /** A shell permission that takes the screen gets a real resource lease before
   *  the engine is told "allow". The reply waits, so the tool cannot act until
   *  the grant exists. Older desk test doubles keep the synchronous claim. */
  async function grantDesk(p, { waitMs: waitForScreen = 6 * 60 * 60 * 1000, signal = null } = {}) {
    if (!p?.deskAsk) return { ok: true };
    if (signal?.aborted) return { ok: false, cancelled: true, reason: 'the request was cancelled' };
    const opts = {
      dir: p.info?.directory,
      role: p.info?.role,
      task: p.info?.task,
      sessionId: p.request?.sessionId,
      callId: p.request?.toolCallId || null,
    };
    if (desk?.takeQueued) {
      const out = await desk.takeQueued({ ...opts, waitMs: waitForScreen, signal });
      return out?.ok
        ? { ok: true, out }
        : { ok: false, cancelled: Boolean(signal?.aborted), reason: out?.reason || 'the screen resources are busy' };
    }
    const out = desk?.take?.(opts);
    return out?.ok ? { ok: true, out } : { ok: false, reason: out?.reason || 'the screen is not available' };
  }

  /** One cancellable wait per permission. Stop aborts it and the arbiter drops
   *  the queue entry; no later grant can arrive for a turn that was cut. */
  async function waitDesk(p) {
    const controller = new AbortController();
    const waiting = { controller, sessionId: p.request?.sessionId || '' };
    deskWaits.set(p.request.requestId, waiting);
    try {
      return await grantDesk(p, { signal: controller.signal });
    } finally {
      if (deskWaits.get(p.request.requestId) === waiting) deskWaits.delete(p.request.requestId);
    }
  }

  function cancelDesk(sessionId = '') {
    let cancelled = 0;
    for (const wait of deskWaits.values()) {
      if (sessionId && wait.sessionId !== sessionId) continue;
      if (!wait.controller.signal.aborted) {
        wait.controller.abort();
        cancelled += 1;
      }
    }
    return cancelled;
  }

  /**
   * Claim an already-shown gate card for an answer. This removes its timer and
   * queues the desk grant BEFORE the API replies to the engine. `answered` stays
   * as the synchronous hook for callers/tests that only clear card bookkeeping.
   */
  function prepareAnswer(requestId, decision = '') {
    const running = preparingDesk.get(requestId);
    if (running) return running; // a second view waits for the same grant; it never replies early
    const p = pendingAsks.get(requestId);
    if (!p) return Promise.resolve({ pending: false, desk: false, ok: true });
    if (p.timer) clearTimeout(p.timer);
    pendingAsks.delete(requestId);
    if (!p.deskAsk) return Promise.resolve({ pending: true, desk: false, ok: true });
    if (!decision || decision === 'reject') return Promise.resolve({ pending: true, desk: true, ok: true, allowed: false });
    const work = waitDesk(p).then((granted) => granted.cancelled
      ? { pending: false, desk: true, ok: false, cancelled: true, allowed: false, reason: granted.reason }
      : granted.ok
        ? { pending: true, desk: true, ok: true, allowed: true }
        : { pending: true, desk: true, ok: false, allowed: false, reason: granted.reason });
    preparingDesk.set(requestId, work);
    const done = () => { if (preparingDesk.get(requestId) === work) preparingDesk.delete(requestId); };
    work.then(done, done);
    return work;
  }

  /**
   * Turn Auto-Permissions on or off for a session. An open card follows
   * immediately: on arms it, off disarms it. Called by the API when the menu is
   * toggled; a session's saved metadata is honoured on its own at the first ask.
   */
  function setAutoPermissions(sessionId, on, directory = '') {
    if (!sessionId && !directory) return false;
    const key = normDir(directory || sessions.get(sessionId)?.directory || '');
    if (on) {
      if (sessionId) autoPermissionsOn.add(sessionId);
      if (key) autoPermissionsDirs.set(key, true);
    } else {
      if (sessionId) autoPermissionsOn.delete(sessionId);
      if (key) autoPermissionsDirs.set(key, false);
    }
    for (const p of pendingAsks.values()) {
      const sameProject = key && normDir(p.info?.directory) === key;
      if (p.request.sessionId !== sessionId && !sameProject) continue;
      if (on) arm(p);
      else {
        // Off, or an unrelated save: the card is the operator's, so no countdown.
        delete p.autoAt;
        if (p.timer) {
          clearTimeout(p.timer);
          p.timer = null;
        }
      }
    }
    // A timed screen request is the harness's own ask rather than the engine's,
    // so it lives in the desk. It follows the same switch like an open card.
    if (key) desk?.setAutoForPending?.({ directory: key, enabled: on, wait: waitMs() });
    return true;
  }

  /** The four switches, from the API. Only Auto-Permissions matters here. */
  function setAutomation(sessionId, automation, directory = '') {
    return setAutoPermissions(sessionId, automation?.autoPermissions === true, directory);
  }

  /** The old name, kept for callers and tests written before the four switches:
   *  "Full auto" allowed permission cards, so it is Auto-Permissions. */
  const setFullAuto = (sessionId, on, directory = '') => setAutoPermissions(sessionId, on, directory);

  /** The operator (or another view) answered a card: the timer must not fire.
   *  A desk card is also where the screen is handed over: allowing it *is* the
   *  lease, and nothing else takes one. */
  function answered(requestId, decision = '') {
    const p = pendingAsks.get(requestId);
    if (!p) return false;
    if (p.timer) clearTimeout(p.timer);
    pendingAsks.delete(requestId);
    if (p.deskAsk && decision && decision !== 'reject') {
      desk?.take?.({
        dir: p.info?.directory,
        role: p.info?.role,
        task: p.info?.task,
        sessionId: p.request?.sessionId,
        callId: p.request?.toolCallId || null,
      });
    }
    return true;
  }

  /** Settings changed the wait while cards were open: re-arm them on the new
   *  number, including a new zero, which answers them at once. */
  function retime() {
    const next = waitMs();
    for (const p of pendingAsks.values()) {
      // An unrelated Settings save must not give a card that has already waited
      // another full wait; only a changed wait moves it.
      if (p.wait === next && (p.timer || p.queued)) continue;
      if (p.timer) clearTimeout(p.timer);
      p.timer = null;
      p.queued = false;
      arm(p);
    }
    return pendingAsks.size;
  }

  const shown = (request) => {
    const text = request.resources.map((r) => String(r || '')).join(' ').replace(/\s+/g, ' ').trim();
    return text.length > 160 ? `${text.slice(0, 157)}…` : text;
  };

  async function answer(request, directory) {
    answering.add(request.requestId);
    try {
    const info = await sessionOf(request.sessionId, directory);
    if (!info.directory) {
      log.info(`permission left to the operator (${request.action || 'tool call'}) — the session directory is not known yet`);
      return null;
    }
    const cwd = workdirOf(request, info);
    const verdict = decide({
      action: request.action,
      resources: request.resources,
      cwd,
      projectRoot: info.directory,
      harnessRoot: root,
      home,
      protection: getProtection?.() || [],
      // The screen is the operator's, not the policy's: a command that would take
      // it asks until they give this run a desk lease (src/desk.js).
      deskHeld: Boolean(desk?.holds?.(info.directory)),
    });
    const deskAsk = verdict.scope === 'desk';
    const who = [info.role, info.task].filter(Boolean).join(' ');
    const what = shown(request);
    const isPath = /^(edit|write|read|patch|create)$/i.test(request.action);
    const entry = {
      requestId: request.requestId,
      sessionId: request.sessionId,
      toolCallId: request.toolCallId,
      action: request.action,
      resources: request.resources,
      resolved: isPath
        ? request.resources.map((r) => resolvePath(r, cwd, { home })?.path || String(r))
        : [],
      outside: verdict.outside,
      scope: verdict.scope,
      reason: verdict.reason,
      role: info.role,
      task: info.task,
      title: info.title,
      at: Date.now(),
    };
    const forgiven =
      !deskAsk &&
      verdict.effect === 'ask' &&
      wasRemembered(
        request.sessionId,
        request.action,
        grantKey({
          action: request.action,
          resources: request.resources,
          cwd,
          projectRoot: info.directory,
          harnessRoot: root,
          home,
        }),
      );
    if (verdict.effect === 'ask' && !forgiven) {
      // Pending: the chip is not drawn yet, but the operator's answer needs the
      // request on record to become one.
      onDecision?.({ ...entry, effect: 'ask', asked: true, decided: false, decidedBy: null });
      log.info(`permission asked${who ? ` (${who})` : ''}: ${request.action || 'tool call'} ${what} — ${verdict.reason}`);
      const pending = { request, info, entry, timer: null, queued: false, deskAsk };
      pendingAsks.set(request.requestId, pending);
      // A screen-taking script is the slow way round the screen tools (7 Dec). One
      // short nudge per session, while the card is up, so the model learns the tool.
      if (deskAsk) nudgeScreenTool(request.sessionId);
      // A desk card is armed like any other: with Auto-Permissions on for this
      // project it is allowed after the same wait, which is what makes an overnight
      // run possible — the card still shows, with its countdown, so an operator who
      // is awake can take it back or reject it. With the switch off, `fire()` leaves
      // it alone and it waits for their click.
      arm(pending);
      return verdict;
    }
    const decision = verdict.effect === 'deny' ? 'reject' : 'once';
    try {
      await engine.replyPermission(request.sessionId, request.requestId, decision);
      // The reply's own `message` field is dropped on this route: measured on
      // 2.1.2, the tool error is always "The user declined this tool call", with
      // no feedback. A synthetic note is the channel that actually reaches the
      // model, and the engine ends its turn on a declined call ("Step interrupted"),
      // so the note is also what lets it carry on with another approach.
      //
      // **Every refusal is told, whoever asked (18 Nov).** Workers always were; a
      // Single chat has been told since 16 Nov; but a refusal the policy made itself
      // was silent in the Architect's own chat. There, three attempts to stop one
      // process ended three turns with nothing said, and the operator had to nudge
      // the model by hand. The note is the harness's own words, so `policy` keeps it
      // from claiming the operator declined anything (see refusalNote).
      if (verdict.effect === 'deny') {
        // A refused read of the engine's own copy of a backgrounded command is the one
        // refusal that can be answered: the file is the model's own output, so it is
        // copied into the project and the note names the copy (17 Nov — a QC run waited
        // on a suite it could not read, and ended without its report).
        const adopted = adoptEngineCopy([...(request.resources || []), what], info.directory, { log });
        const note = adopted
          ? `PROHIBITED: that path is inside SYNAPSE_HARNESS, Synapse's own folder, so you cannot read it ` +
            `there. The output of that command is copied to ${adopted.path} — read that file; it grows while ` +
            `the command runs.`
          : refusalNote({ role: info.role, scope: verdict.scope, reason: verdict.reason, policy: true });
        // The note is the only thing that reaches the model after a refusal, and a turn that
        // is refused ends there — so it has to arrive, and it has to be said out loud when it
        // does not. A missing `synthetic` used to be swallowed by the `?.` on the call (5 Dec:
        // two refusals, no notes, no log line, and the turn stopped with nothing said).
        const send = engine.synthetic;
        // What the gate actually judged, when it says no: the command the engine handed
        // us, not the one the model wrote — they are not always the same string, and a
        // refusal nobody can explain afterwards is worse than the refusal (5 Dec).
        const judged = String((request.resources || []).join(' | ') || '(no resources)').slice(0, 400);
        log.info(`refused: ${String(request.action || 'call')} — ${judged}`);
        if (typeof send !== 'function') {
          log.warn(`refusal note not sent to ${request.sessionId}: this engine has no synthetic() — the model will not hear about it`);
        } else {
          Promise.resolve(send.call(engine, request.sessionId, note, {
            description: verdict.scope === 'prohibited' ? 'PROHIBITED' : 'permission refused',
          }))
            .then(() => log.debug(`refusal noted to ${request.sessionId} (${verdict.scope})`))
            .catch((err) => log.warn(`could not explain the refusal to ${request.sessionId}: ${err.message}`));
        }
        // The refusal just ended a step, and the model may stop there. The caller is told
        // at once, in this request's own voice, so it can watch that turn — the note above
        // may never arrive, and the run does not have to depend on it.
        try {
          onRefused?.({
            sessionId: request.sessionId,
            dir: info.directory || '',
            scope: verdict.scope,
            reason: verdict.reason,
            at: Date.now(),
          });
        } catch (err) {
          log.warn(`could not tell the caller about a refusal in ${request.sessionId}: ${err.message}`);
        }
      }
      onDecision?.({
        ...entry,
        effect: forgiven ? 'allow' : verdict.effect,
        // An auto-answer — policy or remembered — never asked the operator just
        // now. It was recorded as `asked: true` and drew an amber chip for a call
        // nobody was asked about; measured 26 Oct in the decision log.
        asked: false,
        decided: true,
        decidedBy: forgiven ? 'operator' : 'harness',
        ...(forgiven ? { reason: 'You allowed this earlier in the session.' } : {}),
      });
      // Every allowed call used to land here at info: 9,131 lines in one day, all of
      // them "this was fine". A refusal stays at info — the operator may want to know
      // — but an allow is what the log looks like when nothing is wrong, so it is
      // debug.
      const allowLine =
        `permission ${forgiven ? 'allow' : verdict.effect}${forgiven ? ' (remembered)' : ''}${
          who ? ` (${who})` : ''
        }: ${request.action || 'tool call'} ${what} — ${
          forgiven ? 'you allowed this earlier' : verdict.reason
        }`;
      if (verdict.effect === 'allow' || forgiven) log.debug(allowLine);
      else log.info(allowLine);
    } catch (err) {
      // The request stays pending when the reply fails, so the operator still
      // sees the card. That is the safe way for this to break.
      onDecision?.({ ...entry, effect: 'ask', asked: true, decided: false, decidedBy: null });
      // A request the engine has already closed is not a failure to answer: when two
      // shell calls from one step are asked together, resolving one can close the
      // other, and its reply lands on a 404 (measured 11 Nov, a worker's cleanup).
      // Only a genuine failure to answer is worth a warning.
      const line = `could not answer a ${request.action || 'tool'} request for ${request.sessionId}: ${err.message}`;
      if (/not found/i.test(String(err.message || ''))) log.debug(line);
      else log.warn(line);
    }
    return verdict;
    } finally {
      answering.delete(request.requestId);
    }
  }

  /** Handle one engine event. Returns a promise for tests; the caller ignores it. */
  function handle(ev) {
    if (ev?.type !== 'permission.asked') return null;
    const request = requestOf(ev);
    if (!request.requestId || !request.sessionId) {
      log.warn('permission.asked without a request or session id — left to the operator');
      return null;
    }
    // The engine sometimes omits `source` (all shell asks measured on 2.1.2).
    // Pair the ask with the call this session just announced; otherwise the
    // decision would be stored without a tool-call id and no chip could be drawn.
    if (!request.toolCallId) request.toolCallId = inferToolCall(request);
    if (request.toolCallId) claimedTools.add(`${request.sessionId}\u0000${request.toolCallId}`);
    return answer(request, ev.directory).catch((err) => {
      // A policy that throws must not take the server down with it; the request
      // stays pending, which puts it in front of the operator.
      log.warn(`permission check failed for ${request.sessionId}: ${err.message}; the operator sees it`);
      return null;
    });
  }

  /**
   * Would a card in this project be allowed on its own, and after how long?
   *
   * `null` when Auto-Permissions is off for it, so a caller can tell "the operator's
   * decision" from "no wait at all". The image tool's launch card asks this, which is how
   * a harness-owned ask is armed by exactly the rule that arms the engine's.
   */
  function autoTermsFor(directory) {
    const dir = String(directory || '');
    if (!dir) return null;
    const enabled = autoPermissionsEnabled(null, { directory: dir, autoPermissions: false });
    return enabled ? waitMs() : null;
  }

  /**
   * The same question for a harness ask that knows only its project folder (the
   * screen tool). A switch changed in this run wins; after a restart the project
   * chat's saved automation is the authority, read once and remembered.
   */
  async function autoTermsForDirectory(directory) {
    const key = normDir(directory || '');
    if (!key) return null;
    if (autoPermissionsDirs.has(key)) return autoPermissionsDirs.get(key) ? waitMs() : null;
    let list = [];
    try {
      list = await engine.listSessions();
    } catch {
      // No readable session list: leave the screen ask to the operator rather than guess.
      return null;
    }
    const chat = (Array.isArray(list) ? list : [])
      .filter((s) => s && !s.internal && s.directory && normDir(s.directory) === key)
      .sort((a, b) => (Number(b.updated) || 0) - (Number(a.updated) || 0))[0];
    if (!chat) return null;
    const enabled = readAutomation(chat).autoPermissions === true;
    autoPermissionsDirs.set(key, enabled);
    return enabled ? waitMs() : null;
  }

  return { handle, observe, requestOf, remember, setFullAuto, setAutoPermissions, setAutomation, answered, prepareAnswer, cancelDesk, retime, answering: (id) => answering.has(id), autoAllowAt: (id) => pendingAsks.get(id)?.autoAt ?? null, autoTermsFor, autoTermsForDirectory };
}
