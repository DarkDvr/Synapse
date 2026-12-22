// Synapse always uses its animations. The OS reduced-motion setting must not
// reach any page code or stylesheet; the operator asked for this on 22 Dec.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const web = path.join(process.cwd(), 'web');
const files = [];
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'vendor') walk(full);
    } else if (/\.(?:js|css|html)$/i.test(entry.name)) {
      files.push(full);
    }
  }
})(web);

test('no web source branches on the OS reduced-motion setting', () => {
  assert.ok(files.length > 20, 'the web files were not found');
  for (const file of files) {
    if (path.basename(file) === 'motion-policy.js') continue;
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(
      source,
      /prefers-reduced-motion/i,
      `${path.relative(process.cwd(), file)} still branches on the OS motion setting`,
    );
  }
});

test('the live path always puts travelling ants on its yellow line', () => {
  const live = fs.readFileSync(path.join(web, 'live-runs.js'), 'utf8');
  assert.doesNotMatch(live, /matchMedia/, 'the live path must not ask the OS before drawing ants');
  assert.match(live, /const ants = Array\.from\(\{ length: COUNT \},[\s\S]*?<animateMotion/);
});

test('the locked baseline reduced-motion rule is stripped from the live CSSOM', async () => {
  const vendor = fs.readFileSync(path.join(web, 'vendor', 'summit.css'), 'utf8');
  assert.match(vendor, /@media\(prefers-reduced-motion:reduce\)\{\*,/, 'Summit still ships the locked rule');
  assert.match(fs.readFileSync(path.join(web, 'index.html'), 'utf8'), /<script src="\/motion-policy\.js"><\/script>/);
  await import('../web/motion-policy.js');
  const { stripReducedMotionRules } = globalThis.SynapseMotionPolicy;
  assert.equal(typeof stripReducedMotionRules, 'function');

  const reduced = { media: { mediaText: '(prefers-reduced-motion: reduce)' } };
  const print = { media: { mediaText: 'print' } };
  const plain = {};
  const imported = { cssRules: [reduced, plain], deleteRule(i) { this.cssRules.splice(i, 1); } };
  const source = { cssRules: [{ styleSheet: imported }, plain, reduced, print], deleteRule(i) { this.cssRules.splice(i, 1); } };
  const removed = stripReducedMotionRules({ styleSheets: [source] });
  assert.equal(removed, 2, 'the import and top-level reduced-motion rules were not both removed');
  assert.equal(source.cssRules.length, 3);
  assert.equal(imported.cssRules.length, 1);
  assert.equal(imported.cssRules[0], plain);
  assert.equal(source.cssRules[1], plain);
  assert.equal(source.cssRules[2], print);
});
