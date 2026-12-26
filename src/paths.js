// All filesystem paths for Synapse, derived from the project root.
// Everything lives under F:\dev\Synapse; nothing is written outside it
// except the recycled engine binary we locate (node_modules) and the browser.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export const ROOT = path.resolve(here, '..');
export const CONFIG_DIR = path.join(ROOT, 'config');
export const CONFIG_FILE = path.join(CONFIG_DIR, 'synapse.config.json');
// The seed a fresh install copies into config\. It travels in the release but is
// never written over an existing config, so extracting a release over a used
// folder cannot take the operator's settings.
export const SEED_CONFIG_FILE = path.join(ROOT, 'config.default.json');
export const WEB_DIR = path.join(ROOT, 'web');
// Skills that ship WITH Synapse, so the pipeline does not depend on what happens
// to be installed on this machine. The operator's own folders are extra paths on
// top of this one; this one is the product.
export const SKILLS_DIR = path.join(ROOT, 'skills');
// Bundled OpenCode plugin: refuse a file edit when that session has not read the
// current version. The engine loads it from its isolated config (see opencode.js).
export const READ_BEFORE_EDIT_PLUGIN = path.join(ROOT, 'src', 'engine-plugins', 'read-before-edit');
// Bundled OpenCode plugin: give Windows PowerShell UTF-8 streams so Cyrillic,
// Chinese and other non-ANSI text in a tool result is never written as "?".
export const WINDOWS_UTF8_PLUGIN = path.join(ROOT, 'src', 'engine-plugins', 'windows-utf8');
// Bundled OpenCode plugin: after a timer receipt, stop the model calling more tools
// so its turn ends and the harness can arm the timer.
export const TIMER_STOP_PLUGIN = path.join(ROOT, 'src', 'engine-plugins', 'timer-stop');
export const DATA_DIR = path.join(ROOT, 'data');
export const LOGS_DIR = path.join(ROOT, 'logs');
// "Always Allow" choices, by session. Kept on disk so a restart does not make the
// operator answer the same exact request again.
export const PERMISSION_MEMORY_FILE = path.join(DATA_DIR, 'permission-memory.json');
// The LAN access token. A password for this PC, so it lives with runtime state,
// not in the committed config.
export const REMOTE_TOKEN_FILE = path.join(DATA_DIR, 'remote-token');
// A copy of the runtime that travels WITH Synapse. When it is present it is what
// the app runs, so a machine with no npm and no global install still works: copy
// the folder, and the engine comes along. `vendor-engine.ps1` puts it here.
const VENDOR_DIR = path.join(ROOT, 'bin', 'opencode');
export const VENDOR_ENGINE = path.join(VENDOR_DIR, process.platform === 'win32' ? 'opencode.exe' : 'opencode');

// Where the operator's projects live: a SIBLING of the harness, never inside it.
// A project folder is a place the models work, and the engine's file and shell
// tools are not confined to a session's directory — so a project inside the
// harness puts the harness one stray absolute path away from being edited by a
// model. Keeping them side by side means the ruleset can allow the project and
// deny the harness without the two overlapping.
//
// Resolved from the harness root rather than written out, so the drive letter is
// nobody's business: `F:\dev\Synapse` and `D:\work\Synapse` both give `..\<name>`.
export const PROJECTS_ROOT = path.resolve(ROOT, '..', 'Synapse.Projects');

// The General project owns its own folder under the projects root, never the root
// itself — a project that shares its directory with the root swallows sessions
// that belong to no project and cannot be told apart from them.
export const GENERAL_DIR = path.join(PROJECTS_ROOT, 'general');

// Default working directory for sessions until a project is chosen. The engine
// needs a location that exists, and this is the one place all projects live.
export const WORKSPACE_DIR = PROJECTS_ROOT;

// Scratch is the project's own, always: `<project>\.project\scratch`. There is no
// shared root any more (20 Nov). One writable place — the project — means the policy
// needs no exception for a folder that is a sibling of every project, the folder dies
// with the project, and a model has nothing to choose between. It is also outside the
// product's own files because `.project` already is, and the harness keeps a
// `.gitignore` in it so a project that tracks `.project` never sees it.
export function scratchDir(dir) {
  return path.join(path.resolve(String(dir || '')), '.project', 'scratch');
}

// Synapse's own temp: the server's and the engine's plumbing — a compiler's intermediate
// files, a runtime's scratch, the throwaway profile a render launches. It is NOT a
// scratch folder for models: it lives in `data`, where they may not write, and what
// lands there is debris the housekeeping sweeps. One place, inside the folder that is
// ours, so the machine's %TEMP% — another app's space, in the user profile — is never
// touched.
export const TEMP_DIR = path.join(DATA_DIR, 'temp');

// Isolated engine home (config/data/state/tmp) so the engine never touches
// the machine-wide ~/.config/opencode or ~/.local/share/opencode.
export const ENGINE_HOME = path.join(DATA_DIR, 'engine', 'opencode');

// The project registry: which directories the operator has added as projects.
export const PROJECTS_FILE = path.join(DATA_DIR, 'projects.json');

// Aggregated tool-call census (which tools the models use, and what fails).
export const TOOL_STATS_FILE = path.join(DATA_DIR, 'tool-stats.json');

// Scratch directory for the tool-call probe: disposable, never a project. It sits
// under the projects root so the engine always has it, and `_probe` is filtered
// out of every project and session listing.
export const PROBE_DIR = path.join(PROJECTS_ROOT, '_probe');

