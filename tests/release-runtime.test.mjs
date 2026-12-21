// A release must carry the engine this Synapse was built and tested with, plus
// the notices that let it travel. The engine itself lives in ignored bin\, so
// these tests exercise the pure release check and the tracked metadata.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MIN_ENGINE_BYTES,
  engineVersionFrom,
  releaseRuntimeProblems,
} from '../scripts/check-release-runtime.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const license = [
  'MIT License',
  '',
  'Copyright (c) 2025 opencode',
  '',
  'Permission is hereby granted, free of charge, to any person obtaining a copy',
].join('\n');

const good = () => ({
  engineVersion: '2.4.5',
  expectedEngine: '2.4.5',
  engineBytes: MIN_ENGINE_BYTES,
  license,
  thirdParty: '| OpenCode 2.4.5 | MIT, Copyright (c) 2025 opencode | `bin\\opencode\\LICENSE` |',
});

test('an engine version is read from the binary output, not a sidecar note', () => {
  assert.equal(engineVersionFrom('opencode v2.4.5'), '2.4.5');
  assert.equal(engineVersionFrom('v2.4.5'), '2.4.5');
  assert.equal(engineVersionFrom('2.4.5'), '2.4.5');
  assert.equal(engineVersionFrom(''), '', 'no version is not a pass');
});

test('a matching engine with its licence and notice passes', () => {
  assert.deepEqual(releaseRuntimeProblems(good()), []);
});

test('the wrong or missing engine is refused', () => {
  const wrong = releaseRuntimeProblems({ ...good(), engineVersion: '2.2.6' });
  assert.match(wrong.join('\n'), /reports 2\.2\.6.*runtime\.engine is 2\.4\.5/);
  const missing = releaseRuntimeProblems({ ...good(), engineVersion: '' });
  assert.match(missing.join('\n'), /did not report a version/);
  const unknown = releaseRuntimeProblems({ ...good(), expectedEngine: '' });
  assert.match(unknown.join('\n'), /does not name runtime\.engine/);
  const tiny = releaseRuntimeProblems({ ...good(), engineBytes: MIN_ENGINE_BYTES - 1 });
  assert.match(tiny.join('\n'), /missing or incomplete/);
});

test('missing or stale licence and third-party notices are refused', () => {
  assert.match(releaseRuntimeProblems({ ...good(), license: '' }).join('\n'), /LICENSE is missing/);
  assert.match(
    releaseRuntimeProblems({ ...good(), license: 'Apache License 2.0' }).join('\n'),
    /not the MIT licence/,
  );
  assert.match(
    releaseRuntimeProblems({ ...good(), license: 'MIT License\n\nCopyright (c) Someone Else' }).join('\n'),
    /OpenCode copyright notice/,
  );
  assert.match(
    releaseRuntimeProblems({ ...good(), thirdParty: '| OpenCode 2.1.2 | MIT |' }).join('\n'),
    /does not list OpenCode 2\.4\.5 as MIT/,
  );
});

test('the tracked release metadata names the engine and applies the guard before staging', () => {
  const pkg = JSON.parse(read('package.json'));
  const version = String(pkg.runtime?.engine || '');
  assert.match(version, /^\d+\.\d+\.\d+$/, 'package.json names the engine this build expects');
  assert.match(
    read('THIRD-PARTY.md'),
    new RegExp(`OpenCode ${version.replace(/\./g, '\\.')} \\| MIT`),
    'the third-party notice names the same OpenCode version',
  );
  const release = read('make-release.ps1');
  assert.match(release, /scripts\\check-release-runtime\.mjs/, 'make-release runs the runtime check');
  const guard = release.indexOf('scripts\\check-release-runtime.mjs');
  const stage = release.indexOf('New-Item -ItemType Directory -Force -Path $stage');
  assert.ok(guard >= 0 && stage > guard, 'the runtime check runs before the full release stage is made');
  assert.match(release, /check-release-runtime\.mjs[\s\S]*\$name = "Synapse-/, 'before naming either zip');
});
