// The image tool's rules, away from any renderer.
//
// Three things here are load-bearing and each has cost someone time somewhere:
// the marker decides who may render, the size overrides a template's own aspect
// logic without rewriting it, and the file is found by the prefix we chose —
// because a save node reports nothing at all about what it saved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { markerAllows, cardVerdict, fitSize, buildGraph, jobPrefix, findSaved, promptNeedsCoach, PROMPT_COACH, askedForTransparency, TRANSPARENCY_NOTE, mayRender } from '../src/imagegen.js';
import { launchComfy, writeLauncher } from '../src/imagegen/launch.js';

/** A small API-format graph with the same shape as a real export. */
const template = () => ({
  '1': { class_type: 'GGUFLoaderKJ', inputs: { model_name: 'model.gguf' } },
  '2': { class_type: 'CLIPTextEncode', inputs: { text: '__PROMPT__', clip: ['3', 0] } },
  '3': { class_type: 'CLIPLoader', inputs: { clip_name: 'encoder.safetensors' } },
  '4': { class_type: 'CLIPTextEncode', inputs: { text: '__NEG__', clip: ['3', 0] } },
  '5': { class_type: 'EmptyLatentImage', inputs: { width: 720, height: 1080, batch_size: 1 } },
  '6': {
    class_type: 'KSamplerAdvanced',
    inputs: { noise_seed: ['7', 0], steps: 9, cfg: 1, positive: ['2', 0], negative: ['4', 0], latent_image: ['5', 0] },
  },
  '7': { class_type: 'SeedNode', inputs: { seed: '__SEED__' } },
  '8': { class_type: 'SaveImageKJ', inputs: { filename_prefix: 'Synapse/out_', images: ['6', 0] } },
  '9': { class_type: 'VRAM_Debug', inputs: { unload_all_models: true, empty_cache: true } },
});

test('the marker is a convention, not a model name', () => {
  assert.equal(markerAllows('qwen3.8-9b-imagegen-uncensored'), true);
  assert.equal(markerAllows('Qwen3.8-9B-ImageGen-Uncensored'), true, 'case does not matter');
  assert.equal(markerAllows('qwen4-35b-a3b-512k'), false);
  assert.equal(markerAllows(''), false);
  assert.equal(markerAllows('anything', ''), false, 'an empty marker matches nothing, not everything');
  // Any model built to fit beside the renderer can carry it: nothing is special-cased.
  assert.equal(markerAllows('some-future-14b-imagegen'), true);
});

test('a loaded stranger is a refusal, and it is named', () => {
  assert.equal(cardVerdict([]).ok, true, 'a quiet card is the normal state before the first request');
  assert.equal(cardVerdict(['qwen3.8-9b-imagegen-uncensored']).ok, true);
  // Nothing that big fits beside the renderer, so a co-loaded stranger is refused too:
  // the ordinary state is the marker model alone, or a quiet card.
  assert.equal(cardVerdict(['qwen4-35b-a3b-700k', 'qwen3.8-9b-imagegen-uncensored']).ok, false);
  const bad = cardVerdict(['qwen4-35b-a3b-700k']);
  assert.equal(bad.ok, false);
  assert.match(bad.why, /qwen4-35b-a3b-700k/, 'the model that holds the card is named');
  assert.match(bad.why, /imagegen/, 'and what would be allowed');
});

test('a size is snapped to the grid and bounded', () => {
  assert.deepEqual(fitSize(1024, 768), { width: 1024, height: 768 });
  assert.deepEqual(fitSize(1023, 767), { width: 1024, height: 768 }, 'rounded to a multiple of 8');
  assert.deepEqual(fitSize(100, 4000), { width: 256, height: 2048 }, 'clamped to what a renderer can do');
  assert.equal(fitSize(0, 0), null);
  assert.equal(fitSize(undefined, undefined), null);
});

test('the placeholders are filled and nothing else is touched', () => {
  const g = buildGraph(template(), { prompt: 'a lantern', negative: 'blurry', seed: 42 });
  assert.equal(g['2'].inputs.text, 'a lantern');
  assert.equal(g['4'].inputs.text, 'blurry');
  assert.equal(g['7'].inputs.seed, 42);
  assert.equal(g['1'].inputs.model_name, 'model.gguf', 'a non-placeholder string survives');
  assert.deepEqual(g['6'].inputs.latent_image, ['5', 0], 'no size asked for, so the template decides');
});

