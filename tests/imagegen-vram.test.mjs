// Free video memory, read from the driver — and the one rule that matters most:
// an unreadable card is not a full card.
//
// ComfyUI is not a route (it only runs during a render), nvidia-smi is (~30–45 ms, and it
// counts every process on the card). A machine without an NVIDIA driver has no reading at
// all, and a safeguard that turned "cannot tell" into "refuse" would block the tool there.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { readFreeVram, DEFAULT_MIN_FREE_GB } from '../src/imagegen/vram.js';

/** A runner that answers like the driver, without spawning anything. */
const driver = (out) => ({ run: () => out });

test('the driver answer is read as free and total GiB', () => {
  const v = readFreeVram(driver('14274, 16376\n'));
  assert.equal(v.freeGb, 13.9, 'MiB, not MB: 14274/1024 rounded to a tenth');
  assert.equal(v.totalGb, 16);
  assert.equal(v.enough, true);
});

test('less than the render needs is not enough', () => {
  const v = readFreeVram(driver('3000, 16376'));
  assert.equal(v.freeGb, 2.9);
  assert.equal(v.enough, false);
  // Exactly the line is enough: 7 GB free is the requirement, not a threshold to beat.
  assert.equal(readFreeVram(driver('7168, 16376')).enough, true);
  assert.equal(readFreeVram(driver('7167, 16376')).enough, false);
});

test('a card that cannot be read is unknown, and unknown is not full', () => {
  // No driver, no tool, a timeout: the caller gets null and must treat the card as usable.
  assert.equal(readFreeVram({ run: () => { throw new Error('ENOENT'); } }), null);
  assert.equal(readFreeVram(driver('')), null);
  assert.equal(readFreeVram(driver('No devices were found')), null);
  assert.equal(readFreeVram(driver('3000, 0')), null, 'a zero total is not an answer');
});

test('the first GPU is the answer, and Windows line endings do not matter', () => {
  const v = readFreeVram(driver('9000, 16376\r\n3000, 16376\r\n'));
  assert.equal(v.freeGb, 8.8, 'a two-card machine does not average them');
});

test('the operator\'s own number decides, not the default', () => {
  // Settings → Tools → Image Gen. The default is the renderer's own size; a machine with a
  // smaller card can lower it, and 0 turns the check off.
  assert.equal(DEFAULT_MIN_FREE_GB, 7);
  assert.equal(readFreeVram({ run: () => '5000, 16376', minFreeGb: 4 }).enough, true);
  assert.equal(readFreeVram({ run: () => '5000, 16376', minFreeGb: 6 }).enough, false);
  assert.equal(readFreeVram({ run: () => '0, 16376', minFreeGb: 0 }).enough, true, 'zero means no check');
  // Junk is the default, not "no check": a typo must not quietly remove the safeguard.
  assert.equal(readFreeVram({ run: () => '5000, 16376', minFreeGb: 'nonsense' }).enough, false);
});
