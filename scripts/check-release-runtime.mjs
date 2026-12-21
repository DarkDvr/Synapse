// Stop a release that would carry the wrong OpenCode engine or omit its notice.
//
// The full zip is both the new-install download and the boot repair's source for
// an older install. If it carries an engine other than package.json runtime.engine,
// an update can leave a laptop on the old engine while every version number says
// it succeeded. Run from make-release.ps1 before anything is staged.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const MIN_ENGINE_BYTES = 100 * 1024 * 1024;

/** "opencode v2.4.5" and "2.4.5" name the same engine version. */
export function engineVersionFrom(text) {
  const raw = String(text || '');
  const labelled = /\bopencode\s+v?(\d+\.\d+(?:\.\d+)?)/i.exec(raw);
  if (labelled) return labelled[1];
  const first = /\bv?(\d+\.\d+(?:\.\d+)?)\b/.exec(raw);
  return first ? first[1] : '';
}

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Everything that must be true of the runtime files copied into the release.
 * Pure, so the guard can be tested without this machine's private bin folder.
 */
export function releaseRuntimeProblems({
  engineVersion = '',
  expectedEngine = '',
  engineBytes = 0,
  license = '',
  thirdParty = '',
} = {}) {
  const problems = [];
  const got = String(engineVersion || '').trim().replace(/^v/i, '');
  const want = String(expectedEngine || '').trim().replace(/^v/i, '');

  if (!want) problems.push('package.json does not name runtime.engine');
  if (!got) problems.push('the bundled engine did not report a version');
  if (want && got && got !== want) {
    problems.push(`the bundled engine reports ${got}, but package.json runtime.engine is ${want}`);
  }
  if (!(Number(engineBytes) >= MIN_ENGINE_BYTES)) {
    problems.push(`bin\\opencode\\opencode.exe is missing or incomplete (${Number(engineBytes) || 0} bytes)`);
  }

  const licenceText = String(license || '');
  if (!licenceText.trim()) {
    problems.push('bin\\opencode\\LICENSE is missing');
  } else {
    if (!/\bMIT License\b/i.test(licenceText)) problems.push('bin\\opencode\\LICENSE is not the MIT licence text');
    if (!/Copyright\s*(?:\(c\)|©)?\s*\d{4}\s+opencode\b/i.test(licenceText)) {
      problems.push('bin\\opencode\\LICENSE does not carry the OpenCode copyright notice');
    }
  }

  const notices = String(thirdParty || '');
  if (!notices.trim()) {
    problems.push('THIRD-PARTY.md is missing');
  } else if (want && !new RegExp(`OpenCode\\s+${escapeRegex(want)}\\s*\\|\\s*MIT`, 'i').test(notices)) {
    problems.push(`THIRD-PARTY.md does not list OpenCode ${want} as MIT`);
  }

  return problems;
}

/** Read the version from the binary itself; never trust a sidecar text file. */
export function bundledEngineVersion(binary) {
  const r = spawnSync(binary, ['--version'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  });
  if (r.error) return { version: '', error: r.error.message };
  const text = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
  if (r.status !== 0) return { version: '', error: text || `exited with code ${r.status}` };
  const version = engineVersionFrom(text);
  return { version, error: version ? '' : `could not read a version from "${text}"` };
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** Check one Synapse folder before make-release packages it. */
export function checkReleaseRuntime(root) {
  const base = path.resolve(String(root || ''));
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'));
  } catch (err) {
    return { ok: false, problems: [`could not read package.json: ${err.message}`] };
  }
  const binary = path.join(base, 'bin', 'opencode', 'opencode.exe');
  let engineBytes = 0;
  try { engineBytes = fs.statSync(binary).size; } catch { /* reported below */ }
  const read = engineBytes > 0 ? bundledEngineVersion(binary) : { version: '', error: '' };
  const problems = releaseRuntimeProblems({
    engineVersion: read.version,
    expectedEngine: pkg?.runtime?.engine,
    engineBytes,
    license: readText(path.join(base, 'bin', 'opencode', 'LICENSE')),
    thirdParty: readText(path.join(base, 'THIRD-PARTY.md')),
  });
  if (read.error) problems.unshift(`could not read the bundled engine version: ${read.error}`);
  return { ok: problems.length === 0, version: read.version, problems };
}

function main() {
  const root = process.argv[2] || process.cwd();
  const result = checkReleaseRuntime(root);
  if (!result.ok) {
    console.error('release runtime check failed:');
    for (const problem of result.problems) console.error(`  - ${problem}`);
    console.error('Update the bundled engine or the release metadata before building a release.');
    process.exitCode = 1;
    return;
  }
  console.log(`release runtime: OpenCode ${result.version} is bundled, licensed and matches package.json.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
