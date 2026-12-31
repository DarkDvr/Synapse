// Synapse entry point: load config, start the engine, serve the UI.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DATA_DIR, LOGS_DIR, WORKSPACE_DIR, GENERAL_DIR, ENGINE_HOME, PID_FILE, PROJECTS_FILE, TOOL_STATS_FILE, PROBE_DIR, PROBE_FILE, MODEL_CACHE_FILE, TRACE_REASONS_FILE, NPM_ATTEMPT_FILE, PERMISSION_MEMORY_FILE, REMOTE_TOKEN_FILE, ROOT, PROJECTS_ROOT, TEMP_DIR, TIMERS_FILE } from './paths.js';
import { loadConfig, saveConfig, repairMachinePaths, providerApiKey } from './config.js';
import { logger } from './logger.js';
import { createEngine } from './engines/index.js';
import { vacuumStore } from './engine-store.js';
import { readPending, clearPending } from './engine-purge.js';
import { EV, turnEnded } from '../web/events.js';
import { createProjectStore, ensureProjectFolders, migrateProjectState, ignoreProjectState } from './projects.js';
import { addSession, isPrivateDir, setPrivateDirs } from './privacy.js';
import { purgePrivateTraces, requestConsolePurge } from './privacy-purge.js';
import { createToolStats } from './toolstats.js';
import { readPlan, logPlanState } from './plans.js';
import { createRunner } from './runs.js';
import { createLocalLease, localServer } from './local-lease.js';
import { createResourceArbiter, HEAVY_RESOURCES } from './resource-arbiter.js';
import { projectReleaseReason } from './project-ownership.js';
import { freeIdleComfyModels } from './imagegen/launch.js';
import { createTimers } from './timers.js';
import { commitLabel, commitVcs, ensureVcs, hasCommits } from './project-vcs.js';
import { createEngineUpdate } from './engine-update.js';
import { createHarnessGuard } from './harness.js';
import { createPermissionGate } from './permission-gate.js';
import { reportRefusal } from './refusal-watch.js';
import { isHeld } from './hold.js';
import { createDesk } from './desk.js';
import { createPermissionMemory } from './permission-memory.js';
import { braveEntries, protectionFor } from './protection.js';
import { createPowerKeeper } from './power.js';
import { createRemoteToken, lanAddresses, machineName } from './remote.js';
import { createPermissionLog } from './permission-log.js';
import { permissionsTimeoutMs } from './auto-answer.js';
import { createAutoShutdown } from './auto-shutdown.js';
import { rulesFor, SINGLE_RULES } from './permissions.js';
import { chatSkillRules } from './skills.js';
import { createProbe, discoverToolsetForModel } from './probe.js';
import { createModelCache, MAX_TOOL_ASKS } from './modelcache.js';
import { createApi, toClientConfig, configuredProvidersWithModels, missingProviders } from './api.js';
import { createTraceReasons } from './trace-reasons.js';
import { createServer } from './server.js';
import { pruneProviderLog } from './provider-errors.js';
import { measureLocalWindows, syncProviderModels } from './providers.js';
import { remember as rememberWindow } from './windows.js';
import { sweepOrphans } from './cleanup.js';
import { createHousekeeping } from './housekeeping.js';
import { hasNpm, installLocalNpm } from './npm-check.js';
import { ensureGit, ensureRepo } from './git.js';
import { APP_VERSION } from './version.js';
import { createSynapseUpdate } from './synapse-update.js';

const bootLog = logger.channel('app');
let bootError = null;
let engine = null;
let http = null;
let powerKeeper = null;
// The API is created after the timer store (a timer's wake needs the turn watcher),
// and the timer store is created after the runner. This is the one forward reference.
let apiRef = null;

/**
 * npm, and what its absence means. See src/npm-check.js for the four cases.
 *
 * There is no prompt and no installer. A question cannot be asked: the desktop app
 * starts this process hidden, so a prompt would sit unanswered forever. And an
 * installer is not ours to run — Node machine-wide with winget is exactly what
 * AGENTS.md rule 3 forbids.
 *
 * So when the npm beside bin\node is missing or incomplete it is fetched into that
 * folder, silently. The fetch runs in the background: it is a 30 MB download and
 * nothing the app does needs it, so the server must not wait behind it. A failure
 * is remembered, so a machine with no network tries once rather than every launch.
 */
const NPM_RETRY_MS = 6 * 60 * 60 * 1000;

async function ensureNpm() {
  const log = logger.channel('app');
  const say = (line) => {
    console.log(`[Synapse] ${line}`);
    log.info(line);
  };

  const found = await hasNpm({ root: ROOT });
  if (found.ok) {
    if (found.how === 'machine') {
      say('npm: using the copy on this machine\'s PATH - runtime updates will install into it');
    }
    return;
  }

  let last = null;
  try { last = JSON.parse(fs.readFileSync(NPM_ATTEMPT_FILE, 'utf8')); } catch { /* never tried */ }
  if (last?.at && Date.now() - Date.parse(last.at) < NPM_RETRY_MS) {
    log.warn(`npm is not available (${last.error || 'the last attempt did not finish'}); runtime updates will wait`);
    return;
  }

  say('npm is not usable here - fetching our own copy into bin\\node (local: nothing is installed on this machine)');
  const attempt = installLocalNpm({ root: ROOT, log: say }).then((result) => {
    try {
      fs.writeFileSync(NPM_ATTEMPT_FILE, JSON.stringify({ at: new Date().toISOString(), ...result }, null, 2));
    } catch { /* a note that cannot be written is not a failure */ }
    if (!result.ok) log.warn(`npm could not be fetched: ${result.error} - runtime updates will wait`);
  });
  // Deliberately not awaited: the boot does not depend on it, and the operator is
  // looking at a window that is waiting for a server.
  attempt.catch((err) => log.warn(`npm could not be fetched: ${err.message}`));
}

