// The edit graph: a picture goes in, a changed one comes out.
//
// The shapes here are the operator's export — a multiline prompt node, a switch that picks
// between our size and the reference's, and one reference wired into the text encoder.
// Node ids are kept, because a bug that depends on an id is a bug worth seeing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { buildEditGraph, renderImage, resolveReferences, imageSize, snapToGrid, MAX_IMAGES } from '../src/imagegen.js';

const editTemplate = (extra = {}) => ({
  '470': { class_type: 'LoadImage', inputs: { image: 'baseline.png' } },
  '1123': {
    class_type: 'ImageResizeKJv2',
    inputs: { image: ['470', 0], width: 1200, height: 1200, keep_proportion: 'resize' },
  },
  '1128': {
    class_type: 'SaveImageKJ',
    inputs: { filename_prefix: 'Synapse/imagegen_edit', output_folder: '', images: ['1160:21', 0] },
  },
  '1152': { class_type: 'PrimitiveStringMultiline', inputs: { value: 'an old prompt' } },
  '1161': { class_type: 'Int', inputs: { Number: '1440' } },
  '1162': { class_type: 'Int', inputs: { Number: '2160' } },
  '1163:1159': {
    class_type: 'Basic data handling: IfElse',
    inputs: { condition: ['1163:1154', 0], if_true: ['1161', 0], if_false: ['1162', 0] },
  },
  '1163:1154': { class_type: 'easy compare', inputs: { comparison: 'a < b', a: ['1161', 0], b: ['1162', 0] } },
  '459:474': {
    class_type: 'TextEncodeQwenImage21',
    inputs: {
      prompt: ['1152', 0],
      negative_prompt: 'AI slop artifacts. Excessive detail.',
      resolution: 0,
      clip: ['459:1158', 0],
      'images.image_1': ['1123', 0],
      vae: ['459:454', 0],
    },
  },
  '459:468': {
    class_type: 'ComfySwitchNode',
    inputs: { switch: true, on_true: ['459:456', 0], on_false: ['459:474', 2] },
  },
  '459:456': { class_type: 'EmptyLatentImage', inputs: { width: ['1161', 0], height: ['1162', 0], batch_size: 1 } },
  '459:458': {
    class_type: 'KSampler',
    inputs: {
      seed: 1,
      steps: 25,
      cfg: 1,
      sampler_name: 'euler',
      scheduler: 'simple',
      model: ['459:469', 0],
      positive: ['459:474', 0],
      negative: ['459:474', 1],
      latent_image: ['459:468', 0],
    },
  },
  '459:457': { class_type: 'VAEDecode', inputs: { samples: ['459:458', 0], vae: ['459:454', 0] } },
  '459:1158': { class_type: 'CLIPLoader', inputs: { clip_name: 'clip', type: 'qwen_image', device: 'default' } },
  '459:454': { class_type: 'VAELoader', inputs: { vae_name: 'vae' } },
  '1165:1164': {
    class_type: 'VRAM_Debug',
    inputs: { empty_cache: true, gc_collect: true, unload_all_models: true, any_input: ['459:457', 0] },
  },
  '1165:1148': {
    class_type: 'VRAMCleanup',
    inputs: { offload_model: true, offload_cache: true, anything: ['1165:1164', 0] },
  },
  '1160:21': {
    class_type: 'SeedVR2VideoUpscaler',
    inputs: { seed: 5, resolution: ['1163:1159', 0], max_resolution: 2160, image: ['1165:1148', 0] },
  },
  ...extra,
});

test('the prompt is written on the text node the encoder reads, not over the link', () => {
  const g = buildEditGraph(editTemplate(), { prompt: 'make it widescreen', references: ['a.png'] });
  assert.equal(g['1152'].inputs.value, 'make it widescreen');
  assert.deepEqual(g['459:474'].inputs.prompt, ['1152', 0], 'the encoder still takes its prompt from the node');
});

test('the seed lands on a KSampler field, and no noise_seed is invented', () => {
  const g = buildEditGraph(editTemplate(), { prompt: 'x', seed: 4242, references: ['a.png'] });
  assert.equal(g['459:458'].inputs.seed, 4242);
  assert.equal('noise_seed' in g['459:458'].inputs, false);
});

test('a render leaves the template\'s own sampler settings alone', () => {
  const g = buildEditGraph(editTemplate(), { prompt: 'x', references: ['a.png'], seed: 42, width: 2160, height: 1216 });
  assert.equal(g['459:458'].inputs.steps, 25, 'the full base model needs its full step count');
  assert.equal(g['459:458'].inputs.cfg, 1, 'the official base path keeps CFG at 1');
  assert.equal(g['459:458'].inputs.sampler_name, 'euler');
  assert.equal(g['459:458'].inputs.scheduler, 'simple');
});