test('a seed is a number, and one always exists', () => {
  const g = buildGraph(template(), { prompt: 'x' });
  assert.equal(typeof g['7'].inputs.seed, 'number');
  assert.ok(Number.isFinite(g['7'].inputs.seed));
});

test('a requested size replaces the template aspect chain with one node', () => {
  const g = buildGraph(template(), { prompt: 'x', width: 1024, height: 1536 });
  const latent = g.synapse_latent;
  assert.ok(latent, 'the injected latent exists');
  assert.equal(latent.class_type, 'EmptyLatentImage');
  assert.deepEqual(latent.inputs, { width: 1024, height: 1536, batch_size: 1 });
  assert.deepEqual(g['6'].inputs.latent_image, ['synapse_latent', 0], 'the sampler points at it');
  assert.ok(g['5'], 'the template node is left alone, so the graph stays valid');
});

test('every save node gets the job prefix', () => {
  const g = buildGraph(template(), { prompt: 'x', prefix: jobPrefix('job-abc') });
  assert.equal(g['8'].inputs.filename_prefix, 'Synapse/job-abc_');
  assert.equal(jobPrefix('job-abc'), 'Synapse/job-abc_');
});

test('warm keeps the renderer loaded, and says so by turning the switches off', () => {
  const warm = buildGraph(template(), { prompt: 'x' });
  assert.equal(warm['9'].inputs.unload_all_models, false, 'the default is to stay loaded');
  assert.equal(warm['9'].inputs.empty_cache, true, 'unrelated switches are not touched');

  const cold = buildGraph(template(), { prompt: 'x', keepWarm: false });
  assert.equal(cold['9'].inputs.unload_all_models, true, 'the template is obeyed when asked');
});

test('transparency keys the background out and nothing else moves', () => {
  const plain = buildGraph(template(), { prompt: 'x' });
  assert.equal(plain.synapse_key, undefined, 'no key node unless asked for');
  assert.deepEqual(plain['8'].inputs.images, ['6', 0], 'the save node keeps its own source');

  const cut = buildGraph(template(), { prompt: 'x', transparent: true });
  assert.equal(cut.synapse_key.class_type, 'MaskFromColor+');
  assert.equal(cut.synapse_alpha.class_type, 'JoinImageWithAlpha');
  // Both read the picture the save node used to take, and the save takes the joined one.
  assert.deepEqual(cut.synapse_key.inputs.image, ['6', 0]);
  assert.deepEqual(cut.synapse_alpha.inputs.image, ['6', 0]);
  assert.deepEqual(cut.synapse_alpha.inputs.alpha, ['synapse_key', 0]);
  assert.deepEqual(cut['8'].inputs.images, ['synapse_alpha', 0]);
  // White, with tolerance: a rendered background is never exactly 255.
  assert.equal(cut.synapse_key.inputs.red, 255);
  assert.equal(cut.synapse_key.inputs.green, 255);
  assert.equal(cut.synapse_key.inputs.blue, 255);
  assert.ok(cut.synapse_key.inputs.threshold > 0 && cut.synapse_key.inputs.threshold < 64);
});

test('a prompt that says "transparent" without the flag is noticed', () => {
  // Measured: border art was asked for with a transparent background, the model wrote the
  // words into the prompt and never passed the flag, so it rendered another picture with a
  // background. The word is the evidence.
  assert.equal(askedForTransparency('a decorative border, transparent background'), true);
  assert.equal(askedForTransparency('a sticker of a lantern, cut-out'), true);
  assert.equal(askedForTransparency('a bus on a street at night'), false);
  assert.equal(askedForTransparency(''), false);
  assert.match(TRANSPARENCY_NOTE, /transparent: true/, 'the note names the flag to pass');
});

test('a launcher that is not a plain script path is refused, not run', () => {
  // This spawns a shell command on somebody's desktop. A path with a space or a `&` in it
  // is a broken launch at best and a second command at worst, so it is checked, not trusted.
  assert.match(launchComfy('').why, /no launcher/);
  assert.match(launchComfy('C:\\Comfy\\run.bat').why, /does not exist/);
  assert.match(launchComfy('C:\\My Tools\\run.bat').why, /cannot be started/);
  assert.match(launchComfy('C:\\Tools\\run.bat & calc.exe').why, /cannot be started/);
  assert.match(launchComfy('C:\\Tools\\run.ps1').why, /cannot be started/);
});

