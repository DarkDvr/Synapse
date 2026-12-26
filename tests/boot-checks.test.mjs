// The two things Synapse checks about the machine it starts on.
//
//  - npm: used for one thing (updating the runtime) and not needed to run, so the
//    decision is a pure three-way split, not a hard gate — see src/npm-check.js.
//  - the runtime copy that travels with the app: "Check for Updates" has to put
//    the new binary *there*, or the app keeps starting the old one and the update
//    silently does nothing.
import fs from 'node:fs';
import path from 'node:path';
import { npmPlan } from '../src/npm-check.js';
import { copyRuntimeOver, discardNpmStaging, writeVendorVersion } from '../src/engine-update.js';
import { tmpdir } from './tmpdir.mjs';

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${ok || !detail ? '' : ` — ${detail}`}`);
};

// ── npm: three situations, three answers ────────────────────────
check('npm present is quiet', npmPlan({ npmFound: true, runtimeFound: true }) === 'quiet');
check('no npm but a runtime present only warns', npmPlan({ npmFound: false, runtimeFound: true }) === 'warn');
check('no npm and no runtime blocks the start', npmPlan({ npmFound: false, runtimeFound: false }) === 'block');

// ── the update copies over the vendored binary, keeping the old ─
const dir = tmpdir('synapse-vendor-');
const vendored = path.join(dir, 'opencode.exe');
const fresh = path.join(dir, 'fresh-opencode.exe');
fs.writeFileSync(vendored, 'old binary', 'utf8');
fs.writeFileSync(fresh, 'new binary', 'utf8');

const copied = copyRuntimeOver(fresh, vendored);
check('the new binary replaces the old one', fs.readFileSync(vendored, 'utf8') === 'new binary');
check('the old one is kept as .bak', fs.readFileSync(`${vendored}.bak`, 'utf8') === 'old binary');
check('the copy reports that it happened', copied === true);

const pkgRoot = path.join(dir, 'pkg');
fs.mkdirSync(path.join(pkgRoot, 'bin'), { recursive: true });
fs.writeFileSync(path.join(pkgRoot, 'package.json'), JSON.stringify({ name: '@opencode/cli', version: '2.4.5' }));
fs.writeFileSync(path.join(pkgRoot, 'LICENSE'), 'MIT License\n\nCopyright (c) 2025 opencode\n');
const freshWithNotice = path.join(pkgRoot, 'bin', 'opencode.exe');
const vendoredWithNotice = path.join(dir, 'notice-opencode.exe');
fs.writeFileSync(freshWithNotice, 'new binary with notice', 'utf8');
fs.writeFileSync(vendoredWithNotice, 'old binary', 'utf8');
copyRuntimeOver(freshWithNotice, vendoredWithNotice);
check(
  'the package licence travels with the copied binary',
  fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8').includes('Copyright (c) 2025 opencode'),
);

const same = copyRuntimeOver(vendored, vendored);
check('copying a file onto itself is a no-op', same === false);

let threw = '';
try {
  copyRuntimeOver(path.join(dir, 'missing.exe'), vendored);
} catch (err) {
  threw = err.message;
}
check('a missing source is an error, not a silent success', /nothing to copy/.test(threw), threw);

// ── npm staging is not left behind after its binary is copied over ───
// One engine update installs the 2.4.5 package into bin\node with the same 262 MB
// binary three times. Once bin\opencode has its copy, the staging is only duplicates.
const stageRoot = path.join(dir, 'staged-root');
const cliDir = path.join(stageRoot, 'bin', 'node', 'node_modules', '@opencode', 'cli');
const npmDir = path.join(stageRoot, 'bin', 'node', 'node_modules', 'npm');
const nodeDir = path.join(stageRoot, 'bin', 'node');
fs.mkdirSync(path.join(cliDir, 'bin'), { recursive: true });
fs.mkdirSync(npmDir, { recursive: true });
const stagedExe = path.join(cliDir, 'bin', 'opencode.exe');
fs.writeFileSync(stagedExe, 'new binary', 'utf8');
fs.writeFileSync(path.join(nodeDir, 'opencode.cmd'), '@opencode\\cli\\bin\\opencode.exe', 'utf8');
fs.writeFileSync(path.join(nodeDir, 'opencode.ps1'), '& "$basedir/node_modules/@opencode/cli/bin/opencode.exe"', 'utf8');
fs.writeFileSync(path.join(nodeDir, 'keep.cmd'), 'someone else', 'utf8');
const discarded = discardNpmStaging(stagedExe, { root: stageRoot });
check('npm staging and its generated wrappers are removed after the copy', discarded === true && !fs.existsSync(cliDir) && !fs.existsSync(path.join(nodeDir, 'opencode.cmd')) && !fs.existsSync(path.join(nodeDir, 'opencode.ps1')));
check('npm itself and unrelated wrappers stay', fs.existsSync(npmDir) && fs.existsSync(path.join(nodeDir, 'keep.cmd')));
check('an executable outside this folder is never treated as staging', discardNpmStaging(fresh, { root: stageRoot }) === false && fs.existsSync(fresh));

const noticeRoot = path.join(dir, 'notice-root');
fs.mkdirSync(path.join(noticeRoot, 'bin', 'opencode'), { recursive: true });
fs.writeFileSync(path.join(noticeRoot, 'bin', 'opencode', 'opencode.exe'), '12345', 'utf8');
writeVendorVersion('C:\\npm\\@opencode\\cli\\bin\\opencode.exe', { root: noticeRoot, at: new Date('2026-12-26T10:00:00.000Z') });
const notice = fs.readFileSync(path.join(noticeRoot, 'bin', 'opencode', 'VERSION.txt'), 'utf8');
check(
  'the vendor note describes the binary that was just copied',
  notice.includes('opencode.exe 5 bytes') && notice.includes('2026-12-26T10:00:00.000Z') && notice.includes('source C:\\npm\\@opencode\\cli\\bin\\opencode.exe'),
);

fs.rmSync(dir, { recursive: true, force: true });

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} passed`);
process.exit(failed.length ? 1 : 0);
