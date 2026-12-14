// The image tool's rules, away from any renderer.
//
// Four things here are load-bearing and each has cost someone time somewhere: the marker
// decides who may render; a requested size is written where the sampler reads it, without
// rewriting the graph; the picture's tail is re-pointed at the stages this render asked for
// rather than rewritten; and the file is found by the prefix we chose — because a save node
// reports nothing at all about what it saved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  markerAllows,
  cardVerdict,
  fitSize,
  buildGraph,
  jobPrefix,
  jobName,
  freePath,
  findSaved,
  pngSize,
  ensureArt,
  parseKeyColour,
  promptNeedsCoach,
  PROMPT_COACH,
  askedForTransparency,
  askedForKey,
  TRANSPARENCY_NOTE,
  KEY_COLOUR_NOTE,
  mayRender,
  blockedNote,
  SIZES,
  SIZE_LABEL,
  sizeNote,
} from '../src/imagegen.js';
import { launchComfy, writeLauncher } from '../src/imagegen/launch.js';

/** The old shape: placeholders, no stages, a plain save node. Still a template worth working. */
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

/**
 * The shape of the current export: an empty prompt box and a zero seed (no placeholders),
 * an enabled upscale chain, an enabled mask/join pair, and the LORA loader in the model path.
 * Node ids are the operator's, because a bug that depends on an id is a bug worth seeing.
 */
const liveTemplate = () => ({
  '8': { class_type: 'VAEDecode', inputs: { samples: ['58', 0], vae: ['1014', 0] } },
  '58': {
    class_type: 'KSamplerAdvanced',
    inputs: {
      add_noise: 'enable',
      noise_seed: ['1018', 0],
      steps: 9,
      cfg: 1,
      positive: ['1114', 0],
      negative: ['859', 0],
      latent_image: ['1132', 0],
      model: ['1047', 0],
    },
  },
  '859': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['1137', 1] } },
  '1014': { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_vae.safetensors' } },
  '1018': { class_type: 'SeedNode', inputs: { seed: 0 } },
  '1047': {
    class_type: 'PathchSageAttentionKJ',
    inputs: { sage_attention: 'sageattn_qk_int8_pv_fp8_cuda++', allow_compile: false, model: ['1137', 0] },
  },
  // 9 Dec: the size is asked for through two Int nodes, and the latent reads them.
  '1132': { class_type: 'EmptyLatentImage', inputs: { width: ['1152', 0], height: ['1151', 0], batch_size: 1 } },
  '1151': { class_type: 'Int', inputs: { Number: '1440' } },
  '1152': { class_type: 'Int', inputs: { Number: '2160' } },
  // The cleanup pass: VAE decode, VRAM handover, SeedVR2 at the same resolution.
  '1149:1147': {
    class_type: 'VRAM_Debug',
    inputs: { empty_cache: true, gc_collect: true, unload_all_models: true, any_input: ['8', 0] },
  },
  '1149:1148': { class_type: 'VRAMCleanup', inputs: { offload_model: true, offload_cache: true, anything: ['1149:1147', 0] } },
  '1146:21': {
    class_type: 'SeedVR2VideoUpscaler',
    inputs: { seed: 1, resolution: ['1155:1153', 0], max_resolution: 2160, image: ['1149:1148', 0], dit: ['1146:22', 0], vae: ['1146:23', 0] },
  },
  '1146:22': { class_type: 'SeedVR2LoadDiTModel', inputs: { model: 'seedvr2.safetensors' } },
  '1146:23': { class_type: 'SeedVR2LoadVAEModel', inputs: { model: 'ema_vae_fp16.safetensors' } },
  '1155:1154': { class_type: 'easy compare', inputs: { comparison: 'a > b', a: ['1152', 0], b: ['1151', 0] } },
  '1155:1153': { class_type: 'Basic data handling: IfElse', inputs: { condition: ['1155:1154', 0], if_true: ['1152', 0], if_false: ['1151', 0] } },
  '1088': {
    class_type: 'SaveImageKJ',
    inputs: { filename_prefix: 'Synapse/imagegen', output_folder: '', caption_file_extension: '', images: ['1146:21', 0] },
  },
  '1113': { class_type: 'GGUFLoaderKJ', inputs: { model_name: 't2i\\krea2.gguf' } },
  '1114': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['1137', 1] } },
  '1137': {
    class_type: 'Power Lora Loader (rgthree)',
    inputs: {
      PowerLoraLoaderHeaderWidget: { type: 'PowerLoraLoaderHeaderWidget' },
      lora_1: { on: false, lora: 'NS\\Krea2\\MysticXXX_KREA2_v2.safetensors', strength: 1 },
      lora_2: { on: false, lora: '', strength: 0.6 },
    },
  },
  // Two previews: the picture as drawn, and after the cleanup pass.
  '1142': { class_type: 'PreviewImage', inputs: { images: ['8', 0] } },
  '1145': { class_type: 'PreviewImage', inputs: { images: ['1146:21', 0] } },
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

