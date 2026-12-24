// A backgrounded command's finish note, drawn as a card rather than as wire format.
//
// The engine tells the model a command finished by appending a synthetic message whose
// text is its own markup — `<shell id="sh_…" state="completed" command="…">output</shell>`.
// The page used to print that verbatim: the message's description (the whole command) as
// an uppercased header and the payload, wrapper and all, as a paragraph of run-together
// output (seen 30 Nov). These tests pin the reading of that message and the card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPage } from './fake-page.mjs';
import { UTF8_PREAMBLE } from '../src/engine-plugins/windows-utf8/index.js';

installPage();
const { renderMessage, shellNoteOf } = await import('../web/transcript.js');

/** The message the engine posts, as it reaches the page: text, description and metadata. */
function shellMessage({ command, output, exit = 0, state = 'completed', truncated = false, id = 'sh_22d6451b5002PjgVN2uNcbvekp' }) {
  const text = `<shell id="${id}" state="${state}" command="${command}">\n${output}\n\nExited with code ${exit}\n</shell>`;
  return {
    id: 'msg_shell_1',
    type: 'synthetic',
    created: 1_760_000_000_000,
    text,
    description: command,
    raw: { metadata: { source: 'shell', shellID: id, jobID: id, state, truncated, exit } },
  };
}

const SCRIPT = 'powershell -NoProfile -ExecutionPolicy Bypass -File "F:\\dev\\Synapse.Projects\\Skyrim_modlist\\.project\\scratch\\body-path-check.ps1"';
const REDIRECT = `${SCRIPT} > "F:\\dev\\Synapse.Projects\\Skyrim_modlist\\.project\\scratch\\resolve-run.log" 2>&1`;

test('a redirection inside the command does not cut the wrapper short', () => {
  // The tag's first `>` belongs to the redirection; the card must still get the whole
  // command and only the output.
  const note = shellNoteOf(shellMessage({ command: REDIRECT, output: '=== body ===\nline two', exit: 1 }));
  assert.equal(note.command, REDIRECT);
  assert.equal(note.body, '=== body ===\nline two');
  assert.equal(note.exit, 1);
  assert.equal(note.id, 'sh_22d6451b5002PjgVN2uNcbvekp');
});

test('the engine\'s exit trailer is the pill, not a second sentence', () => {
  const note = shellNoteOf(shellMessage({ command: SCRIPT, output: '(no output)', exit: 1 }));
  assert.equal(note.body, '(no output)', 'the card would say "Exited with code 1" twice');
});