async function main() {
  // ── directories ──────────────────────────────────────────────
  for (const dir of [DATA_DIR, LOGS_DIR, WORKSPACE_DIR, ENGINE_HOME, PROBE_DIR, TEMP_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  // Synapse's own temp — not a model's. The engine inherits TEMP/TMP when it is
  // spawned, and every shell it starts inherits them; on Windows Node reads TEMP, not
  // TMPDIR. One engine serves every project, so this cannot be a per-project path: it
  // is the plumbing a compiler or a runtime uses, it lives in `data` where no model may
  // write, and the housekeeping sweeps it. A model's scratch is `.project/scratch`
  // inside its own project (the brief says so).
  process.env.TEMP = TEMP_DIR;
  process.env.TMP = TEMP_DIR;
  // Stable roots for every tool shell and every check process. They are process
  // environment, not per project: SYNAPSE_PROJECT would be wrong in one engine that
  // serves all projects. The project root is the shell's own $PWD.
  process.env.SYNAPSE_HARNESS = ROOT;
  process.env.SYNAPSE_PROJECTS_ROOT = PROJECTS_ROOT;

  // ── config ───────────────────────────────────────────────────
  const { config, created, error } = loadConfig();
  logger.configure(config.logging);
  logger.startCleanupLoop();
  const app = logger.channel('app');
  // Disk housekeeping: the files an update and a release leave behind. Cheap and
  // independent of anything running; it runs once the page is up (see below).
  const housekeeping = createHousekeeping({ root: ROOT, log: app });

  // npm: offered, explained, and only refused when there is nothing to run.
  await ensureNpm();

  app.info('----------------------------------------------');
  app.info(`Synapse ${APP_VERSION} starting (pid ${process.pid})`);
  if (created) app.info('created default config: config/synapse.config.json');
  if (error) app.warn(`config could not be read (${error}); using defaults`);

  // A copied folder carries a config naming the machine it came from. Cleared before
  // the engine reads it, so the copy that travels is used and nothing is created on a
  // drive this PC does not have.
  if (repairMachinePaths(config)) {
    saveConfig(config);
    app.info('config: runtime paths that are not on this machine were cleared');
  }

  const getConfig = () => currentConfig;
  let currentConfig = config;
  const applyConfig = (incoming) => {
    currentConfig = saveConfig(incoming);
    logger.configure(currentConfig.logging);
    return currentConfig;
  };

  // Brave is the one prohibited entry that is seeded rather than built in: the
  // browser's data folder is machine-specific, the operator must be able to delete
  // it, and the deletion sticks because the path is remembered in
  // `protection.removed` (src/protection.js). Measured on this machine: touching
  // the folder resets every extension, cookie and setting the operator has.
  try {
    const brave = braveEntries(currentConfig);
    if (brave.length) {
      currentConfig = saveConfig({
        ...currentConfig,
        protection: { ...currentConfig.protection, paths: [...currentConfig.protection.paths, ...brave] },
      });
      logger
        .channel('app')
        .info(`protection: Brave data added to the PROHIBITED list (${brave.map((entry) => entry.path).join(', ')})`);
    }
  } catch (err) {
    logger.channel('app').warn(`could not seed the Brave protection: ${err.message}`);
  }

  // ── pid file (so the app, and a human, can see what is running) ──
  try { fs.writeFileSync(PID_FILE, String(process.pid), 'utf8'); } catch { /* ignore */ }

  // ── projects ─────────────────────────────────────────────────
  // There is no built-in project. The projects root is created if it is missing
  // (the store does that), and an old "General" folder — from before there was
  // one chat per project — is adopted as an ordinary project on the first boot,
  // so the work that lives in it is not lost.
  const projects = createProjectStore({
    file: PROJECTS_FILE,
    rootDir: WORKSPACE_DIR,
    legacyGeneralDir: GENERAL_DIR,
    harnessDir: ROOT,
    logger,
  });
  // The projects folder is the registry's source too: a folder the operator put
  // there is a project already, so it is adopted before the missing ones are
  // dropped. This is what makes "copy a project in, restart" enough.
  const discovered = projects.discover();
  // A registry copied from another machine still names that machine's folders. Silent
  // by the operator's rule: a project whose directory is gone is not a project here.
  projects.pruneMissing();
  // The harness folder in a project is `.project` now; a project made by an older
  // build still has `.synapse`, and that has to move before a plan or a private
  // marker is read. One rename per project, once.
  for (const project of projects.list()) {
    if (!project.exists) continue;
    const state = migrateProjectState(project.directory, { log: app });
    if (state.error) app.warn(`project state: ${state.error}`);
  }
  // The private markers are in the folders; the log filter needs them before anything
  // writes a line about one of these projects (15 Nov).
  setPrivateDirs(projects.list().filter((p) => p.private).map((p) => p.directory));
  // A private project is private from every boot, not only from the toggle: purge
  // anything an older build or a crash left in the diaries, and ask the shell to do
  // the same to its console file and ring.
  for (const project of projects.list()) {
    if (!project.private) continue;
    try {
      purgePrivateTraces({ dir: project.directory });
    } catch { /* a locked diary is retried on the next boot */ }
    requestConsolePurge(project.directory);
  }
  app.info(`projects: ${projects.list().length}${discovered.length ? ` (${discovered.length} found in the folder)` : ''}`);
  app.info(`temp: ${TEMP_DIR}`);
  // Every project owns a plan file, and a root AGENTS.md whose generated header names
  // the fence. Create the ones that are missing rather than waiting for the first
  // session: an empty, valid file is a better starting point than a missing one, and
  // it makes the file discoverable. A header that changed in a new build is rewritten
  // here, so every project takes it without anyone opening it.
  for (const project of projects.list()) {
    if (!project.exists) continue;
    const folders = ensureProjectFolders(project.directory);
    if (folders.plan.created) app.info(`plan file created: ${folders.plan.path}`);
    if (folders.agents?.created) app.info(`project map created: ${folders.agents.path}`);
    if (folders.agents?.migrated) app.info(`project facts moved into AGENTS.md: ${project.name}`);
    if (folders.agents?.updated) app.info(`project map updated: ${folders.agents.path}`);
    try {
      const vcs = await ensureVcs(project.directory, { log: app });
      if (vcs.created) app.info(`records history created: ${path.join(project.directory, '.project', '.git')}`);
      // A repository with no commit shows every file as untracked, which is not a
      // history. The first commit is the state the project was in when it arrived —
      // and it is the baseline a later overwrite is compared against.
      if (!(await hasCommits(project.directory))) {
        await commitVcs(project.directory, commitLabel({ event: 'history begins' }), { log: app });
      }
    } catch (err) {
      app.warn(`could not give ${project.name} its records history (${err.message})`);
    }
    if (folders.error) app.warn(`could not give ${project.name} its folders (${folders.error})`);
  }

  // ── what every provider serves, asked once ───────────────────
  // The engine reads its provider definitions at start and never looks again, so a
  // model discovered after this point cannot run until the next restart. That is
  // why the query is here, before the engine exists, under one three-second deadline
  // shared by every provider — and why a provider that does not answer keeps the
  // list it had. A local server that was not launched yet is the common case, not an
  // error: the operator is told which lists are the old ones and refreshes them in
  // Settings when the server is up.
  let providerSync = { changed: false, failed: [], added: 0, removed: 0, removedIds: [], at: 0 };
  try {
    providerSync = await syncProviderModels(currentConfig, {
      timeoutMs: 3000,
      keyFor: (p) => {
        const held = providerApiKey(p, process.env);
        return held.key || '';
      },
    });
    if (providerSync.changed) currentConfig = applyConfig(currentConfig);
    const fresh = providerSync.added + providerSync.removed;
    if (fresh) app.info(`model lists: ${providerSync.added} added, ${providerSync.removed} removed`);
    if (providerSync.failed.length) {
      app.info(`model lists kept for: ${providerSync.failed.map((f) => f.name).join(', ')} (no answer; refresh in Settings)`);
    }
  } catch (err) {
    app.warn(`could not refresh the provider model lists: ${err.message}`);
  }

  // ── what the local runtimes have loaded ──────────────────────
  // A window typed into a form is a claim; what the runtime has actually loaded
  // is the measurement that outranks it. This runs before the engine is handed
  // its config, so both halves of the harness start from the same number — the
  // engine's own compaction rule is a function of the context it was told, and a
  // stale one compacts every few turns without anything saying why.
  const measured = await measureLocalWindows(currentConfig).catch(() => []);
  if (measured.length) {
    for (const m of measured) {
      // The same number the config now holds, remembered for the resolver: the
      // card and the watchdog read one answer, not two copies of one (8 Nov).
      rememberWindow(m.ref, { context: m.to, source: 'loaded' });
      app.info(`${m.ref}: ${m.to} tokens loaded by the server (was ${m.from || 'nothing'}) - the engine will compact on ${m.to}`);
    }
    currentConfig = applyConfig(currentConfig);
  }

  // ── git ──────────────────────────────────────────────────────
  // Git is how a run's change is recorded: the tree before a delegation, the
  // patch after it. A machine with none gets the private MinGit in `bin\git`
  // here, before the engine starts, so the engine's shells find `git` too. The
  // install is silent and inside this folder; a failure is a warning, not a boot
  // failure — diffs and checkpoints are off until it exists.
  const gitReady = await ensureGit({ log: app });
  // A loaded project is a repository before a model touches it. Waiting for the
  // project's first successful turn left an old project without one until it happened
  // to run again, and a model's own `git status` could not answer (16 Nov). This is
  // idempotent, checks once per project at boot, and writes only `.git` + the state
  // exclusion — never a commit, never the project's files.
  if (gitReady?.ok) {
    await Promise.all(
      projects.list().filter((project) => project.exists).map(async (project) => {
        const result = await ensureRepo(project.directory, { log: app });
        if (!result.ok) app.warn(`git init skipped for ${project.name}: ${result.error}`);
        else ignoreProjectState(project.directory);
      }),
    );
  }

  // ── engine ───────────────────────────────────────────────────
  engine = createEngine(currentConfig, {
    logger,
    workspaceDir: WORKSPACE_DIR,
    dataDir: DATA_DIR,
  });
  app.info(`engine: ${config.engine.type}`);

  // A project deleted during the last session left a note. The engine's DELETE
  // removes the rows, but SQLite keeps their pages until a VACUUM; that can only
  // run while the engine is stopped, and this is the moment. The note carries a
  // count only — no project name, folder or session id.
  const pendingCleanup = readPending();
  if (pendingCleanup.deletes > 0) {
    const count = pendingCleanup.deletes;
    const projectWord = count === 1 ? 'project' : 'projects';
    const mb = (bytes) => `${(Math.max(0, Number(bytes) || 0) / (1024 * 1024)).toFixed(1)} MB`;
    try {
      const store = engine.storeFile?.();
      if (!store) {
        app.info(`engine store: nothing to clean after ${count} deleted ${projectWord} — this engine keeps no store`);
        clearPending();
      } else {
        const result = vacuumStore(store, { force: true, secure: true });
        if (result.vacuumed) {
          const reclaimed = result.freed > 0 ? `, ${mb(result.freed)} reclaimed` : '';
          app.info(`engine store: cleaned up after ${count} deleted ${projectWord} — ${mb(result.before)} → ${mb(result.after)}${reclaimed}`);
          clearPending();
        } else if (result.skipped === 'no database yet') {
          app.info(`engine store: nothing to clean after ${count} deleted ${projectWord} — no database yet`);
          clearPending();
        } else {
          app.warn(`engine store: cleanup after ${count} deleted ${projectWord} failed (${result.skipped}); retrying next start`);
        }
      }
    } catch (err) {
      app.warn(`engine store: cleanup after ${count} deleted ${projectWord} failed (${err.message}); retrying next start`);
    }
  }

  try {
    await engine.start();
  } catch (err) {
    bootError = err.message;
    app.error(`engine failed to start: ${err.message}`);
    app.error('Synapse will still serve the UI so the problem is visible.');
  }
  // A program-only update leaves bin\ untouched. If this install's engine is not the
  // one this build was shipped with, put the shipped runtime back before the UI
  // reads an empty model catalog or skill list.
  if (!bootError) {
    try {
      const { repairRuntime } = await import('./runtime-repair.js');
      await repairRuntime({ engine, log: app });
    } catch (err) {
      app.warn(`runtime repair skipped: ${err.message}`);
    }
  }

  // An engine that was killed outright leaves its MCP helpers running: they are
  // its children, so they have no owner once it is gone, and nothing else will ever
  // notice them. Listed in the log, then stopped — the selection is only this
  // repository's own `src/mcp/` scripts whose parent is dead (src/cleanup.js).
  if (config.cleanup?.onBoot !== false) {
    sweepOrphans(ROOT, { log: app, keep: [process.pid, Number(engine.status?.().pid) || 0] }).catch((err) =>
      app.warn(`orphan sweep failed: ${err.message}`),
    );
  }


  // ── tool census ──────────────────────────────────────────────
  // There is no session naming any more: a project is one chat, the rail shows
  // the project's name, and an engine session's own title is never read. That
  // removed a `generate` call after the first answer of every conversation.
  const toolStats = createToolStats({ file: TOOL_STATS_FILE, logger });
  const toolStatsLog = logger.channel('tools');
  // Automated clearing: the census describes the current environment, so it
  // starts empty on boot unless the operator opts out (Settings → Tools).
  if (config.tools?.resetOnBoot !== false) {
    toolStats.clear();
    toolStatsLog.info('census cleared on boot (tools.resetOnBoot)');
  }

  // The delegation runner: the Architect asks for work with a tool, and this is
  // what actually runs it — a real session on the task's role and model, run to
  // completion, recorded, and reported back. See src/runs.js. It also reports the
  // live state of each run so the role cards and the live path can show it.
  const guard = createHarnessGuard({
    root: ROOT,
    logger,
    notify: (ev) => http?.broadcast({ ...ev, ts: Date.now() }),
  });

  // The policy behind every `ask` the engine raises. It answers in the same
  // second when the request is inside the workspace, is a harness read, or is a
  // harness write (no); anything else is left on screen for the operator.
  //
  // Every decision is also recorded against the tool call it belongs to: that is
  // what puts the chip on the call, green when the policy allowed it, yellow when
  // the operator did, red when it was refused.
  const permissionLog = createPermissionLog();
  // "Always Allow" is the operator's decision, so it outlives the process: the
  // memory is written to data\permission-memory.json and read back at boot.
  const permissionMemory = createPermissionMemory({ file: PERMISSION_MEMORY_FILE, logger });
  // One ledger for the machine's shared finite resources. A local model turn asks for
  // RAM+VRAM before its prompt starts; an imagegen batch asks for the same pair before
  // touching the renderer or unloading a model. A grant is an opaque token only the
  // holder may release; the queue and console posts are its public view.
  const resourceArbiter = createResourceArbiter({
    log: app,
    notify: (ev) => http?.broadcast({ ...ev, ts: Date.now() }),
  });

  // The screen. One project at a time may use the operator's mouse, keyboard and
  // focus, and only because they said so; the lease is what "yes" becomes, and
  // Take Back is what ends it early (src/desk.js).
  const desk = createDesk({
    log: logger.channel('app'),
    notify: (ev) => http?.broadcast({ ...ev, ts: Date.now() }),
    resourceArbiter,
    // The lease ends when the call that took it does, and only the transcript
    // knows that — the asker may be a worker in a run or the Architect's own turn.
    getMessages: (id) => engine.getMessages(id),
  });
  const permissionGate = createPermissionGate({
    engine,
    logger,
    root: ROOT,
    memory: permissionMemory,
    desk,
    getProtection: () => protectionFor(currentConfig),
    getTimeoutMs: () => permissionsTimeoutMs(currentConfig),
    // A paused page is an operator reading; its cards are not allowed behind their back
    // (src/hold.js).
    isHeld,
    // A refusal ends the turn it interrupted; the API watches that turn with this. The
    // note the model gets is one `synthetic` away from being lost, and it was lost twice
    // on 4–5 Dec without a line in the log — this record does not depend on it.
    onRefused: (info) => reportRefusal(info),
    onDecision: (entry) => {
      permissionLog.record(entry);
      if (entry.decided) {
        http?.broadcast({ kind: 'permission', type: 'permission.decided', decision: entry, ts: Date.now() });
        // A refusal ends the turn: the engine fails the step when a tool call is
        // declined, and the chat then simply stops. The operator should never have to
        // read the logs to find out what was refused and why (7 Nov — two reads of a
        // template ended a run, and the screen said nothing).
        if (entry.effect === 'deny' && entry.asked === false && entry.scope !== 'prohibited') {
          const what = [entry.action, ...(entry.resources || []).slice(0, 2)].filter(Boolean).join(' ');
          http?.broadcast({
            kind: 'note',
            title: 'Refused',
            body: `${what} — ${entry.reason} A refused call ends the turn.`,
            ts: Date.now(),
          });
        }
        // A worker's session cannot be opened from the rail, so a red line only in
        // the worker's own chat would be one the operator never sees. The alarm
        // carries the project so it lands in the chat they are looking at.
        if (entry.scope === 'prohibited') {
          http?.broadcast({ kind: 'prohibition', entry, ts: Date.now() });
        }
      }
    },
  });
  app.info('permissions: workspace free, harness read-only, everything else asks the operator');

  // Sessions created before this boot carry the previous ruleset — the old guard
  // denied the harness and allowed the rest of the machine. Bring the operator's
  // sessions under the policy now, but leave hidden worker sessions alone: a run
  // sets its own rules when it starts, and nothing is running across a boot.
  {
    const t = setTimeout(async () => {
      try {
        const sessions = await engine.listSessions();
        let n = 0;
        const privateIds = new Map();
        for (const s of sessions) {
          if (s?.id && s.directory && isPrivateDir(s.directory)) {
            addSession(s.id, s.directory);
            const ids = privateIds.get(s.directory) || [];
            ids.push(s.id);
            privateIds.set(s.directory, ids);
          }
          if (!s?.id || s.internal) continue;
          // A conversation whose folder is gone cannot run: the pass below deletes it,
          // so there is nothing to bring under the policy — and with the whole store
          // listed now, patching those would be hundreds of requests for nothing.
          if (!s.directory || !fs.existsSync(s.directory)) continue;
          await engine.updateSessionPermissions(s.id, [
            ...rulesFor(),
            ...(s.single ? SINGLE_RULES : []),
            // A chat may load any skill on the machine; a Multi Architect keeps the
            // role's own list.
            ...chatSkillRules(getConfig(), s.single === true),
          ]);
          n += 1;
        }
        // Now that the engine has named the sessions, the private diaries can lose
        // the lines that only carried a session id, and the shell can do the same to
        // its console (the boot pass before the engine had only the folder names).
        for (const [dir, ids] of privateIds) {
          purgePrivateTraces({ dir, sessionIds: ids });
          requestConsolePurge(dir, ids);
        }
        if (n) app.info(`permissions: ${n} existing session(s) brought under the policy`);
      } catch (err) {
        app.warn(`could not bring existing sessions under the policy: ${err.message}`);
      }
    }, 5000);
    t.unref?.();
  }

  // ── conversations whose project is gone ──────────────────────
  // The engine keeps every session it was ever given, and that is what its database
  // is made of. A session whose folder no longer exists can never be opened again:
  // no project points at it, so its transcript is unreachable — and they are a lot
  // of it (measured 7 Nov: 19 of 50 sessions, from two deleted test projects, in a
  // 430 MB database). Only a folder that is *gone* is pruned: a project the operator
  // unregistered but kept on disk is left alone, because re-adding it should find
  // its chat.
  //
  // Deleting a project from the rail already deletes its conversations, so this is
  // for the other case — a folder removed outside Synapse — and it runs daily as
  // well as at boot: an instance left running for a month never reboots, and the
  // operator's rule is that a deleted project is cleansed, not remembered.
  const forgetDeadConversations = async () => {
    try {
      const sessions = await engine.listSessions();
      const active = new Set(await engine.listActiveSessions().catch(() => []));
      let n = 0;
      for (const s of sessions) {
        if (!s?.id || !s.directory || active.has(s.id)) continue;
        if (fs.existsSync(s.directory)) continue;
        await engine.deleteSession(s.id).catch(() => {});
        n += 1;
      }
      if (n) app.info(`housekeeping: forgot ${n} conversation(s) whose folder no longer exists`);
    } catch (err) {
      app.warn(`could not forget old conversations: ${err.message}`);
    }
  };
  {
    const t = setTimeout(forgetDeadConversations, 6000);
    t.unref?.();
    const daily = setInterval(forgetDeadConversations, 24 * 60 * 60 * 1000);
    daily.unref?.();
  }

  // Per-model knowledge. Created before the runner because a run that fails
  // leaves a mark on the model it ran on — that is the picker's badge of shame,
  // and it is also why the cache outlives a model leaving the catalog.
  const modelCache = createModelCache({ logger, file: MODEL_CACHE_FILE });
  // The words a worker finished thinking, so a reload and a second view keep them.
  const traceReasons = createTraceReasons(TRACE_REASONS_FILE, { log: app });
  traceReasons.prune();

  // One turn at a time per local model server. The lease is created before the runner
  // and the API because both start turns; its release point is the engine's own `idle`
  // for every session (see the event handler below) — one place, all turns.
  const localLease = createLocalLease({
    log: app,
    notify: (ev) => http?.broadcast({ ...ev, ts: Date.now() }),
    resourceArbiter,
    resourceClaim: HEAVY_RESOURCES,
    projectScoped: true,
    // When a local turn gets its slot, politely ask a running, idle ComfyUI to unload
    // its models. The helper skips a busy/absent renderer and never waits on memory or
    // stops anything; a failed request is only logged and the local prompt goes ahead.
    beforePrompt: async () => {
      const box = getConfig()?.imagegen || {};
      if (!box.url) return;
      const out = await freeIdleComfyModels(box.url);
      if (out.requested) {
        app.info('image tool: asked the idle renderer to free its models for the local turn');
      } else if (!out.ok) {
        app.warn(`image tool: could not ask the idle renderer to free its models: ${out.why}`);
      }
    },
  });

  const projectArchitect = new Map();
  const projectDirKey = (dir) => String(dir || '').replace(/[\\/]+$/, '').toLowerCase();
  const projectSettleSeq = new Map();
  let settleProject = () => {};
  let timers = null;
  const runner = createRunner({
    engine,
    logger,
    getConfig,
    guard,
    modelCache,
    desk,
    localLease,
    resourceArbiter,
    notify: (ev) => {
      if (ev?.kind === 'run' && ev.type === 'run.started') {
        if (ev.dir && ev.architect) projectArchitect.set(projectDirKey(ev.dir), ev.architect);
        // A worker run is another role taking the project's turn. A chat timer set
        // before it must not wake the Architect during this run.
        if (ev.dir) timers?.expireDir(ev.dir, 'a worker run started in the project');
      }
      if (ev?.kind === 'run' && ev.type === 'run.finished') {
        // The worker session is retired with its run; its timer must not outlive it
        // and wake a role that is no longer doing that work.
        if (ev.sessionId) timers?.expire(ev.sessionId, 'the run it belonged to is over');
        settleProject(ev.dir, { runOutcome: ev.outcome });
      }
      http?.broadcast({ ...ev, ts: Date.now() });
    },
    onRunsSettled: (dir, info) => settleProject(dir, info || {}),
    // A model reloaded in its own app while we run: the measurement is used for
    // this run either way, and this keeps the config file in step so the next
    // boot hands the engine the same number.
    onModelWindow: (ref, loaded) => {
      const [providerId, modelId] = String(ref || '').split('/');
      const provider = (currentConfig.engine?.opencode?.providers || []).find((p) => p.id === providerId);
      const model = (provider?.models || []).find((m) => m.id === modelId);
      if (!model || Number(model.context) === Number(loaded)) return;
      model.context = Number(loaded) || model.context;
      // The resolver's memory and the file agree, so the card reads one number.
      rememberWindow(ref, { context: Number(loaded), source: 'loaded' });
      currentConfig = applyConfig(currentConfig);
      // The page draws the window from the catalog, which the engine was told when
      // it started. This measurement has just changed what Synapse budgets with, so
      // the page is told: it re-reads the catalog and the corner stops showing a
      // window nobody is using (7 Nov).
      http?.broadcast({
        kind: 'config',
        type: 'config.saved',
        config: toClientConfig(currentConfig),
        by: null,
        byId: null,
        ts: Date.now(),
      });
    },
  });

  /**
   * End a Multi project's resource ownership only when no further work can
   * happen without the operator:
   *   • a provider/worker error (or the operator stopped it),
   *   • the plan has no todo/doing row left, or
   *   • Keep Building is off and the Architect/report wake has finished.
   * Permission cards are pauses, not errors: their execution.interrupted never
   * comes here. Running workers and pending report wakes keep ownership parked.
   */
  settleProject = (dir, info = {}) => {
    const key = projectDirKey(dir);
    if (!key) return;
    const token = (projectSettleSeq.get(key) || 0) + 1;
    projectSettleSeq.set(key, token);
    const release = (why) => {
      if (projectSettleSeq.get(key) !== token) return;
      const released = localLease.releaseProject?.({ dir }, why);
      if (released) app.info(`project ownership released (${path.basename(String(dir || ''))}): ${why}`);
    };
    if (info.error || info.failed || (info.runOutcome && info.runOutcome !== 'completed')) {
      release(`worker ${info.runOutcome || 'failed'}`);
      return;
    }
    Promise.resolve()
      .then(async () => {
        if (projectSettleSeq.get(key) !== token) return;
        if (runner.working(dir)) return;
        // A report wake has already acquired the project's parked lease and its
        // Architect turn is live. That is the Architect still working, not done.
        if ((localLease.owned?.() || []).some((own) => projectDirKey(own.dir) === key && !own.parked)) return;
        const tasks = readPlan(dir)?.plan?.tasks || [];
        const architect = projectArchitect.get(key);
        let auto = false;
        if (architect) {
          const session = await engine.getSession(architect).catch(() => null);
          if (projectSettleSeq.get(key) !== token) return;
          if (!session) {
            release('the Architect session no longer exists');
            return;
          }
          auto = session.auto === true;
        }
        if (runner.working(dir)) return;
        if ((localLease.owned?.() || []).some((own) => projectDirKey(own.dir) === key && !own.parked)) return;
        const why = projectReleaseReason({ tasks, auto });
        if (why) release(why);
      })
      .catch((err) => {
        app.warn(`could not check project ownership for ${dir}: ${err.message}`);
      });
  };

  // A model's own alarm: "wake me in ten minutes and tell me to check the
  // download". It needs the runner to know which sessions belong to a run that is
  // already over, so it is created after it. Nothing polls: a finished turn is
  // where its call is read (afterTurn below), and its own clock does the rest.
  timers = createTimers({
    engine,
    log: app,
    file: TIMERS_FILE,
    retired: (sessionId) => Boolean(runner.retired?.(sessionId)),
    // A chat timer must not be armed while a worker run is active, and a wake that
    // comes due while another role is executing waits for (or, for a chat, gives
    // up before) that other role's turn.
    workerBusy: (dir) =>
      Boolean(dir) && (runner.active?.() || []).some((live) => projectDirKey(live.dir) === projectDirKey(dir)),
    otherRoleActive: async (rec) => {
      const sid = String(rec?.sessionId || '');
      const dir = projectDirKey(rec?.dir);
      if (!sid || !dir) return false;
      for (const live of runner.active?.() || []) {
        if (projectDirKey(live.dir) !== dir) continue;
        if (String(live.workerId || '') === sid) continue; // the timer's own run
        return true;
      }
      let active = [];
      try {
        active = await engine.listActiveSessions();
      } catch { /* an engine that cannot list active sessions is not evidence of another role */ return false; }
      for (const id of active || []) {
        if (String(id) === sid) continue;
        let session = null;
        try {
          session = await engine.getSession(id);
        } catch { continue; /* a session the engine cannot describe does not prove another role is active */ }
        if (session && projectDirKey(session.directory) === dir) return true;
      }
      return false;
    },
    // A timer's wake starts a turn nobody typed, so it gets the same watcher a send
    // does — with the window its own model's provider deserves.
    watch: (sessionId, dir, since, opts) => apiRef?.watchTurn?.(sessionId, dir, since, opts),
    localServerFor: (ref) => localServer(getConfig(), ref),
    // A wake is a turn like any other, and a local server takes one at a time: it waits
    // in the same queue an operator's message does, and the turn's own `idle` releases
    // it. Before 14 Dec a wake started its turn with no lease at all, so a woken chat
    // ran beside another project's turn and both crawled.
    waitForServer: ({ serverKey, label, sessionId, holder, dir }) =>
      localLease.acquire({ serverKey, label, sessionId, holder, dir, kind: 'timer', quiet: true, newTurn: true }),
    releaseServer: (sessionId) => { localLease.releaseSession(sessionId); },
    // The rail's timer glyph and the chips on the call are drawn from this list, so
    // it is sent whenever the armed set changes — armed, cancelled, noted, woken.
    notify: (ev) => http?.broadcast({ ...ev, ts: Date.now() }),
  });

  // Synapse's own release feed. It is a separate concern from the engine: the
  // program files and the runtime update on different clocks, and the dialog
  // shows both.
  const quitForUpdate = () => {
    app.info('closing Synapse so the update helper can replace the program files');
    setTimeout(() => process.exit(3), 150);
  };
  const synapseUpdate = createSynapseUpdate({
    logger,
    engine,
    runs: runner,
    getConfig,
    quit: quitForUpdate,
  });

  // The engine is a separate program and it updates often, and the model catalog
  // ships inside it — so "our model list is old" is usually "our engine is old".
  // This answers that question from what is already on the machine (the desktop's
  // own version file) and only asks npm when the operator asks it to.
  const engineUpdate = createEngineUpdate({
    engine,
    logger,
    runs: runner,
    notify: (ev) => http?.broadcast({ ...ev, ts: Date.now() }),
  });
  engineUpdate
    .check({ online: false })
    .then((u) => {
      if (u?.newer) app.info(`engine update available: ${u.current || '?'} -> ${u.latest} (${u.source})`);
    })
    .catch(() => { /* an unavailable version number is not a boot failure */ });

  // The probe drives one turn per tool so we can see what these models actually
  // reach for, and how slow or broken each tool is on this machine.
  const probe = createProbe({
    engine,
    logger,
    scratchDir: PROBE_DIR,
    file: PROBE_FILE,
    modelCache,
    // Which model to test: the operator's own choice, so the answer describes the
    // thing they will actually run.
    getConfig: () => currentConfig,
    notify: (ev) => http?.broadcast({ ...ev, ts: Date.now() }),
  });
  // Clear any probe/model-check session a killed process left behind; they are
  // scaffolding, never user work.
  probe.sweep().catch(() => {});

  // The provider-error diary: keep a month, regardless of the log retention in
  // Settings. Pruning at boot is what makes that true on a machine that never
  // restarts for weeks, and every write re-checks (throttled to six hours).
  pruneProviderLog(true);

  // ── per-model knowledge ──────────────────────────────────────
  // The engine catalog refreshes every boot, but models come and go. Record
  // what we see, and discover a model's toolset once, on first selection.
  // Runs are serialised: burst-selecting several models should not fire several
  // turns at the provider at once.
  const inspectLog = logger.channel('tools');
  const inspecting = new Set();
  let inspectChain = Promise.resolve();

  function inspectModel(ref) {
    const key = String(ref || '').trim();
    if (!key.includes('/')) return { started: false, reason: 'a provider/model ref is required' };
    const known = modelCache.get(key);
    if (modelCache.isChecked(key)) return { started: false, cached: true, tools: known.tools || [] };
    if (inspecting.has(key)) return { started: false, running: true };
    const asked = modelCache.attempts(key);
    const maxAsks = getConfig().modelChecks?.maxAsks ?? MAX_TOOL_ASKS;
    if (asked >= maxAsks) return { started: false, exhausted: true, timesAsked: asked, maxAsks };

    inspecting.add(key);
    inspectChain = inspectChain
      .catch(() => {})
      .then(() => discoverToolsetForModel(engine, inspectLog, key, PROBE_DIR))
      .then((tools) => {
        modelCache.setTools(key, tools);
        inspectLog.info(
          `model check ${key}: ${tools.length ? `${tools.length} tools` : 'no list'} ` +
            `(ask ${modelCache.attempts(key)}/${maxAsks})`,
        );
        http?.broadcast({ kind: 'model', type: 'model.probed', ref: key, tools, ts: Date.now() });
      })
      .catch((err) => inspectLog.warn(`model check ${key} failed: ${err.message}`))
      .finally(() => inspecting.delete(key));
    return { started: true };
  }

  // A restart used to re-ask any role's model whose toolset was still missing. It does
  // not any more: the check is a prompt, and a prompt is a load on a local model, so a
  // boot would pull every chosen model onto the card for a tooltip (8 Dec). Only an
  // explicit `POST /api/models/inspect` asks now — nothing in the app does it on its own.

  // ── first-response git check ─────────────────────────────────
  // A session's project folder should be a git repository before the agent
  // starts editing files. When the first turn succeeds, check for one and
  // `git init` if there is none. `rev-parse` succeeds inside any parent repo,
  // so a folder under an existing repository is left alone — never a nested
  // repo. Once per directory per run; resets on restart, where the check is
  // cheap and idempotent.
  const gitChecked = new Set();
  const pathKey = (d) => String(d || '').replace(/[\\/]+$/, '').toLowerCase();
  async function ensureGitRepo(dir) {
    // The probe scratch directory is not a project; never repository it.
    if (!dir || pathKey(dir) === pathKey(PROBE_DIR) || gitChecked.has(dir)) return;
    gitChecked.add(dir);
    const result = await ensureRepo(dir, { log: app });
    if (!result.ok) app.warn(`git init skipped for ${dir}: ${result.error}`);
    // A new project has no `.git` when the state folder is created, so the
    // exclusion is written here, once the repository exists.
    if (result.ok) ignoreProjectState(dir);
  }

  // Scan a finished turn once: its tool calls go into the census, a
  // still-unnamed session gets its name, and a project folder without git gets
  // a repository.
  async function afterTurn(sessionId, type) {
    try {
      const messages = await engine.getMessages(sessionId);
      let session = null;
      try { session = await engine.getSession(sessionId); } catch { /* gone */ }
      if (type === EV.executionSucceeded && session?.directory) {
        ensureGitRepo(session.directory).catch(() => {});
      }
      // A private project is not counted: the census is a trace outside the folder,
      // and its own log line would name the session (15 Nov). The rest of the turn's
      // checks still run.
      const privateProject = isPrivateDir(session?.directory);
      const added = privateProject ? 0 : toolStats.recordMessages(messages, {
        // A session created without an explicit model reports none until later;
        // fall back to the Architect's stored choice so the census stays
        // per-model. A non-default thinking variant is part of the identity
        // here: `#max` and `#low` are different configurations of one model.
        model: session?.model
          ? session.model + (session.variant && session.variant !== 'default' ? `#${session.variant}` : '')
          : getConfig().roles?.architect?.ref || '(engine default)',
        agent: session?.agent || '(default)',
        sessionId,
      });
      if (added) {
        const snap = toolStats.snapshot();
        toolStatsLog.info(
          `census +${added} call(s) in ${sessionId}; running total ${snap.total} (${snap.failed} failed)`,
        );
      }
      // The plan is written during the turn, so a finished turn is when it
      // changed — and this is the only place that notices with no UI open.
      if (session?.directory) logPlanState(readPlan(session.directory), app);
      // And every turn's tool calls are checked against the harness: a write or an
      // edit that names a file inside it is reported here, with the session that
      // made it. The messages are already in hand, so this costs nothing.
      guard.checkTurn({ sessionId, messages, label: `turn finished (${type})` });
      // A timer the turn set (src/mcp/timer-server.js). The call is the record, and
      // this is the one place a finished turn is already read — so the wake is armed
      // here for free.
      //
      // Any way the turn ended counts, not only a clean one: a model that asked to be
      // woken and was then stopped (or whose provider failed) still meant it, and its
      // card still promises a wake. Arming only on success is how the 13 Dec loop
      // lost its last timer — the operator pressed Stop, the call was never read, and
      // the model woke to nothing. A session that is really gone is refused when the
      // wake is due (`retired`), which is a better place to judge it: the turn just
      // ended, so a session deleted a second ago is the only case that matters and
      // `fire` already answers it.
      timers.observe(sessionId, messages, {
        dir: session?.directory || '',
        internal: session?.internal === true,
      });
      // A finished turn is where the Architect's requests for work are
      // picked up. Nothing is awaited: the worker reports back on its own.
      await runner.handleTurn(sessionId, messages);
    } catch (err) {
      toolStatsLog.warn(`census skipped for ${sessionId}: ${err.message}`);
    }
  }

  // How long a step waits for its first token, per session.
  //
  // This is the number that answers "is the provider slow, or are we?" — and
  // until now nothing measured it, which is why two five-minute silences on 23 Oct
  // had to be reconstructed from timestamps hours later. A step that opens and then
  // produces nothing is the provider holding the request: the engine logs no retry,
  // no error, and no other traffic in between, so there is nothing else it can be.
  // Logged only when it is slow enough to matter, so the console stays readable.
  const stepClock = new Map();
  const FIRST_TOKEN_WARN_MS = 20000;
  function watchFirstToken(ev) {
    const sid = ev.sessionId;
    if (ev.type === EV.stepStarted) {
      stepClock.set(sid, { at: Date.now(), told: false });
      return;
    }
    if (/\.(text|reasoning)\.delta$/.test(ev.type)) {
      const clock = stepClock.get(sid);
      if (!clock || clock.told) return;
      clock.told = true;
      const waited = Date.now() - clock.at;
      if (waited >= FIRST_TOKEN_WARN_MS) {
        app.warn(
          `${sid}: the model took ${Math.round(waited / 1000)}s to say anything. ` +
            `That is the provider holding the request, not this harness - nothing is retried or waited on in between.`,
        );
      }
      return;
    }
    if (ev.type === EV.stepEnded || turnEnded(ev.type)) {
      stepClock.delete(sid);
    }
  }

  engine.on('event', (ev) => {
    const type = ev?.type;
    if (!ev?.sessionId) return;
    // Stop watches the stream for the boundary it cuts at: a new step, a retry the
    // engine scheduled for itself, or a turn that ended. It is the only thing that
    // knows an interrupt during the engine's backoff does nothing.
    api.onEngineEvent?.(ev);
    // A blocking permission request is judged before anything else: the engine
    // is holding a tool until someone answers. The gate also sees the tool
    // events, because a shell ask carries no `source.id` and needs the call it
    // blocks to name the chip.
    permissionGate.observe(ev);
    permissionGate.handle(ev);
    watchFirstToken(ev);
    // A retired worker is a run that is over. The engine can still deliver a note
    // queued as its last turn ended (a refusal, a nudge), and that starts a turn of
    // its own with nobody watching — on 4 Nov it ran beside the Architect's next
    // run for 27 minutes, two conversations alternating on one local model. Cut it
    // the moment it starts.
    if (type === EV.executionStarted && runner.retired?.(ev.sessionId)) {
      engine.interrupt(ev.sessionId).catch(() => { /* already gone */ });
      app.warn(`cut a retired worker session that started again: ${ev.sessionId}`);
    }
    if (turnEnded(type)) {
      // The turn is over: whatever local server it held is free for the next one. This
      // is the one release point, so a turn that was stopped or failed cannot leave a
      // server owned by nobody (20 Nov).
      localLease.releaseSession(ev.sessionId);
      const endedSession = ev.sessionId;
      afterTurn(endedSession, type)
        .then(async () => {
          // Session-level execution events do not always carry a location; the
          // session record is the authority for which project just paused.
          let dir = String(ev.directory || '');
          if (!dir) {
            try {
              dir = String((await engine.getSession(endedSession))?.directory || '');
            } catch { /* no session left: no project to settle */ }
          }
          if (!dir) return;
          const key = projectDirKey(dir);
          const workerTurn = Boolean(key && projectArchitect.has(key) && projectArchitect.get(key) !== endedSession);
          if (workerTurn) return;
          if (type === EV.executionFailed) settleProject(dir, { error: true });
          else if (type === EV.executionSucceeded) settleProject(dir);
        })
        .catch((err) => app.warn(`could not settle turn end for ${endedSession}: ${err.message}`));
    }
  });

  // Two kinds of unfinished delegation survive a restart, and they need opposite
  // treatment. A request no turn ever read is still in the transcript, answered
  // "Queued": read it and run it. A request that *was* read started a worker, and
  // the process died before its result was written: nothing is running now, so
  // close it, put the task back to todo, and tell the Architect — otherwise it
  // waits for a worker that no longer exists. Close first, so the transcript pass
  // cannot mistake an interrupted run for a queued one.
  {
    const t = setTimeout(async () => {
      const dirs = projects.list().filter((p) => p.exists).map((p) => p.directory);
      try {
        const closed = await runner.recoverInterrupted(dirs);
        if (closed) app.warn(`closed ${closed} run${closed === 1 ? '' : 's'} interrupted by a restart`);
      } catch (err) {
        app.warn(`could not close interrupted runs: ${err.message}`);
      }
      try {
        const n = await runner.recoverStops(dirs);
        if (n) app.warn(`held ${n} project${n === 1 ? '' : 's'} whose last run was stopped by the operator`);
      } catch (err) {
        app.warn(`could not restore stopped projects: ${err.message}`);
      }
      try {
        const n = await runner.recoverDelegations(dirs);
        if (n) app.warn(`picked up ${n} delegation${n === 1 ? '' : 's'} no turn had read`);
      } catch (err) {
        app.warn(`could not check for unread delegations: ${err.message}`);
      }
      try {
        const n = await runner.recoverLostReports(dirs);
        if (n) app.warn(`replayed ${n} report${n === 1 ? '' : 's'} whose wake was lost`);
      } catch (err) {
        app.warn(`could not replay unread reports: ${err.message}`);
      }
      // A timer set before the restart is still owed. Overnight waits are the
      // point of the tool, so one that came due while Synapse was off is delivered
      // late rather than forgotten — a wake hours old is still a wake, an old one is
      // noise (src/timers.js drops it).
      try {
        const n = await timers.boot();
        if (n) app.info(`re-armed ${n} timer${n === 1 ? '' : 's'} after the restart`);
      } catch (err) {
        app.warn(`could not re-arm the timers: ${err.message}`);
      }
    }, 5000);
    t.unref?.();
  }

  // Record the live catalog once the engine is up. Metadata is free; the
  // toolset discovery is the part that costs a turn, and that only happens when
  // the operator selects a model.
  if (engine.status().ready) {
    // An empty catalog is not a fact until it has been asked twice: a newer engine
    // builds its provider registry after it reports ready, and the first read on 2.4.5
    // came back empty while the same call a second later listed 171 models (5 Dec).
    (async () => {
      // The engine says it is ready before it has registered the providers from its config:
      // measured 6 Dec, `/api/model` answered with an empty list a second after "engine
      // ready", and the boot line read "catalog: 0 model(s)". Wait for the providers this
      // config declares, not merely for a non-empty list — a catalog with the built-in pair
      // in it is just as unfinished as an empty one.
      const expected = configuredProvidersWithModels(getConfig());
      let list = await engine.listModels().catch(() => null);
      for (let attempt = 0; attempt < 20; attempt += 1) {
        if (list && !missingProviders(list, expected).length) break;
        await new Promise((r) => setTimeout(r, 400));
        list = await engine.listModels().catch(() => list);
      }
      if (!list) {
        app.warn('model cache refresh failed: the engine did not list its models');
        return;
      }
      const changed = modelCache.record(list);
      // One line on the console every launch: which catalog this engine is
      // serving, so a stale model list is visible without opening a log.
      app.info(`catalog: ${list.length} model(s) from engine ${engine.status().version || '?'}`);
      if (!list.length) {
        app.warn('the engine lists no models at all — check Settings → Providers; it may still be building its registry, or its config may be unreadable');
      }
      if (changed) app.info(`model cache: ${changed} model(s) recorded or updated`);
    })();
  }

  // ── remote access (LAN) ──────────────────────────────────────
  // Off at every start, whatever the file said. It used to be restored from the
  // config: the listener came up bound to 0.0.0.0, the switch showed on, and the
  // LAN still could not reach it — toggling off and on was what actually opened
  // the door (29 Oct). A token-protected door should not open itself either, so
  // the operator switches it on after the server is up.
  if (currentConfig.server.remote) {
    try {
      currentConfig = applyConfig({ ...currentConfig, server: { ...currentConfig.server, remote: false } });
      app.info('remote access reset to off at start — switch it on when the LAN needs it');
    } catch (err) {
      // A read-only config still starts: the listener stays on loopback, which is
      // the safe half of this, and the operator is told the file did not change.
      currentConfig = { ...currentConfig, server: { ...currentConfig.server, remote: false } };
      app.warn(`remote access reset in memory; the config could not be written: ${err.message}`);
    }
  }
  // The token is a password for this PC, so it lives in data\, not the config.
  // The listener stays on loopback until STATUS > Remote Access is switched on.
  const remoteToken = createRemoteToken({ file: REMOTE_TOKEN_FILE, logger });
  const remote = {
    token: remoteToken,
    enabled: () => Boolean(currentConfig.server.remote),
    bindHost: () => (currentConfig.server.remote ? '0.0.0.0' : currentConfig.server.host),
    status: (local = false) => {
      const port = currentConfig.server.port;
      const addresses = lanAddresses().map((entry) => entry.address);
      const url = addresses.length ? `http://${addresses[0]}:${port}` : null;
      // The name is what the operator reads out to the other machine; the address
      // is the fallback when a network does not resolve it. Both are in the answer,
      // so a page opened later can say either without another request.
      const host = machineName();
      const namedUrl = host ? `http://${host}:${port}` : null;
      return {
        enabled: Boolean(currentConfig.server.remote),
        port,
        host,
        url,
        namedUrl,
        addresses,
        // The token is a password. Only the PC itself may be given it; a LAN
        // client gets null and types it into the login page.
        token: local ? remoteToken : null,
      };
    },
  };
  const onRemote = async (enabled) => {
    currentConfig = applyConfig({ ...currentConfig, server: { ...currentConfig.server, remote: Boolean(enabled) } });
    const state = remote.status(true);
    app.info(`remote access ${state.enabled ? 'on' : 'off'}${state.enabled && state.url ? ` — ${state.url}` : ''}`);
    if (state.enabled && !state.url) app.warn('remote access is on, but no private LAN address was found');
    return state;
  };

  // ── http ─────────────────────────────────────────────────────
  const power = createPowerKeeper({ logger, file: path.join(DATA_DIR, 'wakelock.txt') });
  powerKeeper = power;
  // The lock is a standing choice, so it comes back with the server. If the PC was
  // told to stay awake, it stays awake across a restart too.
  power.apply(currentConfig.automation);
  const api = createApi({
    getConfig,
    // The boot's model-list answer, so the page can name the providers that did not
    // reply and the operator knows which lists are the old ones.
    providerSync: () => providerSync,
    applyConfig,
    power,
    engine,
    logger,
    getBootError: () => bootError,
    projects,
    toolStats,
    probe,
    modelCache,
    traceReasons,
    inspectModel,
    probeDir: PROBE_DIR,
    runs: runner,
    desk,
    localLease,
    resourceArbiter,
    // A folder being cleared takes its sessions with it, and a wake is addressed to
    // a session: the timer goes with them, before the wake can start a turn in a
    // conversation the operator just deleted.
    dropTimers: (dir) => timers.dropDir(dir),
    dropTimer: (sessionId) => timers.drop(String(sessionId || ''), 'the conversation is gone'),
    listTimers: () => timers.state(),
    cancelTimer: (sessionId, callId) => timers.cancel(sessionId, callId),
    addTimerNote: (sessionId, callId, note) => timers.addNote(sessionId, callId, note),
    synapseUpdate,
    engineUpdate,
    // Settings > Save Changes offers a restart, so the server can hand its own
    // relaunch to the app that supervises it — one restart path, one set of exit
    // codes. See restartSelf above and docs/notes/desktop-app.md.
    restart: restartSelf,
    // Tray > Stop Server. Graceful: the engine is stopped by shutdown(), never
    // left behind for a kill to orphan.
    stopSelf: requestShutdown,
    // The timed shutdown's final act. `shutdown /s` is Windows' own, needs no
    // administrator, and gives the session the usual warning the OS prints — the
    // 20-second countdown the operator sees is Synapse's, not the system's.
    pcShutdown: () => {
      if (process.platform !== 'win32') {
        return { ok: false, error: 'Only a Windows PC can be turned off from here.' };
      }
      try {
        // `/f` is deliberate. Without it, one application that vetoes its
        // WM_QUERYENDSESSION — a browser with a half-filled form, an editor with
        // unsaved work — puts Windows on the "these apps are preventing shutdown"
        // screen, and an unattended machine simply stays on. On 9 Nov the countdown
        // ran eight times between 05:32 and 07:56 and every one was vetoed. The
        // operator asked for the machine to go off when the work is done; that is
        // worth more than another app's unsaved buffer, and they can turn the
        // feature off if it is not.
        const child = spawn('shutdown', ['/s', '/t', '0', '/f'], {
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe'],
          detached: true,
        });
        let stderr = '';
        child.stderr?.on('data', (buf) => {
          stderr += String(buf);
        });
        child.on('error', (err) => app.warn(`could not ask Windows to shut down: ${err.message}`));
        child.on('exit', (code) => {
          // A refused shutdown exits non-zero and says why; silence from this line
          // is how the countdown "succeeded" for two hours without the PC going off.
          if (code) app.warn(`shutdown exited ${code}${stderr.trim() ? `: ${stderr.trim()}` : ''}`);
        });
        child.unref();
        app.info('powering the PC off: the Architect finished and the timer ran out');
        return { ok: true };
      } catch (err) {
        return { ok: false, error: `Could not ask Windows to shut down: ${err.message}` };
      }
    },
    notify: (ev) => http?.broadcast({ ...ev, ts: Date.now() }),
    permissionLog,
    permissionGate,
    permissionMemory,
  });
  // The timer store's watcher is a deferred call into this object (see above).
  apiRef = api;

  // Auto-Answer's questions half. Forms have no event Synapse sees, so one sweep
  // every five seconds asks the engine what is waiting; a closed browser cannot
  // stop it. The timer is unref'd so it never keeps the process alive, and the
  // tick is cheap when nothing is pending (one local list call).
  const answerTimer = setInterval(() => {
    Promise.resolve(api.autoAnswerTick?.()).catch((err) => {
      bootLog.warn(`auto-answer tick failed: ${err.message}`);
    });
  }, 5000);
  answerTimer.unref?.();

  // Messages that were waiting for a busy local server when the app stopped: they are
  // in `data\queued-sends.json`, and this is the moment there is an engine to send them
  // to. A restart used to erase them without a trace (21 Nov).
  api
    .resumeQueuedSends?.()
    .then((count) => {
      if (count) bootLog.info(`resumed ${count} message(s) that were waiting for the local server`);
    })
    .catch((err) => bootLog.warn(`could not resume queued messages: ${err.message}`));

  // Auto-Shutdown: one sweep every ten seconds. The idle delay inside it is in
  // minutes, so ten seconds is fine enough to notice the machine going quiet —
  // and it keeps the check off the request path.
  const autoShutdown = createAutoShutdown({
    engine,
    api,
    logger,
    getConfig,
  });
  const shutdownTimer = setInterval(() => {
    Promise.resolve(autoShutdown.tick()).catch((err) => {
      bootLog.warn(`auto-shutdown tick failed: ${err.message}`);
    });
  }, 10_000);
  shutdownTimer.unref?.();

  http = createServer({
    api,
    engine,
    logger,
    config: getConfig(),
    remote,
    onRemote,
  });
  await http.listen(remote.bindHost());

  // One release check at boot, cached for six hours: the chip has to know before
  // the operator opens anything. It never downloads on its own.
  synapseUpdate
    .check({ online: true, maxAgeMs: 6 * 60 * 60 * 1000 })
    .then((update) => http?.broadcast({ kind: 'synapse-update', update, ts: Date.now() }))
    .catch((err) => app.warn(`synapse update check failed: ${err.message}`));

  const url = `http://${currentConfig.server.host}:${currentConfig.server.port}`;
  app.info(`UI ready at ${url}`);
  if (currentConfig.server.remote) {
    const state = remote.status(true);
    app.info(`remote access: on${state.url ? ` — ${state.url}` : ' (no private LAN address found)'}`);
  }
  app.info('----------------------------------------------');

  // Every local server's loaded windows, asked again now that the page is up. Boot
  // asks before the engine starts, and a runtime that was still waking up answered
  // nothing — the config, the card and the picker then keep the number from the last
  // time that model was loaded smaller. One request per server (8 Nov).
  const correctWindows = () =>
    api
      .refreshWindows()
      .then((changes) => {
        for (const c of changes) {
          app.info(`${c.ref}: ${c.to} tokens loaded by the server (was ${c.from || 'nothing'}) - the window has been corrected`);
        }
      })
      .catch((err) => app.warn(`could not re-measure the local models: ${err.message}`));
  setTimeout(correctWindows, 1500).unref?.();
  // And once a minute after that. A model reloaded in LM Studio (or whatever serves
  // it) is the one thing that changes a window while Synapse runs, and the numbers
  // have to follow it without anyone re-picking a model — which is exactly the case
  // five fixes kept missing. A server that is off answers nothing, so this is silent
  // by default; it speaks only when a number actually changed (8 Nov).
  const windowWatch = setInterval(correctWindows, 60_000);
  windowWatch.unref?.();

  // Disk housekeeping, once the page is up so it never delays a boot: an applied
  // update leaves ~1.1 GB of staging behind, and `dist` keeps every release zip
  // (196 MB each). See housekeeping.js for exactly what it may and may not touch.
  setTimeout(() => {
    try {
      // `dist` keeps every release zip and an applied update leaves staging behind; the
      // temp folder holds a compiler's debris. There is no shared scratch to sweep any
      // more: a project's scratch dies with the project (see housekeeping.js).
      const report = housekeeping.run();
      if (report.removed) {
        app.info(`housekeeping: ${report.removed} item(s), ${Math.round(report.bytes / (1024 * 1024))} MB freed`);
      }
    } catch (err) {
      app.warn(`housekeeping failed: ${err.message}`);
    }
  }, 2000).unref?.();

  // And the temp folder again, every half hour: a compiler's intermediates, a render's
  // throwaway profile, a tool that wrote to %TEMP% and left it. It cannot run at boot
  // only — this app stays up for days — and it never touches a project's scratch, which
  // is inside the project and swept by the run that made it.
  const tempWatch = setInterval(() => {
    try {
      const r = housekeeping.sweepTemp({ olderThanMs: 6 * 60 * 60 * 1000 });
      if (r.removed) {
        app.info(`housekeeping: ${r.removed} temp item(s), ${Math.round(r.bytes / (1024 * 1024))} MB`);
      }
    } catch (err) {
      app.warn(`temp sweep failed: ${err.message}`);
    }
  }, 30 * 60 * 1000);
  tempWatch.unref?.();

  if (currentConfig.server.openBrowser && process.env.SYNAPSE_SUPERVISED !== '1') openBrowser(url);
}

// Windows' default browser here is Brave, and touching Brave resets the operator's
// extensions, cookies and settings (docs/notes/web-reading.md). `start <url>` asks
// the default browser, so the page is opened in Edge by its full path — or not at
// all. A browser we did not choose is worse than no browser.
const EDGE_PATHS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

function openBrowser(url) {
  if (process.platform !== 'win32') {
    bootLog.warn('not opening the page: only Edge on Windows is opened, never the default browser');
    return;
  }
  const edge = EDGE_PATHS.find((file) => {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });
  if (!edge) {
    bootLog.warn('not opening the page: Edge is not installed, and Brave is never used');
    return;
  }
  try {
    spawn(edge, [url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch (err) {
    bootLog.warn(`could not open Edge: ${err.message}`);
  }
}

/**
 * Relaunch Synapse — the button in Settings > Save Changes.
 *
 * Under the desktop app (`SYNAPSE_SUPERVISED=1`) this process does not relaunch
 * itself: it exits with **code 2**, which is the app's signal to start a new one.
 * The app is what holds the window and the tray icon across the restart, and it is
 * the only launcher — there is no script to fall back to. Started by hand instead,
 * the honest answer is that a second start is the operator's to do.
 */
function restartSelf() {
  if (process.env.SYNAPSE_SUPERVISED !== '1') {
    bootLog.warn('restart refused: this process was not started by Synapse.exe');
    return { ok: false, error: 'Restarting is the app\'s job. Close this and start Synapse.exe again.' };
  }
  bootLog.info('restart requested from the UI - exiting so the app can start a new one');
  // Let the HTTP response reach the browser before this process goes down.
  setTimeout(() => shutdown('restart', 2), 600);
  return { ok: true };
}

/**
 * Stop because the app asked (tray > Stop Server). Exit code 0 is read as
 * "stopped on purpose", so the app does not treat it as a crash.
 */
function requestShutdown() {
  bootLog.info('stop requested from the app');
  setTimeout(() => shutdown('app stop', 0), 400);
  return { ok: true };
}

let shuttingDown = false;
async function shutdown(signal, code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  const app = logger.channel('app');
  app.info(`${signal} received, shutting down...`);
  try { await http?.close(); } catch { /* ignore */ }
  try { powerKeeper?.stop(); } catch { /* the child exits with its owner anyway */ }
  try { await engine?.stop(); } catch { /* ignore */ }
  try { fs.rmSync(PID_FILE, { force: true }); } catch { /* ignore */ }
  app.info('Synapse stopped.');
  process.exit(code);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
// The console is a pipe the shell owns, and it closes it when it stops this server.
// A log line written into the closed pipe raises EPIPE, which arrived here as an
// uncaught exception at every restart ("broken pipe, write"). Nobody is listening by
// then and the file log already has the line, so the pipe's error is swallowed; a
// real console failure is logged instead of thrown (8 Nov).
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (err) => {
    if (err?.code === 'EPIPE') return;
    try {
      logger.channel('app').warn(`console write failed: ${err.message}`);
    } catch {
      /* the logger has nowhere left to write either */
    }
  });
}
process.on('uncaughtException', (err) => logger.channel('app').error(`uncaught exception: ${err.stack || err.message}`));
process.on('unhandledRejection', (reason) => logger.channel('app').error(`unhandled rejection: ${reason}`));

main().catch((err) => {
  logger.channel('app').error(`fatal: ${err.stack || err.message}`);
  process.exit(1);
});
