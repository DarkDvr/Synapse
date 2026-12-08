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
  MAX_AREA,
  MIN_SIDE,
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
  '873': { class_type: 'UpscaleModelLoader', inputs: { model_name: 'RealESRGAN_x2plus.pth' } },
  '874': { class_type: 'ImageUpscaleWithModel', inputs: { upscale_model: ['873', 0], image: ['910:908', 0] } },
  '1014': { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_vae.safetensors' } },
  '1018': { class_type: 'SeedNode', inputs: { seed: 0 } },
  '1047': {
    class_type: 'PathchSageAttentionKJ',
    inputs: { sage_attention: 'sageattn_qk_int8_pv_fp8_cuda++', allow_compile: false, model: ['1137', 0] },
  },
  '1054': { class_type: 'JoinImageWithAlpha', inputs: { image: ['874', 0], alpha: ['1056', 0] } },
  '1056': {
    class_type: 'MaskFromColor+',
    inputs: { red: 255, green: 255, blue: 255, threshold: 20, image: ['874', 0] },
  },
  '1088': {
    class_type: 'SaveImageKJ',
    inputs: { filename_prefix: 'Synapse/imagegen', output_folder: '', caption_file_extension: '', images: ['1054', 0] },
  },
  '1113': { class_type: 'GGUFLoaderKJ', inputs: { model_name: 't2i\\krea2.gguf' } },
  '1114': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['1137', 1] } },
  '1132': { class_type: 'EmptyLatentImage', inputs: { width: 720, height: 1080, batch_size: 1 } },
  '1137': {
    class_type: 'Power Lora Loader (rgthree)',
    inputs: {
      PowerLoraLoaderHeaderWidget: { type: 'PowerLoraLoaderHeaderWidget' },
      lora_1: { on: false, lora: 'NS\\Krea2\\MysticXXX_KREA2_v2.safetensors', strength: 1 },
      lora_2: { on: false, lora: '', strength: 0.6 },
    },
  },
  '1142': { class_type: 'PreviewImage', inputs: { images: ['1054', 0] } },
  '910:907': {
    class_type: 'VRAM_Debug',
    inputs: { empty_cache: true, gc_collect: true, unload_all_models: true, any_input: ['8', 0] },
  },
  '910:908': { class_type: 'VRAMCleanup', inputs: { offload_model: true, offload_cache: true, anything: ['910:907', 0] } },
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

test('a size is snapped to 16, and kept inside the renderer\'s own range', () => {
  // Krea 2's own range, measured 8 Dec: an edge of 1024 to 2560, and about 1 to 4.2 Mpx
  // in total (1024×1024 to 2048×2048). The old 480–2048 / 1.4 Mpx bounds were a guess.
  assert.deepEqual(fitSize(1024, 1024), { width: 1024, height: 1024 }, 'the floor is allowed');
  assert.deepEqual(fitSize(2048, 2048), { width: 2048, height: 2048 }, 'and the ceiling is exactly the ceiling');
  assert.deepEqual(fitSize(1023, 1023), { width: 1024, height: 1024 }, 'rounded to a multiple of 16');
  assert.equal(fitSize(0, 0), null);
  assert.equal(fitSize(undefined, undefined), null);

  // Below the floor the request comes up *keeping its shape*: a 2:3 portrait is raised to
  // 1024×1536, not squared. A thin request is raised in its short edge.
  assert.deepEqual(fitSize(256, 256), { width: 1024, height: 1024 }, 'raised to the floor');
  const portrait = fitSize(720, 1080);
  assert.ok(portrait.height > portrait.width, 'a tall request stays tall');
  assert.ok(portrait.width >= MIN_SIDE, `${portrait.width} is below the floor`);
  assert.ok(Math.abs(portrait.height / portrait.width - 1.5) < 0.05, 'and keeps its 2:3 shape');
  assert.ok(fitSize(1024, 256).width >= MIN_SIDE && fitSize(1024, 256).height >= MIN_SIDE);

  // The longest edge may reach 2560 while the total stays inside 4.2 Mpx.
  assert.deepEqual(fitSize(2560, 1600), { width: 2560, height: 1600 }, '4.1 Mpx is inside the range');
  assert.deepEqual(fitSize(4000, 4000), { width: 2048, height: 2048 }, 'the area cap wins, shape kept');
  const tall = fitSize(1200, 2400);
  assert.ok(tall.width * tall.height <= MAX_AREA);
  assert.ok(tall.height > tall.width, 'a tall request stays tall');

  // Every result is a multiple of 16, whatever it was asked for.
  for (const [w, h] of [[513, 777], [3000, 100], [640, 480], [1440, 960], [1100, 1900]]) {
    const fit = fitSize(w, h);
    assert.equal(fit.width % 16, 0, `${w}x${h} width ${fit.width}`);
    assert.equal(fit.height % 16, 0, `${w}x${h} height ${fit.height}`);
    assert.ok(fit.width >= MIN_SIDE && fit.height >= MIN_SIDE, `${w}x${h} -> ${fit.width}x${fit.height}`);
    assert.ok(fit.width * fit.height <= MAX_AREA, `${w}x${h} -> ${fit.width}x${fit.height}`);
  }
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
  assert.equal(g['1132'].inputs.width, 1024, 'the template\'s own latent, edited in place');
  assert.equal(g['1132'].inputs.height, 1536);
  assert.deepEqual(g['58'].inputs.latent_image, ['1132', 0], 'no node added');
});

