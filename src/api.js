// Synapse API — a stable, engine-agnostic surface for the UI.
// Handlers call the engine adapter; nothing here knows about OpenCode.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { appendRun, readPlan, readRuns, runLedger, roleTotals, briefSession, logPlanState, BRIEF_KEY, HARNESS_KEY, harnessCore, ROLES } from './plans.js';
import { ensureProjectDoc, appendRequest as appendProjectRequest, appendChat, appendDecision as appendProjectDecision, appendEntry, setHandover, clearProjectMemory, restoreProjectMemory } from './project-doc.js';
import { ensureAgents } from './project-agents.js';
import { commitLabel, commitVcs, ensureVcs } from './project-vcs.js';
import { createFormAuto } from './form-auto.js';
import { setHold as holdTimers, clearHold as releaseTimers, isHeld } from './hold.js';import { answerTimeoutMs, formPages } from './auto-answer.js';
import { AUTOMATION_DEFAULTS, AUTOMATION_KEYS, cleanAutomation, nextSynapse, mayEnableAutoShutdown } from './automation.js';
import { saveAttachments, stampAttachmentName, uniqueAttachmentName } from './attachment-files.js';
import { skillRules, chatSkillRules, describeSkills } from './skills.js';
import { lastExchange } from './session-remove.js';
import { rulesFor, decide, resolvePath, refusalNote, SINGLE_RULES } from './permissions.js';
import { stopTargets, createStopper } from './stop.js';
import { PROJECTS_ROOT, SKILLS_DIR, ROOT, scratchDir, normDir, WEB_DIR, COMFY_LAUNCH_TEMPLATE, COMFY_LAUNCH_FILE } from './paths.js';
import { mayRender } from './imagegen.js';
import { configureImagegenAsks } from './imagegen/ask.js';
import { launchComfy, comfyUp, comfyQueue, comfyBusy, stopComfy, writeLauncher } from './imagegen/launch.js';
import { openComfySocket } from './comfy-ws.js';
import { applyComfyEvent, comfyProgress, clearComfyProgress, progressKind } from './imagegen/progress.js';
import { EV, turnOver } from '../web/events.js';
import { fail, refuseBusy } from './errors.js';
import { createTurnGuard } from './turn-guard.js';
import { createIdleCompactor } from './idle-compact.js';
import { createSilentRescue, refusedStop } from './silent-turn.js';
import { setRefusalHandler } from './refusal-watch.js';
import { braveEntries, entryBlockingWrite, protectionEntries, protectionFor } from './protection.js';
import { mayRecycleFolder } from './projects.js';
import { MESSAGE_PAGE_SIZE, trimMessagesForBrowser } from './transcript-page.js';

import {
  fetchProviderModels,
  fetchProviderLevels,
  thinkingVariants,
  variantIdsOf,
} from './providers.js';
import { levelForSend } from './effort.js';
export { levelForSend };
import { providerId } from './providers.js';
import { isLocalProvider, providerUp, modelDisplayName } from './providers.js';
import { fetchProviderLive } from './provider-live.js';
import { localServer } from './local-lease.js';
import { loadQueued, queuedMessageView, putQueued, dropQueued, renameQueuedDir } from './queued-sends.js';
import { providerApiKey } from './config.js';
import { configureBrowserAsks } from './browser/ask.js';
import { browserSettings } from './browser/settings.js';
import { writeDownloadStop } from './browser/stop-request.js';
import { readProjectRoles, writeProjectRoles, effectiveRoles, roleModel, mergeRoles } from './project-roles.js';
import { readPersona, writePersona } from './project-persona.js';
import * as windows from './windows.js';
import { questionSignature, guardDecision, readableAnswer } from './question-loop.js';
import { setProviderKey, providerKeyState, maskKey } from './secrets.js';
import { probeToolchain } from './toolchain.js';
import { busyInfo } from './busy.js';
import { addPrivateDir, addSession, isPrivateDir, isPrivateSession, removePrivateDir, setPrivateDirs } from './privacy.js';
import { purgeEngineLog, purgePrivateTraces, requestConsolePurge } from './privacy-purge.js';
import { noteDeletedProject } from './engine-purge.js';
import { clockOf } from './timers.js';
import { APP_VERSION, sourceVersion } from './version.js';
import { openInExplorer, resolveProjectPath } from './open-path.js';

// What an attachment may be. The old rule was six files of up to 8 MB each, which
// made twelve small screenshots impossible for no reason: the real cost is the
// bytes the provider is asked to read, not the number of names. The total is the
// same 48 MB the old six-file ceiling allowed; the count stays only as a sanity
// cap so one message cannot become an unreadable wall of chips.
const ATTACH_MAX_BYTES = 8 * 1024 * 1024;
const ATTACH_TOTAL_BYTES = 48 * 1024 * 1024;
const ATTACH_MAX_COUNT = 24;
// A steer is one instruction to a worker that is working, not a second brief.
// Long enough for a paragraph and a pasted error; short enough that it is read
// at the next step instead of displacing the task.
const STEER_MAX_CHARS = 4000;

/**
 * The files on an outgoing message, as the engine wants them.
 *
 * Tolerant by design: a malformed entry is dropped rather than failing the whole
 * send, because the operator's sentence matters more than their attachment. What
 * survives is bounded — count and size — and named, so the transcript can say what
 * arrived.
 */
/** What is in the project's `bin\`, if anything.
 *
 * A project's `bin` is the one folder whose contents are a *deliverable* — the app
 * that was built — rather than working state. Deleting it is a different consent
 * from deleting the sources beside it, so the dialog asks for it separately, and
 * this is what tells the dialog to ask.
 */
export function binContents(dir) {
  const bin = path.join(dir, 'bin');
  const found = { path: bin, exists: false, files: 0, bytes: 0 };
  try {
    if (!fs.statSync(bin).isDirectory()) return found;
  } catch {
    return found; // no bin folder: nothing to count
  }
  found.exists = true;
  const walk = (at) => {
    let entries;
    try {
      entries = fs.readdirSync(at, { withFileTypes: true });
    } catch {
      return; // an unreadable folder is skipped, not counted
    }
    for (const entry of entries) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      found.files += 1;
      try {
        found.bytes += fs.statSync(full).size;
      } catch { /* it went away while we looked */ }
    }
  };
  walk(bin);
  return found;
}

/**
 * Send a folder to the Windows Recycle Bin.
 *
 * `fs.rm` is permanent, and a project's folder is the operator's work, so deleting
 * a project has to be something they can take back. The shell is the only thing
 * that puts a folder in the bin, and .NET's FileSystem is the one API that asks it
 * to; it is called with the path in the *environment*, never spliced into the
 * command text, so a folder name can never become code.
 *
 * Resolves only when the folder is really gone — the exit code alone is not proof.
 */
/**
 * Empty a project's own `.project\scratch` before its folder is recycled.
 *
 * That folder is inside the project, so the Recycle Bin takes it along with
 * everything else. Measured 16 Nov: a drawing a deleted project had made was
 * still readable from the bin afterwards. Emptying it first keeps gigabytes of
 * build debris out of the bin.
 */
function emptyProjectScratch(dir) {
  const scratch = path.join(dir, '.project', 'scratch');
  try {
    if (!fs.existsSync(scratch)) return false;
    fs.rmSync(scratch, { recursive: true, force: true });
    return true;
  } catch (err) {
    app.warn(`could not empty the scratch folder inside a deleted project: ${err.message}`);
    return false;
  }
}

function recycleFolder(dir) {
  return new Promise((resolve, reject) => {
    // Newlines, never semicolons: the call is one statement spread over six lines,
    // and a `;` after `DeleteDirectory(` ends it mid-call — "MissingEndParenthesis
    // InMethodCall", which is what a join on ';' produced the first time.
    const script = [
      'Add-Type -AssemblyName Microsoft.VisualBasic',
      "$ErrorActionPreference = 'Stop'",
      '[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory(',
      '  $env:SYNAPSE_RECYCLE_TARGET,',
      '  [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,',
      '  [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)',
    ].join('\n');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], {
      windowsHide: true,
      env: { ...process.env, SYNAPSE_RECYCLE_TARGET: dir },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let noise = '';
    child.stderr.on('data', (chunk) => { noise += chunk; });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0 && !fs.existsSync(dir)) return resolve();
      // PowerShell's stderr is a stack trace: the useful line is the one that says
      // what went wrong, not the `+ CategoryInfo` noise around it.
      const lines = String(noise).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const detail =
        lines.find((l) => !l.startsWith('+') && /exception|denied|not found|in use|cannot/i.test(l)) ||
        lines.find((l) => !l.startsWith('+')) ||
        `the Recycle Bin refused it (exit ${code})`;
      reject(new Error(detail));
    });
  });
}

// One call per local provider, not one per model: its model list carries every level.
const providerLevelsCache = new Map(); // provider id -> { at, map }
export function advertisedVariant(ref, variant, cache) {
  const want = String(variant || '').trim();
  if (!want) return '';
  let variants = [];
  try {
    variants = cache?.get?.(ref)?.variants || [];
  } catch {
    // A cache that cannot answer is not a verdict on the level: the word is left alone.
    variants = [];
  }
  if (!variants.length) return want;
  const ok = variants.some((v) => String(v?.id ?? v ?? '') === want);
  return ok ? want : '';
}


/**
 * The providers this config says should be in the catalog, and which of them are not.
 *
 * A provider row with no models is not expected: the operator emptied it, or the server
 * never listed any. One with models *is* — the engine was told about it at start, so a
 * catalog without it is a catalog that has not finished loading (measured 6 Dec: the engine
 * answers before it registers the providers in its config, and three restarts out of five
 * served two models instead of 172).
 */
export function configuredProvidersWithModels(cfg) {
  const ids = (cfg?.engine?.opencode?.providers || [])
    .filter((p) => Array.isArray(p.models) && p.models.length)
    .map((p) => String(p.id || ''))
    .filter(Boolean);
  return [...new Set(ids)];
}

/** Which expected providers the engine's catalog does not carry yet. */
export function missingProviders(list, expected) {
  const have = new Set((Array.isArray(list) ? list : []).map((m) => String(m?.provider || '')));
  return (Array.isArray(expected) ? expected : []).filter((id) => !have.has(id));
}

export function normalizeAttachments(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  let total = 0;
  // One clock for the message: every file it carries is stamped with the same second,
  // and a repeated name within it is numbered rather than overwritten.
  const at = Date.now();
  const taken = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (out.length >= ATTACH_MAX_COUNT) break;
    const data = String(item.data || '').replace(/^data:[^;]*;base64,/, '');
    if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) continue;
    // Base64 length to bytes, minus the padding: len*3/4 alone over-counts by the
    // two '=' of a single-byte tail, which refused a file of exactly the limit.
    const pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
    const size = Math.floor((data.length * 3) / 4) - pad;
    if (size > ATTACH_MAX_BYTES) continue;
    // One file over the message budget is dropped; a later, smaller one may still
    // fit, so this does not abandon the rest.
    if (total + size > ATTACH_TOTAL_BYTES) continue;
    total += size;
    const name = uniqueAttachmentName(stampAttachmentName(String(item.name || 'attachment').slice(0, 120), at), taken);
    taken.add(name);
    out.push({
      name,
      mime: String(item.mime || 'application/octet-stream').slice(0, 120),
      data,
    });
  }
  return out;
}

/**
 * The config as the browser may see it: no password, no provider key — a mask and
 * "one exists" instead. Exported because the runner can change the config too (a run
 * measures a model's real window and writes it), and the page has to be told that
 * without being handed the secrets.
 */
export function toClientConfig(cfg) {
  const c = structuredClone(cfg);
  if (c.engine?.opencode) {
    const pw = c.engine.opencode.password || '';
    c.engine.opencode.password = '';
    c.engine.opencode.passwordSet = Boolean(pw);
    // A provider's key is never sent to the browser. The screen shows a mask
    // and knows whether one exists; the value itself stays on this side.
    c.engine.opencode.providers = (c.engine.opencode.providers || []).map((p) => {
      const stored = providerKeyState(p.id);
      const literal = String(p.apiKey || '');
      const fromEnv = /^env:/i.test(literal);
      return {
        ...p,
        apiKey: fromEnv ? literal : '',
        apiKeySet: stored.set || Boolean(literal && !fromEnv),
        apiKeyMasked: stored.set ? stored.masked : literal && !fromEnv ? maskKey(literal) : '',
        apiKeyFrom: stored.set ? 'stored' : fromEnv ? literal : literal ? 'config' : '',
      };
    });
  }
  return c;
}

/** Every model's configured window, keyed by ref — what a save is compared against. */
function windowMap(config) {
  const out = {};
  for (const provider of config?.engine?.opencode?.providers || []) {
    for (const model of provider?.models || []) {
      if (!provider.id || !model?.id) continue;
      out[`${provider.id}/${model.id}`] = Number(model.context) || 0;
    }
  }
  return out;
}

/**
 * Why a folder name cannot be used, or null when it can.
 *
 * Deliberately strict: this renames a real folder that holds a project, so a name
 * Windows cannot create is refused here rather than half-way through a move.
 */