test('a size is snapped to one the cleanup model accepts', () => {
  // 9 Dec: the renderer's sizes are the ones SeedVR2 takes — 1440×1440, 1440×1800,
  // 1216×2160, 1440×2160 and their mirrors. Orientation is kept; the closest shape wins.
  assert.deepEqual(fitSize(1440, 1440), { width: 1440, height: 1440 });
  assert.deepEqual(fitSize(1024, 1024), { width: 1440, height: 1440 }, 'square stays square');
  assert.deepEqual(fitSize(1400, 1900), { width: 1440, height: 1800 }, 'a 0.74 shape keeps its side');
  assert.deepEqual(fitSize(1900, 1400), { width: 1800, height: 1440 }, 'and the mirror does too');
  assert.deepEqual(fitSize(1000, 1800), { width: 1216, height: 2160 }, 'a tall shape finds the tall size');
  assert.deepEqual(fitSize(1800, 1000), { width: 2160, height: 1216 }, 'and its mirror');
  assert.deepEqual(fitSize(2000, 1200), { width: 2160, height: 1216 }, 'a wide shape finds the widest shape');
  assert.equal(fitSize(0, 0), null);
  assert.equal(fitSize(undefined, undefined), null);

  // Every answer is a size on the list, and it keeps the request's orientation.
  for (const [w, h] of [[513, 777], [3000, 100], [640, 480], [1100, 1900], [1440, 960], [4000, 4000]]) {
    const fit = fitSize(w, h);
    assert.ok(SIZES.some(([sw, sh]) => sw === fit.width && sh === fit.height), `${w}x${h} -> ${fit.width}x${fit.height} is not a supported size`);
    assert.equal(fit.width > fit.height, w > h, `${w}x${h} -> ${fit.width}x${fit.height} changed orientation`);
  }
  // And the note names the list, so a model that was snapped knows what to ask for.
  assert.match(sizeNote(1400, 1900, fitSize(1400, 1900)), /1440×1800/);
  assert.match(sizeNote(1400, 1900, fitSize(1400, 1900)), /1440×1440, 1440×1800/);
  assert.equal(sizeNote(1440, 1800, fitSize(1440, 1800)), '', 'a size that was already right says nothing');
  assert.ok(SIZE_LABEL.includes('1216×2160'));
});

test('the placeholders still fill, for a template that uses them', () => {
  const g = buildGraph(template(), { prompt: 'a lantern', negative: 'blurry', seed: 42 });
  assert.equal(g['2'].inputs.text, 'a lantern');
  assert.equal(g['4'].inputs.text, 'blurry');
  assert.equal(g['7'].inputs.seed, 42);
  assert.equal(g['1'].inputs.model_name, 'model.gguf', 'a non-placeholder string survives');
});

test('the prompt, seed and size are written where the sampler reads them', () => {
  // The export from the editor carries no placeholders at all: an empty prompt box and a
  // zero seed. The wire is the address, so nothing has to be remembered before exporting.
  const g = buildGraph(liveTemplate(), { prompt: 'a brass compass', seed: 99, width: 1024, height: 1536 });
  assert.equal(g['1114'].inputs.text, 'a brass compass', 'the node feeding `positive`');
  assert.equal(g['859'].inputs.text, '', 'the negative is the template\'s business and stays empty');
  assert.equal(g['1018'].inputs.seed, 99, 'the Seed node, not the sampler widget it overrides');
  // The size is written on the two Int nodes the latent reads, not on the latent itself:
  // a link wins over a literal, so a number there would be ignored (9 Dec).
  assert.equal(g['1152'].inputs.Number, '1440', 'Output Width is the snapped width');
  assert.equal(g['1151'].inputs.Number, '2160', 'Output Height is the snapped height');
  assert.deepEqual(g['1132'].inputs, { width: ['1152', 0], height: ['1151', 0], batch_size: 1 }, 'the latent keeps its wires');
  assert.deepEqual(g['58'].inputs.latent_image, ['1132', 0], 'no node added');
});

