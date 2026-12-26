// OpenCode engine adapter.
// Talks to the genuine `opencode serve` HTTP API + event stream over Basic auth.
// Nothing here is OpenCode-specific outside this file — swap this module to
// replace the engine.
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  Engine,
  classifyEvent,
  normalizeMessage,
  normalizeModel,
  normalizeSession,
  parseModelRef,
} from './base.js';
import { ROOT, TEMP_DIR, SEARCH_SERVER, DELEGATE_SERVER, LEASE_SERVER, TIMER_SERVER, SCREEN_SERVER, GIT_SERVER, PROCESS_SERVER, BROWSER_SERVER, SKILL_SERVER, IMAGEGEN_SERVER, ENGINE_PID_FILE, SKILLS_DIR, READ_BEFORE_EDIT_PLUGIN, WINDOWS_UTF8_PLUGIN, TIMER_STOP_PLUGIN, VENDOR_ENGINE } from '../paths.js';
import { providerApiKey } from '../config.js';
import { vacuumStore } from '../engine-store.js';
import { purgeProjectTraces } from '../engine-project-purge.js';

const ENGINE_USERNAME = 'opencode';
// A dead engine connection must not hold a workflow for ever. Every control
// request is short (prompts and synthetic messages are admitted, not waited on);
// 30s is many times a local answer and short enough that a poisoned keep-alive
// socket surfaces as an error the caller can retry.
const ENGINE_REQUEST_TIMEOUT_MS = 30_000;
// What the engine reports as a model's output limit when a provider entry carries
// no limit at all (measured: a custom provider with no `limit` gets context 200,000
// and output 32,000). Written beside a measured context so the pair is valid and the
// generation cap stays exactly what it already was.
const ENGINE_DEFAULT_OUTPUT = 32000;
/** Does this path exist? A missing file is an answer, not a failure. */
function exists(p) {
  try { return fs.existsSync(p); } catch { return false; }
}

/** The drive or share a path lives on, which has to be here before anything is created. */
function rootExists(p) {
  try {
    const root = path.parse(p).root;
    return Boolean(root) && fs.existsSync(root);
  } catch { return false; }
}

/** Bytes under a file or folder; 0 when it cannot be read. */
function dirSize(target) {
  try {
    const stat = fs.statSync(target);
    if (!stat.isDirectory()) return stat.size;
    return fs.readdirSync(target, { withFileTypes: true }).reduce((n, e) => n + dirSize(path.join(target, e.name)), 0);
  } catch {
    return 0;
  }
}

/**
 * Delete the engine's snapshot store, given its XDG data home.
 *
 * `data/opencode/snapshot/global` is the engine's git-like copy of the files it
 * has touched: what its own "revert" uses. Nothing in Synapse reads it. Only the
 * children of `global` go — the folder itself stays, so the engine finds the
 * shape it expects and rebuilds on the next edit. Returns the bytes freed, and
 * never throws: a cleanup must not be able to stop an engine.
 */
