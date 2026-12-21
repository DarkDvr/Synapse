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
import { copyRuntimeOver } from '../src/engine-update.js';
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

fs.rmSync(dir, { recursive: true, force: true });

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} passed`);
process.exit(failed.length ? 1 : 0);