test('a seed is a number, and one always exists', () => {
  const g = buildGraph(template(), { prompt: 'x' });
  assert.equal(typeof g['7'].inputs.seed, 'number');
  assert.ok(Number.isFinite(g['7'].inputs.seed));
});

test('a prompt behind a switch and a style concat is written to the one text node', () => {
  // The operator's main workflow puts the prompt behind a style concatenation and a
  // switch that can also call an enhancer. Only the selected branch is searched, and
  // the style constant is not a place a prompt may be written.
  const t = liveTemplate();
  t['1114'].inputs.text = ['900', 0];
  t['900'] = {
    class_type: 'easy ifElse',
    inputs: { boolean: false, on_true: ['901', 0], on_false: ['902', 0] },
  };
  t['901'] = { class_type: 'PrimitiveStringMultiline', inputs: { value: 'enhanced' } };
  t['902'] = {
    class_type: 'StringConcatenate',
    inputs: { string_a: ['903', 0], string_b: ['904', 0], delimiter: ' ' },
  };
  t['903'] = { class_type: 'CustomCombo', inputs: { choice: '- Ultra quality.' } };
  t['904'] = { class_type: 'PrimitiveStringMultiline', inputs: { value: 'template prompt' } };

  const g = buildGraph(t, { prompt: 'a brass compass' });
  assert.equal(g['904'].inputs.value, 'a brass compass', 'the user text node on the selected branch');
  assert.equal(g['901'].inputs.value, 'enhanced', 'the branch the switch did not take is untouched');
  assert.equal(g['903'].inputs.choice, '- Ultra quality.', 'the style constant is untouched');
});

test('two writable text nodes on the prompt path are refused, not guessed', () => {
  const t = liveTemplate();
  t['1114'].inputs.text = ['900', 0];
  t['900'] = {
    class_type: 'easy ifElse',
    inputs: { boolean: false, on_true: ['901', 0], on_false: ['902', 0] },
  };
  t['901'] = { class_type: 'PrimitiveStringMultiline', inputs: { value: 'enhanced' } };
  t['902'] = {
    class_type: 'StringConcatenate',
    inputs: { string_a: ['903', 0], string_b: ['904', 0] },
  };
  t['903'] = { class_type: 'PrimitiveStringMultiline', inputs: { value: 'style' } };
  t['904'] = { class_type: 'PrimitiveStringMultiline', inputs: { value: 'template prompt' } };
  assert.throws(() => buildGraph(t, { prompt: 'x' }), /not a text node Synapse can write/);
});

test('with no size asked for, the template\'s own size is put on the grid too', () => {
  // The export's latent says 720×1080, and 1080 is not a multiple of 16. The operator's
  // default survives, one step onto the grid, rather than rendering at a size this model
  // does not work in.
  const g = buildGraph(liveTemplate(), { prompt: 'x' });
  // The template asks for 2160×1440, which is one of the supported shapes: it stands.
  assert.equal(g['1152'].inputs.Number, '2160');
  assert.equal(g['1151'].inputs.Number, '1440');
});

test('a template whose latent is a chain gets one node of ours instead', () => {
  const t = template();
  t['5'] = { class_type: 'ComfySwitchNode', inputs: { switch: false } };
  const g = buildGraph(t, { prompt: 'x', width: 1024, height: 1536 });
  const latent = g.synapse_latent;
  assert.ok(latent, 'the injected latent exists');
  assert.equal(latent.class_type, 'EmptyLatentImage');
  // 1024×1536 is a 2:3 request: the nearest supported shape is 1440×2160.
  assert.deepEqual(latent.inputs, { width: 1440, height: 2160, batch_size: 1 });
  assert.deepEqual(g['6'].inputs.latent_image, ['synapse_latent', 0], 'the sampler points at it');
  assert.ok(g['5'], 'the template node is left alone, so the graph stays valid');
});

test('every save node gets the job prefix', () => {
  const g = buildGraph(template(), { prompt: 'x', prefix: jobPrefix('abc123') });
  assert.equal(g['8'].inputs.filename_prefix, 'Synapse/abc123');
  assert.equal(jobPrefix('abc123'), 'Synapse/abc123', 'the save node adds the underscore');
});

