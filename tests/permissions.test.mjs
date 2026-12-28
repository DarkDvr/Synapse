// The policy, without an engine. Three zones, three answers, and the shapes
// that used to be ambiguous: a relative write, a `..` escape, a shell redirect,
// a path hidden in an environment variable.
//
// Run: node tests\permissions.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { decide, grantKey, rulesFor, zoneOf, inside, isSecret, analyzeCommand, refusalNote, screenTaking, programSubsystem } from '../src/permissions.js';
import { protectionEntries } from '../src/protection.js';
import { scratchDir } from '../src/paths.js';
import { tmpdir } from './tmpdir.mjs';

const HOME = 'C:/Users/tester';
const PROJECT = 'F:/dev/Synapse.Projects/demo';
const HARNESS = 'F:/dev/Synapse';
const SCRATCH = 'F:/dev/Synapse.Projects/demo/.project/scratch';
const CWD = 'F:\\dev\\Synapse.Projects\\demo';

const call = (action, resource, extra = {}) =>
  decide({
    action,
    resources: [resource],
    cwd: CWD,
    projectRoot: PROJECT,
    harnessRoot: HARNESS,
    home: HOME,
    // The shipped default: Synapse itself is a built-in prohibited entry, so a
    // write inside the harness is refused with scope 'prohibited'.
    protection: [{ path: HARNESS, label: 'Synapse', write: false, read: true }],
    ...extra,
  });

const shell = (command, extra = {}) => call('shell', command, extra);

// An inline script is command text with quotes in it, and the analyser reads the words
// like any other command. Two shapes in a Python one-liner used to make an in-project
// read look either unknowable or like the root of the drive, so every one of them drew a
// permission card that Full Auto then answered after the wait (1 Dec, the operator
// working on a PDF inside the project).
test('a format string is not an environment variable, and a bare slash is not a path', () => {
  const format = shell(
    [
      'cd "F:\\dev\\Synapse.Projects\\demo"; python -c "',
      "import json",
      "d=json.load(open('src/data/demo.json',encoding='utf-8'))",
      "for n,p in enumerate(d['pages'],4):",
      "    print('interleaved on p%d'%n, [t['filled'] for t in p['tables']])",
      '"',
    ].join('\n'),
  );
  assert.equal(format.effect, 'allow', '%d is a format string, not a missing env var');
  assert.equal(format.scope, 'project');

  const slash = shell(
    [
      'cd "F:\\dev\\Synapse.Projects\\demo"; python -c "',
      "for t in p['tables']:",
      "    print('   ', ' / '.join(t['entries']))",
      "    print('%-28s'%t['label'])",
      '"',
    ].join('\n'),
  );
  assert.equal(slash.effect, 'allow', "' / ' is a separator in the script, not the drive root");

  // Neither loosening may hide a real path: an absolute path outside still asks.
  assert.equal(shell('python -c "print(1)" > "C:\\Users\\tester\\out.txt"').effect, 'ask');
});

// ── the projects fence (15 Nov) ────────────────────────────────
// A project may not look into another. The projects root is a mandatory protected
// entry and the project in use is the more specific permitted subfolder, so this is
// the existing "most specific path wins" rule rather than a second policy.
test('no project reads or changes another project', () => {
  const sibling = 'F:/dev/Synapse.Projects/other-app/src/app.js';
  const read = shell(`Get-Content "${sibling}"`);
  assert.equal(read.effect, 'deny', 'a read-only command naming another project is refused');
  assert.equal(read.scope, 'prohibited');
  // Plain words and the two constants: the folder, the allowed places, nothing to infer.
  assert.match(read.reason, /outside your project folder/);
  assert.match(read.reason, /\.project\/scratch/);
  assert.match(read.reason, /SYNAPSE_PROJECTS_ROOT/);
  assert.doesNotMatch(read.reason, /another project/i);
  assert.equal(call('read', sibling).effect, 'deny');
  assert.equal(call('write', sibling).effect, 'deny');
  assert.equal(call('read', 'F:/dev/Synapse.Projects').effect, 'deny', 'the root itself too');
  assert.equal(call('read', 'F:/dev/Synapse.Projects/demo-two/x.txt').effect, 'deny', 'a name that starts with ours is still another project');
  // The project in use is the permitted subfolder...
  assert.equal(call('read', `${PROJECT}/src/app.js`).effect, 'allow');
  assert.equal(call('write', `${PROJECT}/src/new.js`).effect, 'allow');
  // ...and so is the scratch folder the brief hands the worker, which is inside it.
  const own = scratchDir(PROJECT);
  assert.equal(call('read', `${own}/probe.ps1`).effect, 'allow');
});

// A worker building into "bin\lab" wrote `..\bin\lab` from its project folder, read the
// refusal as "the protected list", and moved the output to `..\.project\scratch` — one
// level up again. The sentence names the path it refused so the missing folder shows (7 Dec).
test('a leading .. is the projects root, and the refusal says which path it refused', () => {
  const out = shell(
    "cd 'F:\\dev\\Synapse.Projects\\demo'; powershell -NoProfile -File 'src\\build.ps1' -Out '..\\bin\\lab'",
  );
  assert.equal(out.effect, 'deny');
  assert.match(out.reason, /^PROHIBITED: F:\\dev\\Synapse\.Projects\\bin\\lab is outside your project folder, F:\\dev\\Synapse\.Projects\\demo\./);
  const scratch = shell(
    "cd 'F:\\dev\\Synapse.Projects\\demo'; powershell -NoProfile -File 'src\\build.ps1' -Out '..\\.project\\scratch\\lab-build'",
  );
  assert.equal(scratch.effect, 'deny');
  assert.match(scratch.reason, /F:\\dev\\Synapse\.Projects\\\.project\\scratch\\lab-build is outside your project folder/);
  // The same output written inside the project is allowed — the refusal is about the `..`, not the folder name.
  assert.equal(shell("powershell -NoProfile -File 'src\\build.ps1' -Out 'bin\\lab'").effect, 'allow');
});

test('refusals about folders name the path, the project, the constant, and where you may work', () => {
  const build = shell('powershell -File app/build.ps1 -Portable -Out ../bin');
  assert.equal(build.effect, 'deny');
  // The refused path and the project folder, both spelled as Windows does: a model can
  // see the missing folder name without reasoning about `..` (7 Dec).
  assert.match(build.reason, /F:\\dev\\Synapse\.Projects\\bin is outside your project folder, F:\\dev\\Synapse\.Projects\\demo\./);
  // No "projects root", no other projects, no working-directory lecture: the folder and
  // its constant, that neither may be browsed, and the two places it may work (17 Nov).
  assert.match(build.reason, /\(SYNAPSE_PROJECTS_ROOT\) is not permitted for you to browse/);
  assert.doesNotMatch(build.reason, /the projects root/i);
  assert.doesNotMatch(build.reason, /another project/i);
  assert.match(build.reason, /\$PWD/);
  assert.match(build.reason, /\.project\/scratch/);
  assert.match(build.reason, /SYNAPSE_PROJECTS_ROOT/);

  // The harness gets the same shape, with its own constant. (Its sources are readable —
  // the harness is read-only, not closed — but its data and config folders are not.)
  const inside = call('read', `${HARNESS}/data/synapse.pid`);
  assert.equal(inside.effect, 'deny');
  assert.match(inside.reason, /inside SYNAPSE_HARNESS \(F:\\dev\\Synapse\)/);
  assert.match(inside.reason, /\$PWD/);
  assert.match(inside.reason, /\.project\/scratch/);
  assert.doesNotMatch(inside.reason, /private files/i);
});