test('a finished command is one quiet line: the command, a pill, no wire format', () => {
  const html = renderMessage(shellMessage({ command: SCRIPT, output: 'ok', exit: 0 }));
  assert.doesNotMatch(html, /&lt;shell|<shell/, 'the engine\'s markup reached the operator');
  assert.doesNotMatch(html, /SYNAPSE · POWERSHELL/i, 'the command is a header again');
  assert.match(html, /<span class="tool-name">Shell finished<\/span>/);
  assert.match(html, /state-pill ok">Finished/);
  assert.match(html, /data-tool-toggle="shell:msg_shell_1"/, 'the output must fold');
  assert.match(html, /data-line="msg:msg_shell_1"/, 'a finish note is a row that arrives');
  assert.doesNotMatch(html, /msg-role/, 'the row does not need a speaker line above it');
});

test('the line names the script; the whole command is one hover and one click away', () => {
  const html = renderMessage(shellMessage({ command: REDIRECT, output: 'ok', exit: 0 }));
  assert.match(html, /<span class="tool-target">body-path-check\.ps1<\/span>/, 'the head repeats the command instead of naming it');
  assert.match(html, /title="powershell -NoProfile[^"]*resolve-run\.log&quot; 2&gt;&amp;1"/, 'the full command is not on hover');
  assert.match(html, /<pre>powershell -NoProfile[^<]*resolve-run\.log&quot; 2&gt;&amp;1<\/pre>/, 'the full command is not in the fold');
});

test('a non-zero exit is red and named', () => {
  const html = renderMessage(shellMessage({ command: SCRIPT, output: 'boom', exit: 1 }));
  assert.match(html, /state-pill err">Exit 1/);
  assert.match(html, /<pre class="is-error">boom<\/pre>/);
});

test('the output keeps its lines, and is escaped', () => {
  const html = renderMessage(shellMessage({ command: SCRIPT, output: 'a\nb <tag> & "quote"', exit: 0 }));
  assert.match(html, /<pre>a\nb &lt;tag&gt; &amp; &quot;quote&quot;<\/pre>/, 'newlines folded into one paragraph again');
});

test('a truncated output says so', () => {
  const html = renderMessage(shellMessage({ command: SCRIPT, output: 'lots', exit: 0, truncated: true }));
  assert.match(html, /output truncated by the engine/);
});

test('a note without metadata still reads, from the tag alone', () => {
  const m = shellMessage({ command: SCRIPT, output: 'ok', exit: 0 });
  delete m.raw;
  const note = shellNoteOf(m);
  assert.equal(note.command, SCRIPT);
  assert.equal(note.body, 'ok');
  assert.equal(note.state, 'completed');
});

test('a command with newlines inside the tag is still a note, not raw markup', () => {
  // The engine's command carries the operator's newlines, so the `<shell …>` tag spans
  // several lines and its `">` is not on the first one. Reading only the first line found
  // no end, resigned the message to the generic synthetic post, and printed the wire
  // format with the whole command as a header (2 Dec, a BSArch unpack).
  const command = [
    'New-Item -ItemType Directory -Force -Path "F:\\p\\.project\\scratch\\nif" | Out-Null',
    '& "F:\\Tools\\BSArch64.exe" unpack "F:\\Game\\Skyrim - Meshes0.bsa" "F:\\p\\.project\\scratch\\nif" -q -mt',
  ].join('\n');
  const m = {
    id: 'msg_shell_multi',
    type: 'synthetic',
    created: 1,
    description: command,
    text: `<shell id="sh_multi" state="completed" command="${command}">\nBSArch v0.9c\n[1%] [2%] done\n\nExited with code 0\n</shell>`,
    raw: { metadata: { source: 'shell', shellID: 'sh_multi', state: 'completed', truncated: false, exit: 0 } },
  };
  const note = shellNoteOf(m);
  assert.ok(note, 'a multi-line command is not recognised as a shell note');
  assert.equal(note.command, command);
  assert.equal(note.body, 'BSArch v0.9c\n[1%] [2%] done');

  const html = renderMessage(m);
  assert.doesNotMatch(html, /&lt;shell|<shell/, 'the wire format reached the operator');
  assert.doesNotMatch(html, /SYNAPSE · NEW-ITEM/i, 'the command is the header again');
  assert.match(html, /Shell finished/);
  assert.match(html, /BSArch v0\.9c/, 'the output is not in the fold');
  assert.match(html, /Exit 0|Finished/);
});

test('a finished background command hides the UTF-8 setup and the current result wrapper', () => {
  // The engine records the executed command, which carries the UTF-8 setup, in the
  // background-result notification. The operator should see the model's own command
  // and the Russian/Chinese output, never the setup or the wire tag.
  const command = `${UTF8_PREAMBLE}Write-Output 'Привет, мир! 你好，世界！'`;
  const output = 'Привет, мир! 你好，世界！';
  const m = {
    id: 'msg_shell_background',
    type: 'synthetic',
    created: 1,
    description: command,
    text: `<background-result kind="shell" id="sh_bg" state="completed" command="${command}">\n${output}\r\n\n</background-result>`,
    raw: { metadata: { source: 'shell', shellID: 'sh_bg', state: 'completed', truncated: false, exit: 0 } },
  };
  const note = shellNoteOf(m);
  assert.ok(note, 'the background result was not recognised');
  assert.equal(note.command, "Write-Output 'Привет, мир! 你好，世界！'");
  assert.equal(note.body, output);

  const html = renderMessage(m);
  assert.doesNotMatch(html, /\$__synapseUtf8|background-result/, 'the setup or wire tag reached the operator');
  assert.match(html, /<span class="tool-target">Write-Output<\/span>/);
  assert.match(html, new RegExp(output), 'the Unicode output is in the fold');
  assert.match(html, /state-pill ok">Finished/);
});

test('every other harness post is left exactly as it was', () => {
  const html = renderMessage({
    id: 'msg_refused',
    type: 'synthetic',
    created: 1,
    text: 'PROHIBITED: that path is inside SYNAPSE_HARNESS.',
    description: 'permission refused',
  });
  assert.match(html, /Synapse · permission refused/);
  assert.match(html, /PROHIBITED/, 'a refusal is still the post it was');
  assert.equal(shellNoteOf({ type: 'synthetic', text: 'a worker report' }), null);
});
