// The edit graph: a picture goes in, a changed one comes out.
//
// The shape here is the operator's Qwen Image Edit 2.1 export (21 Dec): a plain
// SaveImage, one reference wired through the resize chain, a four-slot LoRA stack,
// and a switch between the input picture's own latent and a custom output latent.
// Node ids are kept, because a bug that depends on an id is a bug worth seeing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  buildEditGraph,
  renderImage,
  resolveReferences,
  imageSize,
  parseEditResolution,
  fitEditSize,
  editResizeNote,
  EDIT_MAX_SIDE,
  EDIT_MAX_PIXELS,
  MAX_IMAGES,
} from '../src/imagegen.js';

const editTemplate = (extra = {}) => ({
  '470': { class_type: 'LoadImage', inputs: { image: 'qwen_image_edit_00003_.png' } },
  '1123': {
    class_type: 'ImageResizeKJv2',
    inputs: { image: ['470', 0], width: 1200, height: 1200, upscale_method: 'nearest-exact', keep_proportion: 'resize' },
  },
  '1187': { class_type: 'Seed (rgthree)', inputs: { seed: 652170265097008 } },
  '1191': { class_type: 'UNETLoader', inputs: { unet_name: 'i2i\\qwen_image_2.1_int8_convrot.safetensors' } },
  '1192': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3vl_8b_int8_convrot.safetensors', type: 'qwen_image' } },
  '1193': { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_2.1_vae_bf16.safetensors' } },
  '1214': {
    class_type: 'Lora Loader Stack (rgthree)',
    inputs: {
      lora_01: 'saved-in-template.safetensors',
      strength_01: 0.8,
      lora_02: 'None',
      strength_02: 1,
      lora_03: 'None',
      strength_03: 1,
      lora_04: 'None',
      strength_04: 1,
      model: ['1191', 0],
      clip: ['1192', 0],
    },
  },
  '1220': { class_type: 'SaveImage', inputs: { filename_prefix: 'imageedit', images: ['459:457', 0] } },
  '1188:1181': { class_type: 'Int', inputs: { Number: '1440' } },
  '1188:1180': { class_type: 'Int', inputs: { Number: '2160' } },
  '459:457': { class_type: 'VAEDecode', inputs: { samples: ['459:458', 0], vae: ['1193', 0] } },
  '459:458': {
    class_type: 'KSampler',
    inputs: {
      seed: ['1187', 0],
      steps: 25,
      cfg: 1,
      sampler_name: 'euler',
      scheduler: 'simple',
      denoise: 1,
      model: ['1214', 0],
      positive: ['459:474', 0],
      negative: ['459:474', 1],
      latent_image: ['459:1197', 0],
    },
  },
  '459:474': {
    class_type: 'TextEncodeQwenImage21',
    inputs: {
      prompt: '',
      negative_prompt: ['459:1199', 0],
      resolution: ['459:1190', 1],
      clip: ['1214', 1],
      'images.image_1': ['1123', 0],
      vae: ['1193', 0],
    },
  },
  '459:1190': { class_type: 'Get resolution [Crystools]', inputs: { image: ['1123', 0] } },
  '459:1197': {
    class_type: 'ComfySwitchNode',
    inputs: { switch: false, on_false: ['459:474', 2], on_true: ['459:1198', 0] },
  },
  '459:1198': {
    class_type: 'EmptyLatentImage',
    inputs: { width: ['1188:1181', 0], height: ['1188:1180', 0], batch_size: 1 },
  },
  '459:1199': { class_type: 'String', inputs: { String: '' } },
  '1223:1164': {
    class_type: 'VRAM_Debug',
    inputs: { empty_cache: true, gc_collect: true, unload_all_models: true, any_input: ['459:457', 0] },
  },
  '1223:1148': {
    class_type: 'VRAMCleanup',
    inputs: { offload_model: true, offload_cache: true, anything: ['1223:1164', 0] },
  },
  ...extra,
});

test('the prompt is written on the encoder', () => {
  const g = buildEditGraph(editTemplate(), { prompt: 'make it widescreen', references: ['a.png'] });
  assert.equal(g['459:474'].inputs.prompt, 'make it widescreen');
});

test('the seed lands on the linked Seed node, and no noise_seed is invented', () => {
  const g = buildEditGraph(editTemplate(), { prompt: 'x', seed: 4242, references: ['a.png'] });
  assert.equal(g['1187'].inputs.seed, 4242);
  assert.deepEqual(g['459:458'].inputs.seed, ['1187', 0], 'the sampler keeps its wire to the Seed node');
  assert.equal('noise_seed' in g['459:458'].inputs, false);
});

test('an edit leaves the template\'s own sampler settings alone', () => {
  const g = buildEditGraph(editTemplate(), { prompt: 'x', references: ['a.png'], seed: 42 });
  assert.equal(g['459:458'].inputs.steps, 25, 'the full base model needs its full step count');
  assert.equal(g['459:458'].inputs.cfg, 1, 'the official base path keeps CFG at 1');
  assert.equal(g['459:458'].inputs.sampler_name, 'euler');
  assert.equal(g['459:458'].inputs.scheduler, 'simple');
});

test('without a custom resolution or a known baseline the template size is left alone', () => {
  const g = buildEditGraph(editTemplate(), { prompt: 'x', references: ['a.png'] });
  assert.equal(g['459:1197'].inputs.switch, false, 'input image resolution remains selected');
  assert.deepEqual(g['459:1197'].inputs.on_false, ['459:474', 2]);
  assert.equal(g['1188:1181'].inputs.Number, '1440', 'Output Width was not overwritten');
  assert.equal(g['1188:1180'].inputs.Number, '2160', 'Output Height was not overwritten');
  assert.deepEqual(g['459:458'].inputs.latent_image, ['459:1197', 0], 'the original switch still feeds the sampler');
  assert.equal(g.synapse_latent, undefined, 'no latent was injected');
});

test('with no custom size a known baseline keeps its exact pixels instead of shrinking', () => {
  const t = editTemplate();
  const before = JSON.stringify(t);
  const g = buildEditGraph(t, {
    prompt: 'x',
    references: ['a.png'],
    baselineSize: { width: 2160, height: 1216 },
  });
  assert.equal(g['459:1197'].inputs.switch, true, 'the exact-size latent branch is selected');
  assert.equal(g['1188:1181'].inputs.Number, '2160');
  assert.equal(g['1188:1180'].inputs.Number, '1216');
  assert.equal(g['1123'].inputs.width, 0, 'the reference resize keeps its own width');
  assert.equal(g['1123'].inputs.height, 0, 'the reference resize keeps its own height');
  assert.equal(g['459:474'].inputs.resolution, 0, 'the encoder keeps references at their own size');
  assert.equal(JSON.stringify(t), before, 'the template itself is untouched');
});

test('an oversized input is scaled into the edit envelope, keeping its shape and whole pixels', () => {
  assert.deepEqual(fitEditSize(2160, 1216), { width: 2160, height: 1216 }, 'an allowed picture keeps exact pixels');
  assert.deepEqual(fitEditSize(5760, 5824), { width: 2032, height: 2056 }, 'the 33.5 MP incident input');
  for (const [w, h] of [[5760, 5824], [6000, 4000], [4000, 4000], [3000, 1000], [1000, 3000]]) {
    const fit = fitEditSize(w, h);
    assert.ok(fit.width <= EDIT_MAX_SIDE && fit.height <= EDIT_MAX_SIDE, `${w}×${h} exceeds a side cap`);
    assert.ok(fit.width * fit.height <= EDIT_MAX_PIXELS, `${w}×${h} exceeds the pixel cap`);
    assert.equal(fit.width % 8, 0, `${w}×${h} width is not a whole latent block`);
    assert.equal(fit.height % 8, 0, `${w}×${h} height is not a whole latent block`);
    assert.ok(Math.abs(fit.width / fit.height - w / h) < 0.02, `${w}×${h} changed shape`);
  }
  assert.match(editResizeNote({ width: 5760, height: 5824 }, fitEditSize(5760, 5824)), /5760×5824.*resized to 2032×2056/);
});

test('an oversized baseline is actually resized by the workflow for both pixels and latent', () => {
  const t = editTemplate();
  const before = JSON.stringify(t);
  const g = buildEditGraph(t, {
    prompt: 'make the seam vanish',
    references: ['huge.png'],
    baselineSize: { width: 5760, height: 5824 },
  });
  assert.equal(g['459:1197'].inputs.switch, true);
  assert.equal(g['1188:1181'].inputs.Number, '2032');
  assert.equal(g['1188:1180'].inputs.Number, '2056');
  assert.equal(g['1123'].inputs.width, 2032, 'ImageResizeKJv2 was left at 0 and would have kept 5760×5824');
  assert.equal(g['1123'].inputs.height, 2056);
  assert.equal(g['459:474'].inputs.resolution, 0, 'the encoder reads the resized reference at its own size');
  assert.equal(JSON.stringify(t), before, 'the template itself is untouched');
});

test('an oversized extra reference is capped on its own chain, not passed at original size', () => {
  const g = buildEditGraph(editTemplate(), {
    prompt: 'use the second picture',
    references: ['baseline.png', 'huge-ref.png'],
    baselineSize: { width: 2160, height: 1216 },
    referenceSizes: [{ width: 2160, height: 1216 }, { width: 5760, height: 5824 }],
  });
  assert.equal(g['1123'].inputs.width, 0);
  assert.equal(g['1123'].inputs.height, 0);
  const feed = g['459:474'].inputs['images.image_2'];
  const resize = g[feed[0]];
  assert.equal(resize.class_type, 'ImageResizeKJv2');
  assert.equal(resize.inputs.width, 2032);
  assert.equal(resize.inputs.height, 2056);
  assert.equal(g['1188:1181'].inputs.Number, '2160', 'the output still follows the baseline size');
  assert.equal(g['1188:1180'].inputs.Number, '1216');
});

test('an oversized input in a workflow with no resize node is refused rather than sent to the GPU', () => {
  const t = editTemplate();
  delete t['1123'];
  t['470'].inputs = { image: 'x' };
  t['459:474'].inputs['images.image_1'] = ['470', 0];
  assert.throws(
    () => buildEditGraph(t, { prompt: 'x', references: ['huge.png'], baselineSize: { width: 5760, height: 5824 } }),
    /no ImageResizeKJv2 node/,
  );
});

test('native edit sizing is copied onto every extra reference as well', () => {
  const g = buildEditGraph(editTemplate(), {
    prompt: 'x',
    references: ['one.png', 'two.png'],
    baselineSize: { width: 2160, height: 1216 },
  });
  assert.equal(g['1123'].inputs.width, 0);
  assert.equal(g['1123'].inputs.height, 0);
  const feed = g['459:474'].inputs['images.image_2'];
  assert.ok(Array.isArray(feed), 'second reference is wired');
  assert.equal(g[feed[0]].class_type, 'ImageResizeKJv2');
  assert.equal(g[feed[0]].inputs.width, 0);
  assert.equal(g[feed[0]].inputs.height, 0);
  assert.notEqual(feed[0], '1123');
});

test('without a custom resolution the switch flag is not written at all', () => {
  const t = editTemplate();
  t['459:1197'].inputs.switch = true;
  const g = buildEditGraph(t, { prompt: 'x', references: ['a.png'] });
  assert.equal(g['459:1197'].inputs.switch, true, 'unchanged from the template when no custom size was requested');
});

test('a reasonable custom resolution is written as given and flips only the size switch', () => {
  const g = buildEditGraph(editTemplate(), {
    prompt: 'x',
    references: ['a.png'],
    baselineSize: { width: 2160, height: 1216 },
    width: 1600,
    height: 900,
  });
  assert.equal(g['459:1197'].inputs.switch, true, 'custom output resolution is selected');
  assert.equal(g['1188:1181'].inputs.Number, '1600', 'a non-preset width is used as given');
  assert.equal(g['1188:1180'].inputs.Number, '900', 'a non-preset height is used as given');
  assert.deepEqual(g['459:1198'].inputs.width, ['1188:1181', 0], 'the custom latent keeps its links');
  assert.deepEqual(g['459:1198'].inputs.height, ['1188:1180', 0]);
  assert.deepEqual(g['459:458'].inputs.latent_image, ['459:1197', 0]);
  assert.equal(g.synapse_latent, undefined, 'no second latent was added');
  assert.equal(g['1123'].inputs.width, 1200, 'a custom size keeps the template reference cap');
  assert.equal(g['1123'].inputs.height, 1200);
  assert.deepEqual(g['459:474'].inputs.resolution, ['459:1190', 1], 'custom sizes keep the template budget');
});

test('custom edit resolution accepts only bounded positive whole width and height together', () => {
  assert.equal(parseEditResolution(undefined, undefined), null);
  assert.equal(parseEditResolution('', null), null);
  assert.deepEqual(parseEditResolution(1600, 900), { width: 1600, height: 900 });
  const tallest = Math.floor(EDIT_MAX_PIXELS / EDIT_MAX_SIDE);
  assert.deepEqual(parseEditResolution(EDIT_MAX_SIDE, tallest), { width: EDIT_MAX_SIDE, height: tallest });
  assert.throws(() => parseEditResolution(1600, undefined), /needs both width and height/);
  assert.throws(() => parseEditResolution(undefined, 1600), /needs both width and height/);
  assert.throws(() => parseEditResolution(0, 100), /positive whole pixels/);
  assert.throws(() => parseEditResolution(800.5, 600), /positive whole pixels/);
  assert.throws(() => parseEditResolution(EDIT_MAX_SIDE + 1, 100), /too large/);
  assert.throws(() => parseEditResolution(EDIT_MAX_SIDE, Math.ceil((EDIT_MAX_PIXELS + 1) / EDIT_MAX_SIDE)), /too large/);
  const error = (() => {
    try { parseEditResolution(6000, 4000); return ''; } catch (err) { return err.message; }
  })();
  assert.match(error, /6000×4000 is too large/);
  assert.match(error, /smaller width and height/);
  assert.match(error, /input image's own resolution/);
  assert.throws(
    () => buildEditGraph(editTemplate(), { prompt: 'x', references: ['a.png'], width: 6000, height: 4000 }),
    /too large/,
    'the graph builder refuses an oversized custom edit as well',
  );
});

test('a custom resolution without the template switch is refused by what is missing', () => {
  const t = editTemplate();
  delete t['459:1197'];
  assert.throws(
    () => buildEditGraph(t, { prompt: 'x', references: ['a.png'], width: 1600, height: 900 }),
    /no custom output-resolution switch/,
  );
});

test('the first reference is the baseline and every other one gets its own copy of the chain', () => {
  const g = buildEditGraph(editTemplate(), { prompt: 'x', references: ['one.png', 'two.png', 'three.png'] });
  assert.equal(g['470'].inputs.image, 'one.png');

  for (const [n, name] of [
    [2, 'two.png'],
    [3, 'three.png'],
  ]) {
    const feed = g['459:474'].inputs[`images.image_${n}`];
    assert.ok(Array.isArray(feed), `image ${n} is wired`);
    assert.notEqual(feed[0], '1123', `image ${n} does not reuse the baseline's resize`);
    const resize = g[feed[0]];
    assert.equal(resize.class_type, 'ImageResizeKJv2');
    assert.equal(resize.inputs.width, 1200, 'the same resize the operator put on the baseline');
    assert.equal(resize.inputs.height, 1200);
    const loader = g[resize.inputs.image[0]];
    assert.equal(loader.class_type, 'LoadImage');
    assert.equal(loader.inputs.image, name);
  }
  assert.notEqual(
    g['459:474'].inputs['images.image_2'][0],
    g['459:474'].inputs['images.image_3'][0],
    'each reference has its own nodes',
  );
});

test('a reference input nobody gave is removed, not left pointing at a stale picture', () => {
  const t = editTemplate({
    '1124': { class_type: 'LoadImage', inputs: { image: 'leftover.png' } },
  });
  t['459:474'].inputs['images.image_2'] = ['1124', 0];
  const g = buildEditGraph(t, { prompt: 'x', references: ['one.png'] });
  assert.equal('images.image_2' in g['459:474'].inputs, false);
});

test('a workflow with no reference wired is refused by what is missing', () => {
  const bare = editTemplate();
  delete bare['459:474'].inputs['images.image_1'];
  assert.throws(() => buildEditGraph(bare, { prompt: 'x', references: ['a.png'] }), /no reference image wired/i);
});

test('two samplers are refused rather than guessed between', () => {
  const t = editTemplate({ '9': { class_type: 'KSampler', inputs: { seed: 1 } } });
  assert.throws(() => buildEditGraph(t, { prompt: 'x', references: ['a.png'] }), /exactly one sampler/);
});

test('an edit with no image is refused before a graph is built', () => {
  assert.throws(() => buildEditGraph(editTemplate(), { prompt: 'x', references: [] }), /at least one image/);
});

test('the save prefix belongs to the attempt, not to the template', () => {
  const g = buildEditGraph(editTemplate(), { prompt: 'x', references: ['a.png'], prefix: 'Synapse/test_18-27-41' });
  assert.equal(g['1220'].inputs.filename_prefix, 'Synapse/test_18-27-41');
});

test('every edit clears saved LoRAs and applies only the explicit list', () => {
  const saved = editTemplate();
  const cleared = buildEditGraph(saved, { prompt: 'x', references: ['a.png'] });
  for (const slot of ['01', '02', '03', '04']) {
    assert.equal(cleared['1214'].inputs[`lora_${slot}`], 'None', `slot ${slot} is empty`);
    assert.equal(cleared['1214'].inputs[`strength_${slot}`], 1, `slot ${slot} strength is 1`);
  }
  assert.equal(saved['1214'].inputs.lora_01, 'saved-in-template.safetensors', 'the template itself is untouched');
  assert.equal(saved['1214'].inputs.strength_01, 0.8);

  const g = buildEditGraph(saved, {
    prompt: 'x',
    references: ['a.png'],
    loras: [
      'NS\\Qwen\\a.safetensors:0.8',
      'b.safetensors',
      'c.safetensors:0.5',
      'd.safetensors:1.2',
      'e.safetensors:0.2',
    ],
  });
  const input = g['1214'].inputs;
  assert.equal(input.lora_01, 'NS\\Qwen\\a.safetensors');
  assert.equal(input.strength_01, 0.8);
  assert.equal(input.lora_02, 'b.safetensors');
  assert.equal(input.strength_02, 1, 'a missing strength is 1');
  assert.equal(input.lora_03, 'c.safetensors');
  assert.equal(input.strength_03, 0.5);
  assert.equal(input.lora_04, 'd.safetensors');
  assert.equal(input.strength_04, 1.2);
  assert.equal(Object.keys(input).filter((key) => /^lora_0\d$/.test(key)).length, 4, 'more than four slots were written');
  assert.deepEqual(input.model, ['1191', 0], 'the model wire stays');
  assert.deepEqual(input.clip, ['1192', 0], 'the clip wire stays');

  assert.throws(() => buildEditGraph(saved, { prompt: 'x', references: ['a.png'], loras: ['bad:abc'] }), /numeric strength/);
  assert.throws(() => buildEditGraph(saved, { prompt: 'x', references: ['a.png'], loras: true }), /list of/);
  const noStack = editTemplate();
  delete noStack['1214'];
  assert.throws(
    () => buildEditGraph(noStack, { prompt: 'x', references: ['a.png'], loras: ['a.safetensors:1'] }),
    /no Lora Loader Stack/,
  );
  assert.ok(buildEditGraph(noStack, { prompt: 'x', references: ['a.png'] }), 'no LoRAs and no stack is fine');
});

test('the template itself is never edited', () => {
  const t = editTemplate();
  const before = JSON.stringify(t);
  buildEditGraph(t, {
    prompt: 'changed',
    seed: 7,
    width: 1600,
    height: 900,
    references: ['a.png'],
    loras: ['a.safetensors:0.5'],
  });
  assert.equal(JSON.stringify(t), before);
});

test('a reference resolves inside the project, and nothing outside it does', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-refs-'));
  try {
    fs.writeFileSync(path.join(root, 'baseline.png'), 'not really a png');
    fs.writeFileSync(path.join(root, 'notes.txt'), 'words');
    const ok = resolveReferences(root, ['baseline.png']);
    assert.deepEqual(ok.files, [path.join(root, 'baseline.png')]);

    assert.match(resolveReferences(root, ['../outside.png']).error, /outside this project/);
    assert.match(resolveReferences(root, ['missing.png']).error, /no file at/i);
    assert.match(resolveReferences(root, ['notes.txt']).error, /not an image/);
    assert.match(resolveReferences(root, []).error, /at least one image/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a single path counts as one image, and more than the cap is refused', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-refs-'));
  try {
    fs.writeFileSync(path.join(root, 'one.png'), 'x');
    assert.equal(resolveReferences(root, 'one.png').files.length, 1);
    const many = Array.from({ length: MAX_IMAGES + 1 }, () => 'one.png');
    assert.match(resolveReferences(root, many).error, new RegExp(`up to ${MAX_IMAGES} pictures`));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** A 1440×1800 PNG header: the size comes from the file, so the file has to say one. */
const fakePng = (width = 1440, height = 1800) => {
  const head = Buffer.alloc(33);
  head.write('\x89PNG\r\n\x1a\n', 0, 'latin1');
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'latin1');
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return head;
};

test('an edit uploads its references, applies its size, and moves the picture into the project', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-edit-project-'));
  const comfy = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-edit-comfy-'));
  const output = path.join(comfy, 'output');
  const input = path.join(comfy, 'input');
  fs.mkdirSync(output, { recursive: true });
  fs.mkdirSync(input, { recursive: true });
  fs.writeFileSync(path.join(project, 'one.png'), fakePng());
  fs.writeFileSync(path.join(project, 'two.png'), fakePng());
  const templateFile = path.join(comfy, 'edit.json');
  fs.writeFileSync(templateFile, JSON.stringify(editTemplate()));

  const seen = { uploads: [], graph: null, saved: null };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://comfy');
    if (url.pathname === '/upload/image') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('latin1');
        const file = /filename="([^"]+)"/.exec(text);
        const folder = /name="subfolder"\r\n\r\n([^\r]*)/.exec(text);
        const entry = { name: file ? file[1] : '', subfolder: folder ? folder[1] : '' };
        seen.uploads.push(entry);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ...entry, type: 'input' }));
      });
      return;
    }
    if (url.pathname === '/prompt') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.graph = JSON.parse(body).prompt;
        // Write the file the plain SaveImage node would have written under output.
        const saver = Object.values(seen.graph).find((n) => /SaveImage/.test(n.class_type));
        const prefix = saver.inputs.filename_prefix;
        const file = path.join(output, `${prefix}_00001_.png`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, fakePng());
        seen.saver = saver;
        seen.saved = file;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ prompt_id: 'p1' }));
      });
      return;
    }
    if (url.pathname === '/history/p1') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ p1: { status: { status_str: 'success', messages: [] } } }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const out = await renderImage(
      { url: base, output, keepWarm: true },
      {
        mode: 'edit',
        prompt: 'image 1 in widescreen, add the snail from image 2',
        images: [path.join(project, 'one.png'), path.join(project, 'two.png')],
        width: 1600,
        height: 900,
      },
      { projectDir: project, templateFile },
    );

    assert.equal(out.ok, true, out.why);
    assert.equal(out.size.width, 1440, 'the reply reads the file that actually came out');
    assert.equal(out.size.height, 1800);
    assert.doesNotMatch(out.note, /follows the baseline|16-pixel blocks/);
    assert.equal(seen.graph['459:1197'].inputs.switch, true, 'the custom size switch was turned on');
    assert.equal(seen.graph['1188:1181'].inputs.Number, '1600');
    assert.equal(seen.graph['1188:1180'].inputs.Number, '900');
    assert.equal(seen.uploads.length, 2);
    assert.equal(seen.uploads[0].name, '1-one.png');
    assert.equal(seen.uploads[1].subfolder, seen.uploads[0].subfolder);
    assert.match(seen.uploads[0].subfolder, /^synapse-/, 'a folder this job owns');

    const wired = seen.graph['459:474'].inputs;
    assert.equal(seen.graph['470'].inputs.image, `${seen.uploads[0].subfolder}/1-one.png`);
    assert.ok(Array.isArray(wired['images.image_2']), 'the second reference reached the encoder');

    assert.ok(fs.existsSync(out.file), 'the picture is in the project');
    assert.doesNotMatch(path.basename(out.file), /_00001_/, 'the project copy has the clean name');
    assert.equal(seen.saver.class_type, 'SaveImage');
    assert.equal('output_folder' in seen.saver.inputs, false, 'the plain SaveImage had no folder input');
    assert.equal(fs.existsSync(seen.saved), false, 'the counter-named file was moved out of output');
    assert.equal(fs.existsSync(path.join(input, seen.uploads[0].subfolder)), false, 'the upload folder is gone');
    const left = path.join(output, 'Synapse');
    assert.equal(fs.existsSync(left) ? fs.readdirSync(left).length : 0, 0, 'nothing of ours stays in the renderer folder');

    seen.graph = null;
    seen.saver = null;
    seen.saved = null;
    seen.uploads.length = 0;
    const native = await renderImage(
      { url: base, output, keepWarm: true },
      {
        mode: 'edit',
        prompt: 'keep the baseline size',
        images: [path.join(project, 'one.png')],
      },
      { projectDir: project, templateFile },
    );

    assert.equal(native.ok, true, native.why);
    assert.deepEqual(native.size, { width: 1440, height: 1800 }, 'the reply follows the baseline file');
    assert.equal(seen.graph['459:1197'].inputs.switch, true, 'no custom size still selects the exact latent');
    assert.equal(seen.graph['1188:1181'].inputs.Number, '1440');
    assert.equal(seen.graph['1188:1180'].inputs.Number, '1800');
    assert.equal(seen.graph['1123'].inputs.width, 0, 'the baseline is not capped at 1200');
    assert.equal(seen.graph['1123'].inputs.height, 0);
    assert.equal(seen.graph['459:474'].inputs.resolution, 0, 'the encoder keeps the baseline resolution');

    // The incident input (a 5760×5824 card tile) previously came through this
    // path as an unchanged 33.5 MP latent and wedged the 16 GB card.
    fs.writeFileSync(path.join(project, 'big.png'), fakePng(5760, 5824));
    seen.graph = null;
    seen.saver = null;
    seen.saved = null;
    seen.uploads.length = 0;
    const capped = await renderImage(
      { url: base, output, keepWarm: true },
      { mode: 'edit', prompt: 'keep the baseline size', images: [path.join(project, 'big.png')] },
      { projectDir: project, templateFile },
    );
    assert.equal(capped.ok, true, capped.why);
    assert.equal(seen.graph['1123'].inputs.width, 2032, 'the huge input reached LoadImage at native size');
    assert.equal(seen.graph['1123'].inputs.height, 2056);
    assert.equal(seen.graph['1188:1181'].inputs.Number, '2032');
    assert.equal(seen.graph['1188:1180'].inputs.Number, '2056');
    assert.match(capped.note, /5760×5824.*resized to 2032×2056/, 'the model was not told its picture was reduced');
  } finally {
    server.close();
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(comfy, { recursive: true, force: true });
  }
});