export function reclaimSnapshotStore(dataHome, log = null) {
  const globalDir = path.join(String(dataHome || ''), 'opencode', 'snapshot', 'global');
  let freed = 0;
  try {
    if (!fs.existsSync(globalDir)) return 0;
    for (const entry of fs.readdirSync(globalDir, { withFileTypes: true })) {
      const target = path.join(globalDir, entry.name);
      freed += dirSize(target);
      fs.rmSync(target, { recursive: true, force: true });
    }
    if (freed > 0) log?.info?.(`engine snapshots: ${(freed / 1048576).toFixed(1)} MB reclaimed before start`);
  } catch (err) {
    log?.warn?.(`engine snapshots could not be reclaimed: ${err.message}`);
  }
  return freed;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class OpenCodeEngine extends Engine {
  constructor(config = {}, ctx = {}) {
    super(config, ctx);
    this.kind = 'opencode';
    this.cfg = config;
    this.log = ctx.logger.channel('engine');
    this.sessionLog = ctx.logger.channel('session');
    this.toolLog = ctx.logger.channel('tools');
    this.workspaceDir = ctx.workspaceDir;
    this.dataDir = ctx.dataDir;
    // The whole Synapse config, for the few decisions that are the harness's rather than
    // the engine's (SynaBrowse being switched on, for one).
    this.whole = ctx.whole || null;
    this.proc = null;
    this.password = '';
    this.base = '';
    this.ready = false;
    this.version = null;
    this._streamAbort = null;
    this._stopping = false;
    // The engine's compaction events do not all name the transcript message they
    // belong to: started carries inputID only for manual jobs, delta carries none,
    // and ended carries none. Remember the id from start so every event of that job
    // reaches Synapse with one `compactionId` the page can settle by, not by guessing
    // "the newest running row" (which is wrong when the row is not loaded yet).
    this._compactionIds = new Map();
  }

  // ── discovery ────────────────────────────────────────────────

  /** One warning per problem, not one per call: these are asked on every status read. */
  noteOnce(line) {
    this._noted ||= new Set();
    if (this._noted.has(line)) return;
    this._noted.add(line);
    this.log.warn(line);
  }

  resolveBinary() {
    const explicit = (this.cfg.binary || '').trim();
    // A configured path is a hint, not an instruction. On a copied folder it names the
    // machine the copy came from: the second PC inherited this install's path and could
    // not spawn an engine at all, because that file is not there.
    if (explicit && exists(explicit)) return explicit;
    if (explicit) this.noteOnce(`the runtime in the config (${explicit}) is not on this machine; using the copy that travels with the app`);
    const candidates = [];
    // A copy vendored with Synapse wins: it is the version this app was shipped
    // with, and it is the one that works on a machine with no npm at all.
    candidates.push(VENDOR_ENGINE);
    if (process.env.APPDATA) {
      candidates.push(path.join(process.env.APPDATA, 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'));
    }
    if (process.env.USERPROFILE) {
      candidates.push(path.join(process.env.USERPROFILE, '.opencode', 'bin', 'opencode.exe'));
    }
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', '@opencode', 'bin', 'opencode.exe'));
    }
    for (const c of candidates) {
      try { if (fs.existsSync(c)) return c; } catch { /* ignore */ }
    }
    return process.platform === 'win32' ? 'opencode.exe' : 'opencode';
  }

  resolveHome() {
    const configured = (this.cfg.home || '').trim();
    const fallback = path.join(this.dataDir, 'engine', 'opencode');
    // The root of the path is the test, not the folder: a home on a drive this machine
    // does not have would be *created* there, which is how a copy of this folder made a
    // `F:\dev\Synapse\data\engine` on a PC with no F: drive.
    const base = configured && rootExists(configured) ? configured : fallback;
    if (configured && base !== configured) this.noteOnce(`the engine home in the config (${configured}) is not on this machine; using ${fallback}`);
    return {
      base,
      config: path.join(base, 'config'),
      data: path.join(base, 'data'),
      state: path.join(base, 'state'),
      tmp: path.join(base, 'tmp'),
      passwordFile: path.join(base, 'password.txt'),
    };
  }

  resolvePassword(home) {
    if (this.cfg.password) return this.cfg.password;
    try {
      const existing = fs.readFileSync(home.passwordFile, 'utf8').trim();
      if (existing) return existing;
    } catch { /* not created yet */ }
    const pw = randomBytes(24).toString('base64url');
    fs.mkdirSync(home.base, { recursive: true });
    fs.writeFileSync(home.passwordFile, pw, 'utf8');
    return pw;
  }

  /**
   * Register Synapse's own MCP servers in the engine's isolated config. The
   * engine reads <XDG_CONFIG_HOME>/opencode/opencode.json, which is inside our
   * home, so this is self-contained and never touches the machine-wide config.
   *
   * This is how the local search reaches the models: the engine's built-in
   * `websearch` needs a provider key and answers HTTP 403 here, so we hand it a
   * working one instead. Any other config already in that file is preserved.
   */
  ensureEngineConfig(home) {
    const cfgFile = path.join(home.config, 'opencode', 'opencode.json');
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8') || '{}'); } catch { cfg = {}; }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};

    // Summaries written ahead of time (opencode 2.3.1's default) publish
    // `compaction.started` before any wait and `compaction.ended` when the already-written
    // summary is applied — a millisecond apart, describing the apply and not the work. That
    // is fine for a cloud model and wrong for a small local one, which pays the summary on
    // its own card in the middle of a turn. Which of the two this engine gets is decided by
    // the Architect's model when it starts (compactionBackground, resolved in the factory).
    // Asked again at every start, from the config on disk: switching the Architect between
    // a local and a cloud model takes effect when the engine next starts, not when the
    // setting was saved (9 Dec).
    // One switch for every model the engine serves: it has no per-model compaction
    // setting, so Multi's mixed roles share this. Written only when the harness says
    // (a test or a preview that says nothing keeps the engine's own default).
    const background = this.cfg.compactionBackground;
    if (typeof background === 'boolean') {
      cfg.compaction = {
        ...(cfg.compaction && typeof cfg.compaction === 'object' ? cfg.compaction : {}),
        background,
      };
    }

    // Rebuild the parts we own, so an older shape written by a previous version
    // cannot linger alongside the new one.
    const servers = { ...((cfg.mcp || {}).servers || {}) };
    delete servers.synapse;
    delete servers['synapse-search'];
    delete servers['synapse-delegate'];
    delete servers['synapse-lease'];
    delete servers['synapse-timer'];
    delete servers['synapse-screen'];
    delete servers['synapse-git'];
    delete servers['synapse-process'];
    delete servers['synapse-browser'];
    delete servers['synapse-skills'];
    delete servers['synapse-imagegen'];
    // A server that no longer exists: the plan became a file the Architect owns
    // (src/plans.js), so the entry must not linger pointing at a deleted file.
    delete servers['synapse-plan'];

    // Our search, unless the operator switched it off. This used to return early
    // from the whole function, which also cost them the model limit overrides
    // below — so the guard wraps the server, not the config write.
    if (this.cfg.localSearch !== false) {
      servers['synapse-search'] = {
        type: 'local',
        command: [process.execPath, SEARCH_SERVER],
        // Without this the engine exposes MCP tools through its code-mode tool as
        // `tools["synapse-search"].websearch`, and the model tries to call that
        // literal string as a tool name. Off, it is a normal tool.
        codemode: false,
      };
    }

    // How the Architect hands a plan task to the role that owns it. The request
    // is read back out of the transcript by the harness (see src/runs.js).
    servers['synapse-delegate'] = {
      type: 'local',
      command: [process.execPath, DELEGATE_SERVER],
      codemode: false,
    };

    // A worker's estimate of how long a long command will take. The call is a
    // receipt; the runner reads it from the transcript and holds the stall clock
    // off for that long (see the lease in src/runs.js).
    servers['synapse-lease'] = {
      type: 'local',
      command: [process.execPath, LEASE_SERVER],
      codemode: false,
    };

    // A model's own alarm: "wake me in ten minutes and tell me to check the
    // download". The call is the receipt; the harness reads it when the turn ends
    // and sends the wake itself (see src/timers.js).
    servers['synapse-timer'] = {
      type: 'local',
      command: [process.execPath, TIMER_SERVER],
      codemode: false,
    };

    // Reading the operator's desktop: what is open, and a picture of one window. Nothing
    // it does moves, raises or focuses a window (src/mcp/screen-server.js).
    servers['synapse-screen'] = {
      type: 'local',
      command: [process.execPath, SCREEN_SERVER],
      codemode: false,
    };

    // The Architect's rollback: put the project back to the point before the
    // newest failed run. It refuses while a run is live, and a clean run has no
    // checkpoint to restore.
    servers['synapse-git'] = {
      type: 'local',
      command: [process.execPath, GIT_SERVER],
      codemode: false,
    };

    // A process a model owns: start a server, read its log, stop it by the id —
    // the shell can launch one, but nobody owns it afterwards.
    servers['synapse-process'] = {
      type: 'local',
      command: [process.execPath, PROCESS_SERVER],
      codemode: false,
    };

    // Project skills: one server per session, in the project's own directory, so its
    // catalog is this project's .project/skills (and legacy .skills) and nothing else.
    // The engine's own skill tool stays global; this is the project-scoped counterpart.
    servers['synapse-skills'] = {
      type: 'local',
      command: [process.execPath, SKILL_SERVER],
      codemode: false,
    };

    // The image tool. Off unless the operator switches it on: it renders on their
    // ComfyUI and needs a model small enough to sit beside the renderer, so a harness
    // that offered it unasked would be spending someone's card.
    //
    // Read from `whole`, not `cfg`: `cfg` is this engine's own block (providers, ports,
    // skill paths), while `imagegen` is a harness setting at the root of the config. Read
    // from the wrong one, the switch is always undefined, the server is never registered,
    // and a model asking for a picture is told the tool does not exist (8 Dec).
    if (this.whole?.imagegen?.enabled === true) {
      servers['synapse-imagegen'] = {
        type: 'local',
        command: [process.execPath, IMAGEGEN_SERVER],
        codemode: false,
      };
    }

    // SynaBrowse: the harness's own browser. It ships with the app and is not a
    // switch: every session gets it, so a model never has to ask whether it exists.
    servers['synapse-browser'] = {
      type: 'local',
      command: [process.execPath, BROWSER_SERVER],
      codemode: false,
    };

    const legacyMcp = { ...(cfg.mcp || {}) };
    delete legacyMcp['synapse-search'];
    delete legacyMcp['synapse-delegate'];
    delete legacyMcp['synapse-lease'];
    delete legacyMcp['synapse-timer'];
    delete legacyMcp['synapse-screen'];
    delete legacyMcp['synapse-plan'];
    delete legacyMcp['synapse-skills'];
    delete legacyMcp.synapse;

    const next = {
      ...cfg,
      $schema: cfg.$schema || 'https://opencode.ai/config.json',
      // Synapse keeps its own file record in git and never uses the engine's
      // file undo. OpenCode's revert stage captures a workspace snapshot even
      // when files:false is passed, so it walks the project just to remove a
      // chat exchange and can overrun its 30-second request. With snapshots
      // off capture is a no-op: the revert still deletes the message suffix
      // and never touches files, even in a multi-gigabyte project.
      snapshots: false,
      // The engine's built-in search needs a provider key and answers HTTP 403
      // on this machine. Switching it off leaves exactly one search tool — ours
      // — so the model cannot pick the broken one by accident.
      websearch: false,
      // The engine also offers its own media generators. They call the engine's
      // built-in `opencode` image provider, which has no credential in this
      // isolated home (and would spend an external account if it did). Left on,
      // Code Mode's tool search offers generate_image beside Synapse's own
      // imagegen_create; the model calls the familiar native name first and
      // gets "Invalid credential" on the operator's screen. Synapse renders
      // pictures with its own local imagegen tools, never the engine's. Keep
      // unrelated experimental switches, pin these two off.
      experimental: {
        ...(cfg.experimental && typeof cfg.experimental === 'object' ? cfg.experimental : {}),
        image_generate: false,
        video_generate: false,
      },
      mcp: { ...legacyMcp, servers },
    };

    // A model may not overwrite a file without first reading the version it is
    // about to change, Windows PowerShell needs UTF-8 streams for Russian, Chinese
    // and other non-ANSI text, and a timer call must be the model's last tool call
    // so its turn ends and the wait can arm. All bundled local V2 plugins run inside
    // the engine's server. Keep every unrelated plugin the operator put here;
    // replace only the entries carrying our markers.
    const bundledPlugins = [
      { path: READ_BEFORE_EDIT_PLUGIN, managedBy: 'synapse.read-before-edit' },
      { path: WINDOWS_UTF8_PLUGIN, managedBy: 'synapse.windows-utf8' },
      { path: TIMER_STOP_PLUGIN, managedBy: 'synapse.timer-stop' },
    ];
    const plugins = (Array.isArray(cfg.plugins) ? cfg.plugins : []).filter((entry) => {
      if (typeof entry === 'string') {
        return !bundledPlugins.some((bundled) => path.resolve(entry) === path.resolve(bundled.path));
      }
      return !bundledPlugins.some((bundled) => entry?.options?.managedBy === bundled.managedBy);
    });
    for (const bundled of bundledPlugins) {
      plugins.push({
        package: bundled.path,
        options: { managedBy: bundled.managedBy },
      });
    }
    next.plugins = plugins;

    // Per-model limit overrides. The engine's catalog is conservative for some
    // free models: DeepSeek V4.1 Flash Free advertises 200k context, but the
    // backend serves the full 1,048,576 (boundary-tested — see AGENTS.md). The
    // override only changes the engine's local budgeting/compaction ceiling;
    // whatever the provider enforces still applies.
    const limits = this.cfg.modelLimits || {};
    const limitIds = Object.keys(limits);
    if (limitIds.length) {
      const providers = { ...(cfg.providers || {}) };
      const opencode = { ...(providers.opencode || {}) };
      const models = { ...(opencode.models || {}) };
      for (const id of limitIds) {
        const existing = models[id] || {};
        models[id] = { ...existing, limit: { ...(existing.limit || {}), ...limits[id] } };
      }
      opencode.models = models;
      providers.opencode = opencode;
      next.providers = providers;
    }

    // How much conversation survives a compaction verbatim. The engine's own
    // summary is written from a template baked into its binary and cannot be made
    // shorter — but the tail it carries over can, and that tail is most of what
    // the prompt is after a compaction. Left at 0, this key is not written at all
    // and the engine keeps its 15,000-token default.
    const keep = Number(this.cfg.compactionKeepTokens) || 0;
    if (keep > 0) {
      next.compaction = { ...(cfg.compaction || {}), keep: { tokens: keep } };
    }

    // Other model servers — a local LLM, a second vendor — declared in Synapse's
    // config and handed to the engine as OpenAI-compatible providers. The engine
    // reads `provider` (singular) for definitions and `providers` (plural) for
    // per-provider overrides; getting those two names the wrong way round is
    // silent, so both are written deliberately and only these keys are ours.
    const providers = Array.isArray(this.cfg.providers) ? this.cfg.providers : [];
    const registrable = providers.filter((p) => (p.models || []).length);
    // The `provider` map is ours to rebuild, like the MCP servers above: a
    // provider deleted (or renamed) in Settings must not keep its models in the
    // menu for ever because an older write left the definition on disk.
    const defs = {};
    for (const p of registrable) {
      const models = {};
      for (const m of p.models) {
        const context = Number(m.context) || 0;
        const output = Number(m.output) || 0;
        // A model's thinking levels are NOT written here. In a provider entry the engine's
        // schema allows `variants: { <id>: { disabled } }` only — an array of settings is
        // invalid there and could take the whole provider out. The effort list belongs in a
        // *model definition* (`capabilities.reasoning.effort`), which is a different config
        // section and still to be proven on 2.4.5 (measured against opencode.ai/config.json,
        // 5 Dec).
        models[m.id] = {
          name: m.name,
          // A provider model's `limit` is **all or nothing**: measured on 2.1.2 with
          // a scratch engine, a limit carrying `context` alone makes the engine skip
          // the entire provider ("skipped malformed recognized value"), so the model
          // never reaches the catalog and never appears on a role card. So both keys
          // are always written together, and an output the operator never chose gets
          // the engine's own default for a model it does not know — 32,000, which is
          // exactly what a provider with no limit at all reports, so nothing changes
          // except the context we actually measured.
          ...(context
            ? { limit: { context, output: output || ENGINE_DEFAULT_OUTPUT } }
            : {}),
        };
      }
      // The key travels as the engine's `apiKey`, resolved here rather than in
      // the engine: a missing variable is then a sentence in our log instead of
      // an unexplained 401 on the first turn. The value is never logged.
      const key = providerApiKey(p);
      if (key.missing) {
        this.log.warn(
          `${p.name || p.id}: ${key.source} is not set - its models will be refused until you set it and restart Synapse`,
        );
      }
      defs[p.id] = {
        npm: p.npm || '@ai-sdk/openai-compatible',
        name: p.name || p.id,
        options: { baseURL: p.baseURL, ...(key.key ? { apiKey: key.key } : {}) },
        models,
      };
    }
    // Written even when empty: that is how a provider the operator removed stops
    // being served. An absent `provider` key is the engine's own default state.
    if (Object.keys(defs).length) next.provider = defs;
    else delete next.provider;

    // Skills Synapse ships, plus any folder the operator adds.
    //
    // The engine also reads `~/.agents/skills` by default — that is where the
    // operator's own library lives, and it keeps working for every other app.
    // When a name exists in both, the *configured* copy is the one loaded
    // (measured on 2.0.30 with a distinct description in each copy, after a
    // restart), so Synapse uses what it ships while the global library stays put.
    const configured = Array.isArray(this.cfg.skillPaths) ? this.cfg.skillPaths.filter(Boolean) : [];
    const skillPaths = [SKILLS_DIR, ...configured.filter((p) => path.resolve(String(p)) !== SKILLS_DIR)];
    if (skillPaths.length) next.skills = { paths: skillPaths };
    else delete next.skills;

    // "Chat" mode is a deny-all permission ruleset on an ordinary session, not a
    // custom agent — see isChatSession() in base.js for why.
    delete next.agents;

    try {
      fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
      const body = `${JSON.stringify(next, null, 2)}\n`;
      const current = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : '';
      if (current !== body) {
        fs.writeFileSync(cfgFile, body, 'utf8');
        this.log.info(
          `engine config: ${this.cfg.localSearch === false ? 'search disabled' : 'local search registered'}` +
            `, built-in websearch and media generation disabled` +
            (skillPaths.length ? `, ${skillPaths.length} skill path(s)` : '') +
            (limitIds.length ? `, ${limitIds.length} model limit override(s)` : ''),
        );
      }
    } catch (err) {
      this.log.warn(`could not write the engine config: ${err.message}`);
    }
  }

  /**
   * Record the engine's PID so a restart can stop exactly this process.
   * Never match on process name — see ENGINE_PID_FILE in paths.js.
   */
  writeEnginePid() {
    try {
      if (this.proc?.pid) fs.writeFileSync(ENGINE_PID_FILE, String(this.proc.pid), 'utf8');
    } catch (err) {
      this.log.warn(`could not write the engine pid: ${err.message}`);
    }
  }

  clearEnginePid() {
    try { fs.rmSync(ENGINE_PID_FILE, { force: true }); } catch { /* ignore */ }
  }

  // ── lifecycle ────────────────────────────────────────────────

  /** Where this engine keeps its conversations, for the stopped-engine purge. */
  storeFile() {
    return path.join(this.resolveHome().data, 'opencode', 'opencode.db');
  }

  async start() {
    this._stopping = false;
    const binary = this.resolveBinary();
    const home = this.resolveHome();
    for (const d of ['config', 'data', 'state', 'tmp']) fs.mkdirSync(path.join(home.base, d), { recursive: true });
    fs.mkdirSync(this.workspaceDir, { recursive: true });

    this.password = this.resolvePassword(home);
    this.base = `http://${this.cfg.host}:${this.cfg.port}`;
    this.ensureEngineConfig(home);
    // The one moment the engine's database is closed and therefore rewritable: it is
    // about to be started, so nothing has it open. A rewrite is what gives back the
    // space that forgetting old conversations freed — SQLite would otherwise keep
    // those pages for reuse and the file would never come down (7 Nov).
    vacuumStore(path.join(home.data, 'opencode', 'opencode.db'), { log: this.log });

    const args = ['serve', '--port', String(this.cfg.port), '--hostname', this.cfg.host, ...(this.cfg.args || [])];
    // The vendored NuGet cache, when it exists. Workers build with `dotnet` inside
    // the engine's shells, and those inherit this environment — so a project builds
    // on a copied folder with no network, which is the whole point of vendoring it.
    // Absent, nothing is set and NuGet behaves normally.
    const nugetCache = path.join(ROOT, 'vendor', 'nuget-packages');
    // The Node that travels with Synapse, first on the engine's PATH. Workers run
    // the shipped skill scripts (`node ...\skills\...`) with a plain `node`; on a
    // machine where Node is not installed that is "not recognized", and the only
    // copy the model can find is the one under `bin\`, which the policy refuses as
    // private (4 Nov). The engine's children inherit this; the machine's PATH is
    // not touched.
    const nodeDir = path.join(ROOT, 'bin', 'node');
    const nodeThere = fs.existsSync(path.join(nodeDir, process.platform === 'win32' ? 'node.exe' : 'node'));
    // The private Git, on the same rule: a worker can run `git status` and `git
    // diff` on a machine that never installed Git, and the harness's own install
    // put it here. The machine's PATH is not touched.
    const gitDir = path.join(ROOT, 'bin', 'git', 'cmd');
    const gitThere = fs.existsSync(path.join(gitDir, 'git.exe'));
    // Where the .NET toolchain keeps its own debris: the first-run sentinel, the
    // CLI's home, its temp. Left unset, a `dotnet build` a worker runs writes them
    // wherever HOME pointed — on 10 Nov that was 258 MB of `.net` sitting in the
    // scratch root, which then looked like debris nobody owned. Inside `data\` it is
    // ours, it is one folder, and it is never mistaken for a project's. The operator
    // expects more .NET projects, so this is the normal case, not an edge one.
    const dotnetHome = path.join(ROOT, 'data', 'toolchain', 'dotnet');
    const env = {
      ...process.env,
      OPENCODE_SERVER_PASSWORD: this.password,
      XDG_CONFIG_HOME: home.config,
      XDG_DATA_HOME: home.data,
      XDG_STATE_HOME: home.state,
      TMPDIR: TEMP_DIR,
      ...(nodeThere || gitThere
        ? {
            PATH: [nodeThere ? nodeDir : '', gitThere ? gitDir : '', process.env.PATH || '']
              .filter(Boolean)
              .join(path.delimiter),
          }
        : {}),
      ...(fs.existsSync(nugetCache) ? { NUGET_PACKAGES: nugetCache } : {}),
      DOTNET_CLI_HOME: dotnetHome,
      DOTNET_NOLOGO: '1',
      DOTNET_CLI_TELEMETRY_OPTOUT: '1',
      DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1',
      // Python picks its stdout encoding from the locale, which on Windows is cp1252 when
      // the stream is a pipe — and a model that prints a check mark ("\u2713") kills its
      // own step with "charmap codec can't encode character '\u2713'" (15 Nov). The
      // engine reads our children's output as UTF-8, so tell Python its streams are UTF-8.
      // Only the streams: a script's own file encoding is its business.
      PYTHONIOENCODING: 'utf-8',
    };

    this.log.info(`engine binary: ${binary}`);
    this.log.info(`engine home:   ${home.base}`);
    this.log.info(`workspace:     ${this.workspaceDir}`);

    // The engine's own undo history: a copy of every file a model edits, under
    // XDG_DATA_HOME/opencode/snapshot. Synapse disables new snapshots in the
    // engine config and uses a revert only as a chat boundary (files:false);
    // the project's files and the harness git are the record. A store left by an
    // older build (347 MB by 30 Oct) only grows otherwise, so drop it while the
    // engine is down. The engine's file undo across restarts is not used. Never
    // allowed to block the start.
    this.reclaimSnapshots(home);

    this.proc = spawn(binary, args, {
      cwd: this.workspaceDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.writeEnginePid();
    this.proc.stdout?.on('data', (d) => this.log.debug('stdout: ' + String(d).trim()));
    this.proc.stderr?.on('data', (d) => this.log.debug('stderr: ' + String(d).trim()));
    this.proc.on('error', (err) => this.log.error(`failed to launch engine: ${err.message}`));
    this.proc.on('exit', (code, signal) => {
      this.ready = false;
      this.clearEnginePid();
      if (!this._stopping) this.log.error(`engine exited unexpectedly (code=${code} signal=${signal})`);
      this.emit('exit', { code, signal });
    });

    await this.waitReady(this.cfg.startTimeoutMs);
    this.connectStream();
    return this.status();
  }

  /**
   * Delete the engine's snapshot store, before it starts.
   *
   * See reclaimSnapshotStore above for what it is and why only `global`'s
   * children go. Returns the bytes freed, and never throws: a cleanup must not
   * be able to stop an engine.
   */
  reclaimSnapshots(home) {
    return reclaimSnapshotStore(home.data, this.log);
  }

  async waitReady(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let lastErr = null;
    while (Date.now() < deadline) {
      if (this.proc && this.proc.exitCode !== null) {
        throw new Error(`engine exited during startup (code ${this.proc.exitCode})`);
      }
      try {
        const info = await this.request('GET', '/api/info');
        this.version = info?.version || info?.data?.version || null;
        this.ready = true;
        this.log.info(`engine ready${this.version ? ' (v' + this.version + ')' : ''} at ${this.base}`);
        return;
      } catch (err) {
        lastErr = err;
        await sleep(400);
      }
    }
    throw new Error(`engine did not become ready within ${timeoutMs}ms${lastErr ? ': ' + lastErr.message : ''}`);
  }

  async stop() {
    this._stopping = true;
    try { this._streamAbort?.abort(); } catch { /* ignore */ }
    this._streamAbort = null;
    const proc = this.proc;
    this.proc = null;
    this.ready = false;
    this.clearEnginePid();
    if (!proc || proc.exitCode !== null) return;
    this.log.info('stopping engine...');
    if (process.platform === 'win32' && proc.pid) {
      await new Promise((resolve) => execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], () => resolve()));
    } else {
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    }
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 4000);
      proc.once('exit', () => { clearTimeout(t); resolve(); });
    });
  }

  status() {
    return {
      kind: 'opencode',
      ready: this.ready,
      version: this.version,
      endpoint: this.base || null,
      pid: this.proc?.pid ?? null,
      binary: this.resolveBinary(),
      home: this.resolveHome().base,
      workspace: this.workspaceDir,
    };
  }

  // ── transport ────────────────────────────────────────────────

  authHeader() {
    return 'Basic ' + Buffer.from(`${ENGINE_USERNAME}:${this.password}`).toString('base64');
  }

  async request(method, apiPath, body, { directory } = {}) {
    const headers = { authorization: this.authHeader() };
    const dir = directory || this.workspaceDir;
    if (dir) headers['x-opencode-directory'] = encodeURIComponent(dir);
    let payload;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(this.base + apiPath, {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(ENGINE_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new Error(`${method} ${apiPath} -> no answer within ${ENGINE_REQUEST_TIMEOUT_MS / 1000}s`);
      }
      throw err;
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
    if (!res.ok) {
      const detail = json?.error?.message || json?.message || (json?.error ? JSON.stringify(json.error) : text.slice(0, 300));
      throw new Error(`${method} ${apiPath} -> ${res.status}${detail ? ' ' + detail : ''}`);
    }
    return json;
  }

  // ── capabilities ─────────────────────────────────────────────

  async listModels() {
    const r = await this.request('GET', '/api/model');
    const data = Array.isArray(r?.data) ? r.data : [];
    return data.map(normalizeModel);
  }

  /** The model a session gets when it has no explicit selection. */
  async getDefaultModel() {
    const r = await this.request('GET', '/api/model/default');
    return r?.data ? normalizeModel(r.data) : null;
  }

  /** The skills the engine can see. Name and description only — the per-role
   *  picker needs nothing else, and a skill's folder is not the UI's business. */
  async listSkills() {
    const r = await this.request('GET', '/api/skill');
    const data = Array.isArray(r?.data) ? r.data : Array.isArray(r) ? r : [];
    return data
      .map((s) => ({
        name: String(s?.name || s?.id || '').trim(),
        description: String(s?.description || '').trim(),
        // The engine's own skills live inside its binary (`skill://browser/…`).
        // They describe the OpenCode desktop app; Synapse has its own toolset, so
        // the role picker does not offer them.
        builtin: String(s?.path || '').startsWith('skill://'),
      }))
      .filter((s) => s.name)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async listAgents() {
    const r = await this.request('GET', '/api/agent');
    const data = Array.isArray(r?.data) ? r.data : [];
    return data
      .filter((a) => !a.hidden)
      .map((a) => ({
        id: a.id || a.name || '',
        name: a.name || a.id || '',
        description: a.description || '',
        mode: a.mode || null,
        primary: a.mode === 'primary',
        raw: a,
      }));
  }

  // ── sessions ─────────────────────────────────────────────────

  async listSessions() {
    // The engine answers 50 by default. Synapse's own housekeeping — the permission
    // pass at boot and forgetting conversations whose project is gone — was therefore
    // looking at a tenth of the store: the database held 449 sessions and the list
    // said 50 (measured 7 Nov). Ask for the lot.
    const r = await this.request('GET', '/api/session?limit=1000');
    const data = Array.isArray(r?.data) ? r.data : [];
    return data.map(normalizeSession);
  }

  async getSession(sessionId) {
    const r = await this.request('GET', `/api/session/${encodeURIComponent(sessionId)}`);
    return normalizeSession(r?.data || {});
  }

  /**
   * Attach or replace one durable instruction entry on a session.
   *
   * This is the engine's own channel for standing context: per session, kept
   * across turns, and announced as an update at the next step boundary. Synapse
   * uses it to brief a role (which project, where the plan lives, what to do
   * with it) without prefixing text onto the operator's message — a prefix would
   * be part of the conversation and would show up in the transcript as if the
   * operator had typed it.
   *
   * The route is namespaced `experimental` upstream; it is the one place in
   * Synapse that knows that, which is exactly what the adapter is for.
   */
  async setInstruction(sessionId, key, value) {
    await this.request(
      'PUT',
      `/api/experimental/session/${encodeURIComponent(sessionId)}/instructions/entries/${encodeURIComponent(key)}`,
      { value },
    );
    return true;
  }

  async listInstructions(sessionId) {
    const r = await this.request(
      'GET',
      `/api/experimental/session/${encodeURIComponent(sessionId)}/instructions/entries`,
    );
    return Array.isArray(r?.data) ? r.data : [];
  }

  async clearInstruction(sessionId, key) {
    await this.request(
      'DELETE',
      `/api/experimental/session/${encodeURIComponent(sessionId)}/instructions/entries/${encodeURIComponent(key)}`,
    );
    return true;
  }

  async createSession({ title, model, agent, directory, permissions, metadata } = {}) {
    const target = directory || this.workspaceDir;
    const body = { location: { directory: target } };
    if (title) body.title = title;
    if (agent) body.agent = agent;
    // Free-form session metadata. Synapse uses it to mark its own scaffolding —
    // a worker session must be hidden from the rail even though it runs in the
    // project's directory, which is how real sessions are recognised.
    if (metadata && typeof metadata === 'object') body.metadata = metadata;
    // A session may be created with its own tool ruleset — that is how chat
    // mode (every tool denied) is expressed.
    if (Array.isArray(permissions) && permissions.length) body.permissions = permissions;
    const ref = parseModelRef(model);
    if (ref) body.model = ref;

    const r = await this.request('POST', '/api/session', body, { directory: target });
    const s = normalizeSession(r?.data || {});
    this.sessionLog.info(
      `session created id=${s.id} model=${ref ? `${ref.providerID}/${ref.id}` : '(default)'} ` +
        `variant=${ref?.variant || 'default'} agent=${agent || '(default)'} ` +
        `mode=${s.chat ? 'chat' : 'agents'} dir=${target}`,
    );
    return s;
  }

  /**
   * Switch the model and/or thinking effort of an existing session. The engine
   * accepts a Model.Ref — provider, model id and an optional variant — and
   * applies it to subsequent provider turns. Returns 204 with no body.
   */
  async switchModel(sessionId, model) {
    const ref = parseModelRef(model);
    if (!ref) throw new Error('a model reference is required');
    await this.request('POST', `/api/session/${encodeURIComponent(sessionId)}/model`, { model: ref });
    this.sessionLog.info(
      `model switched id=${sessionId} model=${ref.providerID}/${ref.id} variant=${ref.variant || 'default'}`,
    );
  }

  /**
   * Replace the session's permission ruleset. An empty array clears all rules
   * (delegation allowed — Multi); the Single ruleset denies the `subagent`
   * tool. The engine applies this to later turns of the same session, so the
   * mode can be flipped while it is open. Returns 204 with no body.
   */
  async updateSessionPermissions(sessionId, permissions) {
    const rules = Array.isArray(permissions) ? permissions : [];
    await this.request('PATCH', `/api/session/${encodeURIComponent(sessionId)}`, { permissions: rules });
    this.sessionLog.info(
      `permissions set id=${sessionId} mode=${rules.length ? 'single' : 'multi'} rules=${rules.length}`,
    );
  }

  /**
   * Replace the session's metadata. The engine keeps it as free-form JSON, which
   * is where Synapse stores its own per-session switches (`synapse.auto`,
   * `synapse.internal`) — durable, and they travel with the session. Returns 204
   * with no body.
   */
  async updateSessionMetadata(sessionId, metadata) {
    await this.request('PATCH', `/api/session/${encodeURIComponent(sessionId)}`, {
      metadata: metadata && typeof metadata === 'object' ? metadata : {},
    });
  }

  /**
   * Ask the engine to compact a session.
   *
   * "Durably admit a session compaction request. Steers by default: it runs at the
   * next step boundary instead of waiting behind queued prompts." — so this is a
   * queue entry, not a blocking call, which is what makes it safe to send from
   * inside a run. The summary replaces the transcript the model is sent; the
   * transcript itself is kept.
   */
  async compact(sessionId) {
    await this.request('POST', `/api/session/${encodeURIComponent(sessionId)}/compact`, {});
    this.sessionLog.info(`compact -> ${sessionId}`);
    return true;
  }

  /**
   * The newest page of a session's transcript, oldest first.
   *
   * `order` is not cosmetic: the engine applies `limit` **before** it sorts, so
   * `order=asc&limit=200` returns the *first* 200 messages — the oldest ones — and
   * a session that has ever exceeded 200 messages appears to stop dead at that
   * point. The Architect's session (1,800 messages) showed nothing newer than
   * 22:12 for three hours while the engine was working, because everything after
   * message 200 was outside the page. Ask for `desc` and put it back in order.
   *
   * 200 is enough for the tail this is used for (turn end, prompt size, the
   * compactions in hand); the oldest messages of a very long turn can fall off,
   * which the census and the trace both tolerate.
   */
  async getMessagesPage(sessionId, { limit = 200, order = 'desc', cursor = '' } = {}) {
    const query = [`limit=${encodeURIComponent(String(limit))}`];
    if (cursor) query.push(`cursor=${encodeURIComponent(cursor)}`);
    else query.push(`order=${encodeURIComponent(order)}`);
    const r = await this.request(
      'GET',
      `/api/session/${encodeURIComponent(sessionId)}/message?${query.join('&')}`,
    );
    const data = Array.isArray(r?.data) ? r.data : [];
    const messages = data.map(normalizeMessage);
    messages.sort((a, b) => (a.created || 0) - (b.created || 0));
    // The engine returns a cursor even for a one-message page, so the cursor alone
    // is not proof of an older page. A full page is; a short page is the start of
    // the timeline. Without this test, a brand-new project showed Load Earlier and
    // the click loaded nothing.
    const older = data.length >= limit ? r?.cursor?.next ?? null : null;
    return {
      messages,
      cursor: {
        previous: r?.cursor?.previous ?? null,
        next: r?.cursor?.next ?? null,
        // With `order=desc`, the engine puts the older page on `next`; a cursor
        // request continues in that same direction. Name it once for callers.
        older,
      },
    };
  }

  async getMessages(sessionId) {
    return (await this.getMessagesPage(sessionId)).messages;
  }

  /**
   * Withdraw a prompt that has not been delivered yet.
   *
   * The engine keeps an inbox per session: a `delivery: "steer"` prompt sits there until
   * the agent reaches its next step boundary, and only then becomes a message. The
   * documented delete is "cancel an inbox item that has not yet been delivered.
   * Unavailable items are a no-op" — so a 204 means either "cancelled" or "already read",
   * and the caller tells them apart by whether the echo arrives afterwards (12 Dec).
   */
  async cancelInbox(sessionId, inboxID) {
    const id = String(inboxID || '').trim();
    this.sessionLog.info(`inbox cancel -> ${sessionId}: ${id}`);
    await this.request(
      'DELETE',
      `/api/session/${encodeURIComponent(sessionId)}/inbox/${encodeURIComponent(id)}`,
    );
    return { ok: true };
  }

  /**
   * The engine's own undo boundary. Staging records where the conversation would
   * be cut; committing deletes that message and every one after it. `files: false`
   * is deliberate: Synapse removes the exchange from the chat, never the files the
   * turn wrote. The engine config disables snapshots, so staging does not walk
   * the workspace and succeeds in a project of any size.
   */
  async stageRevert(sessionId, messageID) {
    return this.request(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/revert/stage`,
      { messageID: String(messageID), files: false },
    );
  }

  async commitRevert(sessionId) {
    await this.request('POST', `/api/session/${encodeURIComponent(sessionId)}/revert/commit`);
    this.sessionLog.info(`revert committed ${sessionId}`);
    return true;
  }

  async clearRevert(sessionId) {
    await this.request('DELETE', `/api/session/${encodeURIComponent(sessionId)}/revert`);
    return true;
  }

  async prompt(sessionId, text, { files, delivery } = {}) {
    this.sessionLog.info(`prompt -> ${sessionId}: ${String(text).replace(/\s+/g, ' ').slice(0, 300)}`);
    const body = { text };
    // Measured on 2.1.2: the engine's inbox defaults to `steer` — the message
    // joins the running turn and is read at its next step — and `queue` holds it
    // until the turn ends. Only send the field when the caller chose one, so the
    // engine's own default stays the default.
    if (delivery) body.delivery = delivery;
    // An attachment is a `uri`, measured on 2.1.2 (the OpenAPI dump is older and
    // describes a `{data, mime, source}` shape the server now refuses with
    // `Missing key at ["files"][0]["uri"]`). A `data:` URI is accepted and keeps
    // the file in the message, so nothing is written to the project folder: the
    // operator attached a file to a sentence, not to the work list. A `file://`
    // URI works too and would need the bytes on disk first.
    if (Array.isArray(files) && files.length) {
      body.files = files.map((f) => {
        const mime = String(f.mime || 'application/octet-stream');
        return {
          uri: `data:${mime};base64,${String(f.data || '')}`,
          ...(f.name ? { name: String(f.name) } : {}),
        };
      });
      this.sessionLog.info(`prompt -> ${sessionId}: ${files.length} attachment(s)`);
    }
    return this.request('POST', `/api/session/${encodeURIComponent(sessionId)}/prompt`, body);
  }

  /**
   * Inject a synthetic message into a session. The engine describes it as
   * "durably admit synthetic session input and schedule execution", so unlike a
   * prompt it is not the operator speaking — it is the harness, and the
   * transcript keeps it as its own message type. This is how the Architect is
   * woken after a worker reports back, with nobody typing anything.
   */
  async synthetic(sessionId, text, { description } = {}) {
    const body = { text };
    if (description) body.description = description;
    // A channel that is not there used to throw *before* the request, and the caller's
    // `?.` made that silent: the refusal note was never sent, and the refusal looked
    // delivered (5 Dec). Logging a note must never be the reason a note does not arrive.
    this.sessionLog?.info?.(`synthetic -> ${sessionId}: ${String(description || text).slice(0, 200)}`);
    return this.request('POST', `/api/session/${encodeURIComponent(sessionId)}/synthetic`, body);
  }

  async interrupt(sessionId) {
    this.sessionLog.info(`interrupt -> ${sessionId}`);
    return this.request('POST', `/api/session/${encodeURIComponent(sessionId)}/interrupt`, {});
  }

  async replyPermission(sessionId, requestId, decision) {
    this.sessionLog.info(`permission ${sessionId}/${requestId} -> ${decision}`);
    return this.request(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
      { decision },
    );
  }

  async listPendingPermissions() {
    const r = await this.request('GET', '/api/permission/request');
    return Array.isArray(r?.data) ? r.data : [];
  }

  /** Pending requests for one session. Needed because the global list above is
   *  scoped to the engine's own location; a project session is a subfolder and is
   *  simply not in it. Verified 26 Oct: the global list was empty while this one
   *  returned the request that was blocking the turn. */
  async listSessionPermissions(sessionId) {
    const r = await this.request('GET', `/api/session/${encodeURIComponent(sessionId)}/permission`);
    return Array.isArray(r?.data) ? r.data : [];
  }

  /** Sessions the engine currently considers running — survives a Synapse restart. */
  async listActiveSessions() {
    const r = await this.request('GET', '/api/session/active');
    const data = r?.data && typeof r.data === 'object' ? r.data : {};
    return Object.keys(data);
  }

  /**
   * Forms: an agent can ask the operator for structured input, and the session
   * blocks until it is answered. Missing one stalls the session forever.
   */
  async listForms(sessionId) {
    const path = sessionId
      ? `/api/session/${encodeURIComponent(sessionId)}/form`
      : '/api/form';
    const r = await this.request('GET', path);
    return Array.isArray(r?.data) ? r.data : [];
  }

  /** Work admitted but not yet visible in the transcript: a queued send. */
  async listInbox(sessionId) {
    const r = await this.request('GET', `/api/session/${encodeURIComponent(sessionId)}/inbox`);
    return Array.isArray(r?.data) ? r.data : [];
  }

  async replyForm(sessionId, formId, answer) {
    this.sessionLog.info(`form reply ${sessionId}/${formId}`);
    return this.request(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}/reply`,
      { answer },
    );
  }

  // PATCH returns 204 with an empty body.
  async updateSessionTitle(sessionId, title) {
    await this.request('PATCH', `/api/session/${encodeURIComponent(sessionId)}`, { title: String(title) });
    this.sessionLog.info(`session renamed ${sessionId} -> ${title}`);
    return true;
  }

  async deleteSession(sessionId) {
    await this.request('DELETE', `/api/session/${encodeURIComponent(sessionId)}`);
    this.sessionLog.info(`session deleted ${sessionId}`);
    return true;
  }

  /**
   * Forget a deleted project inside the engine's store.
   *
   * The engine's DELETE removes a chat and its messages, but not the project row
   * that remembers the folder, and not the shell output written for it. Measured
   * 16 Nov: both survived a delete and were recovered by hand. Called by the
   * project delete once its sessions are gone, so nothing is still writing.
   */
  async forgetProject(dir) {
    const home = this.resolveHome();
    const result = await purgeProjectTraces({ dataDir: home.data, dir, log: this.log });
    if (result.projectRows || result.shells) {
      this.sessionLog.info(
        `project forgotten in the engine store: ${result.projectRows} row(s), ${result.shells} shell file(s)`,
      );
    }
    return result;
  }

  /**
   * Dispose the engine's cached services for a directory.
   *
   * The engine keeps a location loaded once it has served a turn there, and that
   * handle keeps the folder undeletable until the engine restarts. This is the
   * release: `DELETE /api/debug/location`, whose `location` parameter is a
   * deepObject (`location[directory]=…`). Verified: after this call the folder
   * deletes normally with the engine still running.
   */
  /**
   * Move a project, and its chats, to a new folder.
   *
   * The engine keeps a project row (its `canonical` path) and every session keeps its
   * own copy of the directory. The project moves through the API; the sessions carry
   * their own column, and the engine reads it per request — measured 12 Nov: the new
   * directory showed on the next GET, with no restart. Both live here because both are
   * the engine's shape, not the harness's.
   */
  async moveProject(from, to) {
    const oldDir = String(from || '');
    const newDir = String(to || '');
    if (!oldDir || !newDir) return { project: false, sessions: 0 };
    const key = (p) => String(p || '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
    let project = false;
    try {
      const list = await this.request('GET', '/api/project');
      const all = Array.isArray(list?.data) ? list.data : Array.isArray(list) ? list : [];
      const at = all.find((p) => key(p?.canonical || p?.worktree) === key(oldDir));
      if (at) {
        await this.request('PATCH', `/api/project/${encodeURIComponent(at.id)}`, { canonical: newDir });
        project = true;
      }
    } catch (err) {
      this.log?.warn?.(`could not move the project row to ${newDir}: ${err.message}`);
    }
    let sessions = 0;
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(path.join(this.resolveHome().data, 'opencode', 'opencode.db'));
      db.exec('pragma busy_timeout = 5000');
      // The engine stores a session's directory with forward slashes (measured 12 Nov),
      // while the registry speaks Windows paths. Both sides are compared normalised, and
      // the new value is written the way the engine writes it.
      const slash = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
      const run = db
        .prepare("update session_v2 set directory = ? where replace(lower(directory), '\\', '/') = ?")
        .run(slash(newDir), slash(oldDir).toLowerCase());
      sessions = Number(run?.changes || 0);
      db.close();
    } catch (err) {
      // The folder moved either way; a chat left pointing at the old path is reported,
      // never hidden.
      this.log?.warn?.(`the chats of ${oldDir} could not be moved: ${err.message}`);
    }
    return { project, sessions };
  }

  async evictLocation(directory) {
    const dir = String(directory || '');
    if (!dir) return false;
    const query = `location%5Bdirectory%5D=${encodeURIComponent(dir)}`;
    await this.request('DELETE', `/api/debug/location?${query}`);
    // The engine disposes the location's services asynchronously: the directory
    // handle drops a moment later, not by the time the call returns. Measured — an
    // immediate delete right after the evict still failed, and the same delete a
    // second later worked. So confirm the release against the engine's own list
    // rather than sleeping and hoping.
    const key = (p) =>
      String(p || '')
        .replace(/[\\/]+/g, '/')
        .toLowerCase()
        .replace(/\/+$/, '');
    const want = key(dir);
    for (let i = 0; i < 30; i += 1) {
      try {
        const list = await this.request('GET', '/api/debug/location');
        const dirs = (Array.isArray(list) ? list : list?.data || []).map((l) => key(l?.directory));
        if (!dirs.includes(want)) {
          this.log.info(`engine released location: ${dir}`);
          return true;
        }
      } catch { /* keep waiting */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    this.log.warn(`engine still lists ${dir} after eviction; the folder may stay locked`);
    return false;
  }

  /** One-shot completion inside a session's context; adds nothing to the transcript. */
  async generateText(sessionId, prompt) {
    const r = await this.request('POST', `/api/session/${encodeURIComponent(sessionId)}/generate`, { prompt: String(prompt) });
    return r?.data?.text || '';
  }

  // ── event stream ─────────────────────────────────────────────

  connectStream() {
    try { this._streamAbort?.abort(); } catch { /* ignore */ }
    const ac = new AbortController();
    this._streamAbort = ac;

    const run = async () => {
      let backoff = 1000;
      while (!this._stopping && !ac.signal.aborted) {
        try {
          const res = await fetch(this.base + '/api/event', {
            headers: { authorization: this.authHeader() },
            signal: ac.signal,
          });
          if (!res.ok || !res.body) throw new Error(`event stream HTTP ${res.status}`);
          this.log.info('event stream connected');
          backoff = 1000;

          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, idx).trim();
              buf = buf.slice(idx + 1);
              if (!line.startsWith('data:')) continue;
              const payload = line.slice(5).trim();
              if (!payload) continue;
              let ev;
              try { ev = JSON.parse(payload); } catch { continue; }
              this.handleEvent(ev);
            }
          }
        } catch (err) {
          if (ac.signal.aborted || this._stopping) return;
          this.log.warn(`event stream error: ${err.message}; retrying in ${backoff}ms`);
        }
        if (ac.signal.aborted || this._stopping) return;
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 15000);
      }
    };

    run().catch((err) => this.log.error('event stream loop crashed: ' + err.message));
  }

  handleEvent(ev) {
    const type = ev?.type || 'unknown';
    const sessionId =
      ev?.sessionID ||
      ev?.data?.sessionID ||
      ev?.data?.info?.sessionID ||
      ev?.data?.message?.sessionID ||
      null;
    const directory = ev?.location?.directory || ev?.data?.location?.directory || null;
    const kind = classifyEvent(type);
    let compactionId = '';
    if (type.startsWith('session.compaction.')) {
      const data = ev?.data || {};
      const fromEvent = /^evt_/.test(String(ev?.id || '')) ? `msg_${String(ev.id).slice(4)}` : '';
      if (type === 'session.compaction.started') {
        compactionId = String(data.inputID || fromEvent || '');
        if (sessionId && compactionId) this._compactionIds.set(sessionId, compactionId);
      } else if (type === 'session.compaction.ended' || type === 'session.compaction.failed') {
        compactionId = String(this._compactionIds.get(sessionId) || data.inputID || fromEvent || '');
        if (sessionId) this._compactionIds.delete(sessionId);
      } else if (type === 'session.compaction.delta') {
        compactionId = String(this._compactionIds.get(sessionId) || '');
      }
    }

    // The raw event stream is a firehose — 24,000 reasoning deltas in one day. It is
    // the first thing to look at when something is wrong, and the last thing a log
    // being read should be full of: debug, so it is there when the operator turns the
    // level up, and out of the way otherwise.
    if (type.startsWith('session.')) this.sessionLog.debug(`event ${type}${sessionId ? ' ' + sessionId : ''}`);
    if (kind === 'tool') this.toolLog.debug(`event ${type}${sessionId ? ' ' + sessionId : ''} :: ${JSON.stringify(ev).slice(0, 900)}`);
    if (type === 'permission.asked') this.toolLog.info(`permission.asked ${sessionId ? sessionId + ' ' : ''}:: ${JSON.stringify(ev).slice(0, 600)}`);

    this.emit('event', {
      ts: Date.now(),
      type,
      kind,
      sessionId,
      directory,
      ...(compactionId ? { compactionId } : {}),
      raw: ev,
    });
  }
}