test('a template with a decoded-output scale samples natively and scales to the requested size', () => {
  const t = editTemplate();
  t['459:output_scale'] = {
    class_type: 'ImageScale',
    inputs: { image: ['459:457', 0], upscale_method: 'lanczos', width: 1200, height: 672, crop: 'disabled' },
  };
  t['1128'].inputs.images = ['459:output_scale', 0];
  const g = buildEditGraph(t, { prompt: 'x', references: ['a.png'], width: 2160, height: 1216 });
  assert.deepEqual([g['459:output_scale'].inputs.width, g['459:output_scale'].inputs.height], [2160, 1216]);
  assert.equal(g['1128'].inputs.images[0], '459:output_scale', 'the save reads the resized output');
  assert.equal(g['synapse_latent'], undefined, 'the model keeps its own reference-driven latent shape');
  assert.deepEqual(g['459:458'].inputs.latent_image, ['459:468', 0], 'the original latent path is left intact');
});

test('the template negative prompt is the default, and extra negatives append only above CFG 1', () => {
  const base = 'AI slop artifacts. Excessive detail.';
  const alone = buildEditGraph(editTemplate(), { prompt: 'x', references: ['a.png'] });
  assert.equal(alone['459:474'].inputs.negative_prompt, base, 'nothing passed keeps the workflow default');

  const atOne = buildEditGraph(editTemplate(), {
    prompt: 'x', references: ['a.png'], negative: 'blurry text, watermark',
  });
  assert.equal(atOne['459:474'].inputs.negative_prompt, base, 'CFG 1 skips the negative pass, so nothing is appended');

  const higher = editTemplate();
  higher['459:458'].inputs.cfg = 1.5;
  const withExtra = buildEditGraph(higher, {
    prompt: 'x', references: ['a.png'], negative: 'blurry text, watermark',
  });
  assert.equal(withExtra['459:474'].inputs.negative_prompt, `${base}, blurry text, watermark`);
  const emptyExtra = buildEditGraph(higher, {
    prompt: 'x', references: ['a.png'], negative: '   ',
  });
  assert.equal(emptyExtra['459:474'].inputs.negative_prompt, base, 'an empty addition changes no punctuation');
});

test('the size is written on the Int nodes, and the cleanup pass keeps reading them', () => {
  const g = buildEditGraph(editTemplate(), {
    prompt: 'x',
    references: ['a.png'],
    width: 1440,
    height: 1800,
  });
  assert.equal(g['1161'].inputs.Number, '1440');
  assert.equal(g['1162'].inputs.Number, '1800');
  assert.deepEqual(g['459:456'].inputs.width, ['1161', 0], 'the latent keeps its link, not a number');
  assert.deepEqual(g['1163:1159'].inputs.if_true, ['1161', 0], 'the upscaler reads the same Ints');
});

test('a size the model did not ask for keeps the template\'s own, on the grid', () => {
  const g = buildEditGraph(editTemplate(), { prompt: 'x', references: ['a.png'] });
  assert.equal(g['1161'].inputs.Number, '1440');
  assert.equal(g['1162'].inputs.Number, '2160');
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
  assert.equal(g['1128'].inputs.filename_prefix, 'Synapse/test_18-27-41');
});

test('warm never disables the VRAM handover before an active upscaler', () => {
  const cold = buildEditGraph(editTemplate(), { prompt: 'x', references: ['a.png'] });
  assert.equal(cold['1165:1164'].inputs.unload_all_models, true);
  const warm = buildEditGraph(editTemplate(), { prompt: 'x', references: ['a.png'], keepWarm: true });
  assert.equal(warm['1165:1164'].inputs.unload_all_models, true, 'SeedVR2 still needs the Qwen models unloaded first');
  assert.equal(warm['1165:1148'].inputs.offload_model, true);
});

test('a bypassed upscaler makes the edit cleanup final, so warm can keep the model', () => {
  const t = editTemplate();
  // The live edit export points its save at the pictures before the upscaler; its
  // preview follows, and ComfyUI never runs SeedVR2 on that branch.
  t['1128'].inputs.images = ['1165:1148', 0];
  const warm = buildEditGraph(t, { prompt: 'x', references: ['a.png'], keepWarm: true });
  assert.equal(warm['1165:1164'].inputs.unload_all_models, false);
  assert.equal(warm['1165:1148'].inputs.offload_model, false);
  assert.equal(warm['1165:1148'].inputs.offload_cache, false);
});

