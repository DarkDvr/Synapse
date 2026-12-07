#!/usr/bin/env node
// Smoke test for the image tool: POST an *API-format* ComfyUI graph, wait for the
// picture, and report how long it took and what it cost the card.
//
//   node scripts\comfy-smoke.mjs --workflow synapse_imagegen_api.json --out "F:\AI\ComfyUI\output"
//
// VRAM comes from nvidia-smi, not from ComfyUI: its /system_stats reports a number
// that disagrees with the driver by gigabytes once anything else holds the card.
//
// The graph carries the placeholders __PROMPT__, __NEG__ and __SEED__; the run
// substitutes them and sends everything else untouched. The GUI workflow a person
// saves from the editor cannot be posted, so this refuses it by name.
import { readFile, readdir, stat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { argv, exit } from 'node:process';
import path from 'node:path';

const arg = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i > 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const flag = (name) => argv.includes('--' + name);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const gb = (n) => (n / 1024 ** 3).toFixed(2) + ' GB';

const base = arg('url', 'http://127.0.0.1:8188').replace(/\/+$/, '');
const wfPath = arg('workflow');
const outDir = arg('out', '');
const prompt = arg('prompt', 'a rusty weathervane shaped like a heron, dark pencil line art, pure white background');
const negative = arg('negative', '');
const seed = Number(arg('seed', Math.floor(Math.random() * 1e12)));
const timeoutS = Number(arg('timeout', '240'));

if (!wfPath) {
  console.error('usage: comfy-smoke.mjs --workflow <api.json> [--prompt text] [--seed N] [--out DIR]');
  exit(2);
}

// The driver is the authority on what is on the card.
const vramUsed = () => {
  try {
    const out = execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits'], { encoding: 'utf8' });
    const mib = Number(out.trim().split(/\r?\n/)[0]);
    return Number.isFinite(mib) ? mib * 1024 * 1024 : null;
  } catch { return null; }
};

const graph = JSON.parse(await readFile(wfPath, 'utf8'));
if (Array.isArray(graph.nodes)) {
  console.error(`${path.basename(wfPath)} is the GUI workflow (it has a "nodes" array).`);
  console.error('ComfyUI can only be driven with the API format: Workflow > Export (API), then save that file.');
  exit(2);
}

let hits = 0;
const walk = (v) => {
  if (typeof v === 'string') {
    if (v === '__PROMPT__') { hits++; return prompt; }
    if (v === '__NEG__') { hits++; return negative; }
    if (v === '__SEED__') { hits++; return seed; }
    return v;
  }
  if (Array.isArray(v)) return v.map(walk);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = walk(x);
    return out;
  }
  return v;
};
const patched = walk(graph);
if (!hits) console.error('warning: no __PROMPT__ / __SEED__ placeholder in the graph; sending it unchanged');

// In a loop the model is loaded again for every attempt, so the load dominates.
// --keep-warm turns off whatever the graph does to drop it between runs.
if (flag('keep-warm')) {
  let off = 0;
  for (const node of Object.values(patched)) {
    for (const k of ['unload_all_models', 'offload_model', 'offload_cache']) {
      if (node.inputs && node.inputs[k] === true) { node.inputs[k] = false; off++; }
    }
  }
  console.log(`keep-warm: turned off ${off} unload/offload switch(es) in the graph`);
}
if (flag('dry')) {
  console.log(JSON.stringify(patched, null, 2));
  exit(0);
}

const before = vramUsed();
console.log(before === null ? 'card: nvidia-smi unavailable, no VRAM figures' : `card before: ${gb(before)} used`);
console.log(`prompt: ${prompt}`);
console.log(`seed: ${seed}`);

const t0 = Date.now();
const res = await fetch(base + '/prompt', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ prompt: patched, client_id: 'synapse-smoke' }),
});
const body = await res.json().catch(() => ({}));
if (!res.ok || (body.node_errors && Object.keys(body.node_errors).length)) {
  console.error(`refused (${res.status}):`);
  console.error(JSON.stringify(body.node_errors ?? body, null, 2).slice(0, 3000));
  exit(2);
}
const id = body.prompt_id;
console.log(`queued: ${id}`);

let peak = before ?? 0;
let entry = null;
while (Date.now() - t0 < timeoutS * 1000) {
  await sleep(1200);
  const u = vramUsed();
  if (u !== null && u > peak) peak = u;
  const h = await fetch(`${base}/history/${id}`).then((r) => r.json()).catch(() => ({}));
  if (h[id]) { entry = h[id]; break; }
}

const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
if (!entry) {
  console.error(`no result after ${elapsed}s — check ComfyUI's console for the node it stopped on`);
  exit(1);
}

const after = vramUsed();
const state = entry.status?.status_str ?? 'unknown';
console.log(`\nfinished: ${state} in ${elapsed}s`);
if (before !== null && after !== null) {
  console.log(`card after: ${gb(after)} used — peak ${gb(peak)}, so the render needed up to ${gb(peak - before)} above where it started`);
}

if (state !== 'success') {
  for (const m of entry.status?.messages ?? []) console.error('  ' + JSON.stringify(m).slice(0, 400));
  exit(1);
}

// ComfyUI only reports what a node chooses to return, and some save nodes return
// nothing at all. So: what the graph says, then what the folder actually gained.
for (const [nid, out] of Object.entries(entry.outputs ?? {})) {
  for (const im of out.images ?? []) {
    console.log(`reported: node ${nid} -> ${im.filename} (${im.type}${im.subfolder ? ', ' + im.subfolder : ''})`);
  }
}
if (outDir) {
  const gained = [];
  for (const dir of [outDir]) {
    let names = [];
    try { names = await readdir(dir, { withFileTypes: true, recursive: true }); } catch { continue; }
    for (const d of names) {
      if (!d.isFile() || !/\.(png|jpe?g|webp)$/i.test(d.name)) continue;
      const p = path.join(d.parentPath ?? d.path, d.name);
      try {
        const s = await stat(p);
        if (s.mtimeMs >= t0 - 2000) gained.push({ p, s });
      } catch { /* raced away */ }
    }
  }
  if (!gained.length) console.error(`nothing new under ${outDir} — the graph ran but saved no picture there`);
  for (const { p, s } of gained.sort((a, b) => a.s.mtimeMs - b.s.mtimeMs)) {
    console.log(`saved: ${p}  ${s.size.toLocaleString()} bytes`);
  }
}
