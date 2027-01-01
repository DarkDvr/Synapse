// The Windows shell's text: Russian, Chinese and every other character reach the
// transcript intact. OpenCode starts pwsh/powershell with -NoProfile and reads its
// piped stdout as UTF-8, while PowerShell's own default stream encoding is the
// machine's OEM code page. The bundled windows-utf8 plugin sets UTF-8 for each
// PowerShell invocation; the chat stores and draws the same Unicode natively.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import plugin, {
  PLUGIN_ID,
  UTF8_PREAMBLE,
  applyUtf8Shell,
  utf8ShellCommand,
} from '../src/engine-plugins/windows-utf8/index.js';
import { normalizeMessage } from '../src/engines/base.js';
import { esc, toolTarget, withoutShellSetup, SHELL_UTF8_SETUP } from '../web/format.js';
import { renderMarkdown } from '../web/md.js';

const RUSSIAN = 'Привет, мир!';
const CHINESE = '你好，世界！';
const MIXED = `${RUSSIAN} ${CHINESE}`;

test('PowerShell gets UTF-8 streams on Windows and the command keeps its text', () => {
  for (const shell of ['C:\\Program Files\\PowerShell\\7\\pwsh.EXE', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'pwsh', 'powershell']) {
    const original = `Write-Output '${MIXED}'`;
    const wrapped = utf8ShellCommand(original, { shell, platform: 'win32' });
    assert.equal(wrapped, UTF8_PREAMBLE + original, `${shell} was not wrapped exactly once`);
    assert.ok(wrapped.endsWith(original), 'the model\'s command is kept whole');
    assert.match(wrapped, /\[Console\]::InputEncoding=\[Console\]::OutputEncoding=/);
    assert.match(wrapped, /\$OutputEncoding=\$__synapseUtf8;/);
  }
});

test('other shells, platforms and empty commands are left alone', () => {
  const original = `Write-Output '${MIXED}'`;
  assert.equal(utf8ShellCommand(original, { shell: '/usr/bin/bash', platform: 'linux' }), original);
  assert.equal(utf8ShellCommand(original, { shell: 'C:\\Windows\\System32\\cmd.exe', platform: 'win32' }), original);
  assert.equal(utf8ShellCommand(original, { shell: 'C:\\Program Files\\Git\\bin\\bash.exe', platform: 'win32' }), original);
  assert.equal(utf8ShellCommand('', { shell: 'pwsh.exe', platform: 'win32' }), '');
});

test('the UTF-8 setup is idempotent', () => {
  const once = utf8ShellCommand(`Write-Output '${MIXED}'`, { shell: 'pwsh.exe', platform: 'win32' });
  assert.equal(utf8ShellCommand(once, { shell: 'pwsh.exe', platform: 'win32' }), once);
  assert.equal(SHELL_UTF8_SETUP, UTF8_PREAMBLE, 'the chat hides the same setup the plugin prepends');
  assert.equal(withoutShellSetup(once), `Write-Output '${MIXED}'`);
});

test('a leading using statement stays first so PowerShell still parses it', () => {
  const original = 'using namespace System.Text; Write-Output \'ok\'';
  assert.equal(utf8ShellCommand(original, { shell: 'pwsh.exe', platform: 'win32' }), original);
});

test('a leading param block is wrapped after the setup so it stays first in its block', () => {
  const original = `param([string]$who='${RUSSIAN}'); Write-Output "$who ${CHINESE}"; exit 7`;
  const wrapped = utf8ShellCommand(original, { shell: 'pwsh.exe', platform: 'win32' });
  assert.equal(wrapped, `${UTF8_PREAMBLE}& { ${original}\n}`);
  assert.match(wrapped, /param\(\[string\]\$who='Привет, мир!'\)/);
});

test('the engine shell hook changes only the executed command', async () => {
  let hookName = '';
  let callback = null;
  await plugin.setup({
    shell: {
      hook(name, fn) { hookName = name; callback = fn; },
    },
  });
  assert.equal(plugin.id, PLUGIN_ID);
  assert.equal(hookName, 'create.before');
  const original = `Write-Output '${MIXED}'`;
  const event = {
    shell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    command: original,
    cwd: 'F:\\work',
    timeout: 500,
    env: { OPENCODE_TERMINAL: '1' },
  };
  callback(event);
  assert.equal(event.command, UTF8_PREAMBLE + original);
  assert.equal(event.cwd, 'F:\\work');
  assert.equal(event.timeout, 500);
  assert.deepEqual(event.env, { OPENCODE_TERMINAL: '1' });
  assert.equal(applyUtf8Shell(event), false, 'a second pass changes nothing');
});

test('chat text, markdown and tool targets preserve Cyrillic and Chinese', () => {
  assert.equal(esc(MIXED), MIXED);
  assert.equal(toolTarget({ name: 'shell', input: { command: `Write-Output '${MIXED}'` } }), `Write-Output '${MIXED}'`);
  const html = renderMarkdown(`**${RUSSIAN}** and \`${CHINESE}\`\n\n| Язык | 语言 |\n| --- | --- |\n| русский | 中文 |`);
  assert.match(html, new RegExp(`<strong>${RUSSIAN}</strong>`));
  assert.match(html, new RegExp(`<code>${CHINESE}</code>`));
  assert.match(html, /русский<\/td><td[^>]*>中文<\/td>/);
  assert.doesNotMatch(html, /\?{2,}/);
});

test('the engine message shape keeps Unicode in a tool call and its output', () => {
  const message = normalizeMessage({
    id: 'msg_unicode',
    type: 'assistant',
    time: { created: 1 },
    content: [{
      type: 'tool',
      id: 'call_unicode',
      name: 'shell',
      state: {
        status: 'completed',
        input: { command: `Write-Output '${MIXED}'` },
        content: [{ type: 'text', text: `${MIXED}\r\n` }],
      },
    }],
  });
  assert.equal(message.parts[0].input.command, `Write-Output '${MIXED}'`);
  assert.equal(message.parts[0].output, `${MIXED}\r\n`);
});

// The real Windows PowerShell proves the preamble fixes its piped output, not just
// that a string was prefixed. It is part of Windows; skip only where it is absent.
const SYSTEM_POWERSHELL = path.join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe',
);
test('Windows PowerShell emits Russian and Chinese as UTF-8 and keeps the exit code', {
  skip: !(process.platform === 'win32' && fs.existsSync(SYSTEM_POWERSHELL)) && 'needs Windows PowerShell',
}, () => {
  const original = `Write-Output '${MIXED}'; Write-Output (Get-Date -Format 'dd MMMM yyyy'); exit 7`;
  const wrapped = utf8ShellCommand(original, { shell: SYSTEM_POWERSHELL, platform: 'win32' });
  const run = spawnSync(SYSTEM_POWERSHELL, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', wrapped], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20_000,
  });
  assert.equal(run.status, 7, run.stderr || 'the exit code changed');
  assert.match(run.stdout, new RegExp(`${RUSSIAN} ${CHINESE}`));
  assert.match(run.stdout, /^\d{2} [А-Яа-яЁё]+ \d{4}/m, 'the Russian month name must survive');
  assert.doesNotMatch(run.stdout, /\?{2,}/);
});