test('a picture is named for its project and the clock, not for a random string', () => {
  // 8 Dec: `mxew3lkfdjq0x` — a Q3 model copying it put a zero-width space inside and
  // dropped a digit. A name a person reads once is the fix.
  const at = new Date(2026, 11, 8, 18, 27, 41).getTime();
  assert.equal(jobName('F:\\dev\\Synapse.Projects\\test', at), 'test_18-27-41');
  assert.equal(jobName('F:\\dev\\Synapse.Projects\\My Project (2)', at), 'My-Project-2_18-27-41');
  assert.equal(jobName('', at), 'project_18-27-41', 'no folder is still a name');
  assert.equal(jobName('F:\\x\\' + 'a'.repeat(40), at).length, 24 + 9, 'the folder part is bounded');
  // No colon: Windows forbids it in a file name, and this name becomes one.
  assert.doesNotMatch(jobName('F:\\x\\p', at), /:/);
});

test('a project copy never overwrites an older picture with the same clock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-names-'));
  try {
    assert.equal(freePath(dir, 'test_18-27-41'), path.join(dir, 'test_18-27-41.png'));
    fs.writeFileSync(path.join(dir, 'test_18-27-41.png'), '');
    assert.equal(freePath(dir, 'test_18-27-41'), path.join(dir, 'test_18-27-41-2.png'));
    fs.writeFileSync(path.join(dir, 'test_18-27-41-2.png'), '');
    assert.equal(freePath(dir, 'test_18-27-41'), path.join(dir, 'test_18-27-41-3.png'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('warm keeps the renderer loaded, and says so by turning the switches off', () => {
  const warm = buildGraph(template(), { prompt: 'x' });
  assert.equal(warm['9'].inputs.unload_all_models, false, 'the default is to stay loaded');
  assert.equal(warm['9'].inputs.empty_cache, true, 'unrelated switches are not touched');

  const cold = buildGraph(template(), { prompt: 'x', keepWarm: false });
  assert.equal(cold['9'].inputs.unload_all_models, true, 'the template is obeyed when asked');
});

test('a transparent render keys the picture after the cleanup pass', () => {
  // 9 Dec: the workflow's own mask group went with the new cleanup stage, so Synapse adds
  // the pair — and adds it on the last picture, not the raw decode, or the cleanup would
  // paint the keyed background back in.
  const g = buildGraph(liveTemplate(), { prompt: 'x', transparent: true });
  assert.ok(g.synapse_key, 'the mask node is added');
  assert.deepEqual(g.synapse_key.inputs.image, ['1146:21', 0], 'it reads the cleaned picture');
  assert.deepEqual(g.synapse_alpha.inputs.image, ['1146:21', 0], 'and so does the join');
  assert.deepEqual(g.synapse_alpha.inputs.alpha, ['synapse_key', 0]);
  assert.deepEqual(g['1088'].inputs.images, ['synapse_alpha', 0], 'the save takes the joined one');
  // The post-cleanup preview still shows the picture as drawn; the save is the alpha one.
  assert.deepEqual(g['1145'].inputs.images, ['1146:21', 0]);
});

test('a transparent render with nothing asked for keys its background out anyway', () => {
  const plain = buildGraph(template(), { prompt: 'x' });
  assert.equal(plain.synapse_key, undefined, 'no key node unless asked for');
  assert.deepEqual(plain['8'].inputs.images, ['6', 0], 'the save node keeps its own source');

  const cut = buildGraph(template(), { prompt: 'x', transparent: true });
  assert.equal(cut.synapse_key.class_type, 'MaskFromColor+');
  assert.equal(cut.synapse_alpha.class_type, 'JoinImageWithAlpha');
  assert.deepEqual(cut.synapse_key.inputs.image, ['6', 0]);
  assert.deepEqual(cut.synapse_alpha.inputs.image, ['6', 0]);
  assert.deepEqual(cut.synapse_alpha.inputs.alpha, ['synapse_key', 0]);
  assert.deepEqual(cut['8'].inputs.images, ['synapse_alpha', 0]);
  assert.equal(cut.synapse_key.inputs.red, 255);
  assert.ok(cut.synapse_key.inputs.threshold > 0 && cut.synapse_key.inputs.threshold < 64);
});

test('a key colour is a word or hex, and it is written into the mask', () => {
  assert.deepEqual(parseKeyColour('black'), { red: 0, green: 0, blue: 0 });
  assert.deepEqual(parseKeyColour('#101010'), { red: 16, green: 16, blue: 16 });
  assert.equal(parseKeyColour(''), null, 'nothing asked for leaves the template\'s colour');
  assert.match(parseKeyColour('chartreuse-ish').error, /not a colour/);

  const g = buildGraph(liveTemplate(), { prompt: 'x', transparent: true, key: 'black' });
  assert.deepEqual(g.synapse_key.inputs, { image: ['1146:21', 0], red: 0, green: 0, blue: 0, threshold: 16 });
  assert.deepEqual(g['1088'].inputs.images, ['synapse_alpha', 0]);

  assert.throws(() => buildGraph(liveTemplate(), { prompt: 'x', transparent: true, key: 'chartreuse-ish' }), /not a colour/);
});

test('there is no upscale stage: the cleanup pass runs at the same size', () => {
  // 9 Dec: Esgran was replaced by SeedVR2, which cleans at the resolution drawn. No argument
  // offers it, and the graph code no longer carries a chain to switch on.
  const src = fs.readFileSync(new URL('../src/mcp/imagegen-server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /upscale/, 'the tool still mentions an upscale');
  const graph = fs.readFileSync(new URL('../src/imagegen.js', import.meta.url), 'utf8');
  assert.doesNotMatch(graph, /ImageUpscaleWithModel/, 'the upscaler path is still in the graph code');
});

test('the LORA flag is the editor\'s toggle-all, and nothing else', () => {
  // The workflow is the operator's file and the rows are off in it. The flag is what turns
  // them on — the same edit the button in the editor makes — and nothing switches them off
  // behind the operator's back, because a `synapse_` workflow is not used for anything else.
  const off = buildGraph(liveTemplate(), { prompt: 'x' });
  assert.equal(off['1137'].inputs.lora_1.on, false, 'the template\'s own state is kept');

  const on = buildGraph(liveTemplate(), { prompt: 'x', loras: true });
  assert.equal(on['1137'].inputs.lora_1.on, true, 'asked for, so the named row comes on');
  assert.equal(on['1137'].inputs.lora_2.on, false, 'but a row with no file is not something to load');
  assert.deepEqual(on['1137'].inputs.PowerLoraLoaderHeaderWidget, { type: 'PowerLoraLoaderHeaderWidget' });

  const mine = liveTemplate();
  mine['1137'].inputs.lora_1.on = true;
  assert.equal(
    buildGraph(mine, { prompt: 'x' })['1137'].inputs.lora_1.on,
    true,
    'a row the operator turned on is left alone',
  );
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

test('a key colour the prompt never mentions is noticed', () => {
  // A colour key removes pixels, not intentions: ask it for black on a white background
  // and it takes nothing, leaving an ordinary picture with a transparent request on it.
  assert.equal(askedForKey('a lantern on a solid black background', 'black'), true);
  assert.equal(askedForKey('a lantern on a white background', 'black'), false);
  assert.equal(askedForKey('a lantern', 'grey'), false);
  assert.equal(askedForKey('a lantern', '#101010'), true, 'a hex is not a word to look for');
  assert.equal(askedForKey('a lantern', ''), true, 'no key asked for, nothing to check');
  assert.match(KEY_COLOUR_NOTE, /solid black background/);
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
  t['5'] = { class_type: 'ComfySwitchNode', inputs: { switch: false } };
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
    imagegen: {
      enabled: true,
      marker: 'imagegen',
      remote: false,
      engine: 'http://127.0.0.1:8080',
      ...over,
    },
    engine: {
      opencode: {
        providers: [
          { id: 'cloud', type: 'openai', baseURL: 'https://api.example.com/v1' },
          { id: 'home', type: 'llamacpp', baseURL: 'http://127.0.0.1:8080/v1' },
          { id: 'other', type: 'local', baseURL: 'http://localhost:1235/v1' },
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
  // In the unload experiment the host's own model is removed first, so its name no
  // longer decides. A model on a different local server is still not ours to unload.
  assert.equal(mayRender({ model: 'home/qwen4-35b', config: config({ unloadEngine: true }) }), true);
  assert.equal(mayRender({ model: 'other/qwen4-35b', config: config({ unloadEngine: true }) }), false);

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

test('a denial for a full card says what to do instead, and when to stop', () => {
  // "No" alone leaves the model to guess whether the picture was decoration or the task,
  // and a model that guesses keeps calling. Both answers are in the sentence.
  const note = blockedNote(2.6);
  assert.match(note, /not available right now/);
  assert.match(note, /2\.6 GB free/);
  assert.match(note, /needs 7 GB/);
  assert.match(note, /placeholders/);
  assert.match(note, /direct blocker/);
  assert.match(note, /stop and say that is why/);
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

test('a render makes both folders the brief talks about', () => {
  // 8 Dec: a model copied its render into .project/shots to show it in the chat and hit
  // "could not find a path", because that folder only appears after the first screenshot.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-art-'));
  try {
    const art = ensureArt(dir);
    assert.equal(art, path.join(dir, '.project', 'art'));
    assert.ok(fs.statSync(path.join(dir, '.project', 'art')).isDirectory());
    assert.ok(fs.statSync(path.join(dir, '.project', 'shots')).isDirectory(), 'the display folder exists too');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the size words are Krea 2\'s range, and the cap is on what is drawn', () => {
  // From the "test" project, 8 Dec: the model could not tell whether the megapixel cap was
  // the drawn size or the output after upscaling, and reasoned its way through four numbers
  // before guessing. The tool's own words say which side of the upscaler the cap is on. The
  // upscale flag itself is off (8 Dec) until the operator has tested the new range.
  const src = fs.readFileSync(new URL('../src/mcp/imagegen-server.js', import.meta.url), 'utf8');
  assert.match(src, /Pick one of these resolutions/);
  assert.match(src, /1440×1440, 1440×1800, 1216×2160, 1440×2160/);
  assert.match(src, /or its mirror/);
  assert.match(src, /is snapped to the nearest/);
});

test('a size that had to move says why, in one line', () => {
  // Silently returning a different size reads as a bug, or as the model's own mistake, and
  // the next call re-asks. The two numbers together are the explanation.
  assert.equal(sizeNote(1440, 1440, fitSize(1440, 1440)), '', 'nothing to say when it fits');
  const snapped = sizeNote(4000, 4000, fitSize(4000, 4000));
  assert.match(snapped, /4000×4000/, 'what was asked');
  assert.match(snapped, /1440×1440/, 'what was rendered');
  assert.match(snapped, /this renderer draws only/, 'and the list that did it');
  assert.equal(sizeNote(undefined, undefined, fitSize(1024, 768)), '', 'no request, no note');
  assert.equal(sizeNote(0, 0, null), '');
});

test('the template is never edited in place', () => {
  const t = template();
  buildGraph(t, { prompt: 'x', width: 512, height: 512, prefix: 'Synapse/test_18-27-41', keepWarm: true });
  assert.equal(t['2'].inputs.text, '__PROMPT__');
  assert.equal(t['5'].inputs.width, 720, 'the size was written into the copy, not the file');
  assert.equal(t['9'].inputs.unload_all_models, true);
  assert.equal(t.synapse_latent, undefined);
});

test('the file is found by the prefix, not by what the graph reported', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-imagegen-'));
  try {
    const dir = path.join(root, 'Synapse');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'test_18-27-00_00001_.png'), 'old');
    const wanted = path.join(dir, 'test_18-27-41_00001_.png');
    fs.writeFileSync(wanted, 'the picture');
    // A later render landing beside it must not be mistaken for this one.
    fs.writeFileSync(path.join(dir, 'test_18-27-42_00001_.png'), 'someone else');

    const found = findSaved({ output: root }, jobPrefix('test_18-27-41'));
    assert.ok(found, 'it is found');
    assert.equal(found.file, wanted);
    assert.equal(found.bytes, 'the picture'.length);

    assert.equal(findSaved({ output: root }, jobPrefix('missing')), null);
    assert.equal(findSaved({ output: '' }, jobPrefix('test_18-27-41')), null, 'no output folder, no file');
    assert.equal(findSaved({ output: path.join(root, 'nope') }, jobPrefix('test_18-27-41')), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the size of the picture comes from the file, not from the request', () => {
  // After an upscale the graph's model decides how much bigger; repeating the request
  // would be a claim about somebody else's upscaler.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-png-'));
  try {
    const p = path.join(dir, 'a.png');
    const head = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
    head.writeUInt32BE(2880, 16);
    head.writeUInt32BE(1920, 20);
    fs.writeFileSync(p, head);
    assert.deepEqual(pngSize(p), { width: 2880, height: 1920 });

    const jpg = path.join(dir, 'a.jpg');
    fs.writeFileSync(jpg, 'not a png');
    assert.equal(pngSize(jpg), null);
    assert.equal(pngSize(path.join(dir, 'missing.png')), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