test('an injected node never lands on an id the template already uses', () => {
  const t = template();
  // A template is a file a person can edit; our names are ordinary words.
  t.synapse_latent = { class_type: 'Note', inputs: {} };
  t.synapse_key = { class_type: 'Note', inputs: {} };
  const g = buildGraph(t, { prompt: 'x', width: 512, height: 512, transparent: true });

  assert.equal(g.synapse_latent.class_type, 'Note', 'the template keeps its own node');
  const latents = Object.keys(g).filter((k) => k.startsWith('synapse_latent'));
  assert.equal(latents.length, 2, 'ours was placed beside it');
  const ours = latents.find((k) => g[k].class_type === 'EmptyLatentImage');
  assert.ok(ours && ours !== 'synapse_latent');
  assert.deepEqual(g['6'].inputs.latent_image, [ours, 0], 'and the sampler points at ours');

  assert.equal(g.synapse_key.class_type, 'Note');
  const alpha = Object.values(g).find((n) => n.class_type === 'JoinImageWithAlpha');
  assert.ok(alpha.inputs.alpha[0] !== 'synapse_key', 'the mask is ours, not the template of that name');
});

test('a cloud model may render only when the operator says so', () => {
  const config = (over = {}) => ({
    imagegen: { enabled: true, marker: 'imagegen', remote: false, ...over },
    engine: {
      opencode: {
        providers: [
          { id: 'cloud', type: 'openai', baseURL: 'https://api.example.com/v1' },
          { id: 'home', type: 'llamacpp', baseURL: 'http://127.0.0.1:8080/v1' },
          { id: 'lan', type: 'openai', baseURL: 'http://192.168.1.9:8080/v1' },
        ],
      },
    },
  });

  // The marker works either way: it is a fact about the model, not a permission.
  assert.equal(mayRender({ model: 'home/qwen-imagegen-9b', config: config() }), true);
  assert.equal(mayRender({ model: 'home/qwen-imagegen-9b', config: config({ remote: true }) }), true);

  // A local model without the word stays out, even with cloud models allowed: it is on
  // the card, so it has to be one that fits beside the renderer.
  assert.equal(mayRender({ model: 'home/qwen4-35b', config: config() }), false);
  assert.equal(mayRender({ model: 'home/qwen4-35b', config: config({ remote: true }) }), false);

  // A model that is not on this machine costs the card only the render, so the operator
  // may open the door for it — and it is shut until they do.
  assert.equal(mayRender({ model: 'cloud/some-cloud-model', config: config() }), false);
  assert.equal(mayRender({ model: 'cloud/some-cloud-model', config: config({ remote: true }) }), true);
  // Another machine on the network is not this machine either.
  assert.equal(mayRender({ model: 'lan/qwen4', config: config({ remote: true }) }), true);
  // A provider nobody recognises is treated as off-machine: the worst case is a clean
  // refusal at the call, never a surprise.
  assert.equal(mayRender({ model: 'stranger/model', config: config({ remote: true }) }), true);

  // And the switch itself still has to be on.
  assert.equal(mayRender({ model: 'cloud/x', config: config({ enabled: false, remote: true }) }), false);
});