test('an oversized edit fails before uploading or contacting a renderer', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-edit-big-'));
  const comfy = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-edit-big-template-'));
  try {
    const image = path.join(project, 'one.png');
    fs.writeFileSync(image, fakePng());
    const templateFile = path.join(comfy, 'edit.json');
    fs.writeFileSync(templateFile, JSON.stringify(editTemplate()));
    const out = await renderImage(
      { url: 'http://127.0.0.1:1', output: path.join(comfy, 'output') },
      { mode: 'edit', prompt: 'x', images: [image], width: 6000, height: 4000 },
      { projectDir: project, templateFile },
    );
    assert.equal(out.ok, false);
    assert.match(out.why, /6000×4000 is too large/);
    assert.match(out.why, /Pass a smaller width and height/);
    const partial = await renderImage(
      { url: 'http://127.0.0.1:1', output: path.join(comfy, 'output') },
      { mode: 'edit', prompt: 'x', images: [image], width: 1600 },
      { projectDir: project, templateFile },
    );
    assert.equal(partial.ok, false);
    assert.match(partial.why, /needs both width and height/);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(comfy, { recursive: true, force: true });
  }
});

test('a picture size is read from the PNG, JPEG or WebP header', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-sizes-'));
  try {
    const png = path.join(dir, 'a.png');
    fs.writeFileSync(png, fakePng());
    assert.deepEqual(imageSize(png), { width: 1440, height: 1800 });

    // JPEG: SOI, an APP0 segment, then SOF0 with the frame's height and width.
    const jpeg = Buffer.alloc(2 + 18 + 19);
    jpeg.writeUInt16BE(0xffd8, 0);
    jpeg.writeUInt16BE(0xffe0, 2);
    jpeg.writeUInt16BE(16, 4);
    jpeg.write('JFIF\0', 6, 'latin1');
    let at = 2 + 18;
    jpeg.writeUInt16BE(0xffc0, at);
    jpeg.writeUInt16BE(11, at + 2);
    jpeg[at + 4] = 8; // precision
    jpeg.writeUInt16BE(900, at + 5); // height
    jpeg.writeUInt16BE(1600, at + 7); // width
    const jpg = path.join(dir, 'b.jpg');
    fs.writeFileSync(jpg, jpeg);
    assert.deepEqual(imageSize(jpg), { width: 1600, height: 900 });

    // WebP extended: the size is 24-bit little-endian, minus one.
    const webp = Buffer.alloc(30);
    webp.write('RIFF', 0, 'latin1');
    webp.write('WEBP', 8, 'latin1');
    webp.write('VP8X', 12, 'latin1');
    webp.writeUIntLE(1439, 24, 3);
    webp.writeUIntLE(899, 27, 3);
    const webpf = path.join(dir, 'c.webp');
    fs.writeFileSync(webpf, webp);
    assert.deepEqual(imageSize(webpf), { width: 1440, height: 900 });

    assert.equal(imageSize(path.join(dir, 'missing.png')), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