export function folderNameProblem(folder) {
  const name = String(folder ?? '').trim();
  if (!name) return 'a folder needs a name';
  if (name === '.' || name === '..') return 'that is not a folder name';
  if (/[<>:"/\\|?*]/.test(name)) return 'a folder name cannot contain < > : " / \\ | ? *';
  if (/[. ]$/.test(name)) return 'a folder name cannot end with a dot or a space';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) return 'Windows reserves that name';
  if (name.length > 120) return 'that name is too long';
  return null;
}

/**
 * Start the renderer: the operator's own launcher if they pointed at one, otherwise
 * Synapse's generated copy of the shipped template.
 *
 * Two callers want exactly this — a render that found the renderer down, and the rail's
 * START chip — so they share one path and cannot drift. Starting loads nothing and draws
 * nothing: ComfyUI comes up idle, which is why it can be started from here and then used
 * in a browser.
 */
function startRenderer({ box = {}, log = null } = {}) {
  const script = String(box.launch || '').trim();
  let file = script;
  if (!file) {
    const made = writeLauncher({
      templateFile: COMFY_LAUNCH_TEMPLATE,
      target: COMFY_LAUNCH_FILE,
      home: String(box.home || '').trim(),
      args: box.args,
    });
    if (!made.ok) return { ok: false, why: made.why };
    file = made.file;
  }
  const started = launchComfy(file, { log });
  if (!started.ok) return { ok: false, why: started.why };
  return { ok: true, file: started.file };
}

export function createApi({ getConfig, applyConfig, power, engine, logger, getBootError, projects, toolStats, probe, modelCache, traceReasons, inspectModel: inspectRef, probeDir, runs, desk, localLease, resourceArbiter = null, engineUpdate, synapseUpdate, restart, stopSelf, pcShutdown, notify, providerSync, permissionLog, permissionGate, permissionMemory,
  // The folder a wipe may delete from, how long it waits for Windows to let go, and
  // the note a deleted project leaves for the engine's next start. All three are the
  // harness's own defaults; a test supplies its own so it never touches the
  // operator's projects or the live `data\` folder.
  projectsRoot = PROJECTS_ROOT,
  wipeTimeoutMs = 12_000,
  notePurge = noteDeletedProject,
  // A timer is addressed to a session, so it dies with the session or the folder.
  dropTimers = () => 0,
  dropTimer = () => false,
  // The page's own view of them: the rail's glyph, the Cancel and Add Note chips.
  listTimers = () => ({ timers: [], recent: [] }),
  cancelTimer = () => ({ ok: false }),
  addTimerNote = () => ({ ok: false }),
  // The message ledger read by /api/pending; tests supply their own queue.
  loadQueue = loadQueued,
}) {
  const app = logger.channel('app');

  /**
   * May this caller touch the timer in that session?
   *
   * The armed list hides a private project's timers from a LAN view (`GET /api/timers`),
   * so the two things a view can *do* to a timer have to agree with what it can see:
   * otherwise a chip that is not drawn could still be called, and a note would be
   * delivered into a project the view cannot read.
   */
  async function assertTimerVisible(sessionId, remote) {
    if (!remote) return;
    const timer = (listTimers()?.timers || []).find((t) => String(t.sessionId || '') === String(sessionId));
    if (timer) {
      if (isPrivateDir(timer.dir)) throw fail(403, 'that timer belongs to a private project');
      return;
    }
    // No armed timer to name the folder — the call was cancelled before it armed, or it
    // is still waiting for its turn to end. The session's own folder is then the only
    // thing that can say whether this view may touch it.
    let session = null;
    try {
      session = await engine.getSession?.(sessionId);
    } catch {
      // A session the engine cannot describe is not a session this view is refused
      // for: no folder is known, so there is no private folder to protect here.
      session = null;
    }
    if (session?.directory && isPrivateDir(session.directory)) {
      throw fail(403, 'that timer belongs to a private project');
    }
  }
  // One guard per chat the operator drives: the Architect's own turn has no run, and
  // nothing was watching it (13 Nov).
  const turnGuards = new Map();
  // Which project a session works in, as far as the pages have told us. Used to know which
  // directory's turn ended — the image tool's per-turn allow is cleared with it.
  const sessionDirs = new Map();
  // The newest engine event per session. The guard cannot tell "the provider is
  // working" from "nothing happened" by reading the transcript: a retry or a step
  // beginning writes no message yet. Only events that mean work count — a status
  // heartbeat is not progress, and the turn's own end is the guard's other signal.
  const lastEventAt = new Map();
  const ACTIVITY_EVENTS = new Set([
    EV.stepStarted,
    EV.retryScheduled,
    EV.textDelta,
    EV.reasoningDelta,
    EV.textEnded,
    EV.reasoningEnded,
    EV.toolCalled,
    EV.toolInputStarted,
    EV.toolInputEnded,
    EV.toolSuccess,
    EV.toolFailed,
    EV.usageUpdated,
    EV.compactionStarted,
    EV.compactionDelta,
    EV.compactionEnded,
    EV.compactionFailed,
  ]);
  // A turn that ended with nothing in it is asked to carry on. `src/silent-turn.js`
  // says what that shape is and why it is not a finished turn; the rescue is here
  // because it needs the engine, the local-model lease and the next turn's watcher.
  const silentTurns = createSilentRescue({
    engine,
    log: app,
    notify,
    localServerFor: (ref) => localServer(getConfig() || {}, ref),
    lease: localLease,
    watch: (sessionId, dir, since, local) => watchTurn(sessionId, dir, since, { local }),
  });
  // A refused call ends the step it was in, and the engine usually ends the turn with it.
  // The gate reports the refusal as it happens; the transcript is read a moment later and
  // the same rescue a silent turn gets is offered — with the words built for a refusal.
  // This does not depend on the refusal note arriving, which it sometimes did not.
  setRefusalHandler(({ sessionId, dir = '', at = Date.now() } = {}) => {
    if (!sessionId) return;
    setTimeout(async () => {
      try {
        if (!silentTurns) return;
        const messages = await engine.getMessages(sessionId).catch(() => null);
        if (!Array.isArray(messages) || !messages.length) return;
        const refused = refusedStop(messages, { since: Number(at) - 300_000, requireNote: false });
        if (!refused) return;
        await silentTurns.carryOn({ sessionId, dir, refused });
      } catch (err) {
        app.warn(`could not answer a refusal in ${sessionId}: ${err.message}`);
      }
    }, 2500);
  });
  // Downloads are a live page state, not a chat message: the browser process reports
  // progress here, the page draws it, and a reload asks for what is still running.
  const browserDownloadLog = new Map();
  const browserDownloadState = new Set(['starting', 'inProgress', 'saving', 'completed', 'canceled', 'interrupted']);

  /**
   * Throw away the watcher for a session, whatever it was doing.
   *
   * Stop is the operator ending the turn themselves, so the tail it leaves is not a
   * fault: the guard is discarded without reporting, and the count of silent rescues
   * goes with it. The same is done when a turn is started again — a watcher for a turn
   * nobody owns any more would only report the wrong turn's end.
   */
  function forgetTurn(sessionId) {
    const guard = turnGuards.get(sessionId);
    turnGuards.delete(sessionId);
    lastEventAt.delete(sessionId);
    silentTurns.reset(sessionId);
    if (!guard) return false;
    if (typeof guard.discard === 'function') guard.discard();
    else guard.stop?.();
    return true;
  }

  function watchTurn(sessionId, dir, since = 0, { local = false, modelName = '' } = {}) {
    // The loop guard can be off; the background-output mirror still has to run, so the
    // watcher always starts and `loops` decides only the nudging half.
    const loops = getConfig()?.worker?.loopGuard !== false;
    // The pace half of the same guard, and its own switch: off until the operator sets it,
    // with the absolute line they chose (8 Dec).
    const rateGuard = getConfig()?.worker?.loopRate === true;
    const rateMax = Number(getConfig()?.worker?.loopRateMax) || 200;
    // The reasoning loop has its own switch and is on unless it was turned off: eight
    // verbatim copies of a line is not a judgement call (10 Dec).
    const reasoningLoop = getConfig()?.worker?.reasoningGuard !== false;
    turnGuards.get(sessionId)?.stop?.();
    const guard = createTurnGuard({
      engine,
      sessionId,
      dir,
      log: app,
      notify,
      since,
      loops,
      reasoningLoop,
      rateGuard,
      rateMax,
      // A local model loads in six minutes or it does not; a cloud provider is a
      // queue, so its window is counted from whatever the engine last did.
      local,
      modelName,
      activityAt: () => lastEventAt.get(sessionId) || 0,
      // The end of the turn: a silent one is asked to carry on, and any other one is
      // proof the chat is healthy again.
      onTurnEnd: ({ silent, refused, looped }) => {
        // A turn the reasoning guard already stopped and nudged has had its rescue: a
        // second one on top of it would be two voices in one turn, and the first one was
        // the answer to the loop (10 Dec).
        if (looped) {
          silentTurns.reset(sessionId);
          return;
        }
        // A turn that stopped on the harness's own refusal gets the same rescue, with the
        // note that names the policy and offers the operator's hands (5 Dec).
        if (refused && !silent) {
          const liveRun = (runs?.active?.() || []).some((run) => normDir(run?.dir) === normDir(dir));
          const name = path.basename(String(dir || '')) || sessionId;
          if (liveRun) {
            app.info(`${name}: a run is live, so a refusal is left to it`);
            return;
          }
          silentTurns.carryOn({ sessionId, dir, refused }).catch((err) => {
            app.warn(`${name}: could not answer a refused turn: ${err.message}`);
          });
          return;
        }
        if (!silent) {
          silentTurns.reset(sessionId);
          return;
        }
        // A live delegation owns the Architect: the runner wakes it when a worker
        // reports, and a rescue on top of that would be two voices in one turn.
        const liveRun = (runs?.active?.() || []).some((run) => normDir(run?.dir) === normDir(dir));
        if (liveRun) {
          app.info(`${path.basename(String(dir || '')) || sessionId}: a run is live, so a silent turn is left to it`);
          return;
        }
        silentTurns.carryOn({ sessionId, dir, silent }).catch((err) => {
          app.warn(`${path.basename(String(dir || '')) || sessionId}: could not answer a silent turn: ${err.message}`);
        });
      },
      // The mirror does not need the loop guard's four-second rhythm: a backgrounded
      // command runs for minutes. Polling less often when that half is off keeps a long
      // chat from re-reading its transcript every four seconds.
      everyMs: loops ? 4000 : 10000,
    });
    turnGuards.set(sessionId, guard);
    guard.start();
  }

  // A sign-in is a permission: the card is the ask, and only an Allow opens a window.
  // The registry is shared with the runner, which pauses the stall clock while it waits.
  const browserAsks = configureBrowserAsks({ notify, log: app });

  // Starting the renderer is a permission as well: the card is the ask, and only an Allow
  // opens a window. It is armed on the same terms as any other card when Auto-Permissions
  // is on for the project — a launch is not the operator's mouse and keyboard, so unlike
  // the screen it may be allowed on their behalf after the countdown.
  const imageAsks = configureImagegenAsks({
    notify,
    log: app,
    autoTerms: (dir) => permissionGate?.autoTermsFor?.(dir) ?? null,
  });

  // Stop lives in one place now. Every route that stops anything — the gentle
  // press, the immediate one, a stop from a permission card — goes through this,
  // and this is the only thing that interrupts a session. See src/stop.js for the
  // engine behaviour that made the old arrangement fail.
  const stopper = createStopper({
    engine,
    runs,
    desk,
    log: app,
    notify,
  });

  // ── the timed shutdown's clock ──────────────────────────────────────
  // Twenty seconds of warning, and both waits owned by the server. A hidden window's
  // timers are throttled by the browser — the tray is exactly when this feature is
  // wanted, and a 20-second countdown in a hidden page can take twenty minutes or
  // never come. The page draws the countdown; it does not keep it.
  const POWER_COUNTDOWN_SEC = 20;
  let powerGrace = 0;
  let powerTick = 0;
  // Set while the countdown was armed by Auto-Shutdown rather than by the old
  // "turn the PC off when the Architect finishes" setting. Everything else in
  // powerRefusal still guards the final second.
  let powerByAutomation = false;

  function clearPower() {
    let was = false;
    if (powerGrace) { clearTimeout(powerGrace); powerGrace = 0; was = true; }
    if (powerTick) { clearInterval(powerTick); powerTick = 0; was = true; }
    powerByAutomation = false;
    return was;
  }

  /** Why the machine must stay on, or null when it may go. Shared by the route and
   *  the countdown so the last second is guarded as hard as the request.
   *
   *  `byAutomation` is passed explicitly by the countdown: it clears the flag as it
   *  disarms, and reading the cleared flag here is how Auto-Shutdown spent a night
   *  refusing itself (4 Nov: "Turning the PC off when the Architect finishes is off
   *  in Settings", every twenty minutes until morning). */
  function powerRefusal(confirmed, byAutomation = powerByAutomation) {
    const c = getConfig();
    if (!byAutomation && c?.shutdown?.whenDone !== true) {
      return 'Turning the PC off when the Architect finishes is off in Settings.';
    }
    if (!confirmed) return 'The countdown has to be confirmed before the PC is turned off.';
    if ((runs?.active?.() || []).length) return 'A run is still going, so the PC was left on.';
    // The watcher already refuses to arm under a timer; this is the last second, where
    // the countdown started before the timer did. A wake that does not happen is work
    // the operator asked for (30 Nov).
    const wake = awaitingWake();
    if (wake) return `A timer is due at ${clockOf(wake.due)}, so the PC was left on.`;
    if (!pcShutdown) return 'This build cannot turn the PC off.';
    return null;
  }

  /** The soonest armed wake, if any: what makes the harness "not finished". */
  function awaitingWake() {
    const armed = (listTimers()?.timers || [])
      .filter((t) => Number(t?.due) > 0)
      .sort((a, b) => Number(a.due) - Number(b.due));
    return armed[0] || null;
  }

  function startPowerCountdown() {
    powerGrace = 0;
    // Who armed it, remembered across clearPower() at the final tick.
    const automated = powerByAutomation;
    let left = POWER_COUNTDOWN_SEC;
    notify?.({ kind: 'shutdown-warning', seconds: left, automated });
    powerTick = setInterval(() => {
      // A run that started during the countdown means the operator is back at work.
      if ((runs?.active?.() || []).length) {
        clearPower();
        app.info('timed shutdown cancelled: a run started');
        notify?.({ kind: 'shutdown-cancelled', reason: 'A run started.' });
        return;
      }
      // A timer set during the countdown is the same news: something will wake.
      const wake = awaitingWake();
      if (wake) {
        clearPower();
        app.info(`timed shutdown cancelled: a timer is due at ${clockOf(wake.due)}`);
        notify?.({ kind: 'shutdown-cancelled', reason: `A timer is due at ${clockOf(wake.due)}.` });
        return;
      }
      left -= 1;
      if (left > 0) {
        notify?.({ kind: 'shutdown-tick', seconds: left, automated });
        return;
      }
      clearPower();
      // `clearPower` resets the automation flag, so the answer is carried across
      // the disarm: the countdown was armed by Auto-Shutdown, and that is what
      // authorises the last second.
      const refused = powerRefusal(true, automated);
      if (refused) {
        app.warn(`timed shutdown did not run: ${refused}`);
        notify?.({ kind: 'shutdown-cancelled', reason: refused });
        return;
      }
      app.info('timed shutdown: turning the PC off');
      notify?.({ kind: 'shutdown-done' });
      pcShutdown();
    }, 1000);
    powerTick.unref?.();
  }

  // The last brief we handed each session, so an unchanged plan does not PUT
  // the same text again on every message.
  const briefed = new Map();
  // The harness core is static for the life of the process; one PUT per session is
  // enough. The plan brief still refreshes as the project changes.
  const briefedCore = new Map();

  // Conversations with a compact in flight. The operator can only start one from
  // one window, but the route is open to any client, and a second compact while
  // the engine is summarising would create two chats from one.
  const compacting = new Set();
  // A compact is a request plus a wait for the engine's summary. Stop must end
  // the wait, not leave the page disabled until the three-minute timeout.
  const compactCancels = new Set();
  function cancelCompact(sessionId) {
    if (!compacting.has(sessionId)) return false;
    compactCancels.add(sessionId);
    return true;
  }

  /**
   * Compact in place: the engine writes a handover and condenses the model's
   * context, while the chat keeps its history.
   *
   * This is the manual form of what the engine already does automatically, and the
   * quiet form of it too (`quiet`: started by the harness at the end of a turn, so
   * the wait happens while the operator reads the answer — src/idle-compact.js).
   * The difference between the two is what the page is told, not what is written:
   * both leave the same handover in the project document and the same card in the
   * chat.
   *
   * It is refused while anything is running (a chapter cannot close mid-turn) and
   * while another compact on the same chat is in flight. Nothing is written to the
   * project document unless the engine produced a handover: a failed compaction
   * leaves everything exactly as it was.
   *
   * There is no replacement session. The conversation, its session metadata, its
   * permissions and the operator's scroll position stay; the compaction appears
   * as one more card in the transcript. The project document's `## Handover`
   * carries the durable summary.
   */
  async function compactInPlace(sessionId, { timeoutMs = 180000, quiet = false } = {}) {
    requireReady();
    if (compacting.has(sessionId)) {
      throw fail(409, 'this conversation is already being compacted');
    }
    const busy = await busyFor(sessionId);
    if (busy.busy) throw refuseBusy(busy);
    const session = await engine.getSession(sessionId);
    if (!session?.directory) {
      throw fail(400, 'this conversation is not in a project folder');
    }
    const before = await engine.getMessages(sessionId).catch(() => []);
    if (!before.length) {
      throw fail(400, 'there is nothing to compact yet');
    }
    compacting.add(sessionId);
    compactCancels.delete(sessionId);
    // The page hears about a quiet one the moment it starts, so the Compact chip can
    // say what is happening while the chat itself stays idle (it is not a turn the
    // operator started, and nothing of it is drawn).
    if (quiet) {
      notify?.({
        kind: 'project',
        type: 'project.compacting',
        quiet: true,
        sessionId,
        directory: session.directory,
        at: Date.now(),
      });
    }
    const cancelled = () => {
      const err = new Error('the compaction was cancelled; nothing was deleted');
      err.status = 409;
      return err;
    };
    try {
      try {
        await engine.compact(sessionId);
      } catch (err) {
        const wrapped = new Error(`the engine could not compact: ${err.message}`);
        wrapped.status = 502;
        throw wrapped;
      }
      const handover = await waitForHandover(sessionId, before, timeoutMs, compactCancels);
      if (compactCancels.has(sessionId)) throw cancelled();
      if (!handover) {
        throw fail(504, 'the engine did not write a handover in time; nothing was deleted');
      }
      if (handover.failed) {
        const err = new Error(`${handover.reason || 'the compaction failed'}; nothing was deleted`);
        err.status = handover.cancelled ? 409 : 502;
        throw err;
      }
      const at = handover.at || Date.now();
      if (!setHandover(session.directory, handover.text, { at })) {
        throw fail(500, 'the handover could not be written to the project document; nothing was deleted');
      }
      if (compactCancels.has(sessionId)) throw cancelled();
      const marker = appendEntry(
        session.directory,
        'compact',
        `The conversation was compacted in place after ${handover.messages} messages; the handover is in this document.`,
        { at },
      );
      if (marker && marker.ok === false) app.warn(`could not mark the compact in the project document: ${marker.error}`);
      app.info(
        `compacted ${sessionId} in place${quiet ? ' while the answer is read' : ''}: ` +
          `${handover.messages} messages, handover ${handover.text.length} chars`,
      );
      notify?.({
        kind: 'project',
        type: 'project.compacted',
        inPlace: true,
        quiet,
        oldSessionId: sessionId,
        sessionId,
        directory: session.directory,
        at,
      });
      return {
        ok: true,
        inPlace: true,
        sessionId,
        oldSessionId: sessionId,
        at,
        messages: handover.messages,
        summary: handover.text,
      };
    } finally {
      compacting.delete(sessionId);
      compactCancels.delete(sessionId);
    }
  }

  /**
   * Compacting at the end of a turn, while the operator reads the answer.
   *
   * The decision is `src/idle-compact.js`; this is the harness's answer to "may it
   * run now", which is about everything *else* that could be using this machine.
   */
  const idleCompactor = createIdleCompactor({
    log: app,
    enabled: () => {
      const oc = getConfig()?.engine?.opencode || {};
      // The engine's own background summaries already write the summary during the
      // turn and apply it at the threshold, so there is nothing left for this to
      // save — and a second summary would be paid for twice.
      return oc.compactionIdle !== false && oc.compactionBackground !== true;
    },
    compact: (sessionId) => compactInPlace(sessionId, { quiet: true }),
    readMessages: (sessionId) => engine.getMessages(sessionId),
    readSession: (sessionId) => engine.getSession(sessionId),
    contextFor: (session) => windows.knownWindow(getConfig() || {}, String(session?.model || ''), { cache: modelCache }).context,
    blocked: async (sessionId, session) => {
      // The one question, asked of the one answer: does this project carry on by
      // itself? `session.auto` is Keep Building with Single folded in, so a Single
      // chat is always false and a Multi one is whatever the cog says. On means the
      // Architect will be told to keep executing the plan, so there is no idle
      // moment to use. No other evidence is gathered here — a second opinion on a
      // fact the runner owns is how the last round of bugs started (src/automation.js).
      if (session.auto === true) return 'Keep Building is on, so the workflow will carry on';
      // The only other thing worth waiting for is the machine: a local server takes
      // one turn at a time, and another chat's message in the queue is the operator
      // waiting. That is a fact about the hardware, not a guess about the workflow.
      const server = localServer(getConfig() || {}, String(session.model || ''));
      const held = server ? localLease?.holderOf?.(server.key) : null;
      if (held) return `the local server is busy with ${held.holder || 'another turn'}`;
      return null;
    },
  });

  /**
   * The moment the workflow has stopped: a chat turn ended and nothing was handed
   * to a worker (src/runs.js, `handleTurn`). Not a timer and not a guess — the
   * runner knows whether it just started a run, and this is told, not checked.
   */
  runs?.setWorkIdle?.((sessionId) => {
    idleCompactor.consider(sessionId).catch((err) => {
      app.warn(`could not consider an idle compaction for ${sessionId}: ${err.message}`);
    });
  });

  /**
   * The idle compactor, for the server's event relay and the busy answers.
   *
   * One accessor rather than a second copy of the rule: a session the harness is
   * quietly compacting is not a chat that is working, and the page must not be told
   * it is (see `busyFor`).
   */
  const quietlyCompacting = (sessionId) => idleCompactor.quietlyCompacting(sessionId);
  const quietCompactionSince = (sessionId) => idleCompactor.quietlyCompactingSince?.(sessionId) || 0;

  // Is each local model server answering, and when did we last ask. Four seconds:
  // the sidebar polls, and a dead port must not be retried on every tick.
  const healthCache = new Map();
  // ComfyUI's last answer, held for the same few seconds the row is polled on.
  let comfyHealth = null;
  // When the rail or a render last launched the renderer, so every view can say
  // "starting" until ComfyUI answers (or the launch wait is spent).
  let comfyStartingSince = 0;
  const COMFY_STARTING_MS = 60000;
  // The renderer's own socket, opened once and reconnecting on its own (src/comfy-ws.js).
  let comfySocket = null;

  // Who started the work in each directory. Used only for the sentence a refused
  // sender reads — "started from laptop" — never to decide anything.
  const drivers = new Map();

  /**
   * Is the project this session belongs to busy, and why.
   *
   * The engine's active list is the authority for a turn, the runner's live map
   * for a delegated run, and a pending permission for a card. General sessions
   * have their own directory, so the same comparison locks only themselves.
   */
  async function busyFor(sessionId) {
    // No session, no work. Without this the engine is asked about `null`, answers
    // 400, and the catch below reads that as "the engine is down" — so a caller
    // with no session was told the engine had stopped while it was answering every
    // other route (7 Nov).
    if (!sessionId) return { busy: false };
    let directory = '';
    try {
      directory = (await engine.getSession(sessionId))?.directory || '';
    } catch (err) {
      // The engine is not answering. Nothing can be running, but the reason matters:
      // 'Nothing is running now' for a dead engine is a lie the operator would act on.
      return { busy: false, engineDown: true, reason: err.message };
    }
    if (!directory) return { busy: false };

    const [active, sessions, permissions] = await Promise.all([
      safe(() => engine.listActiveSessions(), []),
      safe(() => engine.listSessions(), []),
      safe(() => engine.listPendingPermissions(), []),
    ]);
    const bySession = new Map((sessions || []).map((s) => [s.id, s]));
    const waiting = (permissions || [])
      .map((p) => {
        const session = bySession.get(p.sessionId || p.sessionID);
        return session && normDir(session.directory) === normDir(directory)
          ? { ...p, directory, sessionId: session.id, title: session.title }
          : null;
      })
      .filter(Boolean);
    const forms = await safe(() => engine.listForms(sessionId), []);
    // A chat the harness is compacting in the background is not a chat that is
    // working. The engine lists that compaction as a turn, so without this the
    // composer was taken away — and a message sent then was steered into the
    // summary — while the operator was reading the answer (src/idle-compact.js).
    const quietly = new Set((active || []).filter((id) => quietlyCompacting(id)));
    const live = (active || []).filter((id) => !quietly.has(id));
    // A local turn owns the model and resources from the moment its reservation
    // is granted, while its prompt handoff runs before the engine can report it
    // active. Count it as working for this chat.
    for (const own of localLease?.owned?.() || []) {
      if (own.sessionId && normDir(own.dir) === normDir(directory) && !live.includes(own.sessionId)) live.push(own.sessionId);
    }
    // Which session is being compacted, not merely whether any is: the old count
    // compared the two lists and attached "compacting" to whichever chat had asked,
    // so a compaction in one project told every other chat's chip it was compacting
    // (13 Dec). It is a question about this session, so it is asked about this one.
    const info = busyInfo({
      directory,
      active: live,
      sessions,
      runs: runs?.active?.() || [],
      permissions: waiting,
      forms: (forms || []).map((f) => ({ ...f, directory })),
      driver: drivers.get(sessionId) || drivers.get(normDir(directory)) || null,
    });
    return quietly.has(sessionId)
      ? { ...info, compacting: true, compactingAt: quietCompactionSince(sessionId) || Date.now() }
      : info;
  }

  /** Finish project ownership from the chat the operator sees, even while the
   *  active/parked turn belongs to a hidden worker session of that project. */
  async function finishProject(sessionId, why) {
    if (!localLease) return false;
    if (typeof localLease.releaseProject !== 'function') return localLease.releaseSession(sessionId);
    let dir = '';
    try { dir = (await engine.getSession(sessionId))?.directory || ''; } catch { /* use ids below */ }
    return localLease.releaseProject({ sessionId, dir }, why);
  }

  /**
   * Is any work in progress, and why — for a restart or a shutdown.
   *
   * This is deliberately one server-side answer, not a checklist a caller has to
   * remember. The old pre-restart script asked the same three questions, but it sat
   * in `scripts\` where nobody was forced to run it; a check that can be skipped is
   * not a guard. The restart route cannot skip this one.
   *
   * The engine's active list is the authority for a turn, the runner's live map for
   * a delegated run, and the local lease for a message still waiting to start. A
   * transcript with an unfinished assistant message is the backstop for the case
   * the active list missed — exactly the case that killed two turns.
   */
  async function workInProgress() {
    const reasons = new Set();
    const add = (text) => {
      const value = String(text || '').trim();
      if (value) reasons.add(value);
    };
    // A transcript message left unfinished by a crash is not work forever. Only a
    // session touched in the last ten minutes can be the backstop; a live turn is
    // caught by the engine's active list first, however long it runs.
    const recentMs = 10 * 60 * 1000;
    const ready = engine.status().ready === true;
    const active = [];
    if (ready) {
      try {
        for (const id of (await engine.listActiveSessions()) || []) {
          active.push(id);
          add(`session ${id} is active in the engine`);
        }
      } catch (err) {
        add(`the engine did not report its active sessions: ${err.message}`);
      }
    }

    // A question or a permission card is work as much as a turn is: the session is
    // blocked on the operator, and a restart would abandon the card.
    if (ready) {
      const globalForms = await safe(() => engine.listForms(), []);
      const localForms = await Promise.all((active || []).map((id) => safe(() => engine.listForms(id), [])));
      const forms = new Set();
      for (const list of [globalForms, ...localForms]) {
        for (const form of list || []) if (form?.id) forms.add(form.id);
      }
      if (forms.size) add(`${forms.size} question(s) waiting`);

      const globalPermissions = await safe(() => engine.listPendingPermissions(), []);
      const localPermissions = await Promise.all((active || []).map((id) => safe(() => engine.listSessionPermissions(id), [])));
      const permissions = new Set();
      for (const list of [globalPermissions, ...localPermissions]) {
        for (const request of list || []) {
          const id = request?.id || request?.requestID;
          if (id) permissions.add(id);
        }
      }
      if (permissions.size) add(`${permissions.size} permission request(s) waiting`);
    }

    let live = [];
    try {
      live = runs?.active?.() || [];
    } catch { /* the runner can be between maps; the engine list still speaks */ }
    for (const run of live) add(`run ${run.task || ''} (${run.role || ''}) is running`);

    try {
      const lease = localLease?.state?.();
      for (const held of lease?.held || []) add(`the local server is held by ${held.holder || 'another project'}`);
      for (const waiting of lease?.queue || []) add(`a message is waiting for ${waiting.server || 'the local server'}`);
    } catch { /* a lease view that cannot be read is not a reason to restart */ }

    try {
      const resources = resourceArbiter?.snapshot?.();
      for (const lease of resources?.leases || []) {
        add(`${lease.owner?.label || lease.owner?.kind || 'a request'} is using ${lease.resourcesLabel || 'machine resources'}`);
      }
      if (resources?.queue?.length) add(`${resources.queue.length} request(s) waiting for machine resources`);
    } catch { /* an unreadable resource ledger is not itself proof of work */ }

    try {
      const queued = loadQueue();
      if (queued.length) add(`${queued.length} message(s) waiting for the local server`);
    } catch { /* an unreadable queue is not proof of work */ }

    // The backstop: any assistant message the engine has not completed is a turn
    // that is still open, whatever the active list says.
    if (ready) {
      let sessions = [];
      try {
        sessions = await engine.listSessions();
      } catch (err) {
        add(`the engine did not report its sessions: ${err.message}`);
      }
      for (const session of sessions || []) {
        const touched = Number(session.updated || session.created || 0);
        // A session that has not moved for ten minutes and is not in the active
        // list is history, not work. Without this a crash's half-written assistant
        // message would refuse every future restart.
        if (!active.includes(session.id) && (!touched || Date.now() - touched > recentMs)) continue;
        let messages = [];
        try {
          messages = await engine.getMessages(session.id);
        } catch {
          // A session deleted between the list and the read has no turn to lose.
          continue;
        }
        const open = (messages || []).filter((m) => m?.type === 'assistant' && !m.completed).length;
        if (open) add(`${session.title || session.id}: ${open} unfinished assistant message(s)`);
      }
    }

    return { busy: reasons.size > 0, reasons: [...reasons] };
  }

  /**
   * Which roles this *session* has used, ever.
   *
   * The operator's rule: a non-Architect card starts dim and goes solid the first
   * time that role is used for anything in this session, and it stays solid for
   * the rest of the session. A delegation attempt counts even when the model
   * refused it — that is what the ladder does with a dead model — and rewriting
   * the plan does not reset it, because it is the session's history, not the
   * plan's state. A new session starts everyone dim again, which is the point.
   *
   * The run log has it: every delegate line records the architect session and the
   * role the task was written for; the result line records the role that actually
   * ran it. Both count, joined by callId.
   */
  function usedRoles(directory, sessionId) {
    if (!directory || !sessionId) return [];
    const runs = readRuns(directory);
    const mine = new Set(
      runs.filter((r) => r.kind === 'delegate' && r.architect === sessionId).map((r) => r.callId),
    );
    const used = new Set();
    for (const r of runs) {
      if (r.kind === 'delegate' && r.architect === sessionId && r.role) used.add(r.role);
      else if (r.kind === 'result' && r.role && mine.has(r.callId)) used.add(r.role);
    }
    return [...used];
  }

  /**
   * The skills the engine will actually offer, without its own built-ins.
   *
   * A chat is told what the machine has, and the only authority on that is the engine
   * that will answer the tool call — the folders on disk are not the whole story (the
   * engine also reads `~/.agents/skills`). Cached for a minute: a brief is written on
   * every send, and the catalogue changes when somebody installs a skill, not between
   * two messages.
   */
  let skillCatalogue = { at: 0, names: [] };
  async function availableSkillNames() {
    if (Date.now() - skillCatalogue.at < 60_000) return skillCatalogue.names;
    try {
      const list = await engine.listSkills?.();
      const names = (Array.isArray(list) ? list : [])
        .filter((s) => s && !s.builtin)
        .map((s) => String(s.name || '').trim())
        .filter(Boolean);
      skillCatalogue = { at: Date.now(), names };
    } catch {
      // A failed read keeps the last good list; the brief still works, and the next
      // send tries again.
      skillCatalogue = { at: Date.now(), names: skillCatalogue.names };
    }
    return skillCatalogue.names;
  }

  /**
   * Tell a session where it is and what the project plan says.
   *
   * This goes through the engine's instruction entries rather than the message
   * text: a prefix would join the conversation and read as if the operator had
   * typed it. Failure is logged once and never blocks the turn — an engine
   * without the concept still works, it just gets no brief.
   */
  async function brief(sessionId, directory, role, auto = false, { single: forcedSingle = null, remote = false } = {}) {
    try {
      // The project's document is created (and the two old files imported) the
      // first time a project is briefed, so the brief can name one file. It is
      // idempotent and cheap; a failure costs the name, not the turn.
      try {
        ensureProjectDoc(directory);
      } catch (err) {
        app.warn(`could not prepare the project document in ${directory}: ${err.message}`);
      }
      // Which mode the session is in decides what the brief says: Single is a chat
      // with tools, Multi is the harness. A send passes the mode it is about to
      // apply, because the engine's own record may be a moment behind it.
      // One read of the session says which mode the brief is for. The image tool no
      // longer depends on the session's model; the role in briefSession decides who is
      // told about it.
      let record = null;
      try {
        record = await engine.getSession(sessionId);
      } catch {
        record = null; // the brief still works without it
      }
      const single = forcedSingle === null ? record?.single === true : forcedSingle === true;
      const cfg = getConfig();
      // Any model can use the image tool; the role is the gate, applied in briefSession.
      const canRender = mayRender({ config: cfg });
      // A persona belongs to one project and one mode. Multi must never see its
      // text, even when the file exists; it only needs to know a Single-mode
      // persona is on file so the next turn does not keep using it by habit. A
      // private project keeps its persona behind the same privacy fence as its
      // files: a LAN turn never sees it. A non-private project is the same over
      // LAN as it is locally.
      const persona = role === 'architect' && (!remote || !isPrivateDir(directory))
        ? readPersona(directory)
        : null;
      const text = briefSession({
        dir: directory,
        role,
        auto,
        single,
        // Single is a chat, not this harness: its skills line may not say "this
        // role" or "your report", because there is neither. And it is not the
        // Architect either: every skill on the machine is open to it, so the line
        // names the engine's own catalogue rather than a role's list.
        skills: describeSkills(getConfig(), role, {
          chat: single,
          available: single ? await availableSkillNames() : null,
        }),
        focus: getConfig()?.roles?.[role]?.focus,
        // Global role instructions are for Multi and the worker roles. A Single
        // Architect speaks from the project's persona or not at all; passing the
        // global block here is how it used to become a fallback voice.
        instructions: single ? '' : getConfig()?.roles?.[role]?.instructions,
        persona,
        imagegen: canRender,
      });
      // The core carries the harness roots and — when the browser is on — the browser
      // and search tool names. It is the same block for every role, so it is set once
      // per session and only written again when its text changes.
      const core = harnessCore();
      if (briefedCore.get(sessionId) !== core) {
        await engine.setInstruction(sessionId, HARNESS_KEY, core);
        briefedCore.set(sessionId, core);
      }
      if (briefed.get(sessionId) === text) return;
      await engine.setInstruction(sessionId, BRIEF_KEY, text);
      briefed.set(sessionId, text);
    } catch (err) {
      if (briefed.get(sessionId) !== 'failed') {
        app.warn(`could not brief ${sessionId}: ${err.message}`);
        briefed.set(sessionId, 'failed');
      }
    }
  }

  /**
   * Wait for the engine's handover after asking it to compact.
   *
   * The call is a queue entry, not a blocking one: it runs at the next step
   * boundary, and from an idle chat that is now. The summary lands in the
   * transcript as a `compaction` message with `status: completed` and a
   * `summary`; this polls the newest page until a new one with text appears.
   * Returns `{text, messages, at}` for a handover, `{failed: true, reason}`
   * when the engine reports that the compaction failed or was cancelled, and
   * null on timeout. The caller must delete nothing in either non-success case.
   */
  async function waitForHandover(sessionId, before, timeoutMs, cancelled = null) {
    const seen = new Set((before || []).filter((m) => m.type === 'compaction').map((m) => m.id));
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (cancelled?.has(sessionId)) {
        return { failed: true, cancelled: true, reason: 'the compaction was cancelled' };
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const messages = await engine.getMessages(sessionId).catch(() => null);
      if (messages) {
        const fresh = messages
          .filter((m) => m.type === 'compaction' && !seen.has(m.id))
          .sort((a, b) => (Number(a.created) || 0) - (Number(b.created) || 0));
        const last = fresh[fresh.length - 1];
        // A failed compaction is news the moment its message lands. Waiting the
        // full three minutes for a summary that will never come left the page
        // saying "Compacting…" long after the engine had given up.
        if (last && (last.raw?.status === 'failed' || last.error)) {
          const reason = String(last.raw?.error?.message || last.error || 'the compaction failed');
          return { failed: true, cancelled: /cancelled|canceled/i.test(reason), reason };
        }
        const done = fresh
          .filter((m) => String(m.raw?.summary || '').trim())
          .filter((m) => m.raw?.status !== 'running');
        if (done.length) {
          const handover = done[done.length - 1];
          const counted = messages.filter((m) => m.type === 'user' || m.type === 'assistant').length;
          return {
            text: String(handover.raw.summary).trim(),
            messages: counted,
            at: Number(handover.created) || Date.now(),
          };
        }
      }
      if (Date.now() >= deadline) return null;
    }
  }

  /** Directory comparison key: case-insensitive, no trailing separator. */

  /** Probe scratch sessions and Synapse's own worker sessions are scaffolding,
   *  never the operator's work: they never appear in the rail. */
  const isScratchSession = (s) => {
    if (s?.internal) return true;
    const key = normDir(probeDir);
    return Boolean(key) && normDir(s?.directory) === key;
  };

  /**
   * Projects with their sessions attached. A session belongs to the project
   * whose directory it runs in. A session that matches no project is not shown:
   * there is no built-in project to fall back to, and a row that cannot be
   * opened is noise. (Scaffolding is filtered separately.)
   */
  async function projectsWithSessionState() {
    const list = projects.list().map((p) => ({ ...p, roles: readProjectRoles(p.directory), sessions: [] }));
    // The private markers are facts about the folders; keep the filter in step on every
    // rail load, so a folder marked outside Synapse is honoured too (15 Nov).
    setPrivateDirs(list.filter((p) => p.private).map((p) => p.directory));
    if (!engine.status().ready) return { list, sessionsKnown: false };

    const byDir = new Map(list.map((p) => [normDir(p.directory), p]));
    let sessions = [];
    let sessionsKnown = true;
    try {
      sessions = await engine.listSessions();
    } catch (err) {
      sessionsKnown = false;
      app.warn(`could not list sessions: ${err.message}`);
    }
    for (const s of sessions) {
      if (isScratchSession(s)) continue; // probe/model-check scaffolding
      const owner = byDir.get(normDir(s.directory));
      if (!owner) continue;
      if (owner.private) addSession(s.id, owner.directory);
      owner.sessions.push(s);
    }
    for (const p of list) {
      // Oldest first, so a new session always appears at the bottom of its
      // project and the list never reshuffles under the cursor.
      p.sessions.sort((a, b) => (a.created || 0) - (b.created || 0));
      p.sessionCount = p.sessions.length;
    }
    return { list, sessionsKnown };
  }

  /** The same list for callers that only need the projects. */
  async function projectsWithSessions() {
    return (await projectsWithSessionState()).list;
  }

  // When the UI saves config with an empty password, keep the existing one — and
  // a typed provider key moves to data\provider-keys.json instead of the config
  // file. `null` means the operator removed the key; `''` means they did not
  // touch it (the browser never received the literal, so it cannot send it back).
  function reconcile(incoming) {
    const next = structuredClone(incoming || {});
    if (next.engine?.opencode) {
      const provided = next.engine.opencode.password;
      if (provided === undefined || provided === null || provided === '') {
        next.engine.opencode.password = getConfig().engine?.opencode?.password || '';
      }
      delete next.engine.opencode.passwordSet;
    }
    const list = next.engine?.opencode?.providers;
    if (Array.isArray(list)) {
      // The id is what a key is filed under, and a provider added in Settings has
      // none until its first save — so decide it here, with the same rule
      // config.normalize uses, or the new provider's key would be filed under ''.
      const taken = [];
      for (const p of list) {
        if (!p.id) p.id = providerId(p.name, taken);
        if (p.id) taken.push(p.id);
      }
      for (const p of list) {
        delete p.apiKeySet;
        delete p.apiKeyMasked;
        delete p.apiKeyFrom;
        delete p.apiKeyRemoved;
        // The page's own flag for "the operator typed this prefix themselves"; it
        // decides whether the prefix follows the name, and has no place in the file.
        delete p.idTouched;
        const key = p.apiKey;
        if (key === null) {
          if (p.id) setProviderKey(p.id, '');
          p.apiKey = '';
        } else if (typeof key === 'string' && key.trim() && !/^env:/i.test(key.trim())) {
          if (p.id) setProviderKey(p.id, key.trim());
          p.apiKey = '';
        }
      }
    }
    return next;
  }

  /**
   * Question loops.
   *
   * A worker asking a question gets one answer from the operator, which the engine
   * records as the tool's result. If the same question comes back, the worker is
   * not asking for information any more — it is looping, and the operator is being
   * asked to answer the same thing twice. Measured on Shift Test 2: four asks, the
   * same one three times, every answer recorded and every answer ignored.
   *
   * So: the second ask is answered with the operator's own earlier answer, without
   * showing it to them; the third stops the run with a reason the report carries.
   * That is a show stopper on purpose — the operator wants to see it and fix the
   * model, not be asked again.
   */
  const questionHistory = new Map(); // sessionId -> Map(signature -> { answer, asks })
  const autoAnswered = new Set();    // form ids already answered here

  /**
   * A read that is allowed to fail. Listing what waits on the operator must not
   * throw because one engine route is unhappy — and the form lookup after a
   * reply must not throw either, or the reply never gets sent (it lived inside
   * `pending` once, which is exactly how `safe is not defined` stopped a run).
   *
   * One warning per cause per minute. While the engine restarts, the page keeps
   * polling this route and every poll logged eight identical warnings: 2,077 of
   * them in `app.log` by 10 Nov, in a file whose whole point is that the one line
   * that matters is findable. The first still says what broke; the repeats go to
   * `debug.log`, where the detail belongs.
   */
  const warnedAt = new Map();
  const safe = async (fn, fallback) => {
    try {
      return await fn();
    } catch (err) {
      const msg = `pending: ${err.message}`;
      const now = Date.now();
      if (now - (warnedAt.get(msg) || 0) > 60_000) {
        warnedAt.set(msg, now);
        app.warn(msg);
      } else {
        app.debug?.(msg);
      }
      return fallback;
    }
  };

  const formSignature = questionSignature;
  const readableAnswerOf = readableAnswer;

  /** Returns the forms that should still be shown; answers or stops the rest. */
  async function guardQuestions(forms) {
    const open = [];
    for (const form of forms || []) {
      const sessionId = form?.sessionID;
      const signature = formSignature(form);
      if (!sessionId || !form.id || !signature) { open.push(form); continue; }
      const per = questionHistory.get(sessionId);
      const decision = guardDecision(per, form.id, signature);
      if (decision.action === 'show') { open.push(form); continue; }
      if (autoAnswered.has(form.id)) continue;

      if (decision.action === 'stop') {
        const seen = per.get(signature);
        seen.asks = decision.asks;
        seen.stopped = true;
        autoAnswered.add(form.id);
        const reason =
          `Stopped: the worker asked the same question ${decision.asks} times and had the answer. ` +
          `Question: "${signature}". The operator answered: "${readableAnswerOf(decision.answer)}". ` +
          `Do not re-delegate this task as it is: split it, or make the decision yourself and say what you chose.`;
        app.error(`question loop in ${sessionId} (${decision.asks} asks) - stopping the run`);
        const stopped = runs?.stopWithReason?.(sessionId, reason);
        if (!stopped) {
          // No run to stop (an Architect turn, or the worker is already gone):
          // interrupt the session so it cannot ask a fourth time.
          try { await engine.interrupt(sessionId); } catch { /* already gone */ }
        }
        continue; // never shown again
      }

      // Second ask: answer it for them, with the answer they already gave.
      autoAnswered.add(form.id);
      per.get(signature).asks = decision.asks;
      try {
        await engine.replyForm(sessionId, form.id, decision.answer);
        app.warn(
          `question loop in ${sessionId}: answered "${signature.slice(0, 80)}" again with the operator's earlier answer ` +
            `(ask ${decision.asks}); the next repeat stops the run`,
        );
      } catch (err) {
        app.warn(`could not answer the repeated question in ${sessionId}: ${err.message}`);
        open.push(form);
      }
    }
    return open;
  }

  /**
   * Every pending form, whichever chat asked it.
   *
   * The engine scopes its list by the request's directory header, and Synapse asks
   * from the workspace root — where the answer is always an empty array. That is
   * why Auto-Answer never fired, with the old single switch either (found 3 Nov:
   * the same sweep with the form's own directory answered at once). So ask each
   * known session, and each active one, for its own forms.
   */
  async function formsEverywhere() {
    const [sessions, active] = await Promise.all([
      safe(() => engine.listSessions(), []),
      safe(() => engine.listActiveSessions(), []),
    ]);
    const ids = new Set();
    for (const s of sessions || []) if (s?.id) ids.add(s.id);
    for (const id of active || []) if (id) ids.add(typeof id === 'string' ? id : id.id);
    const lists = await Promise.all([...ids].map((id) => safe(() => engine.listForms(id), [])));
    const out = [];
    const seen = new Set();
    for (const list of lists) {
      for (const form of list || []) {
        if (!form?.id || seen.has(form.id)) continue;
        seen.add(form.id);
        out.push(form);
      }
    }
    return out;
  }

  // Auto-Answer for questions. The permission gate handles permission cards; this
  // handles forms, on the same switch and the same minute. It records the answer
  // exactly as an operator reply would: the question-loop history, the form
  // broadcast, and the project document.
  const formAuto = createFormAuto({
    engine,
    logger,
    listForms: formsEverywhere,
    getTimeoutMs: () => answerTimeoutMs(getConfig()),
    // While the page is paused the operator is reading something: a question is not answered
    // on their behalf, and its clock waits with them (src/hold.js).
    isHeld,
    onAnswered: async ({ form, sessionId, answer }) => {
      const signature = formSignature(form);
      if (signature) {
        const per = questionHistory.get(sessionId) || new Map();
        per.set(signature, { answer, asks: 1 });
        questionHistory.set(sessionId, per);
      }
      notify?.({ kind: 'form', type: 'form.answered', formId: form.id, sessionId, by: 'Auto-Answer' });
      try {
        const session = await safe(() => engine.getSession(sessionId), null);
        if (session?.directory && Array.isArray(form.fields) && form.fields.length) {
          const written = appendProjectDecision(session.directory, { fields: form.fields, answer });
          if (written && written.ok === false) app.warn(`could not write the full-auto answer: ${written.error}`);
        }
      } catch (err) {
        app.warn(`could not write the full-auto answer to the project document: ${err.message}`);
      }
      app.info(`auto-answer answered a question in ${sessionId}`);
      // The model must not read an automatic reply as the operator's own decision:
      // they are away from the harness, which is the whole reason this fired. A
      // synthetic line is the only channel into its context, so it is told plainly
      // who answered (4 Nov).
      Promise.resolve(
        engine.synthetic?.(
          sessionId,
          'Auto-Answer answered that question: the operator is away from the harness right now, so Synapse ' +
            'itself took the recommended options. Treat these answers as the harness\'s, not as the operator\'s, ' +
            'and say so when you report the decision.',
          { description: 'Auto-Answer' },
        ),
      ).catch((err) => app.warn(`could not tell ${sessionId} that Auto-Answer replied: ${err.message}`));
    },
  });

  const requireReady = () => {    const st = engine.status();    if (!st.ready) {
      const err = new Error(getBootError() || `${st.kind} engine is not ready`);
      err.status = 503;
      throw err;
    }
  };

  /**
   * Write the four automation switches for a session, and tell everything that
   * acts on them. Read through src/automation.js, which also carries a chat saved
   * under the older names (`synapse.auto`, `synapse.fullAuto`) into the new shape
   * without resetting it — and writes those two as mirrors so any older reader
   * cannot disagree with the switch the operator just set.
   */
  async function applyAutomation(sessionId, patch, { allowAutoShutdown = false } = {}) {
    requireReady();
    if (!mayEnableAutoShutdown(patch, { ui: allowAutoShutdown })) {
      throw fail(403, 'Auto-Shutdown can only be turned on in the Synapse window.');
    }
    const session = await engine.getSession(sessionId);
    const meta = session?.metadata && typeof session.metadata === 'object' ? session.metadata : {};
    // Keep Building cannot be on in a Single conversation: there is no team, and the
    // chat carries on by itself nowhere. The page disables the toggle; this is the
    // server saying the same thing, so no caller can set a value that cannot apply
    // (src/automation.js).
    const asked = patch && typeof patch === 'object' ? { ...patch } : {};
    if (asked.keepBuilding === true && session?.single === true) {
      asked.keepBuilding = false;
      app.info(`keep building stays off for ${sessionId}: this conversation is Single`);
    }
    const next = nextSynapse(meta.synapse, asked);
    await engine.updateSessionMetadata(sessionId, { ...meta, synapse: next });
    const automation = cleanAutomation(next.automation);
    // The brief carries Keep Building, so the Architect hears about it on the very
    // next message rather than discovering it mid-run. `session.auto` is the
    // effective answer — false in Single whatever the switch now says.
    await brief(sessionId, session?.directory, 'architect', session?.single === true ? false : automation.keepBuilding);
    // Open cards and forms follow their two switches at once — and it is the
    // project's switch, not this session's: a worker's card is in the same
    // directory.
    permissionGate?.setAutomation?.(sessionId, automation, session?.directory || '');
    formAuto.setAutomation(sessionId, automation, session?.directory || '');
    // Turning Keep Building on is the operator saying "carry on", so a project they
    // stopped may run again.
    // Turning Keep Building on is the operator saying "carry on", so a project they
    // stopped may run again. Only where it can apply: a Single chat never carries on.
    if (session?.single !== true && automation.keepBuilding && session?.directory) runs?.resume?.(session.directory);
    const on = AUTOMATION_KEYS.filter((key) => automation[key]);
    app.info(`automation ${on.length ? on.join(', ') : 'all off'} for ${sessionId}`);
    notify?.({ kind: 'sessions', type: EV.automation, sessionId, automation });
    return { ok: true, automation };
  }

  // SynaBrowse's sign-in: open the harness's own browser on a site and put it where the
  // operator can log in. One browser per process, because a profile cannot be open twice
  // and the session is the whole point of it.
  //
  // The site is recorded when the operator *closes* that window — their own "done" — and
  // the page is told, because the previous version left them guessing whether the login
  // had been kept (11 Nov).
  // The sign-in window is always a visible browser on the WebView2 host. It is the same
  // off-screen host as a hand-off, but with its window shown; a model's off-screen host
  // on the same profile is stopped first, because a profile opens once.
  async function openSignInBrowser() {
    const settings = browserSettings();
    const engine = settings.engine;
    const profile = settings.profile;
    const { createBrowser } = await import('./browser/browser.js');
    let host = null;
    if (engine === 'webview2') {
      const { hostBinary, hostFiles, readHostState, stopHostProcess } = await import('./browser/webview2.js');
      const exe = hostBinary();
      if (!exe) throw new Error('the browser host is not built — run shell\\build.ps1');
      const files = hostFiles({ profile });
      const state = readHostState(files.stateFile);
      if (state?.state === 'ready' && state.pid) {
        await stopHostProcess({ pid: state.pid, hwnd: state.hwnd, stateFile: files.stateFile, log: app });
      }
      host = { exe, stateFile: files.stateFile, downloadsFile: files.downloadsFile, visible: true };
    }
    const browser = createBrowser({
      profile,
      hiddenDesktop: false,
      actionLayer: false,
      host,
      log: app,
    });
    return { browser, profile };
  }

  async function browserSignin(url) {
    const target = String(url || '').trim();
    if (!target) return { ok: false, error: 'there is no address to open' };
    const cfg = getConfig();
    // The operator's own switch, beside the screen sounds: one chime, or none.
    const sound = cfg.notify?.browserSounds === false ? '' : undefined;
    let opened = null;
    try {
      opened = await openSignInBrowser();
      // The request waits for the session, not for the operator to close the window:
      // the watcher records the site, this settles, and the finally below stops the
      // dedicated sign-in host. Closing the window without a session settles through
      // onGone and is reported back as not signed in.
      let settle = null;
      const done = new Promise((resolve) => { settle = resolve; });
      let signed = false;
      const { askToSignIn } = await import('./browser/signin.js');
      const { addSite } = await import('./browser/sites.js');
      const answer = await askToSignIn({
        url: target,
        profile: opened.profile,
        browser: opened.browser,
        autoHide: false,
        // A sign-in is a visible confirmation: one second between looks, so the window
        // closes and the row appears within a couple of seconds rather than four.
        watchIntervalMs: 1000,
        log: app,
        sound,
        // The watcher inside askToSignIn has *already recorded the site* by the time this
        // fires: the page stopped asking to be signed into, so the session is real.
        onSignedIn: async (signedUrl) => {
          try {
            signed = true;
            const host = String(signedUrl || '').replace(/^[a-z]+:\/\//i, '').split(/[/?#]/)[0].toLowerCase();
            const next = getConfig();
            next.browser = { ...next.browser, sites: addSite(next.browser?.sites, host, Date.now(), signedUrl) };
            applyConfig(next);
            app.info(`SynaBrowse: ${host} signed in; the window was closed and the session kept`);
            notify?.({ kind: 'browser-session-kept', host, url: signedUrl, ts: Date.now() });
          } finally {
            settle('signed-in');
          }
        },
        onGone: (why) => settle(String(why || 'closed')),
      });
      if (answer.ok) await done;
      if (answer.ok) app.info(`SynaBrowse: sign-in window asked for ${answer.url}`);
      else app.warn(`SynaBrowse: could not show the sign-in window for ${target}: ${answer.error}`);
      return { ...answer, signedIn: signed };
    } catch (err) {
      return { ok: false, error: err.message };
    } finally {
      try { await opened?.browser?.stop?.(); } catch { /* already gone */ }
    }
  }

  /**
   * Ask the operator for a sign-in window, and wait for what happens in it.
   *
   * The card comes first — Allow, Reject, Reject With Reason, Stop Run — and only an
   * Allow opens a window: normal, focused, on the monitor the operator is looking at,
   * with **no time limit**. A session created there is recorded and the window goes;
   * a window closed without one is a rejection.
   */
  async function browserSignInAsk({ host = '', url = '', what = '', directory = '', cardOnly = false } = {}) {
    const target = String(url || '').trim();
    if (!/^https?:\/\//i.test(target)) return { ok: false, error: 'there is no address to open' };
    // The asking chat, if the caller knows it. Only a folder that is really under the
    // projects root is taken: a card must never be attributed to a path that is not a
    // project, or it would be shown in no chat at all (20 Nov).
    const askedIn = String(directory || '').trim();
    const underRoot = askedIn
      ? path.resolve(askedIn).toLowerCase().startsWith(`${path.resolve(PROJECTS_ROOT).toLowerCase()}${path.sep}`)
      : false;
    const answer = await browserAsks.ask({
      host: String(host || '').replace(/^https?:\/\//i, '').split('/')[0],
      url: target,
      what,
      directory: underRoot ? askedIn : '',
    });
    if (!answer.allow) {
      return {
        ok: false,
        allowed: false,
        message: answer.message || '',
        reason: answer.message
          ? `The operator refused a sign-in window: ${answer.message}`
          : 'The operator refused a sign-in window.',
      };
    }
    // The model's hand-off: the card is the permission, and the caller owns the window
    // lifecycle (it has the hidden browser to stop and a visible one to launch). The
    // Settings > Browser button leaves this false and gets the whole flow here.
    if (cardOnly) {
      return { ok: true, allowed: true, cardOnly: true, url: target, host: String(host || '') };
    }
    const { askToSignIn } = await import('./browser/signin.js');
    const { addSite } = await import('./browser/sites.js');
    let opened = null;
    try {
      opened = await openSignInBrowser();
      const outcome = await new Promise((resolve) => {
        askToSignIn({
          url: target,
          profile: opened.profile,
          browser: opened.browser,
          autoHide: false,
          log: app,
          restore: true,
          focus: true,
          sound: `${WEB_DIR}\\sounds\\hollow.wav`,
          onSignedIn: (finalUrl) => {
            const signedHost = String(finalUrl || '').replace(/^[a-z]+:\/\//i, '').split(/[/?#]/)[0].toLowerCase();
            const next = getConfig();
            applyConfig({ ...next, browser: { ...next.browser, sites: addSite(next.browser?.sites, signedHost, Date.now(), finalUrl) } });
            app.info(`SynaBrowse: ${signedHost} signed in; the window was closed and the session kept`);
            notify?.({ kind: 'browser-session-kept', host: signedHost, url: finalUrl, ts: Date.now() });
            resolve({ signedIn: true, host: signedHost, url: finalUrl });
          },
          onGone: (why) => resolve({ signedIn: false, why }),
        }).catch((err) => resolve({ signedIn: false, why: err.message }));
      });
      if (!outcome.signedIn) {
        return {
          ok: false,
          allowed: true,
          signedIn: false,
          reason: outcome.why === 'closed'
            ? 'The operator closed the sign-in window without a session; treat this as a refusal.'
            : 'No session appeared in the sign-in window; treat this as a refusal.',
        };
      }
      return { ok: true, allowed: true, signedIn: true, host: outcome.host, url: outcome.url };
    } finally {
      try { await opened?.browser?.stop?.(); } catch { /* already gone */ }
    }
  }

  /** The watcher saw the page stop asking for a sign-in: record the site and say so. */
  async function browserSignedIn(url) {
    const opened = String(url || '').trim();
    const host = opened.replace(/^[a-z]+:\/\//i, '').split(/[/?#]/)[0].toLowerCase();
    if (!host) return { ok: false, error: 'there is no address to record' };
    const { addSite } = await import('./browser/sites.js');
    const cfg = getConfig();
    applyConfig({ ...cfg, browser: { ...cfg.browser, sites: addSite(cfg.browser?.sites, host, Date.now(), opened) } });
    app.info(`SynaBrowse: ${host} signed in; the window was closed and the session kept`);
    notify?.({ kind: 'browser-session-kept', host, url: opened, ts: Date.now() });
    return { ok: true, host };
  }

  /**
   * A browser download's progress, from the browser process.
   *
   * This is not a file operation: the browser already saved the bytes under the
   * project's `.project\downloads`. This records the state so the page can draw an ASCII
   * bar, and so a reload asks for the downloads that are still running. Only a caller on
   * this machine may report one; a LAN view can read its own project's list.
   */
  function browserDownload(body = {}) {
    const dir = path.resolve(String(body?.dir || ''));
    const root = path.resolve(PROJECTS_ROOT);
    const inside = dir.toLowerCase().startsWith(`${root.toLowerCase()}${path.sep}`) && dir.toLowerCase() !== root.toLowerCase();
    if (!inside) return { ok: false, error: 'a download must stay inside a project folder' };
    const id = String(body?.id || '').trim();
    if (!id) return { ok: false, error: 'a download needs an id' };
    const key = `${normDir(dir)}\u0000${id}`;
    const previous = browserDownloadLog.get(key);
    const state = browserDownloadState.has(String(body?.state)) ? String(body.state) : 'inProgress';
    const rec = {
      id,
      dir,
      name: String(body?.name || previous?.name || 'download').replace(/[\r\n]/g, ' ').slice(0, 160),
      received: Math.max(0, Number(body?.received) || 0),
      total: Math.max(0, Number(body?.total) || 0),
      state,
      path: String(body?.path || previous?.path || '').replace(/[\r\n]/g, ' ').slice(0, 300),
      error: String(body?.error || '').replace(/[\r\n]/g, ' ').slice(0, 200),
      reason: String(body?.reason || '').replace(/[\r\n]/g, ' ').slice(0, 300),
      canceledBy: String(body?.canceledBy || '').replace(/[^\w-]/g, '').slice(0, 24),
      startedAt: Number(body?.startedAt) || previous?.startedAt || Date.now(),
      at: Number(body?.at) || Date.now(),
      ...(state === 'completed' || state === 'canceled' || state === 'interrupted' ? { endedAt: Date.now() } : {}),
    };
    browserDownloadLog.set(key, rec);
    // A long session can browse a lot of files; the page only ever wants the recent ones.
    if (browserDownloadLog.size > 100) {
      const oldest = [...browserDownloadLog.entries()].sort((a, b) => (a[1].at || 0) - (b[1].at || 0))[0];
      if (oldest) browserDownloadLog.delete(oldest[0]);
    }
    notify?.({ kind: 'browser-download', type: 'browser.download', download: rec, dir, ts: Date.now() });
    return { ok: true };
  }

  /** The downloads a page opened later should reopen: the project's, newest last. */
  function browserDownloads(dir = '') {
    const key = normDir(path.resolve(String(dir || '')));
    if (!key) return [];
    const cutoff = Date.now() - 10 * 60 * 1000;
    const out = [];
    for (const [id, rec] of browserDownloadLog) {
      if (normDir(rec.dir) !== key) continue;
      if (rec.endedAt && rec.endedAt < cutoff) {
        browserDownloadLog.delete(id);
        continue;
      }
      out.push(rec);
    }
    return out.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  }

  /**
   * Stop a running browser download with the operator's sentence.
   *
   * The page's Stop With Reason chip cannot reach the browser process directly:
   * the download is held by the SynaBrowse MCP server. This writes the request to
   * that project's file (src/browser/stop-request.js), where the waiting tool takes
   * it and cancels the download. An empty reason is refused here as well as in the
   * dialog: there is no way to stop a download without telling the model why.
   */
  async function stopDownload(sessionId, body = {}, actor = null) {
    requireReady();
    const reason = String(body?.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!reason) throw fail(400, 'A reason is required to stop a download.');
    const session = await engine.getSession(sessionId).catch(() => null);
    const dir = String(session?.directory || '').trim();
    if (!dir) throw fail(404, 'That chat has no project folder to stop a download in.');
    const written = writeDownloadStop(dir, {
      reason,
      downloadId: String(body?.downloadId || '').trim(),
      callId: String(body?.callId || '').trim(),
    });
    if (!written) throw fail(400, 'A reason is required to stop a download.');
    app.info(
      `download stop requested in ${dir}${actor?.name ? ` by ${actor.name}` : ''}: ${reason}`,
    );
    return { ok: true, requested: true };
  }

  /** The browser opened a host with a session: move "Last used" and nothing else. */
  async function browserUsed(host) {
    const key = String(host || '').trim().toLowerCase();
    if (!key) return { ok: false };
    const cfg = getConfig();
    const sites = cfg.browser?.sites || [];
    if (!sites.some((site) => site.host === key)) return { ok: true, changed: false };
    const { touchSite } = await import('./browser/sites.js');
    applyConfig({ ...cfg, browser: { ...cfg.browser, sites: touchSite(sites, key) } });
    return { ok: true, changed: true };
  }

  /** Forget a site: the row goes, and the browser drops what it keeps for that host. */
  async function browserForget(host) {
    const key = String(host || '').trim().toLowerCase();
    if (!key) return { ok: false, error: 'there is no site to forget' };
    const cfg = getConfig();
    const settings = browserSettings();
    const engine = settings.engine;
    const profile = settings.profile;
    const { forgetSite } = await import('./browser/sites.js');
    const next = { ...cfg, browser: { ...cfg.browser, sites: forgetSite(cfg.browser?.sites, key) } };
    applyConfig(next);
    // Deleting is not reading: the browser lists its own cookies by name and domain to
    // delete them, and Synapse never stores, logs or returns a value. It must clear the
    // **parent domain** too, or a site's session survives the row (measured 11 Nov:
    // clearing the origin left seven cookies on `.reddit.com`). Clear the profile of the
    // engine in use, not the other one: forgetting a WebView2 site must not wipe Edge's.
    try {
      const { createBrowser } = await import('./browser/browser.js');
      let browserHost = null;
      if (engine === 'webview2') {
        const { hostBinary, hostFiles, readHostState, stopHostProcess } = await import('./browser/webview2.js');
        const exe = hostBinary();
        if (exe) {
          const files = hostFiles({ profile });
          const state = readHostState(files.stateFile);
          if (state?.state === 'ready' && state.pid) {
            await stopHostProcess({ pid: state.pid, hwnd: state.hwnd, stateFile: files.stateFile, log: app });
          }
          browserHost = { exe, ...files, visible: false };
        }
      }
      const browser = createBrowser({ profile, hiddenDesktop: false, actionLayer: false, host: browserHost });
      const removed = await browser.clearSite(key);
      await browser.stop();
      app.info(`SynaBrowse: forgot ${key} — ${removed} cookie(s) and its storage are gone from the ${engine} profile`);
    } catch (err) {
      app.warn(`SynaBrowse: forgot ${key} in the list, but could not clear its data: ${err.message}`);
    }
    return { ok: true, host: key, sites: next.browser.sites };
  }

  /**
   * Move a project's folder, with everything in it.
   *
   * Refused while a turn is live — a moved folder under a running session is a run
   * with nowhere to write. The engine lets go of the directory first (a process
   * whose working directory is the folder keeps it undeletable), then the folder
   * moves, then the registry and the engine's own rows follow.
   */
  async function renameProjectFolder(project, folder) {
    const problem = folderNameProblem(folder);
    if (problem) throw fail(400, problem);
    const from = project.directory;
    const to = path.join(path.dirname(from), folder);
    if (!fs.existsSync(from)) throw fail(404, `the folder is gone: ${from}`);
    if (fs.existsSync(to)) throw fail(409, `"${to}" already exists`);
    const active = await safe(() => engine.listActiveSessions(), []);
    if (active.length) {
      const mine = await safe(() => engine.listSessions(), []);
      const busy = mine.some((s) => active.includes(s.id) && normDir(s.directory) === normDir(from));
      if (busy) throw fail(409, 'a session in this project is mid-turn — stop it first');
    }
    await safe(() => engine.evictLocation(from), false);
    let lastError = null;
    for (let i = 0; i < 4; i += 1) {
      try {
        fs.renameSync(from, to);
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        await new Promise((r) => setTimeout(r, 700));
      }
    }
    if (lastError) throw fail(500, `the folder could not be moved: ${lastError.message}`);
    const engineMove = await safe(() => engine.moveProject(from, to), null);
    // A message waiting for the local server is still that project's: its queue entry
    // and its ledger line follow the new folder, name included (21 Nov, an evil path).
    localLease?.renameDir(from, to);
    renameQueuedDir(from, to);
    app.info(
      `project folder renamed: ${from} -> ${to}` +
        (engineMove ? ` (chats moved: ${engineMove.sessions})` : ''),
    );
    return { directory: to, from, sessions: engineMove?.sessions || 0 };
  }

  /**
   * Every engine session that ran in a folder.
   *
   * A project's conversation is whatever the engine keeps keyed to its directory: the
   * chat, a worker's run session, the model's own subagents. This is the list that has
   * to be empty before a folder can honestly be called fresh.
   */
  async function sessionsInDir(dir) {
    const all = await engine.listSessions();
    return (Array.isArray(all) ? all : []).filter((s) => s?.id && normDir(s.directory) === normDir(dir));
  }

  /**
   * Delete every engine session in a folder, and say which ones survived.
   *
   * The answer is read back from the engine, not assumed from the delete calls: a
   * route that answered 200 has not proved the row is gone, and a row that survived
   * would come back as the project's chat on the next open.
   */
  async function clearSessionsInDir(dir, keep = new Set(), { stopOnFailure = false } = {}) {
    let sessions = [];
    try {
      sessions = await sessionsInDir(dir);
    } catch (err) {
      throw fail(
        409,
        `Synapse could not ask the engine which chats are in ${dir} (${err.message}), so it cannot promise a fresh start. Nothing was deleted.`,
      );
    }
    // Hidden scaffolding goes first and the newest conversation last. A caller
    // replacing a chat stops at the first session the engine will not delete, so
    // the one conversation the operator can see is always the last to be touched.
    const targets = sessions
      .filter((s) => !keep.has(s.id))
      .sort((a, b) =>
        Number(Boolean(b.internal)) - Number(Boolean(a.internal)) ||
        (Number(a.created) || 0) - (Number(b.created) || 0));
    let stopped = false;
    for (const session of targets) {
      if (stopped) break;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await engine.deleteSession(session.id);
          briefed.delete(session.id);
          permissionMemory?.forgetSession?.(session.id);
          dropTimer(session.id);
          break;
        } catch (err) {
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 150));
            continue;
          }
          app.warn(`could not delete the conversation ${session.id} of ${dir}: ${err.message}`);
          if (stopOnFailure) stopped = true;
        }
      }
    }
    let left = targets.map((s) => s.id);
    try {
      left = (await sessionsInDir(dir))
        .filter((s) => !keep.has(s.id))
        .map((s) => s.id);
    } catch { /* the engine stopped answering; the ids we tried stay listed as suspect */ }
    return { cleared: Math.max(0, targets.length - left.length), left };
  }

  /**
   * Delete a project folder, waiting for Windows to let go of it.
   *
   * A file another program has open is not deleted and the folder stays; Windows
   * usually releases it a moment later, so the delete is retried rather than failed on
   * the first refusal. The wait is bounded, because a wipe is a request the page is
   * holding the operator's click on: past the deadline the answer is an error that
   * names the path, never a spinner with no end.
   */
  async function removeFolder(dir, deadlineMs) {
    const started = Date.now();
    let last = null;
    for (;;) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
        last = null;
      } catch (err) {
        last = err;
      }
      if (!fs.existsSync(dir)) return { ok: true, error: null };
      if (Date.now() - started >= Math.max(0, Number(deadlineMs) || 0)) break;
      await new Promise((r) => setTimeout(r, 120));
    }
    return { ok: false, error: last || new Error(`${dir} is still there`) };
  }

  /** The operator's sentence for a folder Windows would not let go of. */
  function wipeRefusal(dir, err) {
    let file = String(err?.path || '');
    // Node reports the long-path form; the operator reads the path they know.
    if (file.startsWith('\\\\?\\')) file = file.slice(4);
    const named = file && normDir(file) !== normDir(dir) ? file : '';
    const code = String(err?.code || '');
    const held =
      ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(code) ||
      /being used|denied|in use|locked/i.test(String(err?.message || ''));
    if (held) {
      return (
        `Could not clear ${dir}: ${named ? `"${named}"` : 'the folder'} could not be deleted because something on this machine is using it. ` +
        'A program a model started there, a browser showing a page from it, Explorer or a scanner will do that. ' +
        'The old files are still there and nothing was created — close what is holding it and try again.'
      );
    }
    return `Could not clear ${dir}: ${err?.message || 'the filesystem did not say why'}. Nothing was created.`;
  }

  const api = {
    browserSignin,
    browserForget,
    browserUsed,
    browserSignedIn,
    browserSignInAsk,
    browserDownload,
    browserDownloads,
    stopDownload,
    /**
     * Ask the app's window to blink in the taskbar.
     *
     * The page knows when the work ends; the taskbar belongs to the shell. A line on
     * stdout is the channel they already share — ServerHost reads it and the console
     * hides the marker (12 Nov).
     */
    attention: async (body) => {
      const what = String(body?.what || 'work').replace(/[^\w \-.]/g, '').slice(0, 80);
      try {
        process.stdout.write(`[[attention]] ${what}\n`);
      } catch { /* no stdout: run by hand, nothing to blink */ }
      return { ok: true };
    },

    /**
     * The timers that are armed right now, and what became of the recent ones.
     *
     * The page draws three things from this: the glyph on the project in the rail, the
     * Cancel and Add Note chips on the call that set one, and the word on a card whose
     * timer is gone — "cancelled" or "woke". The transcript alone cannot answer any of
     * them: a cancelled timer leaves its call behind, and an unarmed call could be
     * waiting for its turn to end or could have been cancelled a second ago.
     */
    timers: async () => listTimers(),

    /**
     * The operator's Cancel chip: nothing fires, and the page is told.
     *
     * `callId` is what keeps a stale chip honest — a second timer in one session
     * replaces the first, and the chip drawn for the first must not cancel the
     * second. A LAN view may not touch a timer it cannot see: the armed list hides a
     * private project's, so its Cancel chip must be refused too (30 Nov).
     */
    cancelTimer: async (body, { remote = false } = {}) => {
      const sessionId = String(body?.sessionId || '').trim();
      if (!sessionId) throw fail(400, 'a session is required');
      await assertTimerVisible(sessionId, remote);
      const out = cancelTimer(sessionId, String(body?.callId || '').trim());
      if (out?.ok) app.info(`the operator cancelled the timer in ${sessionId}`);
      return out;
    },

    /**
     * The operator's Add Note chip: their words, delivered with the wake. It is not
     * a steer to the running turn and not a new request — it is read when the timer
     * fires, which may be hours from now.
     */
    timerNote: async (body, { remote = false } = {}) => {
      const sessionId = String(body?.sessionId || '').trim();
      if (!sessionId) throw fail(400, 'a session is required');
      await assertTimerVisible(sessionId, remote);
      const note = String(body?.note || '').trim().slice(0, 500);
      const out = addTimerNote(sessionId, String(body?.callId || '').trim(), note);
      if (out?.ok) {
        app.info(
          note
            ? `a note was added to the timer in ${sessionId}`
            : `the note on the timer in ${sessionId} was cleared`,
        );
      }
      return out;
    },

    status: async () => ({
      version: APP_VERSION,
      // The files on disk may be newer than this process — a page reload cannot
      // change the running version, so the pair lets the rail say a restart is
      // pending (9 Nov).
      sourceVersion: sourceVersion(),
      engine: engine.status(),
      bootError: getBootError(),
      config: toClientConfig(getConfig()),
      // Whether the machine is actually being held awake right now, and whether the
      // monitor is included. The config says what was asked; this says what happened.
      power: power?.state?.() || null,
      // Which provider lists the boot refreshed, and which kept an older list because
      // the server did not answer. The page names them once, so the operator knows
      // what to refresh in Settings.
      providerSync: providerSync ? providerSync() : null,
    }),

    getConfig: async () => toClientConfig(getConfig()),

    // "Refresh List" in Settings > Providers: ask a server what it serves. The
    // operator's click is the only reason this contacts anything - see
    // src/providers.js.
    //
    // The key is resolved on this side: the browser is never given one, so the
    // only thing it can send is a key typed into the field and not yet saved. A
    // stored key (or `env:...` in the config) is what an unsaved row's call has
    // to use, or every provider with a key answers 401 here and works nowhere.
    /**
     * Which local model servers are answering right now, and their names.
     *
     * The sidebar's Local LLM row answers one question — "is the thing I turned on
     * actually there" — so it needs a *now* answer, not the config. Each probe is
     * one short GET, and the result is held for a few seconds: the row is polled,
     * and a dead port must not be re-tried on every tick.
     */
    providerHealth: async () => {
      const providers = Array.isArray(getConfig()?.engine?.opencode?.providers)
        ? getConfig().engine.opencode.providers
        : [];
      const local = providers.filter(isLocalProvider);
      const now = Date.now();
      const stale = local.some((p) => !healthCache.has(p.id) || now - healthCache.get(p.id).at > 4000);
      if (stale) {
        await Promise.all(
          local.map(async (p) => {
            const up = await providerUp(p);
            healthCache.set(p.id, { at: Date.now(), up });
          }),
        );
      }
      return {
        servers: local.map((p) => ({
          id: p.id,
          name: p.name || p.id,
          up: healthCache.get(p.id)?.up ?? false,
        })),
      };
    },

    providerModels: async (body) => {
      const id = String(body?.id || '').trim();
      const key = id ? providerApiKey({ id, apiKey: body?.apiKey }, process.env).key : String(body?.apiKey || '').trim();
      return fetchProviderModels({ ...(body || {}), apiKey: key });
    },


    /**
     * Is the renderer up, and is it drawing?
     *
     * The rail's ComfyUI row asks this. `up` is ComfyUI's own answer (`system_stats`), not a
     * port being open, and it is held for four seconds because the row is polled; `busy` is
     * the render queue's own count, which is the only honest way to say "generating" — a
     * port cannot tell a finished render from an idle one (9 Dec).
     */
    imagegenHealth: async () => {
      const box = (getConfig() || {}).imagegen || {};
      if (box.enabled !== true) return { enabled: false, up: false, starting: false, busy: false };
      const now = Date.now();
      if (!comfyHealth || now - comfyHealth.at > 4000) {
        comfyHealth = { at: now, up: await comfyUp(box.url) };
      }
      if (comfyHealth.up) comfyStartingSince = 0;
      if (!comfyHealth.up && comfyStartingSince && Date.now() - comfyStartingSince > COMFY_STARTING_MS) {
        comfyStartingSince = 0;
      }
      const starting = !comfyHealth.up && comfyStartingSince > 0;
      // The queue is the renderer's own answer, asked every time: a render is the only
      // thing that makes it busy, and it lives in another process (9 Dec). Pending is its
      // own fact: a card whose render is queued behind another is not "starting".
      const queue = comfyHealth.up ? await comfyQueue(box.url) : { running: 0, pending: 0 };
      const busy = queue.running > 0;
      if (comfyHealth.up && !comfySocket) {
        comfySocket = openComfySocket({
          baseURL: box.url,
          clientId: 'synapse-imagegen',
          log: app,
          onEvent: (event) => applyComfyEvent(event),
        });
      }
      // The sampler's own step, from the socket. Null when nothing is drawing.
      const live = comfyHealth.up ? comfyProgress() : null;
      // Which job the number belongs to, from the running graph's own class: the sampler's
      // step or the cleanup pass's percentage (10 Dec).
      const progress = live ? { ...live, kind: progressKind(live.node, queue.graph) } : null;
      return { enabled: true, up: comfyHealth.up, starting, busy, queued: queue.pending, progress };
    },

    /**
     * Start the renderer from the rail, and nothing else.
     *
     * The chip says STOP while ComfyUI runs and START while it does not, so the renderer
     * can be brought up from Synapse and then used in a browser — no picture, no model
     * loaded, no permission card. A click is the answer to "may this start", and it was
     * the operator's own; a render still asks (imagegenUse), because that spends the card.
     */
    imagegenStart: async () => {
      const box = (getConfig() || {}).imagegen || {};
      if (box.enabled !== true) return { ok: false, why: 'the image tool is switched off' };
      // Its own answer first: a second click while it is coming up must not start a
      // second renderer.
      if (await comfyUp(box.url)) {
        comfyStartingSince = 0;
        return { ok: true, started: false, up: true };
      }
      if (comfyStartingSince && Date.now() - comfyStartingSince <= COMFY_STARTING_MS) {
        return { ok: true, started: false, starting: true };
      }
      if (!String(box.launch || '').trim() && !String(box.home || '').trim()) {
        return {
          ok: false,
          why:
            'No ComfyUI folder is configured, so there is nothing to start. Set it in ' +
            'Settings → Tools.',
        };
      }
      comfyStartingSince = 0;
      const started = startRenderer({ box, log: app });
      // The health cache is a lie the moment it is asked to start: the row must ask again
      // on its next poll rather than sit out four seconds of "not running".
      comfyHealth = null;
      if (!started.ok) return { ok: false, why: `ComfyUI could not be started: ${started.why}` };
      comfyStartingSince = Date.now();
      app.info(`image tool: the renderer was started from the rail — ${started.file}`);
      return { ok: true, started: true, file: started.file };
    },

    /**
     * Stop the renderer now, no question asked.
     *
     * The row's chip is the operator's own hand; the selector is the configured folder, so
     * only a python inside that install is stopped (see stopComfy).
     */
    imagegenStop: async () => {
      const box = (getConfig() || {}).imagegen || {};
      // The cache is a lie the moment the operator stops it: the row must go grey on the
      // next poll, not four seconds later.
      comfyHealth = { at: 0, up: false };
      comfyStartingSince = 0;
      clearComfyProgress();
      // The operator's own launcher has its own cmd; the generated one is only used when
      // they did not name a script. Stopping by pids alone would leave a launcher that
      // ends in `pause` sitting hidden behind the dead renderer.
      const stopping = stopComfy({
        home: box.home,
        launcher: String(box.launch || '').trim() || COMFY_LAUNCH_FILE,
        log: app,
      });
      // The operator stopped the renderer while a batch owned RAM+VRAM. End that
      // claim now instead of waiting for a dead renderer's timeout or lease expiry;
      // a paused local parent resumes and queued work can take the pools immediately.
      const revoked = resourceArbiter?.revokeOwner?.('imagegen', 'the operator stopped the renderer');
      if (revoked?.released) {
        app.info(`resources: released ${revoked.released} image tool lease(s) after the renderer was stopped`);
      }
      const stopped = await stopping;
      return stopped.ok && revoked?.released ? { ...stopped, resourcesReleased: revoked.released } : stopped;
    },
    /**
     * What a local model server is doing right now.
     *
     * A page asks this only while a turn is waiting, and only for a loopback
     * provider. It is not a status probe and it never reaches a vendor: the
     * answer is the server's own live counter, normalised to the few fields the
     * waiting line can use. A remote view gets nothing — the counters describe
     * this machine, not the project.
     */
    providerLive: async (id, { remote = false } = {}) => {
      if (remote) return { ok: false, reachable: false, reason: 'local only' };
      const wanted = String(id || '').trim();
      if (!wanted) return { ok: false, reachable: false, reason: 'no provider' };
      const providers = Array.isArray(getConfig()?.engine?.opencode?.providers)
        ? getConfig().engine.opencode.providers
        : [];
      const provider = providers.find((p) => String(p?.id || '') === wanted);
      if (!provider || !isLocalProvider(provider)) {
        return { ok: false, reachable: false, reason: 'not local' };
      }
      const key = providerApiKey(provider, process.env).key;
      return fetchProviderLive({ ...provider, apiKey: key });
    },

    // Settings > Save Changes asks whether to restart. The engine and the server
    // read their settings at start, so this is the honest answer to "apply now".
    // The answer is "not while work is live": the check is here, in the only route
    // that can restart, rather than in a script a caller may forget.
    restart: async () => {
      if (!restart) return { ok: false, error: 'This build cannot restart itself.' };
      const work = await workInProgress().catch((err) => ({ busy: true, reasons: [err.message] }));
      if (work.busy) {
        return {
          ok: false,
          blocked: true,
          reasons: work.reasons,
          error: `Synapse is working: ${work.reasons.join('; ')}. Nothing was restarted.`,
        };
      }
      return restart();
    },

    // Tray > Stop Server. Graceful, like the restart: the engine is stopped by the
    // same shutdown path rather than being killed with its parent. A stop is a
    // restart with a different ending, so it gets the same work check.
    shutdown: async () => {
      if (!stopSelf) return { ok: false, error: 'This build cannot stop itself.' };
      const work = await workInProgress().catch((err) => ({ busy: true, reasons: [err.message] }));
      if (work.busy) {
        return {
          ok: false,
          blocked: true,
          reasons: work.reasons,
          error: `Synapse is working: ${work.reasons.join('; ')}. Nothing was stopped.`,
        };
      }
      return stopSelf();
    },

    /** The single answer a restart or a stop must consult. */
    work: async () => workInProgress(),

    /**
     * Arm the timed shutdown for this finish.
     *
     * The wait and the countdown live *here*, not in the page, for one measured
     * reason: a hidden window's timers are throttled by the browser. Synapse in the
     * tray is exactly the case this feature exists for, and a 20-second countdown in
     * a hidden page can take twenty minutes — or never come. The server's clock is
     * not throttled, so it owns the deadline and the page only draws it.
     */
    armPowerOff: async (body) => {
      const c = getConfig();
      // `force` is the Auto-Shutdown watcher: it has already waited its idle
      // delay and read the project's own switch, so the old global setting is not
      // its gate. Everything below the gate is shared — one clock, one countdown,
      // one Cancel.
      if (body?.force !== true && c?.shutdown?.whenDone !== true) {
        return { ok: false, error: 'Turning the PC off when the Architect finishes is off in Settings.' };
      }
      clearPower();
      const minutes = Math.min(180, Math.max(1, Math.round(Number(body?.minutes ?? c.shutdown.minutes) || 5)));
      powerGrace = setTimeout(() => startPowerCountdown(), minutes * 60_000);
      powerGrace.unref?.();
      app.info(`timed shutdown armed: ${minutes} minute(s) after this finish`);
      return { ok: true, minutes, deadline: Date.now() + minutes * 60_000 };
    },

    /** The operator changed their mind, in the wait or in the countdown. */
    cancelPowerOff: async () => {
      const was = clearPower();
      if (was) {
        app.info('timed shutdown cancelled');
        notify?.({ kind: 'shutdown-cancelled' });
      }
      return { ok: true, cancelled: was };
    },

    /**
     * The Auto-Shutdown watcher's arm. The idle wait has already passed, so this
     * starts the countdown itself — same clock, same 20 seconds, same Cancel, and
     * the same refusal if a run started in the meantime.
     */
    armPowerCountdown: async () => {
      if (!pcShutdown) return { ok: false, error: 'This build cannot turn the PC off.' };
      clearPower();
      powerByAutomation = true;
      startPowerCountdown();
      return { ok: true, seconds: POWER_COUNTDOWN_SEC };
    },

    /** Is a shutdown waiting or counting down? The watcher needs the answer so a
     *  Cancel is a decision, not a speed bump it immediately undoes. */
    powerOffState: async () => ({
      armed: Boolean(powerGrace || powerTick),
      countdown: Boolean(powerTick),
    }),

    /**
     * Turn the PC off *now*, confirmed. Kept as its own route because it is the
     * countdown's final act and must stay callable without a timer — and because
     * the guards below are the ones the countdown reuses.
     */
    powerOff: async (body) => {
      const refused = powerRefusal(body?.confirm === true);
      if (refused) return { ok: false, error: refused };
      return pcShutdown();
    },

    // The engine updates often and the model catalog ships inside it, so this is
    // the one place Synapse will talk to the network for something other than a
    // model — and only because the operator asked. `check` without `online` is
    // free: it reads the engine, the desktop's own version file and the cache.
    engineUpdate: async () => engineUpdate.check({ online: false }),
    checkEngineUpdate: async () => engineUpdate.check({ online: true }),
    updateEngine: async () =>
      engineUpdate.update({
        onLog: (line) => notify?.({ kind: 'update', type: 'update.log', target: 'engine', line }),
      }),

    // Synapse's own release, from the public feed. `check` is cached; `checkNow`
    // is the operator asking. The update downloads, stages and closes the app —
    // the helper finishes outside it.
    synapseUpdate: async () => synapseUpdate.check({ online: false }),
    checkSynapseUpdate: async () => synapseUpdate.check({ online: true }),
    updateSynapse: async () =>
      synapseUpdate.update({
        onLog: (line) => notify?.({ kind: 'update', type: 'update.log', target: 'synapse', line }),
      }),

    // What this machine can build with, for Settings → Windows. Cheap and cached:
    // one PowerShell call, no builds, so the tab opens instantly.
    toolchain: async ({ force = false } = {}) => probeToolchain({ force }),

    saveConfig: async (body, actor = null) => {
      // A body with no roles is not a config. On 21 Nov a caller sent {config: …},
      // the route took the wrapper as the config, and the operator's file was
      // replaced with one that had no roles and no providers — a save with no undo.
      // Refuse it before anything is written.
      if (!body || typeof body !== 'object' || !Object.keys(body.roles || {}).length) {
        throw fail(400, 'this save has no roles, so it is not a config. Nothing was written.');
      }
      // Which roles had a different model before this save. A run of that role
      // asleep in a provider backoff (a usage cap, a rate limit) is waiting on a
      // clock that the operator has just made irrelevant: the runner wakes it and
      // moves its session to the new model (see runs.wakeRole).
      const beforeRefs = new Map(
        Object.entries(getConfig()?.roles || {}).map(([role, entry]) => [role, String(entry?.ref || '')]),
      );
      // Every model's configured window, before and after: a number the operator
      // typed replaces whatever measurement was remembered for that model, and a
      // role that just changed model is measured straight away.
      const beforeWindows = windowMap(getConfig());
      const saved = applyConfig(reconcile(body));
      const afterWindows = windowMap(saved);
      for (const [ref, context] of Object.entries(afterWindows)) {
        if (beforeWindows[ref] !== context) windows.forget(ref);
      }
      const selected = new Set();
      // The wake lock is a config answer too: Settings' checkboxes take effect on
      // Save, not at the next restart.
      power?.apply?.(saved.automation);
      // A changed Auto-Answer wait applies to cards already on screen, not only to
      // the next ask.
      permissionGate?.retime?.();
      for (const [role, entry] of Object.entries(saved.roles || {})) {
        const ref = String(entry?.ref || '');
        if (!ref || ref === beforeRefs.get(role)) continue;
        selected.add(ref);
        // The operator chose a model for this role: the harness's loop marks on it
        // are about a different run, and must not greet the choice as ISSUES. The
        // task attempt counts for this role reset lazily as well — a run on the old
        // model is not evidence against the new one (`modelChangedSinceAttempt`).
        try {
          const cleared = modelCache?.clearLoopIssues?.(ref) || 0;
          if (cleared) {
            notify?.({ kind: 'model', type: 'issues', ref });
            app.info(`model loops cleared for ${role}: ${ref} (${cleared} mark(s); the role's model changed)`);
          }
        } catch (err) {
          app.warn(`could not clear the loop marks on ${ref}: ${err.message}`);
        }
        try {
          // The variant travels with the ref: a role set to a high thinking
          // effort must not come back as the default one mid-run. The runner may
          // switch a session before it wakes it, so the call is awaited by it and
          // any failure is logged there, never thrown back here.
          Promise.resolve(runs?.wakeRole?.(role, { ref, variant: entry?.variant || '' })).catch((err) =>
            app.warn(`could not wake ${role} after its model change: ${err.message}`),
          );
        } catch (err) {
          app.warn(`could not wake ${role} after its model change: ${err.message}`);
        }
      }
      // A role that just changed model is measured now, not at the next run: the
      // card must show the window the server really has *before* the model is used,
      // and the answer arrives on the stream so every view repaints (8 Nov).
      for (const ref of selected) {
        windows
          .refreshWindow(saved, ref, { cache: modelCache })
          .then((r) => {
            if (!r.changed) return;
            if (windows.writeIntoConfig(saved, ref, r)) applyConfig(saved);
            notify?.({ kind: 'model', type: 'window', ref, context: r.context, source: r.source });
            app.info(`${ref}: ${r.previous || 'nothing'} -> ${r.context} tokens, measured from the server`);
          })
          .catch(() => { /* a server that cannot answer changes nothing */ });
      }
      app.info('config saved via UI');
      const shown = toClientConfig(saved);
      // The other view must not keep showing the old file until somebody
      // refreshes. The switcher above is the same rule for the LAN toggle. `byId`
      // is what keeps the save from being announced to the view that saved it as
      // "Saved on another computer" — a lie it told itself (measured 31 Oct).
      notify?.({ kind: 'config', type: 'config.saved', config: shown, by: actor?.name || null, byId: actor?.id || null });
      return shown;
    },

    /**
     * Measure every local provider once, now that the page is up.
     *
     * Boot measures before the engine starts, and a runtime that is still waking up
     * answers nothing — which leaves the config, the card and the picker showing the
     * number from the last time that model was loaded smaller. One request per
     * server, the same numbers a selection would find, written into the provider
     * entries and announced (8 Nov).
     */
    refreshWindows: async () => {
      const cfg = getConfig();
      const changes = await windows.refreshLocalProviders(cfg);
      for (const change of changes) {
        windows.writeIntoConfig(cfg, change.ref, { context: change.to });
        notify?.({ kind: 'model', type: 'window', ref: change.ref, context: change.to, source: 'loaded' });
      }
      if (changes.length) applyConfig(cfg);
      return changes;
    },

    models: async () => {
      requireReady();
      // The engine answers its API as soon as it is up, and only then loads the providers
      // from its config: a page that asks in that gap is served the built-in catalog alone
      // (measured 6 Dec: two models instead of 172, on three restarts out of five, with
      // every configured provider missing). A partial catalog is worse than a slow one, so
      // wait until every provider this config declares is in the list, and say which one is
      // missing if it never arrives.
      const expected = configuredProvidersWithModels(getConfig());
      let list = await engine.listModels();
      for (let attempt = 0; attempt < 20; attempt += 1) {
        if (!missingProviders(list, expected).length) break;
        await new Promise((r) => setTimeout(r, 400));
        list = await engine.listModels();
      }
      const missing = missingProviders(list, expected);
      if (missing.length) {
        app.warn(
          `catalog: ${missing.join(', ')} did not reach the engine's list — its config may not have loaded; check Settings → Providers`,
        );
      }
      // The catalog is the live truth; record it so a model that later leaves
      // the list still has its context, variants and tools on file.
      if (modelCache) {
        try { modelCache.record(list); } catch (err) { app.warn(`model cache update failed: ${err.message}`); }
      }
      // Only the providers this config holds are offered. Every provider is the
      // operator's now — OC Zen and OC Go are ordinary OpenAI-compatible rows, added
      // with Add Provider and removed by deleting the row — so the engine serving a
      // model is not a reason to show it. The engine keeps serving whatever a role
      // already points at; this is the menu, not the permission. Recorded above, so
      // a model's context and variants are known if its provider is added back.
      const cfg = getConfig();
      const configured = new Set((cfg?.engine?.opencode?.providers || []).map((p) => String(p.id || '')).filter(Boolean));
      const hidden = new Set((cfg?.engine?.opencode?.hiddenProviders || []).map(String));
      const shown = list.filter((m) => configured.has(String(m.provider)) && !hidden.has(String(m.provider)));
      if (shown.length !== list.length) {
        app.debug(`models: ${list.length - shown.length} not offered — no provider row for them`);
      }
      // Thinking levels for a model served by a local app come from **that app**, not from the
      // engine's catalog. Measured 6 Dec: the engine listed `low, medium, high` for a Qwen4
      // whose own server reports `xhigh, high, low`. The provider is the authority about the
      // model and names the card's rungs; the engine is the authority about its own variant
      // selectors. Passing a provider word raw as a selector fails VariantUnavailableError
      // (24 Dec: `xhigh`). The two ladders are translated by strength at the send boundary,
      // so the card keeps all the provider's rungs in ascending order and src/effort.js
      // sends the matching engine selector. Dropping unshared spellings was the 24 Dec
      // regression corrected on 25 Dec.
      const localLevels = new Map(); // provider id -> Map(model id -> words, highest first)
      for (const p of cfg?.engine?.opencode?.providers || []) {
        if (!/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])/i.test(String(p.baseURL || ''))) continue;
        const id = String(p.id || '');
        if (!id || !shown.some((m) => String(m.provider) === id)) continue;
        const hit = providerLevelsCache.get(id);
        if (hit && Date.now() - hit.at < 60_000) {
          localLevels.set(id, hit.map);
          continue;
        }
        try {
          const map = await fetchProviderLevels({ baseURL: p.baseURL, apiKey: p.apiKey });
          providerLevelsCache.set(id, { at: Date.now(), map });
          if (map.size) localLevels.set(id, map);
        } catch (err) {
          app.warn(`could not ask ${p.name || id} for its thinking levels: ${err.message}`);
        }
      }
      // The engine's catalog is what it was *told* when it started. The config is
      // what Synapse budgets with — measured at boot, corrected by a run, typed in
      // Settings — and after any of those the two disagree until the engine
      // restarts. The page shows the config's number, because that is the one the
      // watchdog uses, and a corner reading a window nobody budgets for is worse
      // than one that lags a restart.
      return {
        models: shown.map((m) => {
          const known = modelCache?.get(m.ref);
          // One resolver for the card and the watchdog: the config's number, the
          // measurement remembered for this model, and the catalog, in that
          // module's order. A stale provider entry is why a 128k local model read
          // 60k on the card (8 Nov).
          const window = windows.knownWindow(cfg, m.ref, { cache: modelCache });
          // The levels the model's own server reports, highest first, put into the card's
          // ascending order (strongest last, which is what its three chevrons count from).
          // An array — even an empty one — is what the server said: one level is an on/off
          // model, so the card offers off beside it and the operator can switch; no levels
          // means Synapse has no control, and the card shows a dot (7 Dec). A model the list
          // never mentioned keeps the catalog's variants.
          const said = localLevels.get(String(m.provider))?.get(String(m.id));
          const engineVariants = Array.isArray(m.variants) ? m.variants : [];
          let variants = m.variants;
          if (Array.isArray(said)) {
            variants = thinkingVariants(said, engineVariants);
            // `off` is a variant id like any other to the engine: offer the switch only
            // when its model definition actually carries that id.
            if (!variantIdsOf(engineVariants).includes('off')) {
              variants = variants.filter((v) => v.id !== 'off');
            }
          }
          const thinking = Array.isArray(said) ? (said.length ? 'levels' : 'none') : undefined;
          return {
            ...m,
            variants,
            ...(thinking ? { thinking } : {}),
            context: window.context || m.context,
            output: window.output || m.output,
            contextSource: window.source,
            tools: known?.tools || null,
            issues: known?.issues || null,
          };
        }),
      };
    },

    /** The raw per-model knowledge base, for inspection and debugging. */
    modelCache: async () => (modelCache ? modelCache.snapshot() : { version: 1, models: {} }),

    /**
     * Clear a model's issues. The operator's own call, from the picker: they
     * checked it and it works, so the badge goes and nothing is asked of anyone.
     */
    clearModelIssues: async (body) => {
      const ref = String(body?.ref || '').trim();
      if (!ref) {
        throw fail(400, 'a provider/model ref is required');
      }
      const cleared = modelCache ? modelCache.clearIssues(ref) : false;
      app.info(`model issues cleared: ${ref}${cleared ? '' : ' (there were none)'}`);
      return { ok: true, ref, cleared };
    },

    /** Zero every model's ask counter (keeps valid results). */
    resetModelAsks: async () => ({
      ok: true,
      models: modelCache ? modelCache.resetAsks() : 0,
    }),

    /**
     * Kick off a background toolset discovery for one model. Idempotent: a model
     * already checked returns its cached tools, and one already running reports
     * `running` instead of stacking a second turn.
     */
    inspectModel: async (body) => {
      requireReady();
      if (!inspectRef) return { started: false, reason: 'model checks are unavailable' };
      const ref = String(body?.ref || '').trim();
      if (!ref.includes('/')) {
        throw fail(400, 'a provider/model ref is required');
      }
      return inspectRef(ref);
    },

    agents: async () => {
      requireReady();
      return { agents: await engine.listAgents() };
    },

    /**
     * What the engine can actually load, and what the role settings expect.
     *
     * A config that travelled from another machine can name skills that are not
     * here, and a missing name does not fail — the rule allows it and nothing
     * loads, which is the quietest way for a capability to disappear. So the gap
     * is reported as data: the UI says it once at boot, and the role picker shows
     * the name it cannot offer rather than dropping it in silence.
     */
    skills: async () => {
      const config = getConfig() || {};
      // A shipped skill also present in a *configured* folder is worth naming:
      // the configured copy wins (measured), so an edit to the shipped one would
      // not be the one loaded. The engine's default `~/.agents/skills` scan is not
      // a problem — it loses to the configured copy, which is the point.
      let shipped = new Set();
      try {
        shipped = new Set(
          fs.readdirSync(SKILLS_DIR, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name),
        );
      } catch { /* no shipped folder: nothing can collide */ }
      const paths = (config.engine?.opencode?.skillPaths || []).map((p) => {
        const entry = { path: String(p), exists: fs.existsSync(String(p)), duplicates: [] };
        if (!entry.exists || !shipped.size) return entry;
        try {
          entry.duplicates = fs
            .readdirSync(String(p), { withFileTypes: true })
            .filter((e) => e.isDirectory() && shipped.has(e.name))
            .map((e) => e.name)
            .sort();
        } catch { /* an unreadable folder is reported by `exists` */ }
        return entry;
      });
      if (!engine.status().ready) return { skills: [], missing: [], paths, bundled: SKILLS_DIR };
      const skills = (await engine.listSkills()).map((s) => ({
        ...s,
        // Where the name came from: the folder Synapse ships, which travels with the
        // app, or somewhere else on this machine (`~/.agents/skills`, a folder the
        // operator configured). The page says which, because "Synapse brings this"
        // and "this PC happens to have it" are different promises.
        source: s.builtin ? 'engine' : shipped.has(s.name) ? 'synapse' : 'machine',
      }));
      const names = new Set(skills.map((s) => s.name));
      const missing = [];
      for (const [role, entry] of Object.entries(config.roles || {})) {
        for (const name of entry?.skills || []) {
          if (names.has(name)) continue;
          let record = missing.find((m) => m.name === name);
          if (!record) {
            record = { name, roles: [] };
            missing.push(record);
          }
          record.roles.push(role);
        }
      }
      return { skills, missing, paths, bundled: SKILLS_DIR };
    },

    /** Delegated work in flight, one entry per project. The live path and the
     *  role cards are drawn from this; the SSE events are the fast path and
     *  this is what a page opened mid-run starts from. */
    // What is running, with the reasoning each worker has finished. The steps are
    // kept server-side so a reload and a second view show the same trace instead of
    // an empty one (8 Nov).
    runs: async ({ remote = false } = {}) => ({
      runs: (runs?.active() || [])
        // A LAN view is not told about a private project's run (15 Nov).
        .filter((run) => !remote || !isPrivateDir(run?.dir))
        .map((run) => ({
          ...run,
          // A private project leaves no reasoning behind, wherever it was written.
          reasons: isPrivateDir(run?.dir) ? [] : traceReasons?.get?.(run) || [],
        })),
    }),

    /** One finished reasoning step from a worker's trace. */
    traceReason: async (body = {}) => {
      const run = {
        dir: String(body?.dir || ''),
        task: String(body?.task || ''),
        startedAt: Number(body?.startedAt) || 0,
      };
      const text = String(body?.text || '');
      if (!run.dir || !run.task || !text) throw fail(400, 'a run and the text it thought are needed');
      if (isPrivateDir(run.dir)) return { ok: true, count: 0 };
      return { ok: true, count: traceReasons?.add?.(run, text) || 0 };
    },

    // POST /api/runs/cancel - stop the delegated run in a project. The UI's Stop
    // button uses this when the open session is idle and a worker is not: the
    // worker is the thing that needs stopping, and a run waiting out a five-minute
    // backoff has to stop immediately.
    cancelRun: async ({ dir } = {}) => {
      const directory = String(dir || '').trim();
      if (!directory) {
        throw fail(400, 'a directory is needed to stop a run');
      }
      return { ok: Boolean(runs?.cancel?.(directory)) };
    },

    /**
     * POST /api/runs/resume — the operator has acted, so a stopped project may run
     * again. The message path already does this, and so does turning keep-building
     * on; a model change is the third kind of "I fixed it": the thing that was
     * refused has been replaced, and the hold has no reason to outlive it.
     */
    resumeRuns: async ({ dir } = {}) => {
      const directory = String(dir || '').trim();
      if (!directory) return { ok: false, resumed: false };
      // A run that is resumed must not be cut a moment later by a stop that is
      // still watching the project.
      stopper.clear(directory);
      return { ok: true, resumed: Boolean(runs?.resume?.(directory)) };
    },

    // ── projects ─────────────────────────────────────────────
    // `remote` is the LAN view: a private project is not listed there (15 Nov).
    projects: async ({ remote = false } = {}) => {
      const { list, sessionsKnown } = await projectsWithSessionState();
      return { projects: remote ? list.filter((p) => !p.private) : list, sessionsKnown };
    },

    /** The folder a session runs in, for the privacy gate on remote routes. */
    sessionDirectory: async (id) => {
      if (!id) return '';
      try {
        const session = await engine.getSession(id);
        return session?.directory || '';
      } catch {
        // A session that is gone names no folder; the route will fail on its own.
        return '';
      }
    },

    /** The folder a project owns, for the same gate. */
    projectDirectory: (id) => {
      const found = projects.list().find((p) => p.id === id);
      return found?.directory || '';
    },

    /**
     * A project's Single-mode persona.
     *
     * A private project hides it from a LAN view, exactly like the rest of the
     * project's files. A non-private project serves it to either view. A save
     * never writes its text to a log.
     */
    projectPersona: (id, { remote = false } = {}) => {
      const project = projects.find(id);
      if (!project) throw fail(404, 'project not found');
      if (remote && isPrivateDir(project.directory)) throw fail(404, 'not found');
      return { persona: readPersona(project.directory) };
    },

    setProjectPersona: (id, body, { remote = false } = {}) => {
      const project = projects.find(id);
      if (!project) throw fail(404, 'project not found');
      if (remote && isPrivateDir(project.directory)) throw fail(404, 'not found');
      return { persona: writePersona(project.directory, body) };
    },

    createProject: async (body) => {
      // Does this folder already carry a plan? Adding a project only registers a
      // directory, so a folder the operator deleted the *project* for is still on
      // disk with everything in it — including the plan the Architect left there.
      // That is the right behaviour for re-adding a real project, and a trap when
      // the name is reused for a fresh start: the pane opened onto a finished
      // 4/4 plan and the Architect card said DONE before anyone had typed
      // anything. So it is reported, never wiped.
      let existingPlan = null;
      const dir = String(body?.directory || '').trim();
      if (dir) {
        try {
          const before = readPlan(dir);
          if (before.exists && before.plan?.tasks?.length) {
            existingPlan = {
              tasks: before.plan.tasks.length,
              done: before.plan.tasks.filter((t) => t.status === 'done').length,
              goal: (before.plan.goal || '').slice(0, 120),
            };
          }
        } catch { /* a directory we cannot read is the project's problem, not this call's */ }
      }
      // A folder Synapse is about to create is empty, so a conversation the engine
      // still keeps for that path cannot belong to it — it is what a wipe could not
      // clear, and adopting it is precisely the "new project opens the old chat"
      // failure. Removing it here is the belt: the wipe clears it, and this refuses to
      // build on a path the engine still has a chat for.
      if (dir && !fs.existsSync(dir) && engine.status().ready) {
        try {
          const stale = await sessionsInDir(dir);
          if (stale.length) {
            const result = await clearSessionsInDir(dir);
            app.info(`a new folder inherited ${result.cleared} old conversation(s) from ${dir} and they were removed`);
            if (result.left.length) {
              throw fail(
                423,
                `The folder ${dir} is new, but the engine still holds ${result.left.length} old conversation(s) from that path ` +
                  `(${result.left.join(', ')}). Synapse will not register a project that would open one of them. ` +
                  'Nothing was registered; try again.',
              );
            }
            try {
              await engine.forgetProject?.(dir);
            } catch { /* the store cleanup is best effort; the sessions are what mattered */ }
          }
        } catch (err) {
          // A refusal above is the answer; an engine that could not be asked is not.
          if (err?.status) throw err;
          app.warn(`could not check ${dir} for an old conversation: ${err.message}`);
        }
      }
      const project = projects.create({ name: body?.name, directory: body?.directory });
      // The store gives it `.project\plan.json` and its scratch folder, whether
      // the folder was new or already there. Re-adding a project continues its
      // plan; this never touches an existing one.
      return {
        project: (await projectsWithSessions()).find((p) => p.id === project.id) || project,
        existingPlan,
      };
    },

    /**
     * Open a project in Explorer, or a command prompt at it. Both are detached
     * GUI processes: Synapse does not track them and never kills them.
     */
    openProject: async (id, what) => {
      const project = projects.find(id);
      if (!project) {
        throw fail(404, 'project not found');
      }
      if (!fs.existsSync(project.directory)) {
        throw fail(400, `the folder does not exist: ${project.directory}`);
      }
      // Array args, never a shell string: the directory is the operator's, and
      // it must not be able to turn into a command.
      //
      // A command prompt goes through `start`, because a `cmd.exe` spawned
      // directly by this process has no console of its own and exits instantly
      // (verified: exit 0 within a second, no window). `start` asks the shell to
      // create the window, and it survives.
      const cmd = what === 'cmd';
      const args = cmd
        ? ['/c', 'start', '', 'cmd.exe', '/K', `cd /d ${project.directory}`]
        : [project.directory];
      const child = spawn(cmd ? 'cmd.exe' : 'explorer.exe', args, { detached: true, stdio: 'ignore' });
      child.unref();
      app.info(`opened ${cmd ? 'a command prompt' : 'Explorer'} at ${project.directory}`);
      return { ok: true };
    },


    /**
     * Open a file a card named, or reveal it in Explorer.
     *
     * The path comes from the chat, which means it comes from a model. It is
     * resolved against the project folder and refused if it lands anywhere else;
     * the same fence the permission policy puts around a tool call applies to what
     * the operator's click can launch.
     */
    openProjectPath: async (id, body) => {
      const project = projects.find(id);
      if (!project) throw fail(404, 'project not found');
      if (!fs.existsSync(project.directory)) {
        throw fail(400, `the folder does not exist: ${project.directory}`);
      }
      const resolved = resolveProjectPath(project.directory, body?.path);
      if (resolved.error === 'empty') throw fail(400, 'no file was named');
      if (resolved.error === 'outside') throw fail(403, 'that file is outside this project');

      const select = Boolean(body?.select);
      if (resolved.error === 'missing') {
        // A file that is gone is not a reason to say nothing: "Open Folder" still
        // has the folder it used to be in, and opening that is the useful half.
        if (!select || !resolved.parent) throw fail(404, 'that file is no longer there');
        openInExplorer({ path: resolved.parent, isDir: true });
        app.info(`opened ${resolved.parent} (the file itself is gone)`);
        return { ok: true, missing: true, path: resolved.path };
      }

      openInExplorer(resolved, { select });
      app.info(`opened ${select ? 'the folder of ' : ''}${resolved.path}`);
      return { ok: true, missing: false, path: resolved.path };
    },


    updateProject: async (id, body) => {
      const now = projects.list().find((p) => p.id === id);
      if (!now) throw fail(404, 'project not found');
      // A folder name in the body moves the project on disk. The folder is the
      // project's identity — the plan, the document and the chats all follow it — so
      // the move and the registry change are one operation (12 Nov).
      const folder = String(body?.folder ?? '').trim();
      let moved = null;
      if (folder && folder !== path.basename(now.directory)) {
        moved = await renameProjectFolder(now, folder);
      }
      const project = projects.update(id, { name: body?.name, directory: moved?.directory });
      return { project, moved };
    },

    /**
     * Mark a project Private, or make it ordinary again (15 Nov).
     *
     * The marker is a file in the project's own `.project` folder; switching it on
     * registers the folder with the log filter and clears the run traces that were
     * written before the switch. Nothing about the toggle is logged, and nothing is
     * written anywhere but the folder.
     */
    setProjectPrivate: async (id, body) => {
      const project = projects.setPrivate(id, body?.private === true || body?.private === 'true');
      if (!project.private) {
        removePrivateDir(project.directory);
        return { project, purged: { files: 0, lines: 0 } };
      }
      addPrivateDir(project.directory);
      // Traces written before the switch are still traces of this project: gather its
      // sessions, then remove every line and every record that names them (15 Nov).
      const sessions = await safe(() => engine.listSessions(), []);
      const ids = (sessions || [])
        .filter((s) => s?.id && normDir(s.directory) === normDir(project.directory))
        .map((s) => s.id);
      for (const sessionId of ids) addSession(sessionId, project.directory);
      traceReasons?.forget?.(project.directory);
      toolStats?.forgetSessions?.(ids);
      for (const sessionId of ids) permissionMemory?.forgetSession?.(sessionId);
      const purged = purgePrivateTraces({ dir: project.directory, sessionIds: ids });
      // The engine writes its own log, and it names the folder and the working
      // directory of every command; the filter in privacy.js cannot reach it.
      purgeEngineLog({ dir: project.directory, sessionIds: ids });
      // The shell owns console.log; ask it to remove the same lines from the file
      // and the ring it shows.
      requestConsolePurge(project.directory, ids);
      return { project, purged };
    },

    /** Move a project up or down the rail: the registry is the order. */
    moveProject: async (id, body) => {
      const moved = projects.move(id, Number(body?.delta) < 0 ? -1 : 1);
      return { ...moved, projects: projects.list() };
    },

    /** Hide a project from the active rail, or bring it back. */
    archiveProject: async (id, body) => {
      const project = projects.setArchived(id, body?.archived === true || body?.archived === 'true');
      return { project };
    },

    /**
     * Look at a folder *before* a project is registered there.
     *
     * Deleting a project only unregisters it, so a reused name lands on the old
     * folder with everything still in it — plan included. The UI asks this first and
     * shows a three-way choice; nothing is created or deleted by this call.
     */
    inspectProjectDir: async (body) => {
      const dir = String(body?.directory || '').trim();
      if (!dir) {
        throw fail(400, 'a directory is required');
      }
      const state = readPlan(dir);
      let files = 0;
      try {
        files = fs.readdirSync(dir, { recursive: true }).length;
      } catch { /* not there, or not readable: both mean "nothing to lose" */ }
      return {
        directory: dir,
        exists: fs.existsSync(dir),
        files,
        plan: state.exists && state.plan?.tasks?.length
          ? {
              tasks: state.plan.tasks.length,
              done: state.plan.tasks.filter((t) => t.status === 'done').length,
              goal: state.plan.goal || '',
              mtime: state.mtime,
            }
          : null,
      };
    },

    /**
     * Empty a project folder so a fresh project can start in it.
     *
     * "Start fresh" has to mean fresh: the folder *and* the conversation the engine
     * keeps keyed to that path. Clearing only the files was not enough — a project is
     * its directory, so a folder made again under the same name was handed the old
     * chat as its own, and the operator's new project opened onto the conversation
     * they had just asked to delete (28 Nov). The wipe is therefore one operation in
     * three parts: the folder (bounded by a deadline), every session that ran in it,
     * and the engine's own project row. The registry entry goes too, or the folder
     * would come back under two names.
     *
     * Deliberately narrow: only a directory *inside* the projects root, never the root
     * itself. The engine is told to release the location first — that handle is the
     * one reason a folder could not be deleted while Synapse runs.
     */
    wipeProjectDir: async (body) => {
      const dir = String(body?.directory || '').trim();
      if (!dir) {
        throw fail(400, 'a directory is required');
      }
      const target = path.resolve(dir);
      const guarded = entryBlockingWrite(target, getConfig() || {}, { operator: true });
      if (guarded) {
        throw fail(403, `${target} is protected (${guarded.label}) and cannot be deleted`);
      }
      const rel = path.relative(projectsRoot, target);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw fail(400, `refusing to wipe ${target}: it is not inside ${projectsRoot}`);
      }
      // The registry is read before anything is deleted: once the folder is gone the
      // entry is no longer listed, so afterwards there would be nothing to remove.
      const registered = projects.list().filter((p) => normDir(p.directory) === normDir(target));
      const wasPrivate = isPrivateDir(target);
      // A timer is addressed to a session in this folder, and its wake would start a
      // turn in a conversation that is being deleted. It goes first, whatever the
      // folder's state.
      dropTimers(target);
      if (fs.existsSync(target)) {
        if (!engine.status().ready) {
          throw fail(
            409,
            `The engine is not running, so Synapse cannot clear the old conversation in ${target}. Nothing was deleted.`,
          );
        }
        let sessions = [];
        try {
          sessions = await sessionsInDir(target);
        } catch (err) {
          throw fail(409, `Synapse could not ask the engine about ${target} (${err.message}). Nothing was deleted.`);
        }
        if (sessions.length) {
          const newest = [...sessions].sort((a, b) => (a.created || 0) - (b.created || 0)).pop();
          const busy = await busyFor(newest.id);
          if (busy.busy) throw refuseBusy(busy);
        }
        // A message waiting for the local server belongs to this folder: it goes with
        // the project rather than firing at a chat that is being deleted.
        localLease?.dropDir(target);
        try {
          await engine.evictLocation?.(target);
        } catch (err) {
          app.warn(`could not release ${target} before wiping it: ${err.message}`);
        }
        const removal = await removeFolder(target, wipeTimeoutMs);
        if (!removal.ok) {
          app.warn(`wipe refused for ${target}: ${removal.error?.message || 'the folder would not go'}`);
          throw fail(423, wipeRefusal(target, removal.error));
        }
      }

      // The folder is gone; the conversation and the engine's memory of the path are
      // not. A stale chat is exactly what a "fresh" project must not inherit, so this
      // is verified against the engine rather than assumed from the delete calls.
      let cleared = 0;
      if (engine.status().ready) {
        const result = await clearSessionsInDir(target);
        cleared = result.cleared;
        if (result.left.length) {
          app.warn(`wipe left ${result.left.length} conversation(s) in ${target}`);
          throw fail(
            423,
            `The folder was cleared, but the engine still holds ${result.left.length} old conversation(s) from ${target} ` +
              `(${result.left.join(', ')}), and a new project there would open one of them. ` +
              'No project was created — run the wipe again.',
          );
        }
        try {
          await engine.forgetProject?.(target);
        } catch (err) {
          app.warn(`could not forget ${target} in the engine store: ${err.message}`);
        }
        notePurge();
      }
      for (const project of registered) {
        try {
          projects.remove(project.id);
        } catch (err) {
          app.warn(`could not remove the registry entry of "${project.name}": ${err.message}`);
        }
      }
      if (wasPrivate) {
        // The folder is deleted, but the diaries and the shell's console are ours.
        purgePrivateTraces({ dir: target });
        purgeEngineLog({ dir: target });
        requestConsolePurge(target);
        removePrivateDir(target);
      }
      app.info(`wiped project folder: ${target} (${cleared} conversation(s) deleted)`);
      return {
        ok: true,
        removed: !fs.existsSync(target),
        directory: target,
        sessions: cleared,
        forgotten: registered.length,
      };
    },

    /**
     * What deleting this project would do, before anything is deleted.
     *
     * The dialog needs two facts the project list does not carry: whether the
     * folder is still on disk, and whether there are deliverables in `bin\` — the
     * one thing in a project that has to be agreed to separately.
     */
    projectDeleteInfo: async (id) => {
      const current = projects.find(id);
      if (!current) {
        throw fail(404, 'project not found');
      }
      const withSessions = (await projectsWithSessions()).find((p) => p.id === id);
      return {
        id,
        name: current.name,
        directory: current.directory,
        exists: fs.existsSync(current.directory),
        general: Boolean(current.general),
        sessions: withSessions?.sessions?.length || 0,
        bin: binContents(current.directory),
      };
    },

    /**
     * Delete a project — its conversation, its folder and its memory.
     *
     * The project is one chat, so deleting the project ends that chat too; there
     * is no separate "delete the session first" step any more. The folder goes to
     * the Recycle Bin (the undo), and `bin\` — the built app, a deliverable rather
     * than working state — has to be agreed to on its own. A project that is
     * working, or waiting on a card, is refused: stopping the work is the
     * operator's call, not a side effect of a menu item.
     */
    deleteProject: async (id, body) => {
      const current = projects.find(id);
      if (!current) {
        throw fail(404, 'project not found');
      }
      const wasPrivateForLog = isPrivateDir(current.directory);
      // A refused delete says why in the log as well as in the toast: the next attempt
      // (16 Nov: a project switched to Private would not go to the bin, and nothing
      // recorded which check said no) should not have to guess.
      const noteRefusal = (message) =>
        app.warn(`delete refused for ${wasPrivateForLog ? 'a private project' : `"${current.name}"`}: ${message}`);
      const refuse = (message, status) => {
        noteRefusal(message);
        const err = new Error(message);
        if (status) err.status = status;
        return err;
      };
      const withSessions = (await projectsWithSessions()).find((p) => p.id === id);
      // `projectsWithSessions` hides scaffolding (worker, probe), but delete must
      // take it too: a worker session keeps its directory and title in the engine
      // store, and deleting only the visible chat leaves those rows behind.
      let sessions = withSessions?.sessions || [];
      try {
        const all = await engine.listSessions();
        const mine = all.filter((s) => s?.id && normDir(s.directory) === normDir(current.directory));
        if (mine.length) sessions = mine;
      } catch (err) {
        app.warn(`could not list every session of ${current.name} before deleting it: ${err.message}`);
      }
      // Whether this was private has to be read before the folder moves: the marker
      // travels with it to the Recycle Bin and is gone from the path afterwards.
      const wasPrivate = isPrivateDir(current.directory) || fs.existsSync(path.join(current.directory, '.project', 'private'));
      if (sessions.length) {
        const busy = await busyFor(sessions[sessions.length - 1].id);
        if (busy.busy) {
          // Keep the error `refuseBusy` builds (the page reads `busy` off it) and only
          // add the log line.
          const e = refuseBusy(busy);
          noteRefusal(e.message);
          throw e;
        }
      }
      // A message waiting for the local server belongs to this project: it goes with the
      // project, rather than firing at a session inside a folder that is being deleted
      // (21 Nov, an evil path the operator asked to test).
      localLease?.dropDir(current.directory);
      const bin = binContents(current.directory);
      // Enforced here as well as in the dialog: the checkbox is the operator's
      // consent, and a request may not assert one it was never asked for.
      if (bin.files > 0 && body?.binConfirmed !== true) {
        const err = new Error(
          `"${current.name}" has ${bin.files} file${bin.files === 1 ? '' : 's'} in bin\\. Confirm that the deliverables there are to be deleted with the project.`,
        );
        err.status = 409;
        throw err;
      }
      // The project's own scratch folder sits inside the folder the Recycle Bin
      // takes, so it is emptied first: a private project's work should not be
      // readable from the bin.
      const emptiedScratch = fs.existsSync(current.directory) && emptyProjectScratch(current.directory);
      // The folder is recycled **before** its conversations are deleted (31 Dec). The
      // engine keeps a location loaded for a project that has served a turn, and a
      // loaded location holds the directory open, so the location is released first.
      // The page closes the project's chat before asking for the delete, so its poll
      // cannot reload the location during the move (web/project-menu.js). The old
      // order closed the chats first, which made the release stick but meant a refused
      // folder move left the project on the rail with an empty conversation. A lock now
      // leaves both the folder and the chat intact; the sessions go only once the
      // folder is safely in the Recycle Bin.
      const dropped = new Set();
      const dropSessions = async () => {
        for (const s of sessions) {
          if (!s?.id || dropped.has(s.id)) continue;
          dropped.add(s.id);
          try {
            await engine.deleteSession(s.id);
            briefed.delete(s.id);
            permissionMemory?.forgetSession?.(s.id);
            dropTimer(s.id);
          } catch (err) {
            app.warn(`could not delete the conversation ${s.id} of a deleted project: ${err.message}`);
          }
        }
      };
      let recycled = false;
      if (fs.existsSync(current.directory)) {
        // The engine holds a location "loaded" once it has served a turn there,
        // and that handle is what made a finished project's folder undeletable
        // until Synapse was stopped. Release it before the folder moves; the chats
        // stay in the engine until the folder is safely in the bin.
        let released = false;
        try {
          released = (await engine.evictLocation?.(current.directory)) === true;
        } catch (err) {
          app.warn(`could not release ${current.directory} from the engine: ${err.message}`);
        }
        if (!released) {
          // It stays loaded when a turn is still using it. Say so in the log: the next
          // person to read this needs to know it was the engine, not a stray program.
          app.warn(`${current.name}: the engine still lists ${current.directory} after the delete asked it to release the folder`);
        }
        const allowed = mayRecycleFolder(current.directory, { projectsRoot: PROJECTS_ROOT, harness: ROOT });
        if (!allowed.ok) {
          throw refuse(`refusing to delete the folder: ${allowed.reason}`, 400);
        }
        const guarded = entryBlockingWrite(current.directory, getConfig() || {}, { operator: true });
        if (guarded) {
          const err = new Error(
            `refusing to delete ${current.directory}: it is on the prohibited list (${guarded.label})`,
          );
          err.status = 403;
          throw refuse(err.message, 403);
        }
        // Windows releases a handle a moment after the process that held it lets go, so a
        // delete that fails on the first attempt is retried rather than reported. The
        // common holder is a process whose working directory is the project — which is why
        // the browser server steps out of it at start-up (11 Nov).
        let lastError = null;
        // A handle Windows has not let go of yet usually clears within a second or two;
        // the last attempt waits longer than the others because the common case is a
        // browser or a scanner releasing it late (13 Nov).
        const pauses = [700, 700, 700, 2500];
        for (let attempt = 0; attempt < 5; attempt += 1) {
          try {
            await recycleFolder(current.directory);
            lastError = null;
            break;
          } catch (err) {
            lastError = err;
            if (attempt < pauses.length) await new Promise((r) => setTimeout(r, pauses[attempt]));
          }
        }
        if (lastError && !released) {
          // The engine never let go of the location, so the folder is locked by
          // Synapse itself and no amount of retrying will help. One more release, one
          // more attempt: a location that was still unloading when the evict gave up
          // usually clears by now, and this is the case that failed twice on 3 Dec.
          try {
            released = (await engine.evictLocation?.(current.directory)) === true;
          } catch { /* best effort: the next attempt either works or the report is honest */ }
          if (released) {
            try {
              await recycleFolder(current.directory);
              lastError = null;
            } catch (err) {
              lastError = err;
            }
          }
        }
        if (lastError) {
          // The project stays registered. A folder still on disk with its registry
          // entry gone is the worse half of a failed delete: the operator can see the
          // folder but Synapse no longer knows it is there.
          const held = released
            ? 'Synapse let go of the folder, so a file in it is open in something else — the usual ' +
              'suspects are a command a model left running in that folder, a browser showing a file ' +
              'from it, Explorer, or a scanner.'
            : 'Synapse\'s own engine is still holding the folder: it kept the project loaded even after ' +
              'Synapse asked it to let go, which is what a turn still finishing in it looks like.';
          const e = new Error(
            `could not move ${current.directory} to the Recycle Bin: ${lastError.message} ` +
              `${held} The project and its conversation are still here, so try again in a moment.`,
          );
          e.status = 423; // locked
          throw refuse(e.message, 423);
        }
        recycled = true;
        app.info(
          wasPrivate
            ? 'deleted a private project folder to the Recycle Bin'
            : `deleted project folder to the Recycle Bin: ${current.directory}`,
        );
      }
      // The project's scratch folder is inside the project, but the Recycle Bin takes
      // the folder whole — so emptying it first keeps gigabytes out of a deleted
      // project's bin. It belongs to this project and nothing else.
      try {
        const scratch = scratchDir(current.directory);
        if (fs.existsSync(scratch)) {
          fs.rmSync(scratch, { recursive: true, force: true });
          app.info(
            wasPrivate
              ? 'removed a deleted private project\'s scratch folder'
              : `removed the deleted project's scratch folder: ${scratch}`,
          );
        }
      } catch (err) {
        app.warn(`could not remove the scratch folder of a deleted project: ${err.message}`);
      }
      // The folder is gone (or was already gone), so the conversations can go now too.
      // Deleting them after a successful move means a failed move never costs the chat.
      await dropSessions();
      // The engine's store keeps the project's row and the shell output written
      // for it; both outlived a delete on 16 Nov, so they go with the project.
      try {
        await engine.forgetProject?.(current.directory);
      } catch (err) {
        app.warn(`could not forget the deleted project in the engine store: ${err.message}`);
      }
      projects.remove(id);
      // The engine deletes the chat rows, but SQLite keeps their pages until a
      // VACUUM. That waits for the next engine start (engine-purge.js); the note
      // carries only a count, so it names nothing.
      try {
        notePurge();
      } catch (err) {
        app.warn(`could not note the deleted project for engine housekeeping: ${err.message}`);
      }
      if (wasPrivate) {
        // The folder is in the Recycle Bin, but the diaries and the shell's console
        // are ours: purge the project's lines now that its sessions are gone too.
        purgePrivateTraces({ dir: current.directory, sessionIds: sessions.map((s) => s.id) });
        // The engine's log keeps the folder and the cwd of every command run there.
        purgeEngineLog({ dir: current.directory, sessionIds: sessions.map((s) => s.id) });
        requestConsolePurge(current.directory, sessions.map((s) => s.id));
        removePrivateDir(current.directory);
      }
      return { ok: true, recycled, directory: current.directory, binFiles: bin.files, scratchEmptied: emptiedScratch };
    },

    /**
     * The PROHIBITED list, for Settings. Entries are built-ins from src/protection.js
     * plus the ones the operator added; `enabled` is their tick, `builtin` decides
     * whether the row can be deleted.
     */
    protection: async () => ({ entries: protectionEntries(getConfig() || {}) }),

    createSession: async (body, { automation: carriedAutomation = null } = {}) => {
      requireReady();
      // A conversation is the project's. There is no built-in project to open a
      // chat in, so a create without one is a caller bug, not a default.
      const project = body?.projectId ? projects.find(body.projectId) : null;
      if (!project) {
        throw fail(400, 'choose a project first');
      }
      const location = project.directory;
      // Before the turn, not after a refusal: the engine reads `AGENTS.md` from the
      // session's directory, so the map has to be current when the session exists.
      // A read and a compare when nothing changed, which is the usual case.
      ensureAgents(location, { log: app });
      await ensureVcs(location, { log: app });
      // A new project starts with the full role set of the project used last. The
      // page sends the open project's set; an API caller that omits it falls back
      // to the newest project chat below. The file is the project's own from this
      // moment; the config is only the template for a project with no predecessor.
      if (body?.roles && typeof body.roles === 'object') {
        try {
          writeProjectRoles(location, body.roles);
        } catch (err) {
          app.warn(`could not copy the role set into ${project.name}: ${err.message}`);
        }
      }
      const config = getConfig() || {};
      let roles = readProjectRoles(location);
      if (!Object.keys(roles).length) {
        let seed = null;
        try {
          const known = await projectsWithSessions();
          const latest = known
            .filter((p) => p.id !== project.id)
            .flatMap((p) => (p.sessions || []).map((s) => ({ p, s })))
            .filter(({ s }) => s.model && !s.internal)
            .sort((a, b) => (b.s.updated || 0) - (a.s.updated || 0))[0];
          if (latest) {
            seed = effectiveRoles(config, latest.p.directory, {
              architect: { ref: latest.s.model, variant: latest.s.variant },
            });
          }
        } catch (err) {
          app.warn(`could not read the last project's role set: ${err.message}`);
        }
        roles = seed || effectiveRoles(config, location);
      }
      // Snapshot the effective set into the project. The seed may come from the
      // previous project rather than this folder, so overlay it on the template
      // without asking this empty folder for the values again — that was how a new
      // project inherited the Architect but dropped every worker back to the
      // config template (23 Nov).
      roles = mergeRoles(effectiveRoles(config, location), roles);
      let model = null;
      if (body?.model) {
        const entry = typeof body.model === 'string'
          ? { ref: body.model, variant: '' }
          : roleModel({ architect: body.model }, 'architect');
        if (entry) {
          roles.architect = entry;
          model = entry;
        }
      }
      if (!model) model = roleModel(roles, 'architect');
      try {
        writeProjectRoles(location, roles);
      } catch (err) {
        app.warn(`could not save the role set for ${project.name}: ${err.message}`);
      }
      // A chat is created in the mode the caller's ruleset states — the page sends
      // Single's subagent deny, and the engine reads the session's mode from the same
      // ruleset. Single gets no skill restriction; Multi gets the Architect's list.
      const singleChat = body?.single === true ||
        (Array.isArray(body?.permissions) &&
          body.permissions.some((r) => r?.action === 'subagent' && r?.effect === 'deny'));
      const session = await engine.createSession({
        // The engine's own title is never shown: the rail names the project. It is
        // set to the project's name so the engine's list is readable in an audit.
        title: project.name,
        model,
        agent: body?.agent,
        // The permission ladder comes first: every write, shell, read and code
        // call asks the engine, and the gate answers from the policy. The
        // caller's own rules (Single's `subagent` deny) come after, so a mode
        // rule still wins by being last, and the role's skill list comes last of
        // all for the same reason.
        permissions: [
          ...rulesFor(),
          ...(Array.isArray(body?.permissions) ? body.permissions : []),
          ...chatSkillRules(getConfig(), singleChat),
        ],
        directory: location,
      });
      // The new chat is known to the log filter before its first log line.
      addSession(session.id, location);
      // From the first turn, the Architect knows where it is and that the plan
      // file is its own to keep.
      await brief(session.id, location, 'architect', false);
      // A new project starts with the four automation switches written down, not
      // left to be inferred: Keep Building on, the other three off. Writing them
      // here means the cog has real values to show before anything is toggled, and
      // a later change to the defaults cannot move a project that already exists.
      // A Single chat is written with Keep Building **off**, because there it can
      // never be on (src/automation.js).
      //
      // A replacement chat (New Chat) carries the operator's switches from the one
      // it replaces: clearing the conversation must not silently turn Auto-Answer
      // or Auto-Shutdown off, or Keep Building back on. The stored Keep Building is
      // kept even in Single, so a later mode switch does not lose the operator's
      // choice; `auto` is still the effective answer and stays false in Single.
      const automation = carriedAutomation
        ? cleanAutomation(carriedAutomation)
        : { ...AUTOMATION_DEFAULTS, keepBuilding: singleChat ? false : AUTOMATION_DEFAULTS.keepBuilding };
      try {
        await engine.updateSessionMetadata(session.id, {
          synapse: {
            automation,
            auto: singleChat ? false : automation.keepBuilding,
            fullAuto: automation.autoPermissions && automation.autoAnswer,
          },
        });
      } catch (err) {
        app.warn(`could not write the automation defaults for ${session.id}: ${err.message}`);
      }
      if (carriedAutomation) {
        // The brief above was written for the default automation. Keep Building
        // changes what it tells the Architect, so say it again once the carried
        // switches are in place.
        await brief(session.id, location, 'architect', singleChat ? false : automation.keepBuilding);
      }
      // A new session is a new piece of work, and the census is a picture of what
      // the models are doing *now*: left to accumulate it describes a machine that
      // no longer exists. The operator opens the popup to answer "what is being
      // called", not "what has ever been called".
      if (toolStats) toolStats.clear();
      return { session, projectId: project.id };
    },

    /**
     * Start a new chat in the same project.
     *
     * The conversation goes; the project does not. The project document is the
     * conversation's memory, so it goes too — as do the two legacy memory files,
     * or ensureProjectDoc() would import them into the replacement's brief. The
     * plan, `AGENTS.md`, the docs and every other file stay exactly where they are,
     * and the replacement is briefed from those — not from the old transcript. That
     * is the difference from Compact: a compact condenses the same conversation in
     * place and keeps its memory, while this starts the model with a clean context
     * and the project's own records. No messages, run traces or timers cross over.
     *
     * The replacement is created first and the old conversations are deleted only
     * once it exists. If an old session refuses to go, the new one is withdrawn and
     * the project keeps the conversation it had — there is never a half-cleared chat.
     * The removed memory is held in memory and restored on either failure; only a
     * successful replacement lets it go.
     */
    newChat: async (id) => {
      requireReady();
      const project = projects.find(id);
      if (!project) throw fail(404, 'project not found');
      const dir = project.directory;
      if (!dir || !fs.existsSync(dir)) {
        throw fail(400, 'the project folder does not exist, so no chat can run there');
      }
      let sessions = [];
      try {
        sessions = await sessionsInDir(dir);
      } catch (err) {
        throw fail(
          409,
          `Synapse could not ask the engine which chats are in ${dir} (${err.message}), so it cannot start a new chat. Nothing was changed.`,
        );
      }
      // Every session in the folder, not just the chat: a worker may be running or
      // waiting on its own card while the Architect sits idle.
      for (const session of sessions) {
        const busy = await busyFor(session.id);
        if (busy.busy) throw refuseBusy(busy);
        if (busy.engineDown) {
          throw fail(
            503,
            `the engine did not answer when Synapse asked about this project (${busy.reason || 'no answer'}), so no new chat was started`,
          );
        }
      }
      // A message waiting for a local model is the operator's next turn, even
      // though the engine has not started it yet. It is not a message to throw away.
      if (localLease?.forDir?.(dir)) {
        throw fail(409, 'A message in this project is waiting for a local model. Let it run or remove it before starting a new chat.');
      }
      const chats = sessions
        .filter((s) => !s.internal)
        .sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0));
      const old = chats[0] || null;
      const single = old?.single === true;
      const automation = old?.automation || null;
      // The new chat must not be briefed from the old conversation's memory. The
      // clear happens only after every refusal check above has passed, and the
      // snapshot stays until the replacement and the old-session cleanup succeed.
      const memory = clearProjectMemory(dir);
      if (!memory.ok) {
        throw fail(
          500,
          `the project document could not be cleared (${memory.error}), so no new chat was started`,
        );
      }
      const restoreMemory = () => {
        if (!restoreProjectMemory(memory)) {
          app.warn(`could not restore the project document in ${dir} after New Chat failed`);
        }
      };
      let created;
      try {
        created = await api.createSession(
          {
            projectId: id,
            single,
            permissions: single ? SINGLE_RULES : [],
          },
          automation ? { automation } : {},
        );
      } catch (err) {
        restoreMemory();
        throw err;
      }
      const keep = created.session?.id;
      if (!keep) {
        restoreMemory();
        throw fail(502, 'the engine did not return the new chat, so nothing was replaced');
      }
      // "Always Allow" is consent about files, not about a transcript, so the old
      // chat's grants follow the operator to the replacement (as they do on a
      // compact). They are carried before the delete, because deleting a session
      // forgets its grants; a failed replacement carries them back below.
      const grants = old && permissionMemory?.carry ? permissionMemory.carry(old.id, keep) : 0;
      const withdraw = async () => {
        if (grants) permissionMemory?.carry?.(keep, old.id);
        try {
          await engine.deleteSession(keep);
          briefed.delete(keep);
          permissionMemory?.forgetSession?.(keep);
          dropTimer(keep);
        } catch (err) {
          app.warn(`could not withdraw the new chat ${keep} after a failed replacement: ${err.message}`);
        }
      };
      // The new chat is already newest; everything else in the folder — the old
      // conversation, hidden subagents, any leftover worker session — goes now.
      // Hidden sessions are removed first and the old chat last, and the first
      // refusal stops the deletion, so the old chat is still there to keep if the
      // replacement cannot be completed.
      let result;
      try {
        result = await clearSessionsInDir(dir, new Set([keep]), { stopOnFailure: true });
      } catch (err) {
        await withdraw();
        restoreMemory();
        throw err;
      }
      if (result.left.length) {
        // The engine kept at least one old session. Withdraw the replacement so
        // the project still has exactly one conversation — the one it had before.
        // The old sessions that could not be deleted remain, and the operator can
        // try again.
        await withdraw();
        restoreMemory();
        throw fail(
          409,
          `the old conversation could not be removed (${result.left.join(', ')}), so the new chat was withdrawn and the project kept its conversation and project document`,
        );
      }
      if (!isPrivateDir(dir)) {
        app.info(`new chat for ${project.name}: ${old?.id || 'none'} -> ${keep} (${result.cleared} old session(s) removed)`);
      }
      return { ok: true, projectId: id, session: created.session, previous: old?.id || null, removed: result.cleared };
    },

    /**
     * Save one role's model for one project.
     *
     * The project file is the source of truth. For the Architect the chat is moved
     * at once; for a worker only a run that is waiting in a backoff is woken. A
     * live worker keeps the model it started on and the next delegation reads the
     * new file.
     */
    setProjectRole: async (projectId, body, actor = null) => {
      requireReady();
      const project = projects.find(projectId);
      if (!project) throw fail(404, 'project not found');
      const role = String(body?.role || '');
      if (!ROLES.includes(role)) throw fail(400, `unknown role: ${role || '(none)'}`);
      const ref = String(body?.ref || '').trim();
      if (!ref || !ref.includes('/')) throw fail(400, 'a model reference is required');
      const variant = String(body?.variant || '').trim();

      const known = await projectsWithSessions().catch(() => []);
      const chat = (known.find((p) => p.id === projectId)?.sessions || [])
        .filter((s) => !s.internal)
        .sort((a, b) => (b.updated || 0) - (a.updated || 0))[0];
      // Write the whole effective set, not just the edited role: a project that is
      // being changed now owns all of its roles. The config stays the template for
      // the next project.
      const roles = effectiveRoles(getConfig() || {}, project.directory, {
        architect: chat?.model ? { ref: chat.model, variant: chat.variant } : null,
      });
      roles[role] = { ref, variant };
      writeProjectRoles(project.directory, roles);

      // The same loop-mark hygiene a global role change had: the mark is about a
      // different run, and choosing this model is not evidence against it.
      try {
        const cleared = modelCache?.clearLoopIssues?.(ref) || 0;
        if (cleared) {
          notify?.({ kind: 'model', type: 'issues', ref });
          app.info(`model loops cleared for ${role}: ${ref} (${cleared} mark(s); the project's model changed)`);
        }
      } catch (err) {
        app.warn(`could not clear the loop marks on ${ref}: ${err.message}`);
      }

      if (role === 'architect' && chat?.id) {
        try {
          const sendVariant = await levelForSend(ref, variant, {
            config: getConfig(),
            cache: modelCache,
            log: (line) => app.info(line),
          });
          await engine.switchModel(chat.id, sendVariant ? { ref, variant: sendVariant } : ref);
        } catch (err) {
          app.warn(`role ${role} saved for ${project.name}, but the chat did not switch: ${err.message}`);
        }
      }
      // A wait in either the Architect's report loop or a worker's backoff is
      // waiting on a clock that no longer matters; only this project is woken.
      try {
        await runs?.wakeRole?.(role, { ref, variant }, project.directory);
      } catch (err) {
        app.warn(`could not wake ${role} in ${project.name}: ${err.message}`);
      }

      notify?.({ kind: 'roles', projectId, roles, by: actor?.name || null, byId: actor?.id || null });
      return { ok: true, roles };
    },

    /** Switch the model and/or thinking effort used by an existing session. */
    switchModel: async (sessionId, body) => {
      requireReady();
      const model = body?.model;
      const ref = typeof model === 'string' ? model : String(model?.ref || '');
      if (!ref || !ref.includes('/')) {
        throw fail(400, 'a model reference is required');
      }
      const variant = typeof model === 'object' ? String(model?.variant || '') : '';
      const sendVariant = await levelForSend(ref, variant, {
        config: getConfig(),
        cache: modelCache,
        log: (line) => app.info(line),
      });
      await engine.switchModel(sessionId, sendVariant ? { ref, variant: sendVariant } : ref);
      const session = await engine.getSession(sessionId).catch(() => null);
      if (session?.directory) {
        try {
          const roles = effectiveRoles(getConfig() || {}, session.directory, {
            architect: { ref: session.model || ref, variant: session.variant },
          });
          roles.architect = { ref, variant };
          writeProjectRoles(session.directory, roles);
          notify?.({ kind: 'roles', projectId: null, directory: session.directory, roles });
        } catch (err) {
          app.warn(`could not record the Architect model for ${session.directory}: ${err.message}`);
        }
      }
      return { ok: true };
    },

    messages: async (sessionId, { cursor = '' } = {}) => {
      requireReady();
      // Older pages come from the engine's opaque cursor. The newest page is still
      // the one that decides Remove Exchange; an older page has no "last" message.
      let page;
      if (typeof engine.getMessagesPage === 'function') {
        page = await engine.getMessagesPage(sessionId, {
          limit: MESSAGE_PAGE_SIZE,
          ...(cursor ? { cursor } : {}),
        });
      } else {
        const all = await engine.getMessages(sessionId);
        page = { messages: Array.isArray(all) ? all.slice(-MESSAGE_PAGE_SIZE) : [], cursor: null };
      }
      const full = Array.isArray(page.messages) ? page.messages : [];
      // Compute the delete boundary from the full normalized page, then send only
      // the fields the browser reads. `raw.content` is the same content already in
      // `parts`, and was most of the multi-megabyte transcript download.
      const messages = trimMessagesForBrowser(full);
      if (cursor) {
        return {
          messages,
          cursor: page.cursor || null,
          remove: { available: false, reason: 'older page' },
        };
      }
      const remove = lastExchange(full);
      return {
        messages,
        cursor: page.cursor || null,
        remove: remove.ok
          ? { available: true, count: remove.count, notes: remove.notes, messageID: remove.messageID }
          : { available: false, reason: remove.reason },
      };
    },

    /**
     * Remove the operator's last exchange from the chat.
     *
     * The engine's revert is a suffix boundary, not a message delete. Staging the
     * last operator prompt and committing it therefore removes that prompt and
     * everything the engine wrote after it — the one deletion the UI offers. The
     * stage is asked not to restore files: this is a conversation edit, and the
     * project's work stays exactly where it is.
     */
    removeLastExchange: async (sessionId) => {
      requireReady();
      const session = await engine.getSession(sessionId);
      if (!session?.single) {
        throw fail(409, 'Removing the last exchange is available in Single mode only.');
      }
      if (session.raw?.revert) {
        throw fail(409, 'A removal is already staged for this chat.');
      }
      const active = await engine.listActiveSessions();
      if (active.includes(sessionId)) {
        throw fail(409, 'The chat is still working. Stop it before removing the exchange.');
      }
      const [forms, permissions, inbox] = await Promise.all([
        engine.listForms(sessionId),
        engine.listSessionPermissions(sessionId),
        engine.listInbox(sessionId),
      ]);
      if (forms.length) throw fail(409, 'The chat is waiting on a question. Answer it first.');
      if (permissions.length) throw fail(409, 'The chat is waiting on a permission. Answer it first.');
      if (inbox.length) throw fail(409, 'The chat has a message queued. Wait for it to be read first.');

      const messages = await engine.getMessages(sessionId);
      const found = lastExchange(messages);
      if (!found.ok) throw fail(409, found.reason);
      // A timer set by the exchange being removed must go with it: otherwise the
      // operator deletes the turn that asked to be woken and the wake arrives into
      // the chat anyway, with no card left to cancel (30 Nov).
      const at = messages.findIndex((m) => m?.id === found.messageID);
      const removedCalls = new Set(
        messages
          .slice(at < 0 ? messages.length : at)
          .flatMap((m) => (Array.isArray(m?.parts) ? m.parts : []))
          .filter((p) => p?.type === 'tool' && p?.id)
          .map((p) => String(p.id)),
      );

      // Engine file snapshots are off, so staging records only the message
      // boundary and does not walk the workspace. A 6 GB project — mostly
      // ignored art and scratch — no longer blocks removing a chat exchange.
      try {
        await engine.stageRevert(sessionId, found.messageID);
        await engine.commitRevert(sessionId);
      } catch (err) {
        // A staged boundary without a commit would leave the session in a half
        // state. Clear it, but keep the original failure as the answer.
        try { await engine.clearRevert(sessionId); } catch { /* the session may be gone */ }
        throw err;
      }
      const dropped = listTimers().timers.filter(
        (t) => String(t.sessionId || '') === String(sessionId) && removedCalls.has(String(t.callId || '')),
      );
      for (const timer of dropped) {
        dropTimer(sessionId);
        app.info(`timer in ${sessionId} dropped: the exchange that set it was removed`);
      }
      app.info(`removed the last exchange ${sessionId} (${found.count} message(s))`);
      return { ok: true, messageID: found.messageID, removed: found.count };
    },

    /**
     * The open session's project plan, read straight from `.project\plan.json`
     * in its directory. The file is the source of truth — there is no store to
     * keep in sync, and a plan written by hand reads the same as one the
     * Architect wrote.
     */
    plan: async (sessionId) => {
      let directory = null;
      try {
        const session = await engine.getSession(sessionId);
        directory = session?.directory || null;
      } catch { /* session gone; report no plan rather than an error */ }
      const state = directory ? readPlan(directory) : readPlan('');
      // The pane polls this, so the logger is told once per distinct problem
      // rather than once per poll (see logPlanState).
      logPlanState(state, app);
      // Each step's lifetime comes from the project's run log and follows the
      // node's identity (goal + id + title), not a round or a session. A role's
      // total and the "handed back" review mark have their own scopes: the role
      // total is the whole project, the review mark belongs to this session and
      // round. `calls` is the bridge the page uses while a just-finished run is
      // still waiting for its result to be appended.
      const records = directory ? readRuns(directory) : [];
      const { spent, reported, calls } = directory
        ? runLedger(records, sessionId, state.plan)
        : { spent: {}, reported: [], calls: [] };
      return {
        ...state,
        used: usedRoles(directory, sessionId),
        spent,
        reported,
        calls,
        roleTotals: roleTotals(records),
      };
    },

    sendMessage: async (sessionId, body, actor = null, { remote = false } = {}) => {
      requireReady();
      const text = String(body?.text ?? '').trim();
      // An attachment on its own is a message: "look at this" with the file in
      // hand is a request, and refusing it because there was no sentence would be
      // the harness being pedantic about the shape of a sentence.
      const attachments = normalizeAttachments(body?.files);
      if (!text && !attachments.length) {
        throw fail(400, 'message text is required');
      }
      // A message sent while the harness is compacting this chat waits for the
      // compaction to finish. The engine's compaction is a turn of its own, so a
      // prompt sent into it joins the summary instead of starting the next turn —
      // and the wait is the one the compaction was moved here to save: it now
      // happens while the operator was reading, not after they pressed Send.
      await idleCompactor.settled(sessionId);
      // One project, one conversation. The rule is the same for both views — a
      // second prompt into a working project would interleave with a plan that is
      // already in flight, whoever sends it. Cards and Stop stay open.
      const busy = await busyFor(sessionId);
      if (busy.busy) throw refuseBusy(busy);
      if (actor?.name) {
        drivers.set(sessionId, { name: actor.name, id: actor.id || null, at: Date.now() });
        if (busy.directory) drivers.set(normDir(busy.directory), { name: actor.name, id: actor.id || null, at: Date.now() });
      }
      // The mode is a choice about *this message*. It is applied here, once, so a
      // toggle clicked ten times and then sent applies exactly one — and the mode
      // the engine enforces is always the one this turn was briefed with.
      const asked = body?.mode === 'single' ? 'single' : body?.mode === 'multi' ? 'multi' : null;
      let directory = '';
      let single = false;
      let sessionModel = '';
      let sessionVariant = '';
      try {
        const session = await engine.getSession(sessionId);
        directory = session?.directory || '';
        // Log lines from here on are filtered by session id as well as by folder.
        if (directory) addSession(sessionId, directory);
        // The records as the Architect's turn starts: whatever the last turn (or the
        // operator, editing a file by hand) left. Commit-if-dirty, so a turn that
        // changes nothing costs nothing. The project's own repository is never touched.
        if (directory) {
          try {
            await ensureVcs(directory, { log: app });
            await commitVcs(directory, commitLabel({ event: 'architect turn' }), { log: app });
          } catch (err) {
            app.warn(`could not commit the records before a turn: ${err.message}`);
          }
        }
        sessionModel = String(session?.model || '');
        sessionVariant = String(session?.variant || '') === 'default' ? '' : String(session?.variant || '');
        const applied = session?.single === true ? 'single' : 'multi';
        single = asked ? asked === 'single' : applied === 'single';
        if (asked && asked !== applied) {
          // The mode rule is added to the policy, never instead of it. This used to
          // send the mode rule alone, and the engine then had no ask rule for any
          // tool: switching a chat to Single quietly turned the whole policy off,
          // and a write outside the project stopped raising a card (found by the
          // smoke test, 7 Nov). Session creation and the boot pass already compose
          // it this way; keep the three identical.
          await engine.updateSessionPermissions(sessionId, [
            ...rulesFor(),
            ...(single ? SINGLE_RULES : []),
            ...chatSkillRules(getConfig(), single),
          ]);
          app.info(`mode ${applied} -> ${asked} for ${sessionId} (applied at send)`);
          notify?.({ kind: 'sessions', type: EV.mode, sessionId, mode: asked });
        }
        // A send into a finished plan starts a new round. Close it before the
        // brief, so the brief's QC allowance is this round's — and so the finished
        // plan keeps its row times until this moment. Closing at the end of the
        // plan (in the wake) hid them: the marker is the ledger's boundary, and a
        // just-closed plan's own results sit before it ("not run", 28 Oct).
        if (directory) {
          try {
            if (runs?.closeRound?.(directory)) app.info(`round closed: ${directory} - caps reset`);
          } catch (err) {
            app.warn(`could not close the round: ${err.message}`);
          }
        }
        // Keep Building is the project's one answer to "may this chat carry on by
        // itself", and it is the mode applied to *this* message that decides
        // whether it applies at all: a Single send never continues by itself.
        await brief(sessionId, directory, 'architect', single ? false : session?.auto === true, { single, remote });
      } catch (err) {
        app.warn(`brief skipped for ${sessionId}: ${err.message}`);
      }
      // The operator's own words, written down before any model can restate them.
      // A Multi message is the project's request; a Single one is a side ask, so it
      // is logged as a chat and never becomes the head's Request. Both are in the
      // same file, so nothing the operator said is lost when a conversation ends.
      if (directory) {
        const body = text || `(attached ${attachments.length} file(s))`;
        const written = single ? appendChat(directory, body) : appendProjectRequest(directory, body);
        if (written && written.ok === false) app.warn(`could not write to the project document: ${written.error}`);
      }
      // Speaking is the answer to "what now" after a stop: whatever they stopped
      // may run again from here, and a stop still watching the project must not
      // interrupt the turn they just started.
      if (directory) {
        stopper.clear(directory);
        runs?.resume?.(directory);
      }
      // Every attachment is written into the project before the message goes: the
      // inline copy is what the model reads now, and this copy is what survives a
      // compact, a replaced conversation, or a later agent told to open it. Not a
      // temp file: it lives under the project and is deleted with the project.
      let saved = [];
      if (directory && attachments.length) {
        try {
          saved = saveAttachments(directory, attachments);
          for (const file of saved) {
            const written = appendEntry(
              directory,
              'attachment',
              `Saved ${file.path} (${file.mime}, ${file.bytes} bytes).`,
            );
            if (written && written.ok === false) {
              app.warn(`could not record the saved attachment: ${written.error}`);
            }
          }
        } catch (err) {
          app.warn(`could not save the attachments: ${err.message}`);
        }
      }
      // A new message is a new intent, so the question-loop history starts over.
      // Without this, asking the same question again on purpose — which the
      // operator does all the time in a test chat — was read as a model looping:
      // the second ask was answered with the *old* answer and the third stopped
      // the run (Test project, 3 Nov: "Single color" came back Red for a turn that
      // had asked for Yellow as the recommended option).
      questionHistory.delete(sessionId);
      // The operator speaking is a fresh intent, so the count of silent stops this chat
      // has been rescued from starts over: the rescue is about a chain of turns that
      // went quiet, not about the chat's whole life.
      silentTurns.reset(sessionId);
      // The project's role file is the first source for the Architect, then the
      // session (a project written before this file existed), then the config
      // template. An external edit of roles.json is honoured on the next message:
      // the session is moved to it before the prompt, so the file really is the
      // project's answer.
      const projectArchitect = roleModel(readProjectRoles(directory), 'architect');
      let architectRef = sessionModel;
      if (projectArchitect?.ref) {
        // Only a level the model actually has: Glia no longer rewrites the words it is given.
        const variant = await levelForSend(projectArchitect.ref, projectArchitect.variant, { config: getConfig(), cache: modelCache, log: (line) => app.info(line) });
        architectRef = projectArchitect.ref;
        if (projectArchitect.ref !== sessionModel || variant !== sessionVariant) {
          try {
            await engine.switchModel(
              sessionId,
              variant ? { ref: projectArchitect.ref, variant } : projectArchitect.ref,
            );
            app.info(`model set for ${sessionId}: ${projectArchitect.ref}${variant ? ` (${variant})` : ''}`);
          } catch (err) {
            architectRef = sessionModel || '';
            app.warn(`could not set the project's Architect model for ${sessionId}: ${err.message}`);
          }
        }
      } else if (!architectRef) {
        const configured = getConfig()?.roles?.architect || {};
        const ref = String(configured.ref || '');
        if (ref) {
          try {
            const variant = await levelForSend(ref, configured.variant, { config: getConfig(), cache: modelCache, log: (line) => app.info(line) });
            await engine.switchModel(sessionId, variant ? { ref, variant } : ref);
            architectRef = ref;
            app.info(`model set for ${sessionId}: ${ref}${variant ? ` (${variant})` : ''}`);
          } catch (err) {
            // A switch that fails must not swallow the message: the prompt below is the
            // operator's actual request, and it will report the model it could not use.
            app.warn(`could not set the Architect's model for ${sessionId}: ${err.message}`);
          }
        }
      }
      // The operator's words are the message. A stop before this one is just a cut:
      // no note explains it, the same way a dropped connection is not explained. If
      // they want the work resumed or changed, they say so here.
      // The guard watches this turn only: a chat carries every earlier turn, and the
      // first poll used to nudge a fresh turn for the previous one's last twelve calls.
      // A local model server takes one turn at a time. The operator's message is not
      // parked invisibly: if another project has the server, this chat gets a waiting
      // post (drawn from `GET /api/pending`) and the message starts when the turn holding
      // it ends. The post survives switching projects and a reload because the queue is
      // the server's (20 Nov, their ask).
      const architectServer = localServer(getConfig() || {}, architectRef);
      if (architectServer && localLease) {
        if (localLease.waiting(sessionId)) {
          throw fail(409, 'this chat already has a message waiting for the local server.');
        }
        const underway = `${path.basename(String(directory || ''))} - Architect`;
        const owner = localLease.holderOf(architectServer.key);
        const parkQueued = () => {
          const holder = `${path.basename(String(directory || ''))} - your message`;
          // On disk before this request returns: a restart must not erase a message the
          // operator has been told is queued, and the next boot sends it (21 Nov).
          // acquire() immediately takes this turn's machine-wide resource place too.
          putQueued({
            sessionId,
            dir: directory,
            text,
            files: attachments,
            // The saved copy is what lets a queued text attachment preview while
            // its inline bytes stay out of every /api/pending poll.
            ...(saved.length === attachments.length && saved.length
              ? { preview: saved.map((f) => ({ name: f.name, path: f.path, mime: f.mime })) }
              : {}),
            ref: architectRef,
            label: holder,
            at: Date.now(),
          });
          localLease
            .acquire({
              serverKey: architectServer.key,
              label: architectServer.label,
              sessionId,
              holder,
              dir: directory,
              kind: 'send',
            })
            .then((lease) => {
              if (!lease) {
                dropQueued(sessionId);
                return;
              }
              const at = Date.now();
              engine
                .prompt(sessionId, text, { files: attachments })
                .then(() => {
                  dropQueued(sessionId);
                  watchTurn(sessionId, String(directory || ''), at, {
                    local: Boolean(architectServer),
                    modelName: modelDisplayName(getConfig(), architectRef),
                  });
                })
                .catch((err) => {
                  dropQueued(sessionId);
                  localLease.releaseProject?.({ sessionId, dir: directory }, 'the queued message could not start') || localLease.releaseSession(sessionId);
                  app.warn(`a queued message in ${directory} could not start: ${err.message}`);
                });
            });
          app.info(`message queued in ${directory}: ${architectServer.label} is waiting for its resources`);
          return { ok: true, saved, queued: true };
        };
        if (owner) {
          app.info(`message queued in ${directory}: ${architectServer.label} is busy with ${owner.holder || 'another turn'}`);
          return parkQueued();
        }
        const lease = await localLease.acquire({
          serverKey: architectServer.key,
          label: architectServer.label,
          sessionId,
          holder: underway,
          dir: directory,
          waitMs: 1, // free now or not at all: the queued path above handles busy
          quiet: true,
        });
        if (!lease) {
          const raced = localLease.holderOf(architectServer.key);
          if (!raced) return parkQueued();
          const err = fail(
            409,
            `${architectServer.label} is a local server and takes one turn at a time.` +
              (raced?.holder ? ` It is busy with ${raced.holder}.` : '') +
              ` Send again in a moment.`,
          );
          throw err;
        }
      }
      const turnStartedAt = Date.now();
      try {
        await engine.prompt(sessionId, text, { files: attachments });
      } catch (err) {
        // The prompt never started: the lease must not sit on a turn nobody has.
        localLease?.releaseProject?.({ sessionId, dir: directory }, 'the prompt could not start') || localLease?.releaseSession(sessionId);
        throw err;
      }
      // From here the turn is the engine's: the runner is not waiting on it, so the loop
      // guard has to be a watcher of its own (13 Nov).
      watchTurn(sessionId, String(directory || ''), turnStartedAt, {
        local: Boolean(architectServer),
        modelName: modelDisplayName(getConfig(), architectRef),
      });
      return { ok: true, saved };
    },

    /**
     * Send guidance into work that is already happening.
     *
     * The engine's prompt is an inbox entry: with `delivery: "steer"` it joins
     * the running turn and is read at its next step boundary. It cannot preempt
     * a tool call in flight or a token being generated; Stop is the hard
     * interrupt.
     *
     * Only the view that started the work may steer — "whoever started work (that
     * PC)" — because a second voice changing the task under the first is the
     * accident the busy rule existed to prevent. The driver is the computer name
     * recorded when the operator last sent into this project, so a reload on the
     * same PC still counts.
     */
    steer: async (sessionId, body, actor = null) => {
      requireReady();
      const text = String(body?.text ?? '').trim();
      const attachments = normalizeAttachments(body?.files);
      if (!text && !attachments.length) {
        throw fail(400, 'a steer needs at least a sentence');
      }
      if (text.length > STEER_MAX_CHARS) {
        const err = new Error(
          `a steer is one instruction (${STEER_MAX_CHARS} characters at most) — split it, or stop the run and send a message`,
        );
        err.status = 400;
        throw err;
      }
      const busy = await busyFor(sessionId);
      if (!busy.busy) {
        const err = new Error('Nothing is running now — send it as a message.');
        err.status = 409;
        err.body = { notBusy: true };
        throw err;
      }
      if (busy.state === 'waiting') {
        const err = new Error(`${busy.project || 'This project'} is waiting for an answer. Answer the card first.`);
        err.status = 409;
        err.busy = busy;
        throw err;
      }
      const directory = busy.directory;
      if (!directory) {
        throw fail(409, 'could not find the project for this session');
      }
      // A delegated worker is the thing working; the Architect is idle and would
      // only start a competing turn. `runs.steer` is the one place that knows the
      // live worker session.
      //
      // The operator speaking ends any stop in force, whichever way their words
      // travel. Measured 6 Nov: Stop, then a message sent a second later, and the
      // message became a steer to the very worker the stop was about to cut — the
      // stop went ahead and the words were never read.
      stopper.clear(directory);
      runs?.resume?.(directory);
      if (busy.kind === 'run') {
        // The worker's session is not the chat, so the run card is the only place
        // the operator's picture can be seen after they send it. The bytes go into
        // the project — the attachments folder — and the card reads them
        // from there; the engine gets the bytes on the prompt as before.
        const saved = attachments.length
          ? saveAttachments(directory, attachments)
          : [];
        const result = await runs?.steer?.(directory, { text, files: attachments, saved, actor });
        if (!result?.ok) {
          const err = new Error(result?.reason || 'the worker could not be reached');
          err.status = 409;
          err.busy = busy;
          throw err;
        }
        app.info(`steer: ${actor?.name || 'operator'} -> ${result.task || 'worker'} (${result.role || '?'})`);
        return { ok: true, ...result };
      }
      // The open session's own turn (usually the Architect planning), or a
      // worker whose run record is gone. The engine's active list is the truth.
      const targetId = busy.sessionId || sessionId;
      const active = await engine.listActiveSessions().catch(() => []);
      if (!active.includes(targetId)) {
        const err = new Error('The turn just ended — send it as a message.');
        err.status = 409;
        err.body = { notBusy: true };
        throw err;
      }
      // The clock is in the marker, not decoration: a steer can sit in the engine's queue
      // for a while, and a model reading "13:02:11" knows how old the instruction is
      // without guessing (12 Dec). The page matches the echo by the sentence, ignoring the
      // stamp, so the two sides can compute it independently.
      const sentAt = new Date().toTimeString().slice(0, 8);
      const marked = text ? `[steer ${sentAt}] ${text}` : `[steer ${sentAt}]`;
      // The prompt answers with the inbox entry it queued (`data.id`): that id is the
      // handle for withdrawing it, and the page needs it the moment the line is painted.
      let inboxID = '';
      try {
        const admitted = await engine.prompt(targetId, marked, { files: attachments, delivery: 'steer' });
        inboxID = String(admitted?.data?.id || admitted?.id || '');
      } catch (err) {
        const wrapped = new Error(`could not reach the session: ${err.message}`);
        wrapped.status = 502;
        throw wrapped;
      }
      const at = Date.now();
      appendRun(directory, {
        kind: 'steer',
        scope: 'session',
        session: targetId,
        at,
        by: actor?.name || null,
        text: text.slice(0, 1200),
      });
      app.info(`steer: ${actor?.name || 'operator'} -> ${targetId} (mid-turn)`);
      return { ok: true, target: targetId === sessionId ? 'architect' : 'session', at, sentAt, marked, inboxID };
    },
    /**
     * Withdraw a steer the model has not read yet.
     *
     * The engine's inbox delete is a no-op once the item has been delivered, and it does
     * not say which happened — so this reports what it asked for, and the page keeps the
     * line if the echo arrives anyway. Claiming a cancellation that did not happen would
     * be worse than the steer being read (12 Dec).
     */
    cancelSteer: async (sessionId, inboxID) => {
      requireReady();
      const id = String(inboxID || '').trim();
      // An id from the page is a value in a URL: shape it, do not trust it.
      if (!/^[A-Za-z0-9_-]{4,80}$/.test(id)) throw fail(400, 'that is not an inbox id');
      await engine.cancelInbox(sessionId, id);
      app.info(`steer withdrawn: ${id}`);
      return { ok: true, inboxID: id };
    },

    /**
     * Compact in place, from the operator's own click. The work is `compactInPlace`
     * above, which the idle compactor calls too; the difference is only `quiet`.
     */
    compactSession: (sessionId, options = {}) => compactInPlace(sessionId, options),

    /** Is the harness compacting this chat in the background? (src/idle-compact.js) */
    quietlyCompacting: (sessionId) => quietlyCompacting(sessionId),

    /**
     * The four automation switches, per project. The body carries a `patch`, so the
     * page sends only what moved and the answer is always the whole set.
     */
    setAutomation: async (sessionId, body, options = {}) =>
      applyAutomation(sessionId, body?.patch, { allowAutoShutdown: options.ui === true }),

    /** The old two switches, still callable: each maps onto the one it became. */
    setAuto: async (sessionId, body) => applyAutomation(sessionId, { keepBuilding: body?.auto === true }),

    setFullAuto: async (sessionId, body) =>
      applyAutomation(sessionId, {
        autoPermissions: body?.enabled === true,
        autoAnswer: body?.enabled === true,
      }),

    /**
     * Hold the timers that act on the operator's behalf — Auto-Answer, an unanswered
     * permission card — while the page is paused. `ms` is a deadline the page renews, so a
     * closed page cannot leave the automation stuck off (src/hold.js).
     */
    setHold: async (body) => (body?.on === false ? releaseTimers() : holdTimers(body?.ms)),

    setPower: async (body) => {
      const awake = body?.awake === true;
      const current = getConfig() || {};
      const saved = applyConfig({
        ...current,
        automation: { ...(current.automation || {}), keepAwake: awake },
      });
      const state = power?.apply?.(saved.automation) || { awake: false, display: false, error: null };
      if (awake && state.error) {
        throw fail(500, `the wake lock could not be held: ${state.error}`);
      }
      notify?.({
        kind: 'config',
        type: 'config.saved',
        config: toClientConfig(saved),
        by: null,
        byId: null,
      });
      return { ok: true, automation: saved.automation, power: state };
    },

    /** One form sweep, called on a timer by the server. Exposed for tests. */
    autoAnswerTick: async () => formAuto.tick(),

    /** Stop now. One owner: src/stop.js decides, watches and reports. */
    interrupt: async (sessionId) => {
      requireReady();
      // A compact is a request plus a wait; Stop must end that wait, or the page
      // sits on "Compacting…" until the three-minute timeout.
      if (cancelCompact(sessionId)) app.info(`compact cancelled for ${sessionId}`);
      // A stop is the operator ending the turn on purpose, so the turn is not silent —
      // it was answered, by them. The watcher is dropped before it can read the tail
      // and ask the model to carry on into work the operator just cut.
      forgetTurn(sessionId);
      const cutDeskWaits = permissionGate?.cancelDesk?.(sessionId, 'the turn was stopped') || 0;
      if (cutDeskWaits) app.info(`cancelled ${cutDeskWaits} screen permission wait(s) for ${sessionId}`);
      // A message waiting for the local server is not a turn, so there is nothing to
      // interrupt — but Stop is the one way out of the queue, and it must take it.
      if (localLease?.waiting(sessionId)) {
        await finishProject(sessionId, 'the operator stopped before the turn');
        dropQueued(sessionId);
        app.info(`cancelled the message waiting for the local server in ${sessionId}`);
        return { ok: true, cancelledQueued: true, stopping: null, phase: null };
      }
      await finishProject(sessionId, 'the operator stopped the project');
      const out = await stopper.stop({ sessionId, hard: true });
      return { ok: true, stoppedRun: false, stopped: [sessionId], stopping: out.stopping, phase: out.phase };
    },

    /**
     * The first Stop: finish the step in flight, then end the turn.
     *
     * The second press cuts now. Both go through `stopper`, which keeps
     * interrupting while the engine's own retry loop is still alive — an interrupt
     * during its thirty-second backoff is a no-op, which is how five Stops in a
     * row each said "interrupted" and changed nothing (6 Nov).
     */
    stop: async (sessionId) => {
      requireReady();
      // A compact is a request plus a wait, not a step: there is nothing to finish
      // and its own timeout is three minutes. The immediate press always cancelled
      // it; the gentle one did not, so Stop during a compact sat behind the grace
      // while the page said "Compacting…".
      if (cancelCompact(sessionId)) app.info(`compact cancelled for ${sessionId}`);
      // The gentle Stop is the operator's decision too: drop the watcher so the turn it
      // is cutting is not read as a silent stop and rescued back to life.
      forgetTurn(sessionId);
      const cutDeskWaits = permissionGate?.cancelDesk?.(sessionId, 'the turn was stopped') || 0;
      if (cutDeskWaits) app.info(`cancelled ${cutDeskWaits} screen permission wait(s) for ${sessionId}`);
      // The queue is not a turn: the gentle Stop still means "do not send it".
      if (localLease?.waiting(sessionId)) {
        await finishProject(sessionId, 'the operator stopped before the turn');
        dropQueued(sessionId);
        app.info(`cancelled the message waiting for the local server in ${sessionId}`);
        return { ok: true, cancelledQueued: true, stopping: null };
      }
      const busy = await busyFor(sessionId);
      if (busy.engineDown) throw fail(503, 'The engine is not answering, so there is nothing to stop.');
      if (!busy.busy) {
        throw fail(409, 'Nothing is running now.');
      }
      if (busy.state === 'waiting') {
        const err = new Error('A question or permission card is waiting; stopping now is immediate.');
        err.status = 409;
        err.body = { waiting: true };
        throw err;
      }
      await finishProject(sessionId, 'the operator stopped the project');
      const out = await stopper.stop({ sessionId: busy.sessionId || sessionId, hard: false });
      return { ...out, task: out.target === 'worker' ? busy.task : undefined };
    },

    /** The stop state for a page that reloaded mid-stop, and the boundary feed. */
    stopState: (directory) => stopper.state(directory),
    onEngineEvent: (ev) => {
      // The turn guard reads this: a retry the engine scheduled, or a step it
      // started, is work even when the transcript has not changed yet.
      if (ev?.sessionId && ACTIVITY_EVENTS.has(ev.type)) lastEventAt.set(ev.sessionId, Date.now());
      // A reasoning loop is only visible while it streams (10 Dec): the step that repeats
      // one sentence for two minutes has no tool call, and its message is not in the
      // transcript until it ends — which is the thing that was not happening.
      if (ev?.sessionId) turnGuards.get(ev.sessionId)?.observe?.(ev);
      // A turn ended: the image tool's permission was for that turn only, so the next
      // render asks again (8 Dec — a batch of three, one card). A session nobody has
      // told us the directory of clears every grant, which is the safe direction.
      if (ev?.type && turnOver(ev.type)) imageAsks.clearTurn(sessionDirs.get(ev.sessionId) || '');
      stopper.handleEvent(ev);
    },
    // A turn the harness starts itself — a timer's wake — needs the same watcher a
    // send gets. The timer calls this after the wake lands (src/timers.js).
    watchTurn: (sessionId, dir, since, opts) => watchTurn(sessionId, dir, since, opts),

    // ── the screen ──────────────────────────────────────────
    /** Who has the operator's screen, if anyone. Read by the page on load and
     *  after every reconnect: a lease is not something the stream can lose. */
    deskState: async () => ({ ...(desk?.state?.() || { desk: null }), now: Date.now() }),

    /**
     * A tool asks the operator for the screen, for a few seconds (7 Dec).
     *
     * The ask is drawn as the same permission card a screen-taking command raises, so
     * there is one question, one answer and one lease — and the model's tool call waits
     * for it rather than guessing.
     */
    screenAsk: async (body = {}, { signal = null } = {}) => {
      if (!desk) return { ok: false, reason: 'this build has no screen lease' };
      const autoWait = await permissionGate?.autoTermsForDirectory?.(body?.dir) ?? null;
      return desk.ask({
        seconds: body?.seconds,
        reason: body?.reason,
        window: body?.window,
        app: body?.app,
        dir: body?.dir,
        signal,
        autoWait,
      });
    },

    /** What the tools check before every input: is the screen still ours, and until when. */
    screenLease: async () => (desk?.lease?.() || { held: false, until: 0, window: '', reason: '', remaining: 0, asked: null }),

    /**
     * The machine-wide resources. The server owns this ledger; callers only read a
     * snapshot or present an opaque grant token when releasing their own claim.
     */
    resourcesState: async () => {
      const snapshot = resourceArbiter?.snapshot?.() || {
        at: Date.now(), catalog: [], resources: [], leases: [], queue: [], queueLimit: 0,
      };
      // A local-model turn first waits for its model server; only when that slot is
      // reached does it enter the memory queue. Show both stages so a busy local
      // server never looks like an empty machine-wide queue.
      const local = localLease?.state?.() || { held: [], queue: [] };
      return {
        ...snapshot,
        localQueue: (local.queue || []).map((row) => ({
          waiter: row.waiter || row.dir || 'a message',
          dir: row.dir || null,
          server: row.server || '',
          since: row.since || null,
        })),
      };
    },
    resourcesRequest: async (body = {}, { signal = null } = {}) => {
      if (!resourceArbiter) return { ok: false, code: 'unavailable', reason: 'this build has no resource arbiter' };
      const resources = Array.isArray(body?.resources) ? body.resources : [];
      const holdMs = Number(body?.holdMs);
      const waitMs = Number(body?.waitMs);
      return resourceArbiter.request({
        resources,
        owner: body?.owner && typeof body.owner === 'object' ? body.owner : {},
        holdMs: Number.isFinite(holdMs) && holdMs > 0 ? Math.min(24 * 60 * 60 * 1000, Math.max(1000, holdMs)) : 6 * 60 * 60 * 1000,
        waitMs: Number.isFinite(waitMs) && waitMs > 0 ? Math.min(12 * 60 * 60 * 1000, Math.max(1, waitMs)) : 30 * 60 * 1000,
        signal,
      });
    },
    resourcesRelease: async (body = {}) => {
      if (!resourceArbiter) return { ok: false, released: false };
      return resourceArbiter.release(String(body?.token || ''), String(body?.why || 'caller released').slice(0, 160));
    },
    resourcesRenew: async (body = {}) => {
      if (!resourceArbiter) return { ok: false, renewed: false, reason: 'this build has no resource arbiter' };
      const holdMs = Number(body?.holdMs);
      return resourceArbiter.renew(String(body?.token || ''), {
        holdMs: Number.isFinite(holdMs) && holdMs > 0 ? holdMs : null,
      });
    },

    /** Take the screen back. The work that asked keeps running — it just cannot
     *  take the screen again until the operator allows it once more. */
    releaseDesk: async (body = {}) => {
      const why = String(body?.why || '').trim() || 'the operator took it back';
      const out = desk?.release?.(why) || { ok: false, released: false };
      if (out.released) app.info(`the screen was taken back by the operator (${out.held?.dir || 'unknown'})`);
      return out;
    },
    // Using the image tool is the standard permission card: Allow once, Always Allow saved
    // in the project, or a refusal. Once the project holds the grant, the ask answers
    // itself with no card. The renderer is started only when it is not already answering,
    // so a normal render costs one click and no window.
    imagegenUse: async (body) => {
      const box = (getConfig() || {}).imagegen || {};
      if (box.enabled !== true) {
        return { ok: false, allowed: false, reason: 'the image tool is switched off' };
      }
      const script = String(box.launch || '').trim();
      const home = String(box.home || '').trim();
      const up = await comfyUp(box.url);
      if (!up && !script && !home) {
        return {
          ok: false,
          allowed: false,
          reason:
            'ComfyUI is not running and no folder is configured for it. Set the ComfyUI folder in ' +
            'Settings → Tools, or start it yourself and call again.',
        };
      }
      // A card must never be attributed to a path that is not a project, or it is drawn in
      // no chat at all (20 Nov).
      const askedIn = String(body?.directory || '').trim();
      const underRoot = askedIn
        ? path.resolve(askedIn).toLowerCase().startsWith(`${path.resolve(PROJECTS_ROOT).toLowerCase()}${path.sep}`)
        : false;
      const count = Math.max(1, Math.floor(Number(body?.count) || 1));
      const answer = await imageAsks.ask({
        why: String(body?.why || ''),
        count,
        directory: underRoot ? askedIn : '',
        launch: up ? '' : script,
        running: up,
      });
      if (!answer.allow) {
        return {
          ok: false,
          allowed: false,
          reason: answer.message
            ? `The operator did not allow an image render: ${answer.message}`
            : 'The operator did not allow an image render.',
        };
      }
      if (up) return { ok: true, allowed: true, started: false };
      // Permission to render is not permission to open the renderer before the
      // machine's RAM/VRAM queue reaches this turn. The tool starts it through
      // /api/imagegen/start only after its resource claim is granted, and then
      // waits for ComfyUI; starting here opened a renderer while this request was
      // still waiting in the machine-wide queue.
      return { ok: true, allowed: true, started: true, deferred: true };
    },
    permission: async (sessionId, body, actor = null) => {
      // Stop Run is a stop first, then a refusal. Arm the stop intent before
      // unblocking the engine so its rejection cannot become a fresh step.
      const stopRun = body?.stopRun === true;
      let stopResult = null;
      if (stopRun && typeof stopper?.stop === 'function') {
        try {
          stopResult = await stopper.stop({ sessionId, hard: true });
        } catch (err) {
          app.warn(`Stop Run could not arm the stop for ${sessionId}: ${err.message}`);
        }
      }
      const refusal = String(body?.reason || '').trim() || (stopRun ? 'The operator stopped the run.' : '');
      // A sign-in ask is the harness's own card, not the engine's: its id is answered here,
      // and nothing is sent to the engine for it (12 Nov).
      const browserAnswer = browserAsks.answer(body?.requestId, {
        allow: ['once', 'always', 'allow'].includes(String(body?.decision || '')),
        message: refusal,
      });
      if (browserAnswer.ok) return { ok: true, browser: true };

      // The image tool's launch card is the harness's own too: the tool is holding the
      // line waiting for this answer, so it is answered here and nothing goes to the engine.
      const imageAnswer = imageAsks.answer(body?.requestId, {
        allow: ['once', 'always', 'allow'].includes(String(body?.decision || '')),
        always: String(body?.decision || '') === 'always',
        message: refusal,
      });
      if (imageAnswer.ok) return { ok: true, imagegen: true };

      // A screen ask is the harness's own card too (7 Dec): the model's tool is waiting on
      // the answer, so the id is answered here and nothing goes to the engine.
      const allowScreen = ['once', 'always', 'allow'].includes(String(body?.decision || ''));
      const screenAnswer = await desk?.answer?.(body?.requestId, allowScreen);
      if (screenAnswer?.ok) return { ok: true, screen: true, allowed: Boolean(screenAnswer.allowed) };
      // A screen request id is never an engine permission. A second view answering a
      // card that Auto-Permissions already resolved is a late answer, not a reason to
      // send the harness id to the engine (which answers 400 "Expected ... per").
      if (/^scr_/.test(String(body?.requestId || ''))) {
        return { ok: true, screen: true, already: true };
      }

      requireReady();
      const wanted = body?.decision || 'once';
      // The operator's own sentence, when a rejection carried one. Bounded and
      // flattened: it travels in a message to a model, and a 3,000-word essay
      // would become the next turn's prompt.
      const reason = String(body?.reason || '').replace(/\s+/g, ' ').trim().slice(0, 300);
      // "Always" is ours, not the engine's. The engine's `always` saves the
      // request's `save` patterns for the whole project; for an edit those are
      // `*`, so one click would let the AI edit anything, including Synapse. We
      // answer once and remember this exact action + resource for the session.
      let decision = wanted === 'always' ? 'once' : wanted;
      // Queue a screen-taking permission in the Resource Arbiter BEFORE replying to
      // the engine. The engine keeps the tool call blocked until we answer, so this
      // is the safe place to wait: a second allowed command cannot act early.
      let screenPrepared = null;
      if (permissionGate?.prepareAnswer) {
        screenPrepared = await permissionGate.prepareAnswer(body?.requestId, decision);
        if (screenPrepared?.cancelled) return { ok: true, cancelled: true };
        if (screenPrepared?.desk && decision !== 'reject' && !screenPrepared.ok) {
          decision = 'reject';
          app.info(`screen permission could not be granted: ${screenPrepared.reason || 'the resources stayed busy'}`);
        }
      }
      const entry = permissionLog?.get?.(body?.requestId);
      // Two views can see the same card. The first answer is the answer; the
      // second is not an error, it is a page that was a moment late — it still
      // needs the decision broadcast so its panel closes.
      let already = false;
      try {
        await engine.replyPermission(sessionId, body?.requestId, decision);
      } catch (err) {
        if (/not found|already|gone|404|409/i.test(String(err?.message || ''))) {
          already = true;
        } else {
          throw err;
        }
      }
      // Answered here (or by another view): a pending permission-timeout must not
      // fire on a card that is already settled.
      permissionGate?.answered?.(body?.requestId, decision);
      // The gate logs what the policy decided; the operator's own answer had no
      // line at all, so a card that left the screen had no record of who removed
      // it, from which page, or with which button. One line per decision, in the
      // same shape as the gate's (30 Oct: a card "disappeared before I could
      // answer", and the log could only say a reply had been sent).
      {
        const what = entry
          ? `${entry.action || 'tool call'} ${(entry.resources || []).join(' ')}`.replace(/\s+/g, ' ').trim().slice(0, 140)
          : `request ${body?.requestId || '?'}`;
        const who = entry?.role ? ` (${[entry.role, entry.task].filter(Boolean).join(' ')})` : '';
        const label = wanted === 'always' ? 'Always Allow' : decision === 'reject' ? 'Reject' : 'Allow Once';
        app.info(
          `permission ${decision === 'reject' ? 'refused' : 'allowed'} in the page${
            actor?.name ? ` by ${actor.name}` : ''
          }${who}: ${what} — ${label}${already ? ' (already answered elsewhere)' : ''}`,
        );
      }
      if (!already && decision === 'reject' && !stopRun) {
        // The reply's `message` is dropped on this route (measured), so the note is
        // a synthetic message: the only channel that reaches the asker. Workers get
        // it always (the role is told and carries on). The Architect gets it when
        // the operator typed a reason — that sentence is the point of "Reject With
        // Reason" (3 Nov), and without this the reason vanished for its own chat.
        // A **Single** chat gets it always (16 Nov), with or without a reason.
        // There is no worker report and no wake in Single: the model's own turn
        // is the whole job, and the engine ends that turn when a tool is
        // declined. The note says the refusal is not a stop and tells it to
        // carry on another way; a typed reason rides it back. In Multi the old
        // rule stands — the Architect is the operator's own chat, and a
        // reason-less extra turn there once ended a report empty (26 Oct).
        const askedByWorker = entry?.role && entry.role !== 'architect';
        let single = false;
        if (!askedByWorker) {
          try {
            single = (await engine.getSession(sessionId))?.single === true;
          } catch { /* the card is settled; a missing session cannot be told anything */ }
        }
        if (askedByWorker || reason || single) {
          Promise.resolve(
            engine.synthetic?.(sessionId, refusalNote({ role: entry?.role, scope: entry?.scope, reason, single }), {
              description: 'permission refused',
            }),
          ).catch((err) => app.warn(`could not explain the refusal to ${sessionId}: ${err.message}`));
        }
      }
      if (!already && wanted === 'always' && entry) {
        permissionGate?.remember?.(entry.sessionId || sessionId, entry.action, entry.resources);
      }
      // The chip on the tool call: this is the moment an ask becomes a decision,
      // and the only one the policy did not already record. The operator's reason
      // rides it, so the transcript can say what they told the role.
      const answered = permissionLog?.answer?.(
        body?.requestId,
        decision,
        actor?.name || null,
        decision === 'reject' ? reason || (stopRun ? 'Stop Run' : null) : null,
      );
      const by = actor?.name || null;
      if (answered) {
        notify?.({
          kind: 'permission',
          type: 'permission.decided',
          decision: { ...answered, by },
          requestId: body?.requestId,
          sessionId,
        });
      } else {
        notify?.({
          kind: 'permission',
          type: 'permission.decided',
          decision: { requestId: body?.requestId, sessionId, decision, effect: decision === 'reject' ? 'deny' : 'allow', by },
          requestId: body?.requestId,
          sessionId,
        });
      }
      return { ok: true, already, ...(stopRun ? { stopped: true, phase: stopResult?.phase || null } : {}) };
    },

    /** Is this session's project busy, and why — what the composer shows. */
    busy: async (sessionId) => busyFor(sessionId),

    /** Decisions recorded for a session, for the chips on a transcript that was
     *  loaded after they happened. */
    permissionDecisions: async (sessionId) => ({
      decisions: sessionId ? permissionLog?.list?.(sessionId) || [] : [],
    }),

    /**
     * Everything currently waiting on the operator. A session blocked on a
     * permission or a form makes no progress and emits nothing, so this is the
     * only way to notice it after a reload.
     */
    pending: async (focusSessionId = null, { remote = false } = {}) => {
      if (!engine.status().ready) return { permissions: [], forms: [], active: [], canStop: false, stopping: null };
      // A LAN view sees no asks from a private project (15 Nov): one session list
      // decides which of the waiting ones belong to one.
      const privateSessions = new Set();
      if (remote) {
        const known = await safe(() => engine.listSessions(), []);
        for (const s of known || []) if (isPrivateDir(s.directory)) privateSessions.add(s.id);
      }
      // A private chat is not the remote view's to look at, even by naming its session:
      // no queue line, no Stop state, no title. A queued message's holder text carries
      // the project name, so it is dropped with the rest (21 Nov, the queue's private
      // path).
      if (remote && focusSessionId && privateSessions.has(focusSessionId)) focusSessionId = null;
      const [permissions, listed] = await Promise.all([
        safe(() => engine.listPendingPermissions(), []),
        safe(() => engine.listActiveSessions(), []),
      ]);
      // The harness's own compaction is not work the operator can see, stop or wait
      // on: it is the chat being tidied while they read. Everything below — the
      // rail's working mark, Stop, the composer's lock — reads this list, so it is
      // filtered once, here (src/idle-compact.js).
      const active = (listed || []).filter(
        (id) => !quietlyCompacting(typeof id === 'string' ? id : id?.id),
      );
      // Locally accepted turns count from their resource grant, including the
      // seconds spent freeing ComfyUI / loading the model before the engine says
      // execution.started. The rail and role card must already show them working.
      const localOwned = localLease?.owned?.() || [];
      const starting = [...new Set(localOwned
        .filter((own) => own.sessionId && !active.includes(own.sessionId) && (!remote || !isPrivateDir(own.dir)))
        .map((own) => own.sessionId))];

      // Can Stop do anything for the session on screen? A hidden worker in the
      // same project counts, and it is the case the operator cannot see: the
      // Architect is idle, the run record may be gone, and the worker is still
      // working. Without this the button sat disabled while the project ran.
      let canStop = false;
      let activeHere = 0;
      let focusDir = null;
      // The open chat's folder is needed even while nothing runs: a message waiting for
      // the local server has no turn to show, and its post is drawn from this answer.
      if (focusSessionId) {
        try {
          focusDir = (await engine.getSession(focusSessionId))?.directory || null;
        } catch { /* the button and the post stay off rather than guessing */ }
      }
      if (focusSessionId && active.length) {
        try {
          const focus = await engine.getSession(focusSessionId);
          const directory = focus?.directory || null;
          focusDir = directory;
          if (directory) {
            const known = await engine.listSessions();
            const targets = stopTargets({ sessionId: focusSessionId, directory, active, sessions: known });
            activeHere = targets.filter((id) => active.includes(id)).length;
            canStop = activeHere > 0;
          }
        } catch { /* the button stays off rather than guessing */ }
      }
      // A stop in force outlives a page reload. Without this the notice and the
      // red button vanished on refresh while the work was still stopping.
      const stopping = focusDir ? stopper.state(focusDir) : null;

      // Forms have to be asked for per session. The engine's global list is
      // scoped to its *own* location (the workspace), so a form raised by a
      // session running in a project subfolder is not in it — which is why a
      // question from a project session used to be invisible while the session
      // sat there blocked. A session waiting on a form is exactly a session the
      // engine reports as active, and the session the operator has open is asked
      // for by name as well, so the panel is never wrong about what is on screen.
      const ask = [...new Set([...active, focusSessionId].filter(Boolean))];
      // Permissions have the same location scope as forms: the engine's global
      // list only covers its own directory, and every project session runs in a
      // subfolder of it. Without this, an ask raised inside a project never
      // reached the UI — measured 26 Oct: the global list was empty while the
      // session was blocked on a request it held. Ask the active sessions and the
      // open one directly, and merge by request id.
      const permissionLists = await Promise.all([
        Promise.resolve(permissions),
        ...ask.map((id) => safe(() => engine.listSessionPermissions(id), [])),
      ]);
      const allPermissions = [];
      const seenRequests = new Set();
      for (const list of permissionLists) {
        for (const p of list || []) {
          const id = p?.id || p?.requestID;
          if (!id || seenRequests.has(id)) continue;
          // A request the policy is judging right now, or has already answered,
          // is not the operator's to see. The engine lists it as pending from the
          // moment it raises it, so without this a write inside the project — which
          // the policy always allows — could paint a card for one poll and take it
          // away on the next. That flash is what a run looked like with every call
          // allowed (30 Oct).
          if (permissionGate?.answering?.(id)) continue;
          if (permissionLog?.get?.(id)?.decided) continue;
          seenRequests.add(id);
          allPermissions.push(p);
        }
      }

      const lists = await Promise.all([
        safe(() => engine.listForms(), []),
        ...ask.map((id) => safe(() => engine.listForms(id), [])),
      ]);
      const forms = [];
      const seen = new Set();
      for (const list of lists) {
        for (const f of list || []) {
          if (!f?.id || seen.has(f.id)) continue;
          seen.add(f.id);
          forms.push(f);
        }
      }

      // A worker that asks the same question again is looping, not gathering
      // information. See guardQuestions: the second ask is answered for it, the
      // third stops the run and says so.
      const open = await guardQuestions(forms);

      // A permission request carries an action and a path, not a name. The card
      // has to say who is asking — a hidden worker's request is as real as the
      // open session's, and "coder-2, t4: write ..\..\Windows\x" is a different
      // decision from "something wants to write". The session is where the role,
      // the task and the directory live, so they are read here, once per request.
      const sessionIds = [...new Set(allPermissions.map((p) => p.sessionID).filter(Boolean))];
      const sessionInfo = new Map();
      await Promise.all(
        sessionIds.map(async (id) => {
          try {
            const s = await engine.getSession(id);
            if (s) {
              sessionInfo.set(id, s);
              // Remember where this session works: a turn-end event carries no directory.
              if (s.directory) sessionDirs.set(id, String(s.directory));
            }
          } catch { /* gone between the two calls */ }
        }),
      );

      // The engine's asks and the harness's own: a sign-in card is not the engine's and
      // never will be, so the two lists are joined where the page looks (12 Nov).
      const enginePermissions = allPermissions.map((p) => {
          const s = sessionInfo.get(p.sessionID);
          const meta = s?.metadata?.synapse || {};
          const directory = s?.directory || null;
          const action = p.action || p.title || 'tool call';
          const resources = Array.isArray(p.resources) ? p.resources : [];
          const isPath = /^(edit|write|read|patch|create)$/i.test(String(p.action || ''));
          const resolved =
            isPath && directory ? resources.map((r) => resolvePath(r, directory)?.path || String(r)) : [];
          const verdict = directory
            ? decide({
                action,
                resources,
                cwd: directory,
                projectRoot: directory,
                harnessRoot: ROOT,
                protection: protectionFor(getConfig() || {}),
              })
            : null;
          return {
            requestId: p.id || p.requestID || null,
            sessionId: p.sessionID || null,
            action,
            resources,
            resolved,
            message: p.message || null,
            title: s?.title || null,
            role: meta.role || null,
            task: meta.task || null,
            directory,
            reason: verdict?.reason || '',
            scope: verdict?.scope || '',
            // When Auto-Permissions will allow this card, in epoch ms — the card
            // counts down to that moment instead of stating a fixed wait. Null when
            // the switch is off for the asking project, so nothing counts.
            autoPermissionsAt: permissionGate?.autoAllowAt?.(p.id || p.requestID) ?? null,
            // A write request carries the diff the model is about to apply. That
            // is the difference between "a file" and "this exact change", and it
            // is the operator's best evidence when the card asks them to decide.
            files: Array.isArray(p.metadata?.files)
              ? p.metadata.files.map((f) => ({
                  file: f.file || '',
                  status: f.status || '',
                  patch: f.patch || '',
                  additions: Number(f.additions) || 0,
                  deletions: Number(f.deletions) || 0,
                }))
              : [],
          };
        });

      const visiblePermissions = remote
        ? enginePermissions.filter((p) => !privateSessions.has(p.sessionId) && !isPrivateDir(p.directory))
        : enginePermissions;
      const asksHere = (list) => (remote ? list.filter((a) => !isPrivateDir(a.directory)) : list);
      const visibleAsks = [
        ...asksHere(browserAsks.list()),
        ...asksHere(imageAsks.list()),
        ...asksHere(desk?.asks?.() || []),
      ];
      const visibleForms = remote ? open.filter((f) => !privateSessions.has(f.sessionID)) : open;
      const visibleActive = remote
        ? active.filter((id) => !privateSessions.has(typeof id === 'string' ? id : id?.id))
        : active;

      // A question belongs to the chat that asked it, and the page cannot work out
      // which chat that is from a session id alone: a worker's session is scaffolding
      // the project list hides. The directory, the role and the task are read from the
      // asking session here, once, and every form carries them (20 Nov).
      const formSessionIds = [...new Set(visibleForms.map((f) => f.sessionID).filter(Boolean))]
        .filter((id) => !sessionInfo.has(id));
      await Promise.all(
        formSessionIds.map(async (id) => {
          try {
            const s = await engine.getSession(id);
            if (s) {
              sessionInfo.set(id, s);
              // Remember where this session works: a turn-end event carries no directory.
              if (s.directory) sessionDirs.set(id, String(s.directory));
            }
          } catch { /* gone between the two calls */ }
        }),
      );

      let lease = null;
      if (focusDir && localLease) {
        lease = localLease.forDir(focusDir, focusSessionId, {
          skip: remote ? (dir) => isPrivateDir(dir) : null,
        });
        // A message waiting for a local server is the operator's own words, not
        // only a harness notice. The server ledger survives a reload and a restart;
        // carry its text and attachment names with the queue place that owns it.
        // A private chat was already removed from focusSessionId above, so its
        // message never travels to a LAN view.
        if (lease?.waiting?.kind === 'send' && focusSessionId) {
          const entry = loadQueue().find((e) => String(e.sessionId || '') === String(focusSessionId));
          const queued = queuedMessageView(entry);
          if (queued) lease = { ...lease, queued };
        }
      }
      return {
        permissions: [...visiblePermissions, ...visibleAsks],
        forms: await Promise.all(
          visibleForms.map(async (f) => {
            // Whether *this chat* answers its own questions (Auto-Answer is on for
            // it). It is that chat's switch, not the one on screen: a worker asking
            // from another chat must not be labelled with the open chat's setting.
            const autoAnswer = await formAuto.enabledFor(f.sessionID);
            // When the first page appeared and how many pages the form has, so the
            // panel can count each one down and turn the page itself. The reply goes
            // after the last page's wait, which is `autoAnswerAt` — one wait per
            // page, measured from the moment the sweep first saw the form.
            const seen = formAuto.seenAt?.(f.id);
            const waitMs = answerTimeoutMs(getConfig());
            const pages = formPages(f);
            const firstAt = Number(seen) || Date.now();
            const asking = sessionInfo.get(f.sessionID) || null;
            const meta = asking?.metadata?.synapse || {};
            return {
              id: f.id,
              sessionId: f.sessionID,
              title: f.title || 'Input needed',
              // The chat it belongs to. Without this the page had to show "any
              // pending form", and one project's question appeared in another.
              directory: asking?.directory || null,
              role: meta.role || null,
              task: meta.task || null,
              fields: Array.isArray(f.fields) ? f.fields : [],
              autoAnswer,
              autoAnswerFirstAt: autoAnswer ? firstAt : null,
              autoAnswerPages: pages,
              autoAnswerAt: autoAnswer ? firstAt + pages * waitMs : null,
            };
          }),
        ),
        active: visibleActive,
        starting,
        canStop,
        activeHere,
        stopping,
        // This chat's place in the local server's queue, if it is in one. The page
        // draws its waiting post from this, so the post survives a switch or a reload.
        // A remote view never sees a private project named in the queue ahead of it.
        lease,
        resourceWait: resourceArbiter?.forOwner?.(
          { dir: focusDir || '', sessionId: focusSessionId || '' },
          { skip: remote ? (dir) => isPrivateDir(dir) : null },
        ) || null,
      };
    },

    replyForm: async (sessionId, formId, body, actor = null) => {
      requireReady();
      const answer = body?.answer && typeof body.answer === 'object' ? body.answer : {};
      // The form goes away once answered, so remember what it asked first.
      const form = await safe(() => engine.listForms(sessionId), []).then((list) => (list || []).find((f) => f.id === formId));
      await engine.replyForm(sessionId, formId, answer);
      // The other view's panel has to close: an answered question is a form that
      // no longer exists, and a page still showing it is a page waiting for a
      // reply nobody will send.
      notify?.({
        kind: 'form',
        type: 'form.answered',
        formId,
        sessionId,
        by: actor?.name || null,
      });
      const signature = formSignature(form);
      if (signature) {
        const per = questionHistory.get(sessionId) || new Map();
        per.set(signature, { answer, asks: 1 });
        questionHistory.set(sessionId, per);
      }
      // Written where the model can find it after a compact, which is the one
      // thing a deleted conversation cannot survive. Best-effort: a session
      // outside a project has no .project, and an answer already given is not
      // worth failing the reply over.
      try {
        const session = await safe(() => engine.getSession(sessionId), null);
        if (session?.directory && Array.isArray(form?.fields) && form.fields.length) {
          const written = appendProjectDecision(session.directory, { fields: form.fields, answer });
          if (written && written.ok === false) app.warn(`could not write the operator's answer: ${written.error}`);
        }
      } catch (err) {
        app.warn(`could not write the operator's answer to the project document: ${err.message}`);
      }
      return { ok: true };
    },

    toolStats: async () => (toolStats ? toolStats.snapshot() : { total: 0, failed: 0, tools: [], models: [] }),

    /** Clear the tool census. */
    clearToolStats: async () => {
      if (toolStats) toolStats.clear();
      app.info('tool census cleared');
      return { ok: true };
    },

    /** The probe's case list plus the state of the last run. */
    probe: async () => {
      const s = probe ? probe.state() : { running: false, results: [] };
      return {
        running: s.running,
        current: s.current,
        startedAt: s.startedAt,
        finishedAt: s.finishedAt,
        results: s.results,
        // Which model these results are for — the toolset is per model.
        model: s.model || null,
        // Which tools this model was given, as it reported them. Used to label
        // a "not called" verdict honestly; the panel lists only the cases.
        toolset: s.toolset || [],
        cases: probe ? probe.cases.map((c) => ({ id: c.id, tool: c.tool })) : [],
      };
    },

    /**
     * Send the messages that were waiting for the local server when Synapse stopped.
     *
     * The queue is memory, so a restart erased it; the ledger in `data\queued-sends.json`
     * is what makes "your message starts when that turn ends" survive a restart. Each
     * entry is re-queued in the order it was written; one whose session is gone (the
     * project was deleted, or its chat compacted) is dropped rather than sent into nothing.
     */
    resumeQueuedSends: async () => {
      const list = loadQueued();
      if (!list.length) return 0;
      let resumed = 0;
      for (const entry of list) {
        try {
          const session = await engine.getSession(entry.sessionId).catch(() => null);
          if (!session?.directory) {
            dropQueued(entry.sessionId);
            continue;
          }
          const dir = session.directory;
          const ref = String(getConfig()?.roles?.architect?.ref || entry.ref || '');
          const server = localServer(getConfig() || {}, ref);
          const send = () =>
            engine.prompt(entry.sessionId, entry.text, { files: Array.isArray(entry.files) ? entry.files : [] });
          if (!server || !localLease) {
            // The model is no longer local: nothing to wait for.
            await send();
            watchTurn(entry.sessionId, dir, Date.now(), { local: false, modelName: modelDisplayName(getConfig(), ref) });
            dropQueued(entry.sessionId);
            resumed += 1;
            continue;
          }
          localLease
            .acquire({
              serverKey: server.key,
              label: server.label,
              sessionId: entry.sessionId,
              holder: entry.label || `${path.basename(dir)} - your message`,
              dir,
              kind: 'send',
            })
            .then((lease) => {
              if (!lease) {
                dropQueued(entry.sessionId);
                return;
              }
              const at = Date.now();
              send()
                .then(() => {
                  dropQueued(entry.sessionId);
                  watchTurn(entry.sessionId, dir, at, {
                    local: Boolean(server),
                    modelName: modelDisplayName(getConfig(), ref),
                  });
                })
                .catch((err) => {
                  dropQueued(entry.sessionId);
                  localLease.releaseProject?.({ sessionId: entry.sessionId, dir }, 'the restored message could not start') || localLease.releaseSession(entry.sessionId);
                  app.warn(`a message queued before the restart could not start in ${dir}: ${err.message}`);
                });
            });
          resumed += 1;
          app.info(`queued message resumed in ${dir}: waiting for ${server.label}`);
        } catch (err) {
          app.warn(`could not resume a queued message in ${entry.dir || entry.sessionId}: ${err.message}`);
        }
      }
      return resumed;
    },

    /**
     * Kick off a probe run. It takes minutes, so this returns immediately and
     * the run reports progress over the event stream. The run itself must NOT
     * be awaited here or the request would hang until every case finished.
     */
    runProbe: async () => {
      requireReady();
      if (!probe) return { started: false, reason: 'No probe available.' };
      if (probe.state().running) return { started: false, reason: 'A probe is already running.' };
      probe.run().catch((err) => app.error(`probe crashed: ${err.message}`));
      return { started: true };
    },
  };
  return api;
}