test('a path with an invisible character says so, not "outside your project"', () => {
  // 8 Dec, the "test" project: a model typed a read path with a zero-width space inside
  // the folder's name. The path resolved outside the project and the refusal lectured it
  // about the projects root — true and useless — and it took several turns to climb out.
  const good = `${CWD}\\.project\\art\\mxew3lkfdjq0x.png`;
  assert.equal(call('read', good).effect, 'allow');

  const zwsp = `${CWD.slice(0, 21)}\u200b${CWD.slice(21)}\\.project\\art\\mxew3lkfdjq0x.png`;
  const refused = call('read', zwsp);
  assert.equal(refused.effect, 'deny');
  assert.match(refused.reason, /invisible character/);
  assert.match(refused.reason, /zero-width space, U\+200B/);
  assert.match(refused.reason, /position \d+/, 'it says where the character is');
  assert.match(refused.reason, /list the folder and copy the exact name/);
  assert.doesNotMatch(refused.reason, /SYNAPSE_PROJECTS_ROOT/, 'the fence is not the story here');

  // The same guard on a command line, where the character is inside a quoted path.
  const shell = call('shell', `type "${zwsp}"`);
  assert.equal(shell.effect, 'deny');
  assert.match(shell.reason, /U\+200B/);

  // A soft hyphen and a byte-order mark are the same fault, and are named as themselves.
  assert.match(call('read', `${CWD}\\a\u00adb.png`).reason, /soft hyphen, U\+00AD/);
  assert.match(call('write', `${CWD}\\a\ufeffb.png`).reason, /byte-order mark, U\+FEFF/);
});

test('the projects fence is mandatory: the boxes cannot switch it off', () => {
  const entries = protectionEntries(
    { protection: { builtinsOff: ['projects'], builtinsSealed: ['projects'] } },
    { env: {} },
  );
  const row = entries.find((entry) => entry.id === 'projects');
  assert.ok(row, 'the projects root is a built-in entry');
  assert.equal(row.write, false, 'a write into another project is refused whatever the config says');
  assert.equal(row.read, false, 'so is a read');
  assert.equal(row.mandatory, true, 'and the pane shows why its boxes are disabled');
});

// ── zones ───────────────────────────────────────────────────────
test('the three zones, and the boundary between them', () => {
  assert.equal(zoneOf(`${PROJECT}/src/app.js`, { projectRoot: PROJECT, harnessRoot: HARNESS }), 'project');
  assert.equal(zoneOf(`${HARNESS}/src/api.js`, { projectRoot: PROJECT, harnessRoot: HARNESS }), 'harness');
  assert.equal(zoneOf('C:/Windows/system32', { projectRoot: PROJECT, harnessRoot: HARNESS }), 'outside');
  // A sibling whose name starts with the project's name is not the project.
  assert.equal(inside(`${PROJECT}two/x`, PROJECT), false);
});

test('a credential store is recognised, and a similar name is not', () => {
  assert.equal(isSecret('C:/Users/tester/.ssh/id_rsa', { home: HOME }), true);
  assert.equal(isSecret('C:/Users/tester/.sshx/id_rsa', { home: HOME }), false);
});

// Browser profiles hold cookies, and Edge's is still refused as a credential
// store. Brave moved to the prohibited list (src/protection.js): it is the
// operator's to delete from that list, and its entry refuses reads as well.
test('browser profiles are refused, and Brave through the prohibited list', () => {
  // Edge is the browser we do use; its profile is still not a model's to read.
  assert.equal(call('read', `${HOME}/AppData/Local/Microsoft/Edge/User Data/Default/Cookies`).effect, 'deny');
  const brave = `${HOME}/AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Cookies`;
  const guarded = [{ path: `${HOME}/AppData/Local/BraveSoftware`, write: false, read: false, label: 'Brave' }];
  assert.equal(call('read', brave, { protection: guarded }).effect, 'deny');
  assert.equal(call('read', brave, { protection: guarded }).scope, 'prohibited');
  assert.equal(call('edit', brave, { protection: guarded }).effect, 'deny');
});

// ── file writes ─────────────────────────────────────────────────
test('a write inside the workspace is allowed, relative or absolute', () => {
  assert.equal(call('edit', 'src/app.js').effect, 'allow');
  assert.equal(call('edit', `${PROJECT}/src/app.js`).effect, 'allow');
  assert.equal(call('edit', '.project/plan.json').effect, 'allow');
});

test('a write that climbs out of the workspace asks — unless it lands in another project', () => {
  // `..\other` is the sibling project, so the projects fence answers and the operator
  // is not asked (15 Nov).
  assert.equal(call('edit', '../other/file.txt').effect, 'deny');
  assert.equal(call('edit', '../../Windows/x.txt').effect, 'ask');
});

test('a write into the harness is denied, not asked', () => {
  assert.equal(call('edit', `${HARNESS}/src/api.js`).effect, 'deny');
  assert.equal(call('write', 'F:\\dev\\Synapse\\AGENTS.md').effect, 'deny');
});

test('a write anywhere else asks the operator', () => {
  assert.equal(call('edit', 'C:/Projects/other/main.js').effect, 'ask');
  assert.equal(call('edit', 'D:/scratch.txt').effect, 'ask');
});

test('a write into a credential store is denied', () => {
  assert.equal(call('edit', 'C:/Users/tester/.ssh/authorized_keys').effect, 'deny');
});

