// Configuration: a single JSON file that IS the app's settings.
// The in-app Settings screen is only a GUI over this file.
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_FILE, CONFIG_DIR, SEED_CONFIG_FILE } from './paths.js';
import { providerType, providerId, declaredProviderType } from './providers.js';
import { getProviderKey } from './secrets.js';
import { ROLES } from './plans.js';
import { normalizeSites } from './browser/sites.js';

/** The finished-work sounds that exist in `web\sounds`, plus "off". The list is here
 *  so the config can refuse an unknown name instead of silently playing nothing. */
export const DONE_SOUNDS = ['off', 'chime', 'bell', 'wood', 'ripple', 'marimba', 'woodblock'];

/** The chat's text size, in whole pixels — the same bounds web/ui-prefs.js shows in
 *  the form. Below the floor the prose stops being readable at 100%; above the ceiling
 *  a full answer no longer fits above the composer on a 900px-tall window. Whole
 *  pixels only: the half-point grid the setting used until 10 Nov was a change nobody
 *  could see, and 13.5px is a size no design here ever asked for. */
export const CHAT_TEXT_MIN = 10;
export const CHAT_TEXT_MAX = 20;
/** One notch of the slider, and one notch of Ctrl+wheel or Ctrl+plus. */
export const CHAT_TEXT_STEP = 1;

/** The pictures the working area can carry — the same names web/ui-prefs.js offers. */
export const BACKGROUNDS = ['nebula', 'neural', 'none'];
/** The panels' opacity over the picture, in percent. Below the floor the prose sits on
 *  the image; above the ceiling the picture is not there at all. */
export const PANEL_OPACITY_MIN = 70;
export const PANEL_OPACITY_MAX = 98;
/** The picture's strength on the stage, in percent. The floor keeps a trace of it; the
 *  ceiling is the image as drawn, which is brighter than this interface wants. */
export const GROUND_STRENGTH_MIN = 20;
export const GROUND_STRENGTH_MAX = 100;

/** The interface languages Synapse actually has strings for. English only until the
 *  Russian translation lands; `web/app.js` builds its selector from the same list. */
const UI_LANGUAGES = ['en'];

