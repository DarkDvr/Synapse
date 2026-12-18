// One version, three files, checked by the suite.
//
// The version lives in `package.json` and is mirrored in two places a person writes by
// hand: `shell/Synapse.csproj` (the exe's file properties) and the README's version
// line. On 31 Oct the title bar still said v1.4.2 after two releases — that one was the
// running exe being a build behind, not a forgotten bump, but the mistake it looked like
// is real and easy: bump one file, ship an exe that disagrees with everything else. The
// operator asked for it to be automated rather than remembered, so this is the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('package.json, the exe and the README carry one version', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.match(
    String(pkg.version || ''),
    /^(?:\d+\.\d+\.\d+|\d+\.\d+b\d*)$/,
    'package.json holds major.minor.patch, or a beta label like 2.0b',
  );

  const csproj = /<Version>([^<]*)<\/Version>/.exec(read('shell/Synapse.csproj'));
  assert.ok(csproj, 'shell/Synapse.csproj has a <Version>');
  // NuGet rejects a suffix like 2.0b in Version, so the exe carries its numeric
  // base (2.0.0) while package.json, the README and the UI show 2.0b.
  const exeVersion = /^\d+\.\d+b\d*$/.test(pkg.version)
    ? pkg.version.replace(/^(\d+)\.(\d+)b\d*$/, '$1.$2.0')
    : pkg.version;
  assert.equal(csproj[1].trim(), exeVersion, 'the exe’s file properties must carry the matching version');

  const line = new RegExp(`\\*\\*Version ${pkg.version.replace(/\./g, '\\.')}\\*\\*`);
  assert.match(read('README.md'), line, 'README.md states the same version');
});

// The running version is read once at boot, so Ctrl+F5 can never change it. The
// status now carries the version on disk too, and the rail says a restart is
// pending when they differ (9 Nov: the version "would not refresh" after changes).
test('the status carries the running version and the one on disk', () => {
  const api = read('src/api.js');
  assert.match(api, /sourceVersion: sourceVersion\(\)/);
  assert.match(read('src/version.js'), /export const sourceVersion/);
  const line = read('web/status-line.js');
  assert.match(line, /state\.status\?\.sourceVersion/, 'the rail reads the pair');
  assert.match(line, /Restart Synapse to run v/, 'and says what to do about it');
});
