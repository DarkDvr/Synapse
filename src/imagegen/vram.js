// How much of the card is free, asked of the driver.
//
// ComfyUI is not a route: it is only running while a render is happening, so it cannot
// answer the question at the moment the question matters. `nvidia-smi` ships with the
// driver, counts every process on the card — the game, the browser, the model the engine
// has loaded — and costs one process start (~30–45 ms measured here), which is nothing
// beside a permission card.
//
// **Unknown is not zero.** On a machine with no NVIDIA driver there is no reading, and a
// safeguard that treats "cannot tell" as "refuse" would block the tool on every such
// machine. The operator said the same thing in one line: if you cannot say, assume enough.
import { execFileSync } from 'node:child_process';

/**
 * Free memory a render needs, in GiB, when the operator has not set one. It is the
 * renderer's own size rather than this card's: Krea2 is ~5.7 GB and the VAE and buffers
 * take the rest of the seven. Settings → Tools → Image Gen changes it per machine.
 */
export const DEFAULT_MIN_FREE_GB = 7;

/**
 * What the driver says about the card, or null when it cannot say.
 *
 * `enough` is only meaningful when there is a reading; a caller that gets null must treat
 * the card as usable, not as full.
 */
export function readFreeVram({ run = execFileSync, minFreeGb = DEFAULT_MIN_FREE_GB } = {}) {
  let out;
  try {
    out = run('nvidia-smi', ['--query-gpu=memory.free,memory.total', '--format=csv,noheader,nounits'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
  } catch {
    // No tool, no driver, or it did not answer in time: there is no reading, and a missing
    // reading is not a refusal.
    return null;
  }
  const first = String(out || '').trim().split(/\r?\n/)[0] || '';
  const [freeMib, totalMib] = first.split(',').map((part) => Number(String(part).trim()));
  if (!Number.isFinite(freeMib) || !Number.isFinite(totalMib) || totalMib <= 0) return null;
  const round = (mib) => Math.round((mib / 1024) * 10) / 10;
  // The decision is made on MiB, not on the rounded number the page shows: 7167 MiB and
  // 7168 both print as 7.0 GB, and one of them is 1 MiB short of a render.
  const need = Number.isFinite(Number(minFreeGb)) ? Number(minFreeGb) : DEFAULT_MIN_FREE_GB;
  return { freeGb: round(freeMib), totalGb: round(totalMib), enough: freeMib >= need * 1024 };
}

/** What a running renderer already holds: its weights are in memory, so a render that
 *  reuses it needs that much less free. Two gigabytes is the measured gap between a cold
 *  start and a warm one on this machine (Krea2 ~5.7 GB cold, ~3.7 GB when already loaded). */
export const WARM_ALLOWANCE_GB = 2;

/**
 * The room this render actually needs.
 *
 * A renderer that is already running is not a renderer about to load: its weights are in
 * the card, and counting the whole requirement against the *free* memory refused a render
 * that had room for it (9 Dec — "Free VRAM 5.6 GB, a render needs at least 6 GB" while
 * ComfyUI was the thing holding the difference). Zero turns the check off; a number below
 * the allowance is zero, never negative.
 */
export function requiredFreeGb(minFreeGb, { running = false } = {}) {
  const want = Number.isFinite(Number(minFreeGb)) ? Number(minFreeGb) : DEFAULT_MIN_FREE_GB;
  if (want <= 0) return 0;
  const need = running ? want - WARM_ALLOWANCE_GB : want;
  return Math.max(0, Math.round(need * 10) / 10);
}