export const DEFAULTS = {
  server: {
    host: '127.0.0.1',
    port: 8700,
    openBrowser: true,
    // Let other devices on this LAN open the UI in a browser. Off by default;
    // the listener binds loopback until the operator turns it on.
    remote: false,
  },
  engine: {
    type: 'opencode',
    opencode: {
      binary: '',
      port: 8720,
      host: '127.0.0.1',
      password: '',
      home: '',
      startTimeoutMs: 60000,
      args: [],
      // Per-model limit overrides written into the engine's own config. The
      // engine's catalog is conservative for some free models: DeepSeek V4.1
      // Flash Free advertises 200k context but the backend serves 1,048,576
      // (boundary-tested — see AGENTS.md). This raises only the engine's local
      // budgeting ceiling. Add another entry only after testing that model.
      modelLimits: {
        'deepseek-v4.1-flash-free': { context: 1048576 },
      },
      // Folders of agent skills to hand to the engine. Empty by default: this
      // is the operator's choice, not something Synapse should assume.
      skillPaths: [],
      // Other model servers — a local LLM, or a vendor's own API — registered
      // with the engine as an OpenAI-compatible provider, so they appear in the
      // model menu like any other model. Nothing is contacted until a model is
      // picked and a turn is run; an unreachable server simply fails that turn.      //
      //   { "id": "bionic", "name": "Bionic",
      //     "baseURL": "http://localhost:1235/v1", "apiKey": "",
      //     "models": [{ "id": "qwen3.8-27b-ud", "name": "...", "context": 65536, "output": 8192 }] }
      //
      // `apiKey` may be a literal key, `env:NAME` to read an environment
      // variable, or empty to use the conventional `<ID>_API_KEY` when one is
      // set — see providerApiKey below. The env form keeps a billed key out of
      // this file, which git tracks.
      //
      // `context`/`output` are optional and only used for the window watchdog and
      // the engine's own budgeting. Left out, nothing is assumed — see
      // docs/notes/models-and-tools.md.
      providers: [],
      // The operator's order for the Providers list, an array of provider ids;
      // the model menu follows it. Empty means "catalog rows first, then the
      // servers in the order they were added".
      providerOrder: [],
      // Engine providers the operator removed from the list, by id (`opencode`,
      // `opencode-go`). The engine registers its own catalog and always will, so
      // this cannot unregister anything — it takes those models out of the model
      // menu and the Providers list, and Add Provider puts them back. Empty means
      // "everything the engine serves is offered".
      hiddenProviders: [],
      // How much conversation the engine carries over verbatim when it compacts.
      // The summary itself is the engine's own template and cannot be shortened,
      // but this can: it is the "keep the last N tokens" budget, 15,000 by
      // default, and the prompt after a compaction is (summary + this). 0 leaves
      // the engine's default alone. See docs/notes/models-and-tools.md.
      compactionKeepTokens: 0,
    // Summaries written before they are needed (opencode 2.3.1+). The engine has one
    // global switch and nothing per model or per role, so this is one answer for every
    // model Multi can run. Off: you wait at the threshold and the compaction events and
    // the card tell the truth (9 Dec).
    compactionBackground: false,
    // Compact while the answer is being read, instead of at the start of the next
    // turn (src/idle-compact.js). On: a turn that ends with the next one likely to
    // cross the engine's own compaction point is compacted while the chat is idle,
    // so the operator reads the answer instead of waiting for the summary. Off: the
    // engine's own trigger stays the only one, and the wait lands on the next turn.
    compactionIdle: true,
    },
  },
  // No global default directory: a conversation always belongs to a project, and
  // a project IS its folder. The old `defaults.directory` key is dropped below.
  // Per-role selections made on the role cards, the Architect included:
  // { ref, variant }. There is no "default model" concept: if a role has no
  // entry, nothing was chosen yet. Persisted so choices survive a restart.
  roles: {},
  // How many times a model may be asked about its toolset before we give up,
  // per model (1–20). The cache counts attempts across sessions and restarts.
  modelChecks: {
    maxAsks: 3,
  },
  tools: {
    // The tool census answers "what are the models doing *here, now*" — it is
    // not a historical archive. Left alone it accumulates across every test run
    // and stops describing the current environment, so it starts fresh on each
    // boot unless the operator turns that off. Settings also clears it by hand.
    resetOnBoot: true,
  },
  browser: {
    // SynaBrowse: a browser the harness owns, with its own profile under
    // data\browser\webview2. It ships with the app and has no enabled switch.
    // `sites` is a record, not a permission: the hosts the operator has signed into,
    // written by the sign-in flow only (src/browser/sites.js).
    sites: [],
    // Close the browser after this many minutes with no tool call: it is ~300 MB of RAM,
    // and a run that browsed once must not keep paying for it. The profile keeps the
    // logins, so the next call simply starts it again.
    idleMinutes: 5,
  },
  // A written prompt becomes a picture. The renderer is the operator's own ComfyUI,
  // and the graph is theirs too — Synapse ships the machinery and names no model
  // (AGENTS.md, rule 2). Off by default: a render takes the whole card for half a
  // minute, so it is never something the harness does unasked.
  imagegen: {
    enabled: false,
    // Where ComfyUI answers. Its API, not its page.
    url: 'http://127.0.0.1:8188',
    // Where the LLM engine answers, so the tool can ask what holds the card instead
    // of guessing about free VRAM. The provider's own word is the authority.
    engine: 'http://127.0.0.1:8080',
    // The API-format graph with __PROMPT__ / __NEG__ / __SEED__ in it. Empty means
    // data\comfy\synapse_imagegen_api.json.
    workflow: '',
    // The API-format graph that edits a picture instead of drawing one. Empty means
    // data\comfy\synapse_image_edit_api.json; blank on a machine without one is the
    // tool's "there is no edit workflow" sentence, not a fallback to the wrong graph.
    editWorkflow: '',
    // ComfyUI's output root; the save node's prefix picks the subfolder inside it.
    output: '',
    // ComfyUI's input folder, where an edit's reference images are posted. Empty means the
    // `input` folder beside `output`, which is where every install keeps it.
    input: '',
    // The naming convention that decides which models may render (see
    // docs/notes/imagegen.md). Not a model name: any model built to fit beside the
    // renderer can carry it.
    marker: 'imagegen',
    // Let a model that is not on this machine render too — a cloud model costs the card
    // nothing but the render itself. Off, only the marked local models are told.
    remote: false,
    // How long a render may take before the tool gives up waiting. 100–143 s is a full
    // 1440×2160 with the cleanup pass, and a cold start adds loading on top; five minutes
    // reported a render that was still working as a failure (10 Dec).
    timeoutSec: 480,
    // The ComfyUI install: the folder holding `python_embeded` and `ComfyUI`. The launcher
    // itself travels with the app, but this path cannot — Synapse generates its own script
    // from this. Blank means Synapse will not start ComfyUI.
    home: '',
    // What that script passes to ComfyUI. Deliberately plain: the flags that make a render
    // fit beside a large model are this machine's business, not the harness's.
    args: '--windows-standalone-build --disable-auto-launch',
    // A launcher of the operator's own, used instead of the generated one. Blank is the
    // normal case; this exists for an install that needs a script the app cannot write.
    launch: '',
    // How long to wait for it to answer once started — a big model on a cold disk.
    readySec: 120,
    // Leave the renderer loaded between attempts. In a loop the load is most of the
    // wall clock, and the graph's own cleanup nodes are what drop it.
    keepWarm: true,
    // A render card is not answerable while the card has less than this many GB free: the
    // allows are refused, Auto-Permissions is not armed, and the card counts down to a
    // denial. The renderer's own size (~5.7 GB) plus its buffers, read from the graphics
    // driver — never estimated. 0 turns the check off (docs/notes/imagegen.md).
    minFreeGb: 7,
    // An experiment, off by default: unload the local model host before a render and
    // load the same model back afterwards, so the renderer has the whole card. It
    // needs a host that can answer Glia's stop and restart calls. Off, the gates
    // above behave exactly as they always have.
    unloadEngine: false,
  },
  automation: {
    // The four switches in Settings → Automation, in seconds (and minutes for the
    // shutdown). They are global: how patient the harness is does not change from
    // one project to the next. Which of the four is ON is per project, in the
    // session metadata — see src/automation.js.
    keepBuildingSec: 5,
    permissionsSec: 10,
    answerSec: 30,
    shutdownMin: 5,
    // The wake lock is global: it is this machine that must stay awake. `keepDisplay`
    // is the amplified half — it only means anything while `keepAwake` is on, and
    // then it also stops the monitor turning off. See src/power.js.
    keepAwake: false,
    keepDisplay: false,
  },
  fullAuto: {
    // The old single wait, kept so an existing config still loads. `automation`
    // above is what the product reads now.
    timeoutSec: 20,
  },
  // The sound when the Architect has finished and said so. The files live in
  // web\sounds (see scripts\make-sounds.mjs); 'off' is a choice, not an absence.
  // `screenSounds` is the pair for the screen lease — one rising when the AI takes
  // the mouse and keyboard, one falling when it gives them back. They are not in
  // the dropdown because they are not the finished-work chime: they mean a state
  // change, and the badge and the toast say the same thing in words.
  notify: {
    doneSound: 'chime',
    screenSounds: true,
    // The one chime SynaBrowse plays when it puts its window on the second monitor for
    // the operator. Its own switch, beside the screen pair, because it is neither the
    // finished-work sound nor a lease.
    browserSounds: true,
  },
  // The interface's own choices. They do not touch the models or the work: the
  // chat's text size is the first, and it is a size in pixels because that is the
  // unit the operator sees and the one the CSS multiplies. English is the default
  // language and the fallback for any string that has no translation.
  ui: {
    chatTextPx: 13,
    language: 'en',
    // A worker's tool calls drawn as the same one-line cards the Architect uses.
    // Off returns the old plain-text note; it is a rendering switch, so changing it
    // takes effect on the next render, not a restart.
    workerCards: true,
    // The picture behind the working area, how opaque the panels are over it, and how
    // strong it is. `nebula` is the blue-and-teal one; `neural` is the field with
    // orange and green nodes; `none` is the dark blue-grey the app had before. The
    // numbers are percent: 94% opaque is the surface the chat, the cards and the plan
    // share, and 66% strength is the stage's share of the image (see web/ui-prefs.js
    // and the "ground" section of web/synapse.css).
    background: 'nebula',
    panelOpacity: 94,
    backgroundStrength: 66,
  },
  // Turning the machine off when the Architect has finished and said so. Off by
  // default, because a PC going down is the one action Synapse must never take on
  // a misread state: when on, it waits `minutes` after the finish, then shows a
  // 20-second countdown with a Cancel button, and a new run cancels the wait.
  shutdown: {
    whenDone: false,
    minutes: 5,
  },
  // The PROHIBITED tier: paths Synapse may read but never change. Built-ins live in
  // code (src/protection.js) and are switched off by id; `paths` are the entries the
  // operator added, and `removed` remembers a seeded one they deleted so it does not
  // come back. See docs/notes/protection.md.
  // The prohibited list: two independent permissions per entry, written as the
  // boxes in Settings show them. `builtinsOff` holds the built-in ids whose
  // **write** is allowed again; `builtinsSealed` the ids whose **read** is refused.
  // Added entries carry `{ path, label, write, read }`, with the older single
  // `enabled` folded in so a config from before the table keeps its answers.
  protection: {
    builtinsOff: [],
    builtinsSealed: [],
    paths: [],
    removed: [],
  },
  cleanup: {
    // What a project left running, stopped when the project finishes and again
    // when Synapse boots (see src/cleanup.js). The selection is narrow and
    // proved — this repository's own helper scripts with a dead parent, or a
    // process whose command line or served page really is the project's — and
    // the operator can turn either half off here.
    onFinish: true,
    onBoot: true,
  },
  worker: {
    // A worker is never killed for taking a long time: a designer or a coder can
    // legitimately spend forty minutes on one turn, and an evening on a busy
    // provider is slower still. What is worth stopping is a turn that produces
    // *nothing at all* — no tool call, no text, no reasoning — for this long,
    // which is what a silently lost session looks like. It is interrupted and
    // told to carry on, up to `resumeMax` times.
    stallSec: 600,
    resumeMax: 4,
    // Recoverable provider failures (rate limits, resets, 5xx) are retried with
    // exponential backoff from this base and capped here, for as long as it takes.
    // The delays are deliberately courteous: a thirty-minute outage costs about
    // nine requests, not hundreds.
    retryBaseSec: 10,
    retryCapSec: 300,
    // A worker that repeats one phrase is not working, however fast the tokens
    // come. When the same phrase runs for ten seconds with nothing new beside it,
    // the harness interrupts the worker, lowers its thinking effort one step and
    // tells it to carry on. At the lowest step the model is marked and the
    // Architect is told. On by default; the guard is loose on purpose.
    // A worker that repeats one phrase, or one command, is interrupted and told to
    // carry on. Every rescue is one loop. At `loopLimit` loops in one work order the
    // model is marked ISSUES and the task moves to the next coder. Effort is never
    // changed. On by default; the guard is loose on purpose.
    // Off by default until it earns trust: two false strikes in one run taught the operator
  // to ignore it, and a guard that fires on real work is worse than none (13 Nov). The
  // switch stays in Settings, and docs/notes/engine-notes.md records what it does and what
  // it got wrong.
  loopGuard: false,
    // The reasoning half, and it has its own switch because it is a different rule with a
    // different risk: a step that copies one whole sentence eight times and never calls a
    // tool. Eight verbatim copies of a line 24 characters or longer is not a judgement
    // call — healthy thinking repeats its intent, not its sentences — so this one is ON by
    // default, and it is the one that interrupts (a steer cannot reach a step that never
    // ends). See src/reasoning-loop.js and docs/notes/engine-notes.md (10 Dec).
    reasoningGuard: true,
    // The pace half of the guard, off until the operator turns it on: a model that
    // repeats itself decodes faster, but a model that is merely fast is not a loop, so
    // the switch is theirs. `loopRateMax` is the absolute line — no model on this machine
    // sustains over 200 tokens a second, and one that does is repeating (8 Dec).
    loopRate: false,
    loopRateMax: 200,    loopLimit: 3,
    // A work order that needs this many steps is too big for the model it was given:
    // the run stops and reports "needs splitting" instead of spending hours in one
    // task. 0 turns the limit off. The steps are the model's own turns (each one
    // re-sends the whole conversation, so they are also the cost).
    maxTurns: 80,
    // A worker can call `lease` before a long command; the stall clock is held off
    // until the lease ends. At the end Synapse asks whether it needs more, and waits
    // this long for an answer before treating it as a stall (one extension is
    // allowed). Seconds.
    leaseGraceSec: 300,
    // Roles that can stand in for one another, in escalation order. A task is
    // written for one role; when that coder cannot do the job the harness moves
    // the same task down this list (see src/runs.js candidatesFor). A role not in
    // it is tried on its own.
    ladder: ['coder-1', 'coder-2'],
  },
  logging: {
    level: 'info',
    retentionDays: 7,
    maxFileMb: 5,
    channels: { app: true, engine: true, session: true, tools: true },
    // The deep file is the evidence you want when something tricky happens, so it
    // is on by default: 20 MB with one rotation, two days of history. The channel
    // files above are always on, and always readable.
    debug: { enabled: true, retentionDays: 2, maxFileMb: 20 },
  },
  // Where Synapse asks about its own releases. A private repository answers 404;
  // point this at a public release feed (or make the repository public) and the
  // UPDATE chip starts working.
  update: {
    synapse: {
      feed: 'https://api.github.com/repos/DarkDvr/Synapse/releases/latest',
    },
  },
};

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * A provider's API key, resolved to the value the engine has to send.
 *
 * Three forms, in order of preference for a vendor that bills:
 *
 *   "apiKey": "env:DEEPSEEK_API_KEY"  read the environment variable
 *   "apiKey": ""                      the conventional `<ID>_API_KEY`, if set
 *   "apiKey": "sk-..."                the literal key, for a server with no env
 *
 * The env form exists because `config/synapse.config.json` is tracked by git and
 * a real key must never be one commit away from the repository. A keyless local
 * server is not an error: a blank entry with no environment variable simply
 * means "no key", and `missing` stays false. It is only true when the operator
 * *asked* for a variable that is not set, which is a mistake worth saying out
 * loud once, at boot.
 */