// Restore points for the harness: `git commit` before each delegation lands here
// as ordinary commits in the harness repository (there is no separate store).

// The last probe run, so the results survive a restart.
export const PROBE_FILE = path.join(DATA_DIR, 'probe.json');

// When npm was last fetched into bin\node, and whether it worked. Kept so a
// machine with no network tries once rather than on every launch.
export const NPM_ATTEMPT_FILE = path.join(DATA_DIR, 'npm-attempt.json');

// What we know about each model: limits, thinking-effort variants and the
// discovered toolset. Survives models leaving the catalog.
export const MODEL_CACHE_FILE = path.join(DATA_DIR, 'model-cache.json');

// Synapse's own MCP servers, registered into the engine's isolated config so the
// models can actually call them: a working web search (the engine's own needs a
// provider key and answers 403 here), and the delegation request the Architect
// hands tasks to a role with.
export const SEARCH_SERVER = path.join(ROOT, 'src', 'mcp', 'search-server.js');
export const DELEGATE_SERVER = path.join(ROOT, 'src', 'mcp', 'delegate-server.js');
export const LEASE_SERVER = path.join(ROOT, 'src', 'mcp', 'lease-server.js');
// A model's own alarm: wake me in ten minutes and tell me to check the download.
export const TIMER_SERVER = path.join(ROOT, 'src', 'mcp', 'timer-server.js');
// Reading the operator's desktop: what is open, and a picture of one window — taken where
// it stands, or on a hidden desktop, never by showing anything.
export const SCREEN_SERVER = path.join(ROOT, 'src', 'mcp', 'screen-server.js');
// The Architect's rollback action: restore the project to the checkpoint kept
// before the newest failed run.
export const GIT_SERVER = path.join(ROOT, 'src', 'mcp', 'git-server.js');
// A process a model owns: start, read its log, stop it by the id Synapse issued.
export const PROCESS_SERVER = path.join(ROOT, 'src', 'mcp', 'process-server.js');
// A written prompt becomes a picture: rendered by the operator's ComfyUI and saved
// into the project, where the model can open it and look (src/imagegen.js).
export const IMAGEGEN_SERVER = path.join(ROOT, 'src', 'mcp', 'imagegen-server.js');
// The graph itself is the operator's: an API-format export carrying __PROMPT__,
// __NEG__ and __SEED__. It names their models and their nodes, so it lives with
// this machine's data rather than in the harness (AGENTS.md, rule 2).
export const IMAGE_WORKFLOW_FILE = path.join(DATA_DIR, 'comfy', 'synapse_imagegen_api.json');
// The edit graph: the same kind of export, one that takes a picture in and gives a changed
// one back. It is a second file because it is a second workflow — the models, the encoder
// and the sampler are the operator's, and so is which one is for editing.
export const IMAGE_EDIT_WORKFLOW_FILE = path.join(DATA_DIR, 'comfy', 'synapse_image_edit_api.json');
// The launcher travels with the app; where ComfyUI lives cannot. The template is read and
// the machine's copy is written into data\comfy, inside Synapse — never into the operator's
// ComfyUI folder, which is theirs.
export const COMFY_LAUNCH_TEMPLATE = path.join(ROOT, 'scripts', 'comfy-launch.bat');
export const COMFY_LAUNCH_FILE = path.join(DATA_DIR, 'comfy', 'synapse-launch.bat');
// The hidden wrapper Synapse started for ComfyUI. Written at launch and removed
// by a Stop; Exit uses it to end only a renderer Synapse itself spawned.
export const COMFY_SPAWN_FILE = path.join(DATA_DIR, 'comfy', 'spawned.json');

// SynaBrowse: the tools that drive the harness's own browser. Registered only when the
// operator has switched it on — a browser that can act as them is not a default.
export const BROWSER_SERVER = path.join(ROOT, 'src', 'mcp', 'browser-server.js');
// Project-scoped skills: a per-session server that only sees the project's own folders.
export const SKILL_SERVER = path.join(ROOT, 'src', 'mcp', 'skill-server.js');
export const BROWSER_DIR = path.join(DATA_DIR, 'browser');

// Timers a model set for itself, so an overnight wait survives a restart.
export const TIMERS_FILE = path.join(DATA_DIR, 'timers.json');

export const PID_FILE = path.join(DATA_DIR, 'synapse.pid');

// The engine's own PID, so a restart can stop exactly the engine and nothing
// else.
//
// Matching processes by name is dangerous here and caused real damage: the
// desktop app installs to `...\Programs\@opencodedesktop\OpenCode.exe`, whose
// path contains `@opencode`, so a `Get-Process -Name opencode` filtered on
// `*@opencode*` matches the operator's editor as well as the engine. Read the
// pid from this file instead.
export const ENGINE_PID_FILE = path.join(DATA_DIR, 'engine.pid');

// ── one spelling per path ──────────────────────────────────────────────
// Every "is this the same project" question in the codebase compares paths that
// arrive with different separators, different case and sometimes a trailing slash:
// the config, the engine's session records, a tool call's argument, the operator's
// own typing. This used to be written out in fourteen places — `normDir`, `norm`,
// `dirKey`, `key` — with two behaviours between them, which is how "the same
// folder" became a bug class. There is one spelling now.

/** Forward slashes, no trailing separator, lower case. For comparison only. */
export function normDir(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/** The same spelling with the case kept, for a path shown to the operator. */
function slash(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
}
export const TRACE_REASONS_FILE = path.join(DATA_DIR, 'trace-reasons.json');