test('a seed is a number, and one always exists', () => {
  const g = buildGraph(template(), { prompt: 'x' });
  assert.equal(typeof g['7'].inputs.seed, 'number');
  assert.ok(Number.isFinite(g['7'].inputs.seed));
});

test('with no size asked for, the template\'s own size is put on the grid too', () => {
  // The export's latent says 720×1080, and 1080 is not a multiple of 16. The operator's
  // default survives, one step onto the grid, rather than rendering at a size this model
  // does not work in.
  const g = buildGraph(liveTemplate(), { prompt: 'x' });
  assert.equal(g['1132'].inputs.width, 1024, 'raised to the floor');
  assert.equal(g['1132'].inputs.height, 1552, 'and kept 2:3, on the grid');
});

test('a template whose latent is a chain gets one node of ours instead', () => {
  const t = template();
  t['5'] = { class_type: 'ComfySwitchNode', inputs: { switch: false } };
  const g = buildGraph(t, { prompt: 'x', width: 1024, height: 1536 });
  const latent = g.synapse_latent;
  assert.ok(latent, 'the injected latent exists');
  assert.equal(latent.class_type, 'EmptyLatentImage');
  assert.deepEqual(latent.inputs, { width: 1024, height: 1536, batch_size: 1 });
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

test('the picture goes through the template\'s own mask and join, not another pair', () => {
  const g = buildGraph(liveTemplate(), { prompt: 'x', transparent: true });
  assert.equal(g.synapse_key, undefined, 'no second mask node is invented');
  assert.deepEqual(g['1056'].inputs.image, ['910:908', 0], 'the mask reads the picture as drawn');
  assert.deepEqual(g['1054'].inputs.image, ['910:908', 0], 'and so does the join');
  assert.deepEqual(g['1054'].inputs.alpha, ['1056', 0]);
  assert.deepEqual(g['1088'].inputs.images, ['1054', 0], 'the save takes the joined one');
  assert.deepEqual(g['1142'].inputs.images, ['1054', 0], 'and so does the preview');
  // The operator's own tolerance stands; only the colour is ours to change.
  assert.equal(g['1056'].inputs.red, 255);
  assert.equal(g['1056'].inputs.threshold, 20);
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

  const g = buildGraph(liveTemplate(), { prompt: 'x', transparent: true, key: 'black', upscale: true });
  assert.deepEqual(g['1056'].inputs, { red: 0, green: 0, blue: 0, threshold: 20, image: ['874', 0] });
  assert.deepEqual(g['1054'].inputs.image, ['874', 0], 'keyed after the upscale, so the edge is clean');
  assert.deepEqual(g['1088'].inputs.images, ['1054', 0]);

  assert.throws(() => buildGraph(liveTemplate(), { prompt: 'x', transparent: true, key: 'chartreuse-ish' }), /not a colour/);
});

test('the upscale flag is off, and the stage waits in the workflow', () => {
  // 8 Dec: with Krea 2's own 1–4.2 Mpx range restored, natural resolution is high enough.
  // The argument is gone from the tool; the node stays in the graph, unreachable.
  const src = fs.readFileSync(new URL('../src/mcp/imagegen-server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /name: 'upscale'|^\s+upscale: \{$/m, 'the tool does not offer the argument');
  assert.match(src, /the x2 flag is off until the operator has tested/);
  // The graph code still knows how — the chain is there for when it comes back.
  const g = buildGraph(liveTemplate(), { prompt: 'x', upscale: true });
  assert.deepEqual(g['1088'].inputs.images, ['874', 0]);
});

test('an upscale is the template\'s chain, used or not, never invented', () => {
  const off = buildGraph(liveTemplate(), { prompt: 'x' });
  assert.deepEqual(off['1088'].inputs.images, ['910:908', 0], 'straight to the drawn picture');
  assert.deepEqual(off['1142'].inputs.images, ['910:908', 0]);
  assert.ok(off['874'], 'the stage is left in the graph — nobody points at it, so it does not run');

  const on = buildGraph(liveTemplate(), { prompt: 'x', upscale: true });
  assert.deepEqual(on['874'].inputs.image, ['910:908', 0]);
  assert.deepEqual(on['1088'].inputs.images, ['874', 0], 'the save takes the doubled one');
  assert.deepEqual(on['1142'].inputs.images, ['874', 0], 'and the preview matches it');

  assert.throws(() => buildGraph(template(), { prompt: 'x', upscale: true }), /no upscaler/);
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
  assert.match(src, /1024×1024 \(about 1 Mpx\)/);
  assert.match(src, /2048×2048 \(about 4\.2 Mpx\)/);
  assert.match(src, /cap is on the picture as/);
  assert.match(src, /bigger request is scaled down to keep its shape/);
});

test('a size that had to move says why, in one line', () => {
  // Silently returning a different size reads as a bug, or as the model's own mistake, and
  // the next call re-asks. The two numbers together are the explanation.
  assert.equal(sizeNote(1024, 1024, fitSize(1024, 1024)), '', 'nothing to say when it fits');
  const capped = sizeNote(4000, 4000, fitSize(4000, 4000));
  assert.match(capped, /4000×4000/, 'what was asked');
  assert.match(capped, /2048×2048/, 'what was rendered');
  assert.match(capped, /4\.2 Mpx/, 'and the ceiling that did it');
  const raised = sizeNote(256, 256, fitSize(256, 256));
  assert.match(raised, /1024×1024/, 'and the floor, when it is the floor that moved it');
  assert.match(raised, /native range starts at/, 'said as the range it is');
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