export function providerApiKey(provider, env = process.env, stored = getProviderKey) {
  const id = String(provider?.id || '').trim();
  // A key typed in Settings lives in data\provider-keys.json — never in the
  // config file — and that is the one to use when it exists. The config's own
  // `apiKey` is then only for `env:NAME` or a deliberately hand-written literal.
  const kept = typeof stored === 'function' ? stored(id) : '';
  if (kept) return { key: kept, source: 'stored', missing: false };
  const raw = String(provider?.apiKey || '').trim();
  const explicit = /^env:(.+)$/i.exec(raw);
  if (explicit) {
    const name = explicit[1].trim();
    const key = String(env[name] || '').trim();
    return { key, source: `env ${name}`, missing: !key };
  }
  if (raw) return { key: raw, source: 'config', missing: false };
  const conventional = `${id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`;
  const key = String(env[conventional] || '').trim();
  return { key, source: `env ${conventional}`, missing: false };
}

/** Deep-merge user config over defaults (arrays are replaced, not merged). */
function merge(base, override) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  if (!isPlainObject(override)) return out;
  for (const [key, value] of Object.entries(override)) {
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = merge(out[key], value);
    else out[key] = value;
  }
  return out;
}

const clampInt = (v, lo, hi, fallback) => {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
};

/** Coerce/validate a config object into a safe shape. */
export function normalize(raw) {
  // A config written before the stall timer carries `worker.timeoutSec`, and
  // `merge()` fills `stallSec` from DEFAULTS before anything can look — so the
  // old number is read from the raw file first. Without this the operator's own
  // choice (they raised it mid-run) would be silently replaced by the default.
  const rawWorker = isPlainObject(raw?.worker) ? raw.worker : {};
  const carriedStall = rawWorker.stallSec !== undefined ? rawWorker.stallSec : rawWorker.timeoutSec;
  const cfg = merge(DEFAULTS, raw || {});
  // `defaults` is a legacy block (model and directory from before roles and
  // projects). Kept object-shaped while the old keys are folded, then dropped.
  cfg.defaults = isPlainObject(cfg.defaults) ? cfg.defaults : {};
  cfg.server.host = String(cfg.server.host || '127.0.0.1');
  cfg.server.port = clampInt(cfg.server.port, 1, 65535, 8700);
  cfg.server.openBrowser = cfg.server.openBrowser !== false;
  cfg.server.remote = cfg.server.remote === true;
  cfg.server.remote = cfg.server.remote === true;
  cfg.tools = cfg.tools || {};
  cfg.tools.resetOnBoot = cfg.tools.resetOnBoot !== false;
  // SynaBrowse. `sites` is a record of the hosts the operator signed into, written by
  // the sign-in flow; it is normalised here so a hand-edited file cannot break the table.
  // The old enable switch, browser-engine and profile keys are retired: SynaBrowse
  // ships with the app and is the only browser, so they are removed rather than kept
  // as hidden settings.
  cfg.browser = isPlainObject(cfg.browser) ? cfg.browser : {};
  delete cfg.browser.enabled;
  delete cfg.browser.engine;
  delete cfg.browser.profile;
  delete cfg.browser.webview2Profile;
  delete cfg.browser.searchBrowser;
  cfg.browser.sites = normalizeSites(cfg.browser.sites);
  cfg.browser.idleMinutes = Math.min(60, Math.max(1, Number(cfg.browser.idleMinutes) || DEFAULTS.browser.idleMinutes));
  delete cfg.browser.allow;
  // The image tool. Every field is a local address or a name, and a value that makes
  // no sense is replaced rather than left to fail at call time: an address with a
  // trailing slash, a marker with capitals, a timeout of zero.
  cfg.imagegen = isPlainObject(cfg.imagegen) ? cfg.imagegen : {};
  cfg.imagegen.enabled = cfg.imagegen.enabled === true;
  cfg.imagegen.url = String(cfg.imagegen.url || DEFAULTS.imagegen.url).trim();
  // A hand-typed address usually arrives without a scheme, and "127.0.0.1:8188" is not a
  // URL to fetch — it would read as "the renderer is down" and open a card for a machine
  // that was answering all along.
  if (cfg.imagegen.url && !/^https?:\/\//i.test(cfg.imagegen.url)) cfg.imagegen.url = `http://${cfg.imagegen.url}`;
  cfg.imagegen.engine = String(cfg.imagegen.engine || DEFAULTS.imagegen.engine).trim();
  if (cfg.imagegen.engine && !/^https?:\/\//i.test(cfg.imagegen.engine)) {
    cfg.imagegen.engine = `http://${cfg.imagegen.engine}`;
  }
  cfg.imagegen.workflow = String(cfg.imagegen.workflow || '').trim();
  cfg.imagegen.editWorkflow = String(cfg.imagegen.editWorkflow || '').trim();
  cfg.imagegen.output = String(cfg.imagegen.output || '').trim();
  cfg.imagegen.input = String(cfg.imagegen.input || '').trim();
  cfg.imagegen.marker = String(cfg.imagegen.marker || 'imagegen').trim().toLowerCase() || 'imagegen';
  cfg.imagegen.remote = cfg.imagegen.remote === true;
  cfg.imagegen.timeoutSec = clampInt(cfg.imagegen.timeoutSec, 10, 900, DEFAULTS.imagegen.timeoutSec);
  cfg.imagegen.launch = String(cfg.imagegen.launch || '').trim();
  cfg.imagegen.home = String(cfg.imagegen.home || '').trim();
  cfg.imagegen.args = String(cfg.imagegen.args || DEFAULTS.imagegen.args).replace(/[\r\n]/g, ' ').trim();
  cfg.imagegen.readySec = clampInt(cfg.imagegen.readySec, 10, 600, DEFAULTS.imagegen.readySec);
  cfg.imagegen.keepWarm = cfg.imagegen.keepWarm !== false;
  cfg.imagegen.unloadEngine = cfg.imagegen.unloadEngine === true;
  // Full auto's wait. 0 is accepted and means "answer at once, no card"; a
  // negative or unreadable value falls back to the 20-second default.
  cfg.fullAuto = isPlainObject(cfg.fullAuto) ? cfg.fullAuto : {};
  {
    const raw = cfg.fullAuto.timeoutSec;
    const n = raw === undefined || raw === null || raw === '' ? NaN : Number(raw);
    cfg.fullAuto.timeoutSec = Number.isFinite(n) ? Math.min(3600, Math.max(0, Math.floor(n))) : DEFAULTS.fullAuto.timeoutSec;
  }
  // The four automation delays. Each is a number the operator types, and each is
  // clamped to a range where it still means something: a permission answered after
  // an hour is a wall, and a shutdown nobody waited for is a surprise. 0 is legal
  // for the three seconds fields — "do it at once" — and a shutdown waits at least
  // a minute, because the countdown it starts is 20 seconds long already.
  cfg.automation = isPlainObject(cfg.automation) ? cfg.automation : {};
  cfg.automation.keepBuildingSec = clampInt(cfg.automation.keepBuildingSec, 0, 600, DEFAULTS.automation.keepBuildingSec);
  cfg.automation.permissionsSec = clampInt(cfg.automation.permissionsSec, 0, 3600, DEFAULTS.automation.permissionsSec);
  cfg.automation.answerSec = clampInt(cfg.automation.answerSec, 0, 3600, DEFAULTS.automation.answerSec);
  cfg.automation.shutdownMin = clampInt(cfg.automation.shutdownMin, 1, 180, DEFAULTS.automation.shutdownMin);
  cfg.automation.keepAwake = cfg.automation.keepAwake === true;
  cfg.automation.keepDisplay = cfg.automation.keepDisplay === true;
  // The finished-work sound: a named file in web\sounds, or 'off'. An unknown name  // would be a page asking the server for a file that is not there, so it becomes
  // the default instead of a silent typo.
  cfg.notify = isPlainObject(cfg.notify) ? cfg.notify : {};
  {
    const picked = String(cfg.notify.doneSound ?? '').trim();
    cfg.notify.doneSound = DONE_SOUNDS.includes(picked) ? picked : DEFAULTS.notify.doneSound;
    // On unless the operator turned it off. A config from an older build has no key,
    // and the pair is part of the feature, not an extra.
    cfg.notify.screenSounds = cfg.notify.screenSounds !== false;
    // The same rule for SynaBrowse's one chime.
    cfg.notify.browserSounds = cfg.notify.browserSounds !== false;
  }
  // The chat's text size. The whole transcript is drawn from this one number
  // (web/synapse.css multiplies its sizes by --chat-fs), so it is clamped here as
  // well as in the form: a hand-edited config must not make the chat unreadable or
  // push the composer off a short window. Whole pixels: a saved 14.5 from an older
  // build reads back as 15, which is the size on the grid nearest to what it showed.
  cfg.ui = isPlainObject(cfg.ui) ? cfg.ui : {};
  {
    const n = Number(cfg.ui.chatTextPx);
    cfg.ui.chatTextPx = Number.isFinite(n)
      ? Math.min(CHAT_TEXT_MAX, Math.max(CHAT_TEXT_MIN, Math.round(n)))
      : DEFAULTS.ui.chatTextPx;
  }
  // A worker's tool calls drawn as the same one-line cards the Architect uses;
  // off returns the plain-text note. On unless the operator turned it off.
  cfg.ui.workerCards = cfg.ui.workerCards !== false;
  // The language list holds English only until a translation exists: an unknown
  // value falls back rather than leaving the page asking for strings that do not
  // exist.
  {
    const picked = String(cfg.ui.language ?? '').trim().toLowerCase();
    cfg.ui.language = UI_LANGUAGES.includes(picked) ? picked : DEFAULTS.ui.language;
  }
  // The look: which picture, how opaque the panels over it, how strong the picture is.
  // Clamped here as well as in the form — a hand-edited config must not make the chat
  // see-through enough to lose its text, and an unknown picture name falls back rather
  // than leaving the page with no background at all.
  {
    const picked = String(cfg.ui.background ?? '').trim().toLowerCase();
    cfg.ui.background = BACKGROUNDS.includes(picked) ? picked : DEFAULTS.ui.background;
    const panel = Number(cfg.ui.panelOpacity);
    cfg.ui.panelOpacity = Number.isFinite(panel)
      ? Math.min(PANEL_OPACITY_MAX, Math.max(PANEL_OPACITY_MIN, Math.round(panel)))
      : DEFAULTS.ui.panelOpacity;
    const strength = Number(cfg.ui.backgroundStrength);
    cfg.ui.backgroundStrength = Number.isFinite(strength)
      ? Math.min(GROUND_STRENGTH_MAX, Math.max(GROUND_STRENGTH_MIN, Math.round(strength)))
      : DEFAULTS.ui.backgroundStrength;
  }
  // The timed shutdown. A value in minutes, kept inside a range where the operator
  // can still act: under a minute the countdown is the warning, and over three
  // hours it is a setting nobody remembers choosing.
  cfg.shutdown = isPlainObject(cfg.shutdown) ? cfg.shutdown : {};
  cfg.shutdown.whenDone = cfg.shutdown.whenDone === true;
  cfg.shutdown.minutes = clampInt(cfg.shutdown.minutes, 1, 180, DEFAULTS.shutdown.minutes);

  cfg.worker = cfg.worker || {};
  delete cfg.worker.timeoutSec;
  cfg.worker.stallSec = clampInt(
    carriedStall !== undefined ? carriedStall : cfg.worker.stallSec,
    30,
    7200,
    DEFAULTS.worker.stallSec,
  );
  cfg.worker.resumeMax = clampInt(cfg.worker.resumeMax, 0, 20, DEFAULTS.worker.resumeMax);
  cfg.worker.retryBaseSec = clampInt(cfg.worker.retryBaseSec, 5, 300, DEFAULTS.worker.retryBaseSec);
  cfg.worker.retryCapSec = clampInt(cfg.worker.retryCapSec, 10, 3600, DEFAULTS.worker.retryCapSec);
  cfg.worker.loopGuard = cfg.worker.loopGuard !== false;
  // On unless the operator says otherwise: a file that predates the key gets the guard,
  // because the thing it stops has no upside at all (10 Dec).
  cfg.worker.reasoningGuard = cfg.worker.reasoningGuard !== false;
  cfg.worker.loopRate = cfg.worker.loopRate === true;
  cfg.worker.loopRateMax = clampInt(cfg.worker.loopRateMax, 20, 2000, DEFAULTS.worker.loopRateMax);
  cfg.worker.loopLimit = clampInt(cfg.worker.loopLimit, 1, 20, DEFAULTS.worker.loopLimit);
  // 0 is a real value: no step limit.
  cfg.worker.maxTurns = clampInt(cfg.worker.maxTurns, 0, 1000, DEFAULTS.worker.maxTurns);
  cfg.worker.leaseGraceSec = clampInt(cfg.worker.leaseGraceSec, 5, 3600, DEFAULTS.worker.leaseGraceSec);
  // The peer ladder is a list of role ids, and every one of them has to be a role
  // that exists — a card to show and a model to run. A saved config can still name
  // one that has left (a coder was removed on 9 Nov 2026): the delegation would work
  // and the panel would have nowhere to put it, so an unknown id is dropped here
  // rather than carried into the next run.
  const knownRoles = new Set(ROLES);
  cfg.worker.ladder = Array.isArray(cfg.worker.ladder)
    ? cfg.worker.ladder.map((r) => String(r || '').trim()).filter((r) => r && knownRoles.has(r))
    : [...DEFAULTS.worker.ladder];

  cfg.engine.type = String(cfg.engine.type || 'opencode');
  const oc = cfg.engine.opencode;
  oc.binary = String(oc.binary || '');
  oc.port = clampInt(oc.port, 1, 65535, 8720);
  oc.host = String(oc.host || '127.0.0.1');
  oc.password = String(oc.password || '');
  oc.home = String(oc.home || '');
  oc.startTimeoutMs = clampInt(oc.startTimeoutMs, 5000, 600000, 60000);
  if (!Array.isArray(oc.args)) oc.args = [];
  // Model limit overrides: { modelID: { context?, input?, output? } }.
  const limits = {};
  if (isPlainObject(oc.modelLimits)) {
    for (const [id, spec] of Object.entries(oc.modelLimits)) {
      if (!isPlainObject(spec)) continue;
      const entry = {};
      for (const key of ['context', 'input', 'output']) {
        const n = Number.parseInt(spec[key], 10);
        if (Number.isFinite(n) && n > 0) entry[key] = n;
      }
      if (Object.keys(entry).length) limits[String(id)] = entry;
    }
  }
  oc.modelLimits = limits;
  oc.skillPaths = Array.isArray(oc.skillPaths)
    ? oc.skillPaths.map((p) => String(p || '').trim()).filter(Boolean)
    : [];
  // 0 means "whatever the engine does by itself", and that is the default: this
  // is a number about one engine's internals, not something to guess at.
  {
    const n = Number.parseInt(oc.compactionKeepTokens, 10);
    oc.compactionKeepTokens = Number.isFinite(n) && n > 0 ? n : 0;
    oc.compactionBackground = oc.compactionBackground === true;
    // On unless it was switched off: an old config has no key, and the feature is
    // what the operator asked for.
    oc.compactionIdle = oc.compactionIdle !== false;
  }

  // Other model servers: [ { id, type, name, baseURL, apiKey?, models: [{id, name?, context?, output?}] } ].
  // A provider without an id, a base URL or at least one model is dropped rather
  // than half-registered - the engine would answer an empty catalog and the menu
  // would show a provider with nothing in it.
  //
  // `type` is what the Settings screen shows as the provider's kind: `local` for
  // a server on this machine, `openai` for anything reached over the network.
  // It is not stored twice - a provider that never declared one gets the answer
  // its address already gives (see providerType in src/providers.js).
  oc.providers = (Array.isArray(oc.providers) ? oc.providers : [])
    .filter(isPlainObject)
    .map((p) => {
      const models = (Array.isArray(p.models) ? p.models : [])
        .filter(isPlainObject)
        .map((m) => {
          const id = String(m.id || '').trim();
          if (!id) return null;
          const entry = { id, name: String(m.name || '').trim() || id };
          for (const key of ['context', 'output']) {
            const n = Number.parseInt(m[key], 10);
            if (Number.isFinite(n) && n > 0) entry[key] = n;
          }
          return entry;
        })
        .filter(Boolean);
      return {
        id: String(p.id || '').trim(),
        // The declared type, not the kind: `llamacpp` is kept so the screen can
        // show which dialect this server speaks, and providerType() folds it to
        // `local` for every decision that cares.
        type: declaredProviderType(p),
        // How the server lists its models. Both kinds speak the OpenAI chat API
        // — Ollama's is at /v1 — so this only decides which list endpoint is
        // tried first; src/providers.js falls back to the other one anyway.
        format: p.format === 'ollama' ? 'ollama' : 'openai',
        name: String(p.name || '').trim(),
        baseURL: String(p.baseURL || '').trim(),
        apiKey: String(p.apiKey || ''),
        models,
      };
    })
    // A provider with no models yet is kept: it is half-typed work, not a typo,
    // and the engine config simply does not register it until it has one. A row
    // with neither a name nor a server is the only thing dropped.
    .filter((p) => p.name || p.baseURL)
    // A provider added in Settings has no id until its first save: the name is
    // the operator's, the id is the machine's, and it is chosen here - once -
    // because model refs are built from it (`deepseek/deepseek-flash`).
    .map(((seen) => (p) => {
      const id = p.id || providerId(p.name, seen);
      seen.push(id);
      return { ...p, id };
    })([]));

  // The operator's order for the Providers list and, through it, the model menu.
  // Ids only: a provider deleted from the list is simply not matched any more,
  // and one added later appears at the end without being placed by hand.
  oc.providerOrder = Array.isArray(oc.providerOrder)
    ? oc.providerOrder.map((id) => String(id || '').trim()).filter(Boolean)
    : [];

  // Engine providers the operator took out of the list. Only engine ids make
  // sense here: a provider of their own is removed from `providers`, not hidden.
  // Ids are trimmed and deduped; an id that names no engine provider simply hides
  // nothing, so there is nothing to validate against here (the page owns the list).
  oc.hiddenProviders = Array.isArray(oc.hiddenProviders)
    ? [...new Set(oc.hiddenProviders.map((id) => String(id || '').trim()).filter(Boolean))]
    : [];

  // The mode is applied at send now, and a conversation belongs to a project, so
  // the old defaults block has nothing left to say.
  delete cfg.defaults.mode;
  delete cfg.defaults.directory;

  // Role selections are objects ({ ref, variant }); accept the older bare
  // "provider/id" strings so existing config files keep working. The Architect
  // is no longer special: it owns a role entry like everyone else, so there is
  // no "default model" to disagree with the card.
  const roles = {};
  if (isPlainObject(cfg.roles)) {
    for (const [id, spec] of Object.entries(cfg.roles)) {
      const rawRef = typeof spec === 'string' ? spec : isPlainObject(spec) ? spec.ref : '';
      const ref = typeof rawRef === 'string' ? rawRef.trim() : '';
      // A role may carry a skill list before it has a model chosen; without a
      // model *or* a list there is nothing here to keep.
      const hasSkills = isPlainObject(spec) && Array.isArray(spec.skills);
      const hasText =
        isPlainObject(spec) &&
        ((typeof spec.instructions === 'string' && spec.instructions.trim()) ||
          typeof spec.focus === 'string');
      if (!ref && !hasSkills && !hasText) continue;
      const entry = {};
      if (ref) entry.ref = ref;
      const variant = isPlainObject(spec) && typeof spec.variant === 'string' ? spec.variant.trim() : '';
      if (variant) entry.variant = variant;
      // A role may need a longer silence window than the default (QC drives a
      // build through awkward input; a designer writes for a long time between
      // steps). Only a real number is kept; the old `timeoutSec` name is read
      // once and dropped.
      const stallSec = isPlainObject(spec) ? Number(spec.stallSec ?? spec.timeoutSec) : NaN;
      if (Number.isFinite(stallSec)) entry.stallSec = clampInt(stallSec, 30, 7200, DEFAULTS.worker.stallSec);
      // Which skills this role may load. Absent means "no restriction"; an empty
      // list means "none", which is a deliberate choice and is kept as one.
      if (isPlainObject(spec) && Array.isArray(spec.skills)) {
        entry.skills = spec.skills.map((s) => String(s || '').trim()).filter(Boolean);
      }
      // The subset the brief demands, not merely permits. Kept inside the allowed
      // list so the two can never disagree: a required skill the role may not load
      // would be refused by the engine and reported as missing on every run.
      if (isPlainObject(spec) && Array.isArray(spec.mustLoad)) {
        const allowed = Array.isArray(entry.skills) ? entry.skills : null;
        const must = spec.mustLoad.map((s) => String(s || '').trim()).filter(Boolean);
        const kept = allowed ? must.filter((s) => allowed.includes(s)) : must;
        if (kept.length) entry.mustLoad = kept;
      }
      // QC's dial: `app` judges the build the way an ordinary person uses it,
      // `security` looks for a way in. Anything else is the safe default.
      if (isPlainObject(spec) && typeof spec.focus === 'string') {
        entry.focus = spec.focus === 'security' ? 'security' : 'app';
      }
      // Free-text instructions for the role, appended to its mandate in the
      // brief. Capped: it is read on every step of every turn.
      if (isPlainObject(spec) && typeof spec.instructions === 'string' && spec.instructions.trim()) {
        entry.instructions = spec.instructions.trim().slice(0, 2000);
      }
      roles[String(id)] = entry;
    }
  }
  // The Auditor and the Critic were retired in favour of the Inventor, and the
  // Hacker became QC (quality control). Fold saved choices into the current role
  // ids once and drop the old ones: a config written before a rename must not
  // lose the operator's pick.
  for (const [oldId, newId] of Object.entries({ auditor: 'inventor', critic: 'hacker', hacker: 'qc' })) {
    if (!roles[oldId]) continue;
    if (!roles[newId]) roles[newId] = roles[oldId];
    delete roles[oldId];
  }
  // Fold a pre-roles defaults.model into the Architect role once, then drop the
  // old keys entirely (the Settings field that wrote them is gone).
  if (typeof cfg.defaults.model === 'string' && cfg.defaults.model.trim() && !roles.architect) {
    const entry = { ref: cfg.defaults.model.trim() };
    const variant = String(cfg.defaults.variant || '').trim();
    if (variant) entry.variant = variant;
    roles.architect = entry;
  }
  delete cfg.defaults.model;
  delete cfg.defaults.variant;
  delete cfg.defaults.agent;
  // Nothing is left in the legacy block: the file no longer carries it.
  delete cfg.defaults;
  cfg.roles = roles;

  cfg.modelChecks = cfg.modelChecks || {};
  cfg.modelChecks.maxAsks = clampInt(cfg.modelChecks.maxAsks, 1, 20, 3);

  const lg = cfg.logging;
  lg.level = ['error', 'warn', 'info', 'debug'].includes(lg.level) ? lg.level : 'info';
  lg.retentionDays = clampInt(lg.retentionDays, 1, 365, 7);
  lg.maxFileMb = clampInt(lg.maxFileMb, 1, 200, 5);
  lg.channels = merge(DEFAULTS.logging.channels, lg.channels || {});
  // The debug file's own two numbers, and its switch. A config written before it
  // existed gets the defaults, which is what every install should have.
  lg.debug = merge(DEFAULTS.logging.debug, lg.debug || {});
  lg.debug.enabled = lg.debug.enabled !== false;
  lg.debug.retentionDays = clampInt(lg.debug.retentionDays, 1, 365, 2);
  lg.debug.maxFileMb = clampInt(lg.debug.maxFileMb, 1, 500, 20);

  cfg.update = isPlainObject(cfg.update) ? cfg.update : {};
  cfg.update.synapse = isPlainObject(cfg.update.synapse) ? cfg.update.synapse : {};
  const feed = String(cfg.update.synapse.feed || '').trim();
  cfg.update.synapse.feed = feed || DEFAULTS.update.synapse.feed;

  // The prohibited list. Ids are kept as written (a built-in the operator switched
  // off), added entries keep their path, label and two answers, and a removed path
  // is remembered so a boot seed does not put it back.
  cfg.protection = isPlainObject(cfg.protection) ? cfg.protection : {};
  cfg.protection.builtinsOff = (Array.isArray(cfg.protection.builtinsOff) ? cfg.protection.builtinsOff : [])
    .map((id) => String(id || '').trim())
    .filter(Boolean);
  cfg.protection.builtinsSealed = (
    Array.isArray(cfg.protection.builtinsSealed) ? cfg.protection.builtinsSealed : []
  )
    .map((id) => String(id || '').trim())
    .filter(Boolean);
  cfg.protection.paths = (Array.isArray(cfg.protection.paths) ? cfg.protection.paths : [])
    .filter(isPlainObject)
    .map((entry) => {
      const target = String(entry.path || '').trim();
      // Migration from the one-box list: `enabled: true` meant "protected", so its
      // write was refused; `sealed: true` meant "no reads"; Brave by name is read-only.
      const write =
        entry.write !== undefined ? entry.write === true : entry.enabled === false;
      const read =
        entry.read !== undefined
          ? entry.read === true
          : entry.sealed !== undefined
            ? entry.sealed !== true
            : !/bravesoftware/i.test(target);
      return { path: target, label: String(entry.label || '').trim(), write, read };
    })
    .filter((entry) => entry.path);
  cfg.protection.removed = (Array.isArray(cfg.protection.removed) ? cfg.protection.removed : [])
    .map((entry) => String(entry || '').trim())
    .filter(Boolean);

  return cfg;
}

/** The drive or share a path lives on: `F:\` for a drive, `\\server\share\` for a share. */
function rootExists(p) {
  try {
    const root = path.parse(p).root;
    return Boolean(root) && fs.existsSync(root);
  } catch {
    return false;
  }
}

/**
 * Clear config paths that name a place this machine does not have.
 *
 * The config travels with the folder, so an absolute path in it becomes a reference to
 * the machine the copy came from. A second PC inherited `F:\dev\Synapse\bin\opencode\
 * opencode.exe` and `F:\dev\Synapse\data\engine\opencode`: the engine could not be
 * spawned at all, and the home was *created* on that machine's own F: drive. Empty is
 * the right value — it means "the copy that travels with the app", which every install
 * has. Returns true when something was cleared, so the caller can save.
 */
export function repairMachinePaths(cfg) {
  const oc = cfg?.engine?.opencode;
  if (!oc) return false;
  let changed = false;
  for (const field of ['binary', 'home']) {
    const value = String(oc[field] || '').trim();
    if (value && !rootExists(value)) {
      oc[field] = '';
      changed = true;
    }
  }
  return changed;
}

/** Read the config file, creating it from defaults if missing. Never throws. */
export function loadConfig() {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    if (!fs.existsSync(CONFIG_FILE)) {
      // A fresh install gets the seed that travelled with the release: provider
      // definitions and role choices, no keys. An existing config is never
      // touched, so the same zip can be extracted over a used folder.
      let seed = DEFAULTS;
      try {
        if (fs.existsSync(SEED_CONFIG_FILE)) seed = JSON.parse(fs.readFileSync(SEED_CONFIG_FILE, 'utf8'));
      } catch { /* a broken seed falls back to the built-in defaults */ }
      const config = normalize(seed);
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + '\n', 'utf8');
      return { config, created: true, error: null };
    }
    const text = fs.readFileSync(CONFIG_FILE, 'utf8');
    const parsed = text.trim() ? JSON.parse(text) : {};
    return { config: normalize(parsed), created: false, error: null };
  } catch (err) {
    return { config: normalize(DEFAULTS), created: false, error: err.message };
  }
}

// When Synapse itself last wrote the config. The harness guard compares the
// repository around a worker run and reports anything that moved, so a settings
// change the operator made in the UI looked exactly like a worker tampering with
// the harness — it fired once on the clock project, at 12:03, for a save the
// operator made at 11:59. The guard now knows which of the two wrote it.
let lastSaveAt = 0;

/** When Synapse itself last wrote the config file (epoch ms, 0 if never). */
export const configSavedAt = () => lastSaveAt;

/** Persist config (normalized) back to the file atomically. */
export function saveConfig(cfg) {
  const normalized = normalize(cfg);
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  // One generation of undo. On 21 Nov a bad save (a wrapped body, no roles) replaced
  // the operator's answers and there was no copy to go back to; the previous file is
  // kept beside this one from now on. A failure to copy never stops the save.
  try {
    if (fs.existsSync(CONFIG_FILE)) fs.copyFileSync(CONFIG_FILE, path.join(CONFIG_DIR, 'synapse.config.bak.json'));
  } catch { /* the backup is a courtesy, the save is not */ }
  const tmp = path.join(CONFIG_DIR, `.project.config.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, CONFIG_FILE);
  lastSaveAt = Date.now();
  return normalized;
}