test('the shipped launcher becomes this machine"s copy, inside Synapse', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-launch-'));
  try {
    const tpl = path.join(dir, 'comfy-launch.bat');
    fs.writeFileSync(
      tpl,
      '@echo off\r\n"@COMFY_HOME@\\python_embeded\\python.exe" -s "@COMFY_HOME@\\ComfyUI\\main.py" @COMFY_ARGS@ %*\r\n',
    );
    const out = path.join(dir, 'data', 'comfy', 'synapse-launch.bat');
    const made = writeLauncher({
      templateFile: tpl,
      target: out,
      home: 'F:\\AI\\ComfyUI\\portable',
      args: '--windows-standalone-build --disable-auto-launch',
    });
    assert.equal(made.ok, true, made.why);
    assert.equal(made.file, out, 'the copy lives in the app, not in the ComfyUI folder');
    const text = fs.readFileSync(out, 'utf8');
    assert.match(text, /"F:\\AI\\ComfyUI\\portable\\python_embeded\\python\.exe"/);
    assert.match(text, /"F:\\AI\\ComfyUI\\portable\\ComfyUI\\main\.py"/);
    assert.match(text, /--disable-auto-launch/);
    assert.doesNotMatch(text, /@COMFY_/, 'no placeholder survives into the script');

    // A quote in a path is stripped, not escaped into a script that cannot run.
    const odd = writeLauncher({ templateFile: tpl, target: out, home: 'F:\\a"b', args: '' });
    assert.equal(odd.ok, true);
    assert.match(fs.readFileSync(out, 'utf8'), /"F:\\ab\\python_embeded/);

    assert.equal(writeLauncher({ templateFile: tpl, target: out, home: '' }).ok, false);
    assert.equal(writeLauncher({ templateFile: path.join(dir, 'nope.bat'), target: out, home: 'C:\\x' }).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the server is registered from the root config, where imagegen lives', () => {
  // The regression this pins: `this.cfg` is the engine's own block, so reading the switch
  // from it is always undefined — the server never registers, and the model is told the
  // tool does not exist. Cost: a whole test project and a confused operator (8 Dec).
  const src = fs.readFileSync(new URL('../src/engines/opencode.js', import.meta.url), 'utf8');
  assert.match(src, /this\.whole\?\.imagegen\?\.enabled === true/);
  assert.doesNotMatch(src, /this\.cfg\.imagegen/);
});

test('a thin prompt gets the craft back; a written one is left alone', () => {
  assert.equal(promptNeedsCoach('a lantern'), true);
  assert.equal(promptNeedsCoach(''), false, 'an empty prompt is refused before this is reached');
  const written =
    'A dark pencil drawing of a brass oil lantern hanging from an iron hook, loose lazy black ' +
    'outlines, unshaded line art, zero shading, muted sepia on ivory paper, centred, generous ' +
    'empty margin, soft flat light, bold and decorative like a Victorian field guide plate';
  assert.equal(promptNeedsCoach(written), false);
  // The two things a model cannot infer from the tool alone, so the coach must carry them.
  assert.match(PROMPT_COACH, /negative prompt/);
  assert.match(PROMPT_COACH, /white background/);
});

test("the workflow's own portrait switch is set, not rebuilt", () => {
  const t = template();
  // The real graph: a subgraph instance `215:` holding the aspect chain, whose primitives
  // end at one of four EmptyLatentImage nodes.
  t['6'].inputs.latent_image = ['215:287', 0];
  t['215:282'] = { class_type: 'PrimitiveBoolean', inputs: { value: false } };
  t['215:283'] = { class_type: 'PrimitiveBoolean', inputs: { value: false } };
  t['282'] = { class_type: 'PrimitiveBoolean', inputs: { value: false } }; // elsewhere in the graph

  const portrait = buildGraph(t, { prompt: 'x', portrait: true });
  assert.equal(portrait['215:282'].inputs.value, true);
  assert.equal(portrait['215:283'].inputs.value, true);
  assert.equal(portrait['282'].inputs.value, false, 'a boolean outside the aspect chain is left alone');
  assert.equal(portrait.synapse_latent, undefined, 'no latent is built for a shape the graph already chooses');
  assert.deepEqual(portrait['6'].inputs.latent_image, ['215:287', 0], 'the chain is still what decides');

  assert.equal(buildGraph(t, { prompt: 'x', portrait: false })['215:282'].inputs.value, false);
  assert.equal(buildGraph(t, { prompt: 'x' })['215:282'].inputs.value, false, 'unset leaves the template alone');

  // A size replaces the latent outright, so the switch has nothing left to choose.
  const sized = buildGraph(t, { prompt: 'x', portrait: true, width: 800, height: 1200 });
  assert.equal(sized['215:282'].inputs.value, false);
  assert.ok(sized.synapse_latent);
});

test('the template is never edited in place', () => {
  const t = template();
  buildGraph(t, { prompt: 'x', width: 512, height: 512, prefix: 'Synapse/job-1_', keepWarm: true });
  assert.equal(t['2'].inputs.text, '__PROMPT__');
  assert.equal(t['9'].inputs.unload_all_models, true);
  assert.equal(t.synapse_latent, undefined);
});

test('the file is found by the prefix, not by what the graph reported', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-imagegen-'));
  try {
    const dir = path.join(root, 'Synapse');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'job-old_00001_.png'), 'old');
    const wanted = path.join(dir, 'job-abc_00001_.png');
    fs.writeFileSync(wanted, 'the picture');
    // A later render landing beside it must not be mistaken for this one.
    fs.writeFileSync(path.join(dir, 'job-other_00001_.png'), 'someone else');

    const found = findSaved({ output: root }, jobPrefix('job-abc'));
    assert.ok(found, 'it is found');
    assert.equal(found.file, wanted);
    assert.equal(found.bytes, 'the picture'.length);

    assert.equal(findSaved({ output: root }, jobPrefix('job-missing')), null);
    assert.equal(findSaved({ output: '' }, jobPrefix('job-abc')), null, 'no output folder, no file');
    assert.equal(findSaved({ output: path.join(root, 'nope') }, jobPrefix('job-abc')), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