test('the template itself is never edited', () => {
  const t = editTemplate();
  const before = JSON.stringify(t);
  buildEditGraph(t, { prompt: 'changed', seed: 7, width: 1440, height: 1800, references: ['a.png'] });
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
const fakePng = () => {
  const head = Buffer.alloc(33);
  head.write('\x89PNG\r\n\x1a\n', 0, 'latin1');
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'latin1');
  head.writeUInt32BE(1440, 16);
  head.writeUInt32BE(1800, 20);
  return head;
};

test('an edit uploads its references, copies the picture in, and leaves nothing behind', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-edit-project-'));
  const comfy = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-edit-comfy-'));
  const output = path.join(comfy, 'output');
  const input = path.join(comfy, 'input');
  fs.mkdirSync(path.join(output, 'Synapse'), { recursive: true });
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
        // Write the file the save node would have written: in the folder it was told, under
        // the prefix it was given, with ComfyUI's counter.
        const saver = Object.values(seen.graph).find((n) => /SaveImage/.test(n.class_type));
        const prefix = saver.inputs.filename_prefix;
        const folder = saver.inputs.output_folder || output;
        const file = path.join(folder, `${prefix}_00001_.png`);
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
        negative_prompt: 'blurry text, watermark',
        images: [path.join(project, 'one.png'), path.join(project, 'two.png')],
      },
      { projectDir: project, templateFile },
    );

    assert.equal(out.ok, true, out.why);
    assert.equal(out.size.width, 1440, 'the size came from the file');
    // No size was asked for, so the edit followed the baseline (1440x1800) and floored it to
    // the pipeline's 16-pixel grid -- the trap that made a landscape prompt come back portrait.
    assert.equal(seen.graph['1161'].inputs.Number, '1440');
    assert.equal(seen.graph['1162'].inputs.Number, '1792');
    assert.match(out.note, /follows the baseline/);
    assert.match(out.note, /16-pixel blocks/);
    assert.match(out.note, /additional negative prompt was not applied: this edit workflow runs at CFG 1/);
    assert.equal(seen.uploads.length, 2);
    assert.equal(seen.uploads[0].name, '1-one.png');
    assert.equal(seen.uploads[1].subfolder, seen.uploads[0].subfolder);
    assert.match(seen.uploads[0].subfolder, /^synapse-/, 'a folder this job owns');

    const wired = seen.graph['459:474'].inputs;
    assert.equal(seen.graph['470'].inputs.image, `${seen.uploads[0].subfolder}/1-one.png`);
    assert.ok(Array.isArray(wired['images.image_2']), 'the second reference reached the encoder');
    assert.equal(wired.negative_prompt, 'AI slop artifacts. Excessive detail.', 'CFG 1 left the default negative untouched');

    assert.ok(fs.existsSync(out.file), 'the picture is in the project');
    assert.doesNotMatch(path.basename(out.file), /_00001_/, 'the project copy has the clean name');
    assert.equal(seen.saver.inputs.output_folder, path.join(project, '.project', 'art'), 'the save node was told the project');
    assert.equal(fs.existsSync(seen.saved), false, 'the counter-named file is gone');
    assert.equal(fs.existsSync(path.join(input, seen.uploads[0].subfolder)), false, 'the upload folder is gone');
    const left = path.join(output, 'Synapse');
    assert.equal(fs.existsSync(left) ? fs.readdirSync(left).length : 0, 0, 'nothing of ours stays in the renderer folder');

    const higher = editTemplate();
    higher['459:458'].inputs.cfg = 1.5;
    fs.writeFileSync(templateFile, JSON.stringify(higher));
    const out2 = await renderImage(
      { url: base, output, keepWarm: true },
      {
        mode: 'edit',
        prompt: 'make the room warmer',
        negative_prompt: 'blurry text, watermark',
        images: [path.join(project, 'one.png')],
      },
      { projectDir: project, templateFile },
    );
    assert.equal(out2.ok, true, out2.why);
    assert.doesNotMatch(out2.note, /negative prompt was not applied/);
    assert.equal(
      seen.graph['459:474'].inputs.negative_prompt,
      'AI slop artifacts. Excessive detail., blurry text, watermark',
      'above CFG 1, model-supplied negatives append to the workflow default',
    );
  } finally {
    server.close();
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

test('an edit request is put on the 16-pixel grid the pipeline floors to', () => {
  assert.deepEqual(snapToGrid({ width: 1440, height: 1800 }), { width: 1440, height: 1792 });
  assert.deepEqual(snapToGrid({ width: 1800, height: 1440 }), { width: 1792, height: 1440 });
  const exact = { width: 1440, height: 2160 };
  assert.equal(snapToGrid(exact), exact, 'a size already on the grid is left alone');
});