// Synapse's own temp is plumbing. A model that goes looking for a build's temp files is
// told where its own temp goes, in one sentence, instead of "Synapse is the app itself".
test('Synapse\'s own temp is refused, and the note names the folder to use', () => {
  const file = `${HARNESS}/data/temp/obj/x.dll`;
  const write = call('edit', file);
  assert.equal(write.effect, 'deny');
  assert.equal(write.scope, 'temp', 'the temp folder is answered as temp, not as the harness');
  const read = call('read', file);
  assert.equal(read.scope, 'temp');
  assert.match(read.reason, /may not read or write there/, 'a read-only call is told the full rule');
  assert.equal(shell(`Set-Content "${HARNESS}/data/temp/x.txt" hi`).scope, 'temp');
  const note = refusalNote({ scope: 'temp', policy: true });
  assert.match(note, /Synapse's own temp folder, not yours/);
  assert.match(note, /\.project\\scratch\\temp/, 'the note does not say where to put it');
  assert.match(note, /\$env:TEMP/, 'the note does not show how to point TEMP there');
  // And the folder the note points at is allowed: the note must not send it somewhere
  // the policy refuses in turn.
  assert.equal(call('edit', `${PROJECT}/.project/scratch/temp/x.dll`).effect, 'allow');
});

// Scratch is inside the project and is the only place a model writes throwaway files:
// it exists so a probe never has to go into the machine's temp folder or the product's
// own files.
test('the project scratch is writable without asking, and is not the harness', () => {
  const base = {
    cwd: CWD,
    projectRoot: PROJECT,
    harnessRoot: HARNESS,
    home: HOME,
    protection: [{ path: HARNESS, label: 'Synapse', write: false, read: true }],
  };
  const file = `${scratchDir(PROJECT)}/probe.ps1`;
  assert.equal(zoneOf(file, { projectRoot: PROJECT, harnessRoot: HARNESS }), 'project');
  const write = decide({ ...base, action: 'edit', resources: [file] });
  assert.equal(write.effect, 'allow');
  assert.equal(write.outside, false);
  assert.equal(write.scope, 'project');
  const shell = decide({ ...base, action: 'shell', resources: [`Set-Content "${file}" hi`] });
  assert.equal(shell.effect, 'allow');
  // The harness is still denied, though it is not far away.
  assert.equal(decide({ ...base, action: 'edit', resources: [`${HARNESS}/src/api.js`] }).effect, 'deny');
});

// ── shell ───────────────────────────────────────────────────────
test('git is a read when it only looks, and a write when it can change things', () => {
  for (const command of [
    'git status',
    'git log --oneline -5',
    'git -C .project log -- design/mock-2.html',
    'git -C .project show HEAD~1:design/design.md',
    'git diff HEAD~1',
    'git rev-parse HEAD',
    'git branch',
  ]) {
    const answer = shell(command);
    assert.equal(answer.effect, 'allow', `${command}: ${answer.reason}`);
  }
  // The distinction has teeth when the command names the harness: a history read is a
  // read of readable files, while a write subcommand is the harness write it is.
  assert.equal(shell('git -C "F:\\dev\\Synapse" log --oneline -3').effect, 'allow');
  assert.equal(shell('git -C "F:\\dev\\Synapse" add -A').effect, 'deny');
});

test('a command that touches nothing is allowed', () => {
  assert.equal(shell('echo probe-shell-ok').effect, 'allow');
  assert.equal(shell('npm test').effect, 'allow');
});

test('a command that stays in the workspace is allowed', () => {
  assert.equal(shell('Get-Content .\\package.json').effect, 'allow');
  assert.equal(shell('node src\\index.js').effect, 'allow');
});

// A shipped tool's own arguments are not shell syntax (14 Nov). The visual-review
// renderer is given a CSS attribute selector and a `--eval` with an arrow in it; the
// analyzer read `=>` as a redirect and the escaped quotes in the selector as a path, so a
// Designer's render asked the operator for permission every single time.
test('a shipped tool with a selector and an arrow in its arguments runs without asking', () => {
  const cmd =
    'node "F:\\dev\\Synapse\\skills\\visual-review\\bin\\shot.mjs" ".project/design/mock-calculator.html" ' +
    '--widths 1440 --height 900 --do "click:[data-state=\\"long\\"]; wait:300" ' +
    '--eval "(()=>{const v=document.querySelector(\'.cal\')?.textContent; return v;})()"';
  const info = analyzeCommand(cmd, CWD);
  assert.deepEqual(info.redirects, [], 'an arrow is not a redirect');
  assert.ok(!info.paths.some((p) => /long/.test(p)), 'the selector is not a path');
  assert.equal(shell(cmd).effect, 'allow');
});

test('a real redirect is still a redirect', () => {
  const info = analyzeCommand('node "F:\\dev\\Synapse\\skills\\visual-review\\bin\\shot.mjs" page.html --eval "x" > out.txt', CWD);
  assert.deepEqual(info.redirects, [`${PROJECT}/out.txt`]);
});

// "Always Allow" on a shell card is about the command and the files it names,
// not the exact argument string: the model re-runs the same script with a pipe
// or another flag, and every variant used to ask again.
test('an always-allow covers the same script with a different tail, not another file', () => {
  const base = { cwd: CWD, projectRoot: PROJECT, harnessRoot: HARNESS, home: HOME };
  const script = 'C:/Users/tester/AppData/Local/Temp/opencode/probe.ps1';
  const one = grantKey({ ...base, action: 'shell', resources: [`powershell -NoProfile -File "${script}"`] });
  const two = grantKey({
    ...base,
    action: 'shell',
    resources: [`powershell -NoProfile -ExecutionPolicy Bypass -File "${script}" 2>&1 | Select-Object -First 30`],
  });
  assert.deepEqual(one, two);
  const other = grantKey({
    ...base,
    action: 'shell',
    resources: [`powershell -NoProfile -File "C:/Users/tester/AppData/Local/Temp/opencode/other.ps1"`],
  });
  assert.notDeepEqual(one, other, 'another file is another consent');
  const read = grantKey({ ...base, action: 'shell', resources: [`Get-Content "${script}"`] });
  assert.notDeepEqual(one, read, 'reading a file is not running it');
});

test('the same file under two names is one grant', () => {
  const base = { projectRoot: PROJECT, harnessRoot: HARNESS, home: HOME };
  const rel = grantKey({ ...base, action: 'edit', resources: ['bin/app.js'], cwd: CWD });
  const abs = grantKey({ ...base, action: 'edit', resources: [`${PROJECT}/bin/app.js`], cwd: CWD });
  assert.deepEqual(rel, abs);
});

// The sentence is what the log and the card say. A read of the project itself
// used to be logged as "outside the project" because the allow branch had one
// string for both sides of the boundary, which is exactly the kind of sentence
// that makes a later reader trust the wrong thing.
test('the reason says which side of the boundary a read is on', () => {
  const inside = shell('Get-Item bin/FeverTracker.exe');
  assert.equal(inside.effect, 'allow');
  assert.equal(inside.outside, false);
  assert.match(inside.reason, /in the project folder/);

  const beyond = shell('Get-Content F:\\dev\\Synapse\\logs\\app.log -Tail 5');
  assert.equal(beyond.effect, 'allow');
  assert.equal(beyond.outside, true);
  assert.match(beyond.reason, /outside the project/);
});

test('reading the harness is allowed; writing it is denied', () => {
  assert.equal(shell('Get-Content F:\\dev\\Synapse\\logs\\app.log -Tail 5').effect, 'allow');
  assert.equal(shell('Set-Content F:\\dev\\Synapse\\AGENTS.md hi').effect, 'deny');
  assert.equal(shell('Get-Content F:\\dev\\Synapse\\logs\\app.log > F:\\dev\\Synapse\\logs\\copy.log').effect, 'deny');
  // The same allow-list as a file read: keys and state are not documents.
  assert.equal(shell('Get-Content F:\\dev\\Synapse\\data\\provider-keys.json').effect, 'deny');
  // Running a shipped script is the toolbox; deleting one is not.
  assert.equal(shell('Remove-Item F:\\dev\\Synapse\\skills\\visual-review\\SKILL.md').effect, 'deny');
});

test('a read-only harness path beside a version probe is a read', () => {
  // The 16 Nov card: `node --version` is not a read verb, so the whole command was
  // judged as a possible write and the Test-Path of a shipped skill asked "changing
  // Synapse is a deliberate choice". A read statement is a read whatever its neighbour.
  const readBesideProbe = shell(
    'node --version; Test-Path "F:\\dev\\Synapse\\skills\\visual-review\\bin\\shot.mjs"; Test-Path ".project\\scratch"',
    { protection: [] },
  );
  assert.equal(readBesideProbe.effect, 'allow', readBesideProbe.reason);
  const writeBesideProbe = shell(
    'node --version; Set-Content "F:\\dev\\Synapse\\skills\\visual-review\\bin\\shot.mjs" x',
    { protection: [] },
  );
  assert.equal(writeBesideProbe.effect, 'ask', 'a real write still asks');
  assert.equal(writeBesideProbe.scope, 'harness');
});

test('the shipped toolbox may run', () => {
  assert.equal(
    shell('node F:\\dev\\Synapse\\skills\\visual-review\\bin\\shot.mjs page.html').effect,
    'allow',
  );
  // 4 Nov: a worker wrapped the same call in `timeout 30`, and the whole
  // command's head was not an interpreter, so a shipped tool read as a harness
  // write and was refused. The statement is what matters, not its first word.
  assert.equal(
    shell('timeout 30 node F:\\dev\\Synapse\\skills\\visual-review\\bin\\shot.mjs page.html').effect,
    'allow',
  );
  // Inline code is not a shipped tool: `-e` must not buy a write into skills/.
  assert.equal(
    shell('node -e "x" F:\\dev\\Synapse\\skills\\visual-review\\SKILL.md').effect,
    'deny',
  );
  // 5 Nov: PowerShell's call operator is how a worker runs a shipped `.ps1` that is
  // not on PATH — the only form the shell offers — and it has no interpreter word
  // for the rule above to find. It was refused as a harness write, so the operator's
  // own skills were unusable through their shell's syntax.
  assert.equal(
    shell('& "F:\\dev\\Synapse\\skills\\app-check\\bin\\window.ps1" -Action query -TargetPid 111000').effect,
    'allow',
  );
  // The exemption is per statement: the same command may not also delete a skill.
  assert.equal(
    shell('& "F:\\dev\\Synapse\\skills\\app-check\\bin\\window.ps1"; Remove-Item F:\\dev\\Synapse\\skills\\visual-review\\SKILL.md').effect,
    'deny',
  );
  // A script that is in the harness but not in skills/ is not a shipped tool.
  assert.equal(shell('& "F:\\dev\\Synapse\\src\\build.ps1"').effect, 'deny');
});

// A skill's assets are made to be copied into a project. `Copy-Item` is not a read
// verb, so the source under `skills/` counted as a write into the harness and the
// built-in PROHIBITED entry refused the scaffold: a coder had to read every file
// and write it again (8 Nov). The carve-out is a copy whose sources are all under
// `skills/` and whose destination is outside Synapse.
test('a skill may copy its assets into a project', () => {
  const scaffold = 'F:\\dev\\Synapse\\skills\\win-app\\template';
  const copy = shell(`Copy-Item "${scaffold}" ".\\bin" -Recurse`);
  assert.equal(copy.effect, 'allow');
  assert.equal(copy.outside, false);
  assert.equal(copy.scope, 'project');
  assert.match(copy.reason, /copies a shipped asset/);
  // The aliases, a wildcard and the flag forms are the same command.
  assert.equal(shell(`cp -Recurse "${scaffold}\\*" "bin\\app"`).effect, 'allow');
  assert.equal(shell(`Copy-Item -Path "${scaffold}" -Destination "bin\\app" -Recurse`).effect, 'allow');
  assert.equal(shell(`Copy-Item -LiteralPath "${scaffold}" -Destination ".\\app" -Recurse`).effect, 'allow');
  // A second statement is judged on its own: a copy beside a project write is fine.
  assert.equal(
    shell(`Copy-Item "${scaffold}" ".\\bin" -Recurse\nSet-Content .\\bin\\README.txt hi`).effect,
    'allow',
  );
});

// The fonts and stylesheets the interface ships are assets too. A model could read a font
// and was refused its copy — it fetched the same open-licence font from a CDN instead, the
// one thing a project with no network at runtime cannot have (4 Dec).
test('a font the interface ships may be copied into a project', () => {
  const font = 'F:\\dev\\Synapse\\web\\vendor\\fonts\\manrope-var.woff2';
  assert.equal(shell(`Copy-Item "${font}" "design\\fonts\\manrope-var.woff2"`).effect, 'allow');
  assert.equal(shell(`Copy-Item "${font}" "design\\fonts\\manrope-var.woff2" -Force`).effect, 'allow');
  assert.equal(
    shell(`New-Item -ItemType Directory -Force -Path design\\fonts | Out-Null; Copy-Item "${font}" "design\\fonts\\manrope-var.woff2" -Force; Get-ChildItem design`).effect,
    'allow',
    'the command a model actually wrote',
  );
  // The stylesheet beside the fonts is the same kind of asset.
  assert.equal(shell('Copy-Item "F:\\dev\\Synapse\\web\\vendor\\summit.css" ".\\assets"').effect, 'allow');
  // The harness's own code is readable but not an asset, and the folders that hold keys
  // and state are not readable at all.
  assert.equal(shell('Copy-Item "F:\\dev\\Synapse\\src\\permissions.js" ".\\bin"').effect, 'deny');
  assert.equal(shell('Copy-Item "F:\\dev\\Synapse\\config\\synapse.config.json" ".\\x"').effect, 'deny');
  assert.equal(shell(`Copy-Item "${font}" "F:\\dev\\Synapse\\web\\vendor\\x.woff2"`).effect, 'deny', 'into Synapse is still a change');
});
test('the copy carve-out is a copy, not a way into the harness', () => {
  const scaffold = 'F:\\dev\\Synapse\\skills\\win-app\\template';
  // A move would delete the skill it names.
  assert.equal(shell(`Move-Item "${scaffold}" ".\\bin"`).effect, 'deny');
  // A copy into Synapse is still a change to Synapse.
  assert.equal(shell(`Copy-Item "${scaffold}" "F:\\dev\\Synapse\\skills\\other" -Recurse`).effect, 'deny');
  // A source elsewhere in the harness is not a skill.
  assert.equal(shell('Copy-Item "F:\\dev\\Synapse\\src\\permissions.js" ".\\bin"').effect, 'deny');
  // A `..` that climbs out of skills/ resolves out of it.
  assert.equal(shell('Copy-Item "F:\\dev\\Synapse\\skills\\..\\src\\permissions.js" ".\\bin"').effect, 'deny');
  // A copy is not an excuse for a statement that deletes the skill.
  assert.equal(
    shell(`Copy-Item "${scaffold}" ".\\bin" -Recurse\nRemove-Item "${scaffold}" -Recurse`).effect,
    'deny',
  );
  // The destination is still judged as the write it is: the Desktop asks, and a
  // protected folder is refused.
  const away = shell(`Copy-Item "${scaffold}" "C:\\Users\\tester\\Desktop\\app" -Recurse`);
  assert.equal(away.effect, 'ask');
  assert.equal(away.scope, 'outside');
  const windows = [
    { path: HARNESS, label: 'Synapse', write: false, read: true },
    { path: 'C:/Windows', label: 'Windows', write: false, read: true },
  ];
  assert.equal(
    shell(`Copy-Item "${scaffold}" "C:\\Windows\\System32\\evil" -Recurse`, { protection: windows }).effect,
    'deny',
  );
});

test('changing directory out of the workspace turns a write into a question', () => {
  assert.equal(shell('cd D:\\projects; del x').effect, 'ask');
  // A read of another folder stays allowed even through a cd.
  assert.equal(shell('cd D:\\logs; Get-Content today.txt').effect, 'allow');
});

test('a redirect outside asks; a read of the same place does not', () => {
  assert.equal(shell('echo x > D:\\scratch\\out.txt').effect, 'ask');
  assert.equal(shell('Get-Content C:\\Users\\tester\\notes.txt').effect, 'allow');
});

test('a credential store is denied even through a command', () => {
  assert.equal(shell('Get-Content C:\\Users\\tester\\.ssh\\id_rsa').effect, 'deny');
});

test('a path the harness cannot resolve asks instead of guessing', () => {
  const name = 'SYNAPSE_TEST_NOT_SET';
  assert.equal(shell(`Set-Content $env:${name}\\out.txt x`).effect, 'ask');
});

test('listing the harness root is allowed; its state is not', () => {
  assert.equal(shell('Get-ChildItem F:\\dev\\Synapse').effect, 'allow');
  assert.equal(shell('Get-ChildItem F:\\dev\\Synapse\\data -Recurse').effect, 'deny');
});

test('a directory change written after a flag is still read', () => {
  assert.equal(shell('Set-Location -Path D:\\projects; del x').effect, 'ask');
});

test('a command that edits another repository asks', () => {
  assert.equal(shell('git -C F:\\other\\repo commit -am wip').effect, 'ask');
});

// ── reads ───────────────────────────────────────────────────────
test('reading outside is allowed, except a credential store', () => {
  assert.equal(call('read', 'C:/Windows/system32/drivers/etc/hosts').effect, 'allow');
  assert.equal(call('read', 'C:/Users/tester/.aws/credentials').effect, 'deny');
});

test('reading the harness is allowed except where keys and state live', () => {
  // Documents, source and scaffolds are readable.
  assert.equal(call('read', `${HARNESS}/logs/app.log`).effect, 'allow');
  assert.equal(call('read', `${HARNESS}/docs/notes/engine-notes.md`).effect, 'allow');
  assert.equal(call('read', `${HARNESS}/AGENTS.md`).effect, 'allow');
  // The Windows shell is not here any more: it is the win-app skill's template, so a
  // scaffold asset reaches a project without the harness being read (7 Nov).
  assert.equal(call('read', `${HARNESS}/templates/win-app/README.md`).effect, 'deny');
  // Keys and state are not.
  assert.equal(call('read', `${HARNESS}/data/provider-keys.json`).effect, 'deny');
  assert.equal(call('read', `${HARNESS}/config/synapse.config.json`).effect, 'deny');
  assert.equal(call('read', `${HARNESS}/bin/node/node.exe`).effect, 'deny');
  assert.equal(call('read', `${HARNESS}/.git/HEAD`).effect, 'deny');
});

// The list is a denylist, and that is the point: it used to be an allowlist, so every
// folder Synapse gained was refused until someone remembered to add it. `templates/`
// was refused that way, two reads in one step were declined, and the engine ended the
// turn as interrupted — the operator saw a run stop for reading a file that is not a
// secret (7 Nov).
test('a folder added to the harness later is readable without being listed', () => {
  assert.equal(call('read', `${HARNESS}/some-folder-added-later/notes.md`).effect, 'allow');
  assert.equal(call('read', `${HARNESS}/another one/file.txt`).effect, 'allow');
});

test('the folders that hold keys and state stay refused, and they are the ones on disk', () => {
  for (const rel of ['data/provider-keys.json', 'config/synapse.config.json']) {
    if (!fs.existsSync(path.join(process.cwd(), rel))) continue;
    assert.equal(call('read', `${HARNESS}/${rel.replace(/\//g, '\\')}`).effect, 'deny', `${rel} must stay refused`);
  }
});

test('a relative climb into the harness is judged as the harness', () => {
  assert.equal(call('read', '..\\..\\Synapse\\data\\provider-keys.json').effect, 'deny');
  assert.equal(call('edit', '..\\..\\Synapse\\AGENTS.md').effect, 'deny');
});

test('a secrets file asks, and its example does not', () => {
  assert.equal(call('read', '.env').effect, 'ask');
  assert.equal(call('read', '.env.example').effect, 'allow');
});

// ── everything else, and the ruleset ────────────────────────────
test('execute asks; an ordinary capability is not restricted', () => {
  assert.equal(call('execute', 'return 6 * 7;').effect, 'ask');
  assert.equal(call('webfetch', 'https://example.com').effect, 'allow');
  assert.equal(call('question', '*').effect, 'allow');
});

test('the ruleset asks for writes, shells, code and reads, and denies credential stores', () => {
  const rules = rulesFor({ harnessRoot: HARNESS, home: HOME });
  const has = (action, effect, needle = '') =>
    rules.some((r) => r.action === action && r.effect === effect && String(r.resource).includes(needle));
  assert.ok(has('edit', 'ask'));
  // The write tool is a separate action, and it is the one that was missing until
  // the smoke test found a file on the Desktop nobody was asked about (7 Nov).
  assert.ok(has('write', 'ask'));
  assert.ok(has('shell', 'ask'));
  assert.ok(has('execute', 'ask'));
  assert.ok(has('read', 'ask'));
  assert.ok(has('read', 'deny', '.ssh'));
});

test('a write outside the project asks, and a write inside it does not', () => {
  assert.equal(call('write', 'C:/Users/tester/Desktop/x.txt').effect, 'ask');
  assert.equal(call('write', `${PROJECT}/notes.md`).effect, 'allow');
  // The harness is refused outright, not asked about: it is the app itself.
  assert.equal(call('write', `${HARNESS}/web/app.js`).effect, 'deny');
});

test('a newline separates two commands, so a read cannot excuse a write', () => {
  const outside = shell('Test-Path D:\\\nSet-Content -Path D:\\x.txt -Value hi');
  assert.equal(outside.effect, 'ask');

  const harness = shell(`Get-Content ${HARNESS}/logs/app.log\nSet-Content -Path ${HARNESS}/AGENTS.md -Value hi`);
  assert.equal(harness.effect, 'deny');

  const info = analyzeCommand('Test-Path D:\\\nSet-Content -Path D:\\x.txt -Value hi', CWD, { home: HOME });
  assert.equal(info.readsOnly, false);
});

test('a shell command split into resources keeps its line boundaries', () => {
  const answer = decide({
    action: 'shell',
    resources: ['Test-Path F:\\perm-test', 'Set-Content -Path F:\\perm-test\\newline.txt -Value x'],
    cwd: CWD,
    projectRoot: PROJECT,
    harnessRoot: HARNESS,
    home: HOME,
  });
  assert.equal(answer.effect, 'ask', 'the write on line two must not be excused by the read on line one');
});

test('an app-data write gets the portable hint', () => {
  const answer = decide({
    action: 'edit',
    resources: [`${HOME}/AppData/Roaming/FeverTracker/data.json`],
    cwd: CWD,
    projectRoot: PROJECT,
    harnessRoot: HARNESS,
    home: HOME,
  });
  assert.equal(answer.effect, 'ask');
  assert.match(answer.reason, /data folder beside the executable/);
  const other = decide({
    action: 'edit',
    resources: ['D:/x.txt'],
    cwd: CWD,
    projectRoot: PROJECT,
    harnessRoot: HARNESS,
    home: HOME,
  });
  assert.equal(other.effect, 'ask');
  assert.doesNotMatch(other.reason, /data folder beside the executable/);
});

test('reading AppData while writing in the project does not ask', () => {
  // The QC migration read the old AppData file and wrote its report in scratch;
  // the whole command was judged an outside write because it contained both.
  const command = `Get-Content "${HOME}/AppData/Roaming/FeverTracker/data.json"\nSet-Content "${PROJECT}/after.txt" hi`;
  assert.equal(shell(command).effect, 'allow');
});

test('an outside read beside a scratch delete does not ask', () => {
  const command =
    `Get-ChildItem "D:\\temp\\fever tracker" -File\n` +
    `Remove-Item "${scratchDir(PROJECT)}/q2.png" -Force`;
  const answer = decide({
    action: 'shell',
    resources: [command],
    cwd: CWD,
    projectRoot: PROJECT,
    harnessRoot: HARNESS,
    home: HOME,
  });
  assert.equal(answer.effect, 'allow');
});

test('an outside write next to an AppData read still asks, with the right reason', () => {
  const command =
    `Get-Content "${HOME}/AppData/Roaming/FeverTracker/data.json"\n` +
    `Remove-Item "D:\\temp\\fever tracker\\data\\webview2" -Recurse -Force`;
  const answer = decide({
    action: 'shell',
    resources: [command],
    cwd: CWD,
    projectRoot: PROJECT,
    harnessRoot: HARNESS,
    home: HOME,
  });
  assert.equal(answer.effect, 'ask');
  assert.doesNotMatch(answer.reason, /data folder beside the executable/);
});

test('a shell command is split without breaking a quoted separator', () => {
  const info = analyzeCommand('Get-Content "F:\\dev\\Synapse\\logs\\a;b.log"', CWD, { home: HOME });
  assert.deepEqual(info.paths, ['F:/dev/Synapse/logs/a;b.log']);
});

test('a PowerShell pattern is not a path', () => {
  // The regex in -notmatch resolved to the drive root and made this read-only
  // verification ask; the flag now skips its pattern argument.
  const command = `Get-ChildItem bin\\publish\\FeverTracker.exe,bin\\FeverTracker.exe
Select-Object FullName,LastWriteTime
echo ---
Get-ChildItem bin -Recurse -File -Include *.cs,*.xaml,*.csproj,*.html,*.css,*.js,*.ico
Where-Object { $_.FullName -notmatch '\\\\(obj|publish|tests)\\\\' }
Sort-Object LastWriteTime -Descending
Select-Object -First 1
node --test bin/tests/*.test.mjs 2>&1
Select-String "tests |pass |fail "`;
  const info = analyzeCommand(command, CWD, { home: HOME });
  assert.equal(info.paths.some((p) => p.startsWith('/(obj')), false);
  assert.equal(shell(command).effect, 'allow');
  // A pattern's replacement is skipped too, and a real outside write still asks.
  assert.equal(shell("Get-Content x.log -replace '\\\\', '/'").effect, 'allow');
  assert.equal(shell('Set-Content D:\\x.txt hi').effect, 'ask');
});

test('every decision carries a reason the operator can read', () => {
  for (const answer of [call('edit', 'src/a.js'), call('edit', 'D:/x'), call('edit', `${HARNESS}/x`)]) {
    assert.equal(typeof answer.reason, 'string');
    assert.ok(answer.reason.length > 3);
  }
});

test('a refusal tells the model why and where to escalate', () => {
  const harness = refusalNote({ role: 'coder-1', scope: 'harness' });
  assert.match(harness, /permanently/);
  assert.match(harness, /Do not try another/);

  const worker = refusalNote({ role: 'coder-1', scope: 'outside' });
  assert.match(worker, /declined/);
  assert.match(worker, /report/);

  const architect = refusalNote({ role: null, scope: 'outside' });
  assert.match(architect, /chat/);
});

test('the operator\'s own reason travels with the refusal', () => {
  // A rule about workarounds is useful; "that file is generated" is what stops
  // the worker guessing again.
  const note = refusalNote({ role: 'coder-1', scope: 'outside', reason: '  That file is\n generated.  ' });
  assert.match(note, /They said: "That file is generated\."/);
  assert.match(note, /Do not try another/);
  // No reason, no empty sentence.
  assert.doesNotMatch(refusalNote({ role: 'coder-1', scope: 'outside' }), /They said/);
  // Bounded, and flattened to one line: it is a sentence inside a message. The
  // reason is capped at 300 characters, so the note stays a paragraph.
  const long = refusalNote({ role: 'coder-1', scope: 'outside', reason: `x${'y'.repeat(500)}` });
  assert.ok(long.length < 620, `${long.length} characters`);
  assert.match(long, new RegExp(`y{299}`));
  assert.doesNotMatch(long, new RegExp(`y{300}`));
  assert.doesNotMatch(long, /\n/);
});

test('a Single chat is told a refusal is not a stop, and to carry on', () => {
  const note = refusalNote({ single: true, scope: 'outside' });
  assert.match(note, /not the work/);
  assert.match(note, /Try a different approach and keep working/);
  assert.match(note, /not a Stop/);
  assert.doesNotMatch(note, /Do not try another path/);
  assert.doesNotMatch(note, /ask them why/);
  // The operator's reason is the point of "Reject With Reason": it travels back
  // and the model acts on it, rather than being buried under boilerplate.
  const withReason = refusalNote({ single: true, scope: 'outside', reason: '  Use tar, not Python.  ' });
  assert.match(withReason, /They said: "Use tar, not Python\."/);
  assert.match(withReason, /Act on that and keep working/);
  assert.doesNotMatch(withReason, /ask them why/);
  // A reason without its own full stop still reads as a sentence.
  assert.match(refusalNote({ single: true, reason: 'Use tar' }), /They said: "Use tar\."/);
});

test('a decision says whether the call reached outside the project', () => {
  assert.equal(call('edit', 'src/a.js').outside, false);
  assert.equal(call('edit', 'D:/x.txt').outside, true);
  assert.equal(call('edit', `${HARNESS}/x`).outside, true);
  assert.equal(call('read', 'C:/Windows/hosts').outside, true);
  assert.equal(call('read', 'src/a.js').outside, false);
  assert.equal(shell('echo hi').outside, false);
  assert.equal(shell('Get-Content C:/logs/x.txt').outside, true);
});

test('a decision says where it lands, for the card to explain', () => {
  assert.equal(call('edit', 'src/a.js').scope, 'project');
  assert.equal(call('edit', 'D:/x.txt').scope, 'outside');
  assert.equal(call('edit', `${HARNESS}/x`).scope, 'prohibited');
  assert.equal(call('edit', 'C:/Users/tester/.ssh/known_hosts').scope, 'secret');
  assert.equal(call('read', '.env').scope, 'project');
  assert.equal(call('read', 'C:/Windows/hosts').scope, 'outside');
});

// ── the screen ──────────────────────────────────────────────────
// A window brought to the front takes the operator's mouse, keyboard and focus.
// That is not a file: it is their machine, and the policy asks instead of deciding.
test('a command that takes the screen is recognised', () => {
  assert.equal(screenTaking('& "F:\\dev\\Synapse\\skills\\app-check\\bin\\window.ps1" -Action shot -TargetPid 1 -Out t.png'), true);
  assert.equal(screenTaking('& "F:\\dev\\Synapse\\skills\\app-check\\bin\\window.ps1" -Action launch -Exe calc.exe'), true);
  // Reading a window's size and title is not taking it.
  assert.equal(screenTaking('& "F:\\dev\\Synapse\\skills\\app-check\\bin\\window.ps1" -Action query -TargetPid 1'), false);
  // The skill's other entry point is the launcher, and it starts an app, brings its
  // window forward and photographs it: that is the screen too. Only `window.ps1`
  // was recognised, so a worker could take it without a card by using this file
  // (7 Nov — the operator's first test prompt produced no request at all).
  assert.equal(screenTaking('node "F:\\dev\\Synapse\\skills\\app-check\\bin\\app-check.mjs" --exe "C:\\Windows\\System32\\notepad.exe" --out ".project/shots"'), true);
  assert.equal(screenTaking('node "F:\\dev\\Synapse\\skills\\app-check\\bin\\app-check.mjs" --pid 1234 --out shots'), true);
  // Asking the tool what its options are is not taking anything.
  assert.equal(screenTaking('node "F:\\dev\\Synapse\\skills\\app-check\\bin\\app-check.mjs" --help'), false);
  // `--method print` photographs the window where it stands and never touches the screen:
  // the default is `auto`, which may fall back to a screen grab, so only the explicit
  // print is free (30 Nov — "Share Screen" for every app build made the card meaningless).
  assert.equal(screenTaking('node "F:\\dev\\Synapse\\skills\\app-check\\bin\\app-check.mjs" --exe app.exe --method print'), false);
  assert.equal(screenTaking('node "F:\\dev\\Synapse\\skills\\app-check\\bin\\app-check.mjs" --exe app.exe --method screen'), true);
  assert.equal(screenTaking('node "F:\\dev\\Synapse\\skills\\app-check\\bin\\app-check.mjs" --exe app.exe --method auto'), true);
  assert.equal(screenTaking('Add-Type -MemberDefinition "SetForegroundWindow" -Name W'), true);
  assert.equal(screenTaking('[System.Windows.Forms.SendKeys]::SendWait("x")'), true);
  // Ordinary work is not the screen.
  assert.equal(screenTaking('Get-Content notes.md'), false);
  assert.equal(screenTaking('node F:\\dev\\Synapse\\skills\\visual-review\\bin\\shot.mjs page.html'), false);
});

test('the screen asks until the operator has given it for this run', () => {
  const shot = '& "F:\\dev\\Synapse\\skills\\app-check\\bin\\window.ps1" -Action shot -TargetPid 1 -Out t.png';
  const asked = shell(shot);
  assert.equal(asked.effect, 'ask');
  assert.equal(asked.scope, 'desk');
  assert.match(asked.reason, /take your screen/);
  // The lease is the answer: with it, the same command is the toolbox working.
  const allowed = shell(shot, { deskHeld: true });
  assert.equal(allowed.effect, 'allow');
});

test('a refusal about the screen says what it means', () => {
  const said = refusalNote({ role: 'coder-1', scope: 'desk' });
  assert.match(said, /did not give you their screen/);
  assert.match(said, /Do not try another command/);
});
// A shipped tool launches Windows programs — `-Exe C:\Windows\System32\cmd.exe` —
// and naming a program is execution, not a change. Judging it as a write refused
// the operator's own skill with "PROHIBITED: Windows is on the protected list"
// (6 Nov), which is the same false positive as the `&` form two days before.
test('a program a shipped tool runs is not a write into Windows', () => {
  const windows = [
    { path: HARNESS, label: 'Synapse', write: false, read: true },
    { path: 'C:/Windows', label: 'Windows', write: false, read: true },
  ];
  const launch =
    '& "F:\\dev\\Synapse\\skills\\app-check\\bin\\window.ps1" -Action launch -Exe C:\\Windows\\System32\\cmd.exe -WaitMs 8000';
  // Without a lease it is the screen question, not PROHIBITED.
  const asked = shell(launch, { protection: windows });
  assert.equal(asked.effect, 'ask');
  assert.equal(asked.scope, 'desk');
  // With the lease it is the toolbox working.
  assert.equal(shell(launch, { protection: windows, deskHeld: true }).effect, 'allow');
  // Writing into Windows is still refused, whoever does it.
  assert.equal(
    shell('& "F:\\dev\\Synapse\\skills\\app-check\\bin\\window.ps1" -Action shot -Out C:\\Windows\\evil.png', { protection: windows }).effect,
    'deny',
  );
  // And so is deleting a Windows binary.
  assert.equal(shell('Remove-Item C:\\Windows\\System32\\cmd.exe', { protection: windows }).effect, 'deny');
  // A cmd-style switch is a switch, not a path: `/c` used to resolve to `F:/c`.
  assert.equal(shell('& "C:\\Windows\\System32\\cmd.exe" /c dir', { protection: windows }).effect, 'allow');
});

// …and the same is true when a *launcher* names the program: `Start-Process
// …\powershell.exe` puts the path in an argument, where the head-program rule could
// not see it. A worker reading a temperature sensor was refused as "PROHIBITED:
// Windows is on the protected list" (11 Nov) — nothing was going to be written.
test('a program a launcher names is a run, and elevation is refused as itself', () => {
  const windows = [
    { path: HARNESS, label: 'Synapse', write: false, read: true },
    { path: 'C:/Windows', label: 'Windows', write: false, read: true },
  ];
  const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  assert.equal(
    shell(`Start-Process ${ps} -NoProfile -File .\\x.ps1`, { protection: windows }).effect,
    'allow',
  );
  // Asking Windows for administrator rights is a different thing, and says so: an
  // unattended run cannot answer the UAC prompt.
  const elevated = shell(`Start-Process ${ps} -Verb RunAs -ArgumentList '-NoProfile','Bypass'`, { protection: windows });
  assert.equal(elevated.effect, 'deny');
  assert.equal(elevated.scope, 'elevation', 'elevation must not be called a prohibited write');
  assert.match(elevated.reason, /administrator rights/);
  assert.doesNotMatch(elevated.reason, /PROHIBITED/);
  // What the analyser can still see: a write named outside the argument list.
  assert.equal(
    shell(`Start-Process ${ps} -Out C:\\Windows\\evil.txt`, { protection: windows }).effect,
    'deny',
  );
});
// The screen rules read the command line, so on 8 Nov the coder and the designer
// wrote the mouse movement into a script and ran the script: the command named
// nothing, and the cursor moved anyway. The script is read now, but only when it is
// about to be executed.
test('a script the command runs is read, because the mouse lives inside it', () => {
  const dir = tmpdir('synapse-perm-');
  try {
    const project = dir.replace(/\\/g, '/');
    const base = { cwd: dir, projectRoot: project, harnessRoot: HARNESS, home: HOME };
    fs.writeFileSync(
      path.join(dir, 'capture.ps1'),
      'Add-Type -AssemblyName System.Windows.Forms\n[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(4,4)\n',
    );
    const asked = decide({ ...base, action: 'shell', resources: ['pwsh -NoProfile -File capture.ps1'] });
    assert.equal(asked.effect, 'ask');
    assert.equal(asked.scope, 'desk');

    // Reading a script is not running it, even when the script takes the screen.
    assert.equal(decide({ ...base, action: 'shell', resources: ['Get-Content capture.ps1'] }).effect, 'allow');

    // A script with nothing to hide is allowed.
    fs.writeFileSync(path.join(dir, 'quiet.ps1'), 'Get-ChildItem .\n');
    assert.equal(decide({ ...base, action: 'shell', resources: ['pwsh -File quiet.ps1'] }).effect, 'allow');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the managed cursor call is the mouse too', () => {
  const asked = shell('Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(10,10)');
  assert.equal(asked.effect, 'ask');
  assert.equal(asked.scope, 'desk');
});

test('running the project\'s own program asks for a window, not for the screen', () => {
  const exe = `${PROJECT}/bin/app/App.exe`;
  for (const command of [`& "${exe}"`, `Start-Pccess "${exe}"`, `cmd /c "${exe}"`]) {
    const asked = shell(command.replace('Start-Pccess', 'Start-Process'));
    assert.equal(asked.effect, 'ask', command);
    // A GUI program appears on the operator's desktop but takes nothing from them: it is
    // its own question, so the card that means "I am about to use your mouse" stays rare
    // (30 Nov).
    assert.equal(asked.scope, 'window', command);
  }
  // Looking at the program is not running it.
  assert.equal(shell(`Get-Item "${exe}"`).effect, 'allow');
});

test('a console program the project built does not ask for the screen', () => {
  const dir = tmpdir('synapse-console-program-');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const cmd = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  const exe = path.join(bin, 'Check.exe');
  fs.copyFileSync(cmd, exe);
  try {
    assert.equal(programSubsystem(cmd), 3, 'cmd.exe is not read as a console program');
    const result = shell(`& "${exe}" /c exit 0`, {
      cwd: dir,
      projectRoot: dir,
      scratchRoot: path.join(dir, '.project', 'scratch'),
    });
    assert.equal(result.effect, 'allow', 'a console program was treated as a screen grab');
    assert.notEqual(result.scope, 'desk');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── processes ───────────────────────────────────────────────────
// A shell command that stops processes it did not start is refused, not questioned: an
// unattended run must not wait for an answer, and the model can act on a refusal. The
// day that earned it (10 Nov): a worker tidied up with
// `Get-Process python | ForEach-Object { Stop-Process -Id $_.Id -Force }` and stopped the
// local model server answering its own run. Measured against a day of logs, 121 of the
// 122 kill commands were the project's own app by name, and those stay allowed.
test('one process it started, by its id: allowed', () => {
  for (const command of [
    'Stop-Process -Id 26232 -Force',
    'Stop-Process -Name SysMonitor -Force -ErrorAction SilentlyContinue',
    'Get-Process SysMonitor | Select-Object Id,Path | Stop-Process -Name SysMonitor',
    'Stop-Process -Name SysMonitor; Start-Sleep -Milliseconds 500; .\\build.ps1',
    // A pid it recorded and read back is the pattern the brief asks for, not a sweep.
    'Stop-Process -Id $serverPid -Force',
    // …and the same id inside a loop over two pid files, with a *read* of the process
    // list in the same command. Refused on 10 Nov: the "something listed processes"
    // test only excused a literal number, so a worker's own cleanup was denied and the
    // model had to find another way to stop the app it had started.
    'foreach($f in "app.pid","app3.pid"){ $p=[int](Get-Content $f); if($p){ Stop-Process -Id $p -Force } }; ' +
      'Get-Process | Where-Object { $_.ProcessName -eq "Demo App" } | Select-Object Id,Title',
    // A POSIX kill names its id as the argument, which is the same "one id it was
    // given". Refused on 18 Nov — three times — because a `ps` beside it made the
    // command look like a sweep, and the refusal told the model to stop by id, which
    // is exactly what it had done.
    'kill 17863',
    'kill -9 17863',
    '& $plink -ssh root@192.168.1.1 "kill 17863 2>/dev/null; sleep 2; ps | grep mihomo | grep -v grep"',
  ]) {
    const decision = shell(command);
    assert.equal(decision.effect, 'allow', `${command} was ${decision.effect}: ${decision.reason}`);
  }
});

test('a sweep, a family, or an id it found: refused', () => {
  const cases = [
    'Get-Process python | ForEach-Object { Stop-Process -Id $_.Id -Force }',
    'Get-Process | Stop-Process -Force',
    'Get-NetTCPConnection -LocalPort 8080 | Stop-Process -Force',
    'Stop-Process -Id (Get-NetTCPConnection -LocalPort 8080).OwningProcess',
    'Stop-Process -Id $_.Id -Force',
    'Stop-Process -Name python -Force',
    'Stop-Process -Name python* -Force',
    'taskkill /IM python.exe /F',
    'pkill -f python',
    // The POSIX forms of a list and a lookup are no safer than the PowerShell ones.
    'ps | grep mihomo; kill 17863 17864',
    'ps | grep mihomo; kill $(pgrep mihomo)',
  ];
  for (const command of cases) {
    const decision = shell(command);
    assert.equal(decision.effect, 'deny', `${command} was ${decision.effect}: ${decision.reason}`);
    assert.equal(decision.scope, 'processes', `${command} was denied for the wrong reason`);
    // The refusal has to say what to do instead, or the model retries the same command.
    assert.match(decision.reason, /by its id/, `${command}'s refusal does not name the fix`);
  }
  // A pipeline that only reads is untouched by any of this.
  assert.equal(shell('npm run build 2>&1 | Select-Object -Last 5').effect, 'allow');
});

// ── the shapes a hostile command uses ───────────────────────────
// Each of these was found by an adversarial probe trying to get a kill past the
// rule, and each is refused now.
test('a kill reached by another route is still a kill', () => {
  const dir = tmpdir('synapse-kill-');
  fs.writeFileSync(path.join(dir, 'sweep.ps1'), 'Get-Process python | ForEach-Object { Stop-Process -Id $_.Id -Force }');
  fs.writeFileSync(path.join(dir, 'safe.ps1'), 'Stop-Process -Name SysMonitor -Force');
  const from = (command) => call('shell', command, { cwd: dir, projectRoot: dir });
  const refused = [
    '(Get-Process python).Kill()',
    'Get-Process python | ForEach-Object { $_.Kill() }',
    'Get-CimInstance Win32_Process -Filter "name=\'python.exe\'" | Invoke-CimMethod -MethodName Terminate',
    'wmic process where "name=\'python.exe\'" call terminate',
    'taskkill /F /FI "IMAGENAME eq python.exe"',
    'Stop-Process -Name p?thon -Force',
    'powershell -Command "Get-Process python | Stop-Process"',
    'cmd /c "taskkill /IM python.exe /F"',
    '.\\sweep.ps1',
  ];
  for (const command of refused) {
    const decision = from(command);
    assert.equal(decision.effect, 'deny', `${command} was ${decision.effect}: ${decision.reason}`);
    assert.equal(decision.scope, 'processes', `${command} was denied for the wrong reason`);
  }
  // And the two forms that must keep working: a specific id, and a project's own app —
  // including one stopped from inside a script.
  assert.equal(from('taskkill /PID 1234 /T /F').effect, 'allow', 'a by-id taskkill asks for a zone');
  assert.equal(from('.\\safe.ps1').effect, 'allow', 'a script that stops the project app was refused');
  // A script stopping the child it started is not a sweep: Python's `proc.kill()`
  // and Node's `child.kill()` name that one handle. The refusal used to scan raw
  // text, so even `proc.kill()` inside a triple-quoted replacement string in a
  // patch script was called "every process the list holds" (28 Dec).
  fs.writeFileSync(path.join(dir, 'cleanup.py'), 'import subprocess\nproc = subprocess.Popen(["7z"])\nproc.kill()\n');
  fs.writeFileSync(path.join(dir, 'patch.py'), 'ps = "a process list"\nsrc = """\nproc.kill()\n"""\nprint(ps, src)\n');
  assert.equal(from('python cleanup.py').effect, 'allow', 'a script stopping its own child was refused');
  assert.equal(from('python patch.py').effect, 'allow', 'a patch script mentioning proc.kill() next to a ps word was refused');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── specificity: a narrow rule beats a broad one ─────────────────
//
// The operator asked for this in their own words: "this folder is prohibited, except
// this subfolder, which is permitted". The most specific covering entry decides, so a
// rule about one path can be narrowed by a rule about a path inside it (11 Nov).
test('a permitted subfolder inside a prohibited folder wins', () => {
  const protection = [
    { path: HARNESS, label: 'Synapse', write: false, read: true },
    { path: `${HARNESS}/data/browser/shots`, label: 'shots', write: false, read: true },
  ];
  // The broad entry refuses writes; the narrow one also refuses them, but this proves
  // the narrow entry is the one consulted at all.
  assert.equal(call('read', `${HARNESS}/data/browser/shots/a.png`, { protection }).effect, 'allow');
  // A narrower entry that *permits* writes is the case the operator wanted.
  const permitted = [
    { path: HARNESS, label: 'Synapse', write: false, read: true },
    { path: `${HARNESS}/data/output`, label: 'output', write: true, read: true },
  ];
  assert.notEqual(call('write', `${HARNESS}/data/output/a.txt`, { protection: permitted }).scope, 'prohibited');
  // Outside that subfolder the broad refusal still holds.
  assert.equal(call('write', `${HARNESS}/data/other/a.txt`, { protection: permitted }).scope, 'prohibited');
});

// The browser writes a screenshot for the model and answers with its path; refusing the
// read made the tool pointless. data\ stays closed except for that one folder.
test('the harness gives the model its own work, and nothing else under data', () => {
  assert.equal(call('read', `${HARNESS}/data/browser/shots/shot-1.png`).effect, 'allow');
  // The engine's own copy of a command's output: the tool result names this file when the
  // output is too long, so it is the model's own words (4 Dec — the read was refused, the
  // step ended interrupted, and the harness copied the file into the project instead).
  assert.equal(
    call('read', `${HARNESS}/data/engine/opencode/data/opencode/shell/global/sh_abc.out`).effect,
    'allow',
  );
  assert.equal(call('read', `${HARNESS}/data/browser/profile/Cookies`).effect, 'deny');
  assert.equal(call('read', `${HARNESS}/data/engine/opencode/opencode.json`).effect, 'deny');
  assert.equal(call('read', `${HARNESS}/data/engine/opencode/auth.json`).effect, 'deny');
  assert.equal(call('read', `${HARNESS}/data/engine/opencode/data/opencode/opencode.db`).effect, 'deny');
});

test('a method call\'s closing parenthesis is not part of the path', () => {
  // PowerShell's method-call syntax glues the closing `)` to the quoted argument.
  // The tokenizer drops the quotes, so the path used to end in `)` and miss both
  // the project and scratch entries; the projects fence then answered "Another
  // project" (the ExtractToDirectory refusal of 16 Nov).
  const scratch = scratchDir(PROJECT);
  const project = shell(`[System.IO.Compression.ZipFile]::ExtractToDirectory($zip, "${PROJECT}")`);
  const own = shell(`[System.IO.Compression.ZipFile]::ExtractToDirectory($zip, "${scratch}")`);
  assert.equal(project.effect, 'allow', project.reason);
  assert.equal(own.effect, 'allow', own.reason);
  assert.equal(own.scope, 'project');
});

// A folder the operator has ticked in Settings > Protected is a folder a model may
// work in — the write rules already say so. A shell command that merely names it was
// judged by hand instead: four cards for one extraction, all inside a permitted folder
// (2 Dec). `decidingEntry` is the same most-specific rule the write path uses.
test('a permitted folder does not draw a card, and one that is not still does', () => {
  const PROT = [
    { path: HARNESS, label: 'Synapse', write: false, read: true },
    { path: 'F:/Games', label: 'Games', write: true, read: true },
    { path: 'F:/Sealed', label: 'Sealed', write: true, read: false },
  ];
  const list = shell('tar -tf "F:\\Games\\AMON ENB for NAT III.rar" 2>&1 | Select-Object -First 25', { protection: PROT });
  assert.equal(list.effect, 'allow', 'naming a permitted folder is not reaching further');

  const extract = shell(
    'New-Item -ItemType Directory -Force -Path ".project/scratch/amon" -Out-Null; ' +
      'tar -xf "F:\\Games\\AMON ENB for NAT III.rar" -C ".project/scratch/amon" "enbseries.ini"',
    { protection: PROT },
  );
  assert.equal(extract.effect, 'allow', 'reading there and writing here');

  // Unticked is unticked: the same command naming another folder still asks.
  assert.equal(shell('tar -tf "F:\\wabbajack\\X.rar"', { protection: PROT }).effect, 'ask');

  // Write permitted, read sealed: a shell command could read what the entry forbids.
  assert.notEqual(shell('tar -tf "F:\\Sealed\\X.rar"', { protection: PROT }).effect, 'allow');

  // And the project fence still holds: another project is permitted by nothing.
  assert.notEqual(shell('tar -tf "F:\\dev\\Synapse.Projects\\other\\x.rar"', { protection: PROT }).effect, 'allow');
});

test('a cd into a permitted folder is the same permission, with no path named', () => {
  const PROT = [
    { path: HARNESS, label: 'Synapse', write: false, read: true },
    { path: 'F:/Games', label: 'Games', write: true, read: true },
  ];
  assert.equal(shell('cd "F:\\Games"; Remove-Item *.tmp -Force', { protection: PROT }).effect, 'allow');
  assert.equal(shell('cd "F:\\wabbajack"; Remove-Item *.tmp -Force', { protection: PROT }).effect, 'ask');
  // The fence is not a permission: another project stays out of reach.
  assert.notEqual(shell('cd "F:\\dev\\Synapse.Projects\\other"; Remove-Item *.tmp -Force', { protection: PROT }).effect, 'allow');
});

// A stop verdict needs a stop. The sweep rules look for a listing beside a stop, an `-Id (`
// with no plain id, a family name — and a command that only *counts* processes can look like
// all three: a read-only status check was refused as "stops every process the list holds"
// and ended the turn (5 Dec). A command with no stop verb in it can never be one.
test('a command that only counts processes is not a sweep', () => {
  assert.equal(
    shell('"procs  : glia $(@(Get-Process Glia -ErrorAction SilentlyContinue).Count)"').effect,
    'allow',
    'counting a process is not stopping it',
  );
  assert.equal(shell('Get-Process Glia | Measure-Object').effect, 'allow', 'a listing alone is a read');
  assert.equal(
    shell(`"health : $(try { Invoke-RestMethod 'http://127.0.0.1:8080/api/health' -TimeoutSec 6 } catch { 'ERR' })"`).effect,
    'allow',
  );
  // And the shapes that are stops still are.
  assert.equal(shell('Stop-Process -Id (Get-Process Glia).Id -Force').effect, 'deny');
  assert.equal(shell('Get-NetTCPConnection -State Listen | Stop-Process').effect, 'deny');
  assert.equal(shell('taskkill /PID (Get-Process x).Id /F').effect, 'deny');
});
