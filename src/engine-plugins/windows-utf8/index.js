// Give Windows PowerShell UTF-8 streams before a model's shell command runs.
//
// OpenCode 2.4.5 starts pwsh (or Windows PowerShell) with -NoLogo -NoProfile
// -NonInteractive -Command and reads stdout as UTF-8. Without a profile,
// [Console]::OutputEncoding and $OutputEncoding keep the machine's OEM code page
// (IBM437 on this machine), so PowerShell writes "??????" for Cyrillic and Chinese
// before the engine ever sees the output. PYTHONIOENCODING covers Python only.
//
// This bundled engine plugin hooks shell.create.before, after permission decisions
// and before the process starts, and prepends the encoding setup to PowerShell
// commands. The tool's recorded input stays the model's original command.
// cmd.exe is left alone: chcp 65001 did not survive a piped built-in echo here,
// and Windows picks pwsh or powershell ahead of cmd.exe.
import path from 'node:path';

export const PLUGIN_ID = 'synapse.windows-utf8';

// Kept on one line so a background result still shows a readable command after it.
export const UTF8_PREAMBLE =
  '$__synapseUtf8=[Text.UTF8Encoding]::new($false);' +
  '[Console]::InputEncoding=[Console]::OutputEncoding=$__synapseUtf8;' +
  '$OutputEncoding=$__synapseUtf8; ';

const POWERSHELL = new Set(['pwsh', 'pwsh.exe', 'powershell', 'powershell.exe']);
// `using` must be the first statement in a PowerShell command; a preamble before
// it is a parser error. A `param(...)` block must also be first, so it is wrapped
// in a script block after the preamble; `exit` still sets the process exit code.
const USING_FIRST = /^\s*using\s+(?:namespace|module|assembly)\b/i;
const PARAM_FIRST = /^\s*(?:\[[^\]]*\]\s*)*param\s*\(/i;

/**
 * The command to run for one Windows shell invocation.
 *
 * Pure, so the PowerShell and non-Windows branches can be tested without an engine.
 */
export function utf8ShellCommand(command, { shell = '', platform = process.platform } = {}) {
  const text = String(command ?? '');
  if (platform !== 'win32' || !text.trim()) return text;
  const name = path.win32.basename(String(shell || '').trim().replace(/^["']|["']$/g, '')).toLowerCase();
  if (!POWERSHELL.has(name)) return text;
  if (text.startsWith(UTF8_PREAMBLE) || USING_FIRST.test(text)) return text;
  if (PARAM_FIRST.test(text)) return `${UTF8_PREAMBLE}& { ${text}\n}`;
  return UTF8_PREAMBLE + text;
}

/** Apply the encoding setup to one engine shell invocation in place. */
export function applyUtf8Shell(event, options = {}) {
  if (!event || typeof event !== 'object' || typeof event.command !== 'string') return false;
  const next = utf8ShellCommand(event.command, { shell: event.shell, ...options });
  if (next === event.command) return false;
  event.command = next;
  return true;
}

/** OpenCode V2 local plugin. It needs no package import: a plain definition loads. */
export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    await ctx.shell.hook('create.before', (event) => {
      applyUtf8Shell(event);
    });
  },
};
