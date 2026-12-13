// The panels' controls: one size, and dark ink on a warm fill.
//
// Two rules the operator asked for on 14 Dec, and both are about a panel — the
// question panel and the permission card that sit in the dock above the composer.
//
// 1. The chat's text size is their reading size, not a zoom for controls. The prose of
//    a panel still follows it, because it is read like a sentence; its buttons keep the
//    size they have at the default setting, so a question never makes its answers huge.
// 2. A warm fill carries dark ink. White on the app's yellow is 1.7:1 and on its
//    orange 2.6:1 — both far under the 4.5:1 a label needs. Near-black `#241a12` is
//    10:1 on the yellow and 6.7:1 on the orange, and it is the ink `.role-waiting` and
//    `.ask-rec` already wear.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const css = () => fs.readFileSync(path.join(ROOT, 'web', 'synapse.css'), 'utf8');

const rules = (source) =>
  [...source.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    selector: m[1].trim().replace(/\s+/g, ' '),
    body: m[2],
  }));

test('a panel’s buttons keep the default size, whatever the chat is set to', () => {
  const source = css();
  // One fixed number for the panels, and it is the default chat size — `--chat-fs` is
  // the operator's choice and moves, this one never does.
  assert.match(source, /--panel-fs:\s*13px/, 'the panels have no fixed control size');
  for (const sel of ['.ask-actions .btn', '.perm-actions .btn']) {
    const rule = rules(source).find((r) => r.selector === sel);
    assert.ok(rule, `${sel} is missing`);
    assert.match(rule.body, /font-size:\s*calc\(var\(--panel-fs\)/, `${sel} does not use the panel size`);
    assert.doesNotMatch(rule.body, /var\(--chat-fs\)/, `${sel} still follows the chat setting`);
  }
  // The prose is not a control: it stays on the chat's scale, which is what makes the
  // panel readable at a large setting.
  const question = rules(source).find((r) => r.selector === '.ask-q-text');
  assert.match(question.body, /var\(--chat-fs\)/, 'the question stopped following the chat size');
});

test('a warm fill carries dark ink, never white', () => {
  const source = css();
  const warm = /background(-color)?:\s*(var\(--(yellow|orange|amber)\)|#(edc25a|ff7d1a|e8a33d))\s*;/i;
  const offenders = rules(source)
    .filter((r) => warm.test(r.body) && /(^|;)\s*color:\s*(#fff|#ffffff|white)\s*;/i.test(r.body))
    .map((r) => r.selector);
  assert.deepEqual(offenders, [], 'white text on a yellow, orange or amber fill');

  // The one filled button in a panel is the question panel's Submit Answer.
  const ask = rules(source).find((r) => r.selector === '.btn-ask');
  assert.match(ask.body, /color:\s*#241a12/, 'Submit Answer is not dark ink on its warm fill');
  const disabled = rules(source).find((r) => r.selector === '.btn-ask:disabled');
  assert.match(disabled.body, /color:\s*#241a12/, 'the disabled Submit Answer goes back to white');
});
