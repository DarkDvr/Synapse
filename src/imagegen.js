// The image tool's brain: turn a prompt into a ComfyUI graph, run it, and bring the
// picture into the project. The MCP shell beside it (src/mcp/imagegen-server.js)
// only speaks JSON-RPC; everything that can be reasoned about lives here.
//
// Three rules shape this file:
//
//  * The graph is the operator's, not Synapse's. It is an API-format export kept in
//    data\comfy, and every run works on a copy — a template is never edited in place.
//    The prompt, seed and size are written where the sampler reads them, by following the
//    wires rather than by looking for placeholder text, so the export needs none. Synapse
//    ships the machinery and names no model of its own (AGENTS.md, rule 2).
//  * The model host is the authority on what is on the card. Before a render the tool
//    asks the host to release its current model, and loads the same model back after the
//    render (src/imagegen/engine-release.js). No model marker is involved: any model in
//    the Architect and Designer roles can ask for a picture.
//  * One job, one prefix. ComfyUI's save counters are shared across runs, and some
//    save nodes report nothing back, so the file is found by the name we gave it.
import fs from 'node:fs';
import path from 'node:path';
import { cancelComfyJob } from './imagegen/launch.js';

/** EmptyLatentImage we inject when the template's own latent is not a plain size node. */
const LATENT_ID = 'synapse_latent';

const SAMPLERS = ['KSamplerAdvanced', 'KSampler'];
const SAVERS = ['SaveImage', 'SaveImageKJ'];
const PREVIEWS = ['PreviewImage'];
const JOINERS = ['JoinImageWithAlpha'];
const MASKS = ['MaskFromColor+', 'MaskFromColor'];
const UNLOAD_SWITCHES = ['unload_all_models', 'offload_model', 'offload_cache'];

/**
 * The colour a transparent render keys out when the template does not carry its own
 * mask node: white, with a little tolerance, because a picture's "white" is never quite
 * 255 — and a subject with white highlights loses them anyway. `MaskFromColor+` marks
 * the matched pixels, and `JoinImageWithAlpha` inverts what it is given, so the two meet
 * with no node between them (measured against comfyui_essentials/mask.py and
 * comfy_extras/nodes_compositing.py).
 */
const KEY_COLOUR = { red: 255, green: 255, blue: 255 };
const KEY_THRESHOLD = 16;

/**
 * The colours a model may name for a cut-out. A name is a word a prompt already uses;
 * three integers are a shape a model gets wrong, so the tool takes the word and the node
 * gets the numbers.
 */
const KEY_COLOURS = { white: [255, 255, 255], black: [0, 0, 0], grey: [128, 128, 128], gray: [128, 128, 128] };

/**
 * Read a colour the model asked to key out: a plain name, or `#rrggbb`.
 *
 * Returns null when nothing was asked for (the template's own colour stands), the three
 * channels when something valid was, and `{ error }` — a sentence, not an exception —
 * when it was not a colour.
 */
export function parseKeyColour(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return null;
  if (KEY_COLOURS[text]) {
    const [red, green, blue] = KEY_COLOURS[text];
    return { red, green, blue };
  }
  const hex = text.startsWith('#') ? text.slice(1) : text;
  if (/^[0-9a-f]{6}$/.test(hex)) {
    return { red: parseInt(hex.slice(0, 2), 16), green: parseInt(hex.slice(2, 4), 16), blue: parseInt(hex.slice(4, 6), 16) };
  }
  return {
    error:
      `"${value}" is not a colour this tool can key. Use a plain name (white, black, grey) or six ` +
      'hex digits like #101010.',
  };
}

/**
 * May a session be told about the image tool?
 *
 * Only whether the tool is switched on decides. The host unloads whatever model is
 * loaded before a render and restores it afterwards, so no model name matters. The
 * role limit is where the brief is written: only the Architect and the Designer are
 * given the paragraph that says the tool exists (src/plans.js).
 */
export function mayRender({ config } = {}) {
  return (config?.imagegen || {}).enabled === true;
}

/**
 * Did the prompt ask for a cut-out in words while the flag stayed off?
 *
 * Measured on a real run: the operator asked for border art with a transparent background,
 * the model wrote "transparent background" into the prompt and never passed the flag, so it
 * rendered another picture with a background. The word is in the prose either way, which makes
 * this the cheapest place to notice it.
 */
export function askedForTransparency(text) {
  return /\b(transparent|cut[\s-]?out|alpha|no background|without (a )?background)\b/i.test(String(text || ''));
}

/**
 * Did the prompt actually name the background colour the key is told to remove?
 *
 * A colour key removes pixels, not intentions: ask it for black on a picture whose
 * background is white and it takes nothing, leaving an ordinary render with a transparent
 * request on it. The colour is in the prose or it is not there — the cheapest place to
 * notice, same as the flag itself.
 */
export function askedForKey(text, key) {
  const word = String(key ?? '').trim().toLowerCase();
  if (!word) return true;
  const named = { white: /white/i, black: /black/i, grey: /gr[ae]y/i, gray: /gr[ae]y/i };
  if (!named[word]) return true;
  return named[word].test(String(text || ''));
}

export const KEY_COLOUR_NOTE =
  'That prompt never says the background is the colour being keyed out, and a colour key removes ' +
  'only pixels that colour. Put the background in the prompt too — "on a solid black background" — ' +
  'or the cut takes nothing.';

export const TRANSPARENCY_NOTE =
  'That prompt asked for a background that is not there, but the render ran with `transparent` off, ' +
  'so the picture has one. Call again with `transparent: true` — keeping the plain light background ' +
  'in the prompt, because that is the colour it cuts — if the picture is meant to sit over other ' +
  'material.';

/**
 * A prompt thinner than this renderer likes. Krea 2 treats a vague prompt as an
 * invitation to explore — its own guide says so — and the web app's Creativity slider
 * is the dial; ComfyUI has no slider, so the count of words is the dial. Thirty is
 * where a prompt stops being a subject and starts being a look.
 */
export const COACH_WORDS = 30;

export function promptNeedsCoach(text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean).length;
  return words > 0 && words < COACH_WORDS;
}

/**
 * The craft, short enough to ride in a tool result.
 *
 * It is here rather than only in the `image-prompting` skill because a skill has to be
 * asked for, and the model that is about to spend thirty seconds rendering has already
 * decided what it wants to say. This arrives after the first picture, which is exactly
 * when a model will believe it. Only callers see it — a session that cannot render
 * never pays for it.
 */
export const PROMPT_COACH =
  'That prompt was shorter than this renderer likes. Krea 2 treats a vague prompt as an ' +
  'invitation to explore — a bare subject can come back as photography, because that is one ' +
  'of the readings it tries. To pin it down, name the medium in the same sentence as the ' +
  'subject, then background, composition, light, and two or three style words: "A dark ' +
  'pencil drawing of a coil of rope on a plain white background, centred, soft flat light, ' +
  'bold and minimal." There is no negative prompt — describe the empty scene instead of what ' +
  'to leave out. Keep one style sentence identical across a set of images. Ask for a plain ' +
  'white background only when you also asked for a subject that is not white, or the ' +
  'transparent cut will eat it.';

const clone = (v) => JSON.parse(JSON.stringify(v));

/**
 * An id for a node we inject, that the template does not already use.
 *
 * Our injected names are ordinary words, and a template is a file a person can edit. Two
 * nodes with one id is a graph that renders something nobody asked for, so a collision is
 * avoided rather than trusted.
 */
const freeId = (graph, wanted) => (graph[wanted] ? `${wanted}_${Math.random().toString(36).slice(2, 7)}` : wanted);

/**
 * The sizes this workflow draws at.
 *
 * Krea 2 draws at the latent size, and the cleanup pass the workflow was built around —
 * SeedVR2, at the same resolution — accepts only a fixed set of shapes. Any other request is
 * snapped to the nearest of them by aspect ratio, so the model always gets the size it
 * expects rather than one it refuses (9 Dec).
 */
export const SIZES = [
  [1440, 1440],
  [1440, 1800],
  [1800, 1440],
  [1216, 2160],
  [2160, 1216],
  [1440, 2160],
  [2160, 1440],
];

/** Moss V3's custom-output ceiling: no side may pass 2024 pixels. */
export const MOSS_MAX_SIDE = 2024;
/** The size Moss draws at when a request names none, with the mirror available on request. */
export const MOSS_DEFAULT_SIZE = { width: 1152, height: 1440 };
export function fitMossSize(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  const side = Math.max(w, h);
  if (side <= MOSS_MAX_SIDE) return { width: Math.max(1, Math.floor(w)), height: Math.max(1, Math.floor(h)) };
  const scale = MOSS_MAX_SIDE / side;
  return {
    width: Math.max(1, Math.floor(w * scale)),
    height: Math.max(1, Math.floor(h * scale)),
  };
}

/** The list, as a sentence, for the tool and the note a model reads. */
export const SIZE_LABEL = '1440×1440, 1440×1800, 1216×2160, 1440×2160 and their mirrors';

/**
 * The size this renderer will accept for a request, or null when there is none to judge.
 *
 * Orientation is kept — a portrait request never comes back landscape — and the shape
 * closest in ratio wins, so 1500×1900 is 1440×1800 and a 4:1 strip is 2160×1216, the widest
 * shape supported. Requests within two percent of square are treated as square, because a
 * 1024×1024 request and a 1020×1026 one are the same intention.
 */
export function fitSize(width, height, model = 'krea2') {
  const asked = Number(width);
  const askedHeight = Number(height);
  if (!Number.isFinite(asked) || !Number.isFinite(askedHeight) || asked <= 0 || askedHeight <= 0) return null;
  if (String(model || '').toLowerCase() === 'moss') return fitMossSize(asked, askedHeight);
  const want = Math.log(asked / askedHeight);
  const square = Math.abs(want) < 0.02;
  let best = null;
  for (const [w, h] of SIZES) {
    if (square !== (w === h)) continue;
    if (!square && (w > h) !== (asked > askedHeight)) continue;
    const score = Math.abs(Math.log(w / h) - want);
    if (!best || score < best.score) best = { width: w, height: h, score };
  }
  if (!best) return null;
  return { width: best.width, height: best.height };
}

/**
 * The sentence a model gets when its size was snapped.
 *
 * A picture at a different size than the one asked for, with no explanation, reads as a bug
 * — or worse, as the model's own mistake — so the note names both numbers and the list.
 */
export function sizeNote(askedWidth, askedHeight, fitted, model = 'krea2') {
  if (!fitted) return '';
  const w = Number(askedWidth);
  const h = Number(askedHeight);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return '';
  if (fitted.width === w && fitted.height === h) return '';
  if (String(model || '').toLowerCase() === 'moss') {
    return (
      `Size ${fitted.width}×${fitted.height}: you asked for ${w}×${h}, and this renderer allows at most ` +
      `${MOSS_MAX_SIDE} pixels on either side. The request was scaled down keeping its shape.`
    );
  }
  return (
    `Size ${fitted.width}×${fitted.height}: you asked for ${w}×${h}, and this renderer draws only ` +
    `${SIZE_LABEL}. The nearest shape was used.`
  );
}

/** Follow a link `[nodeId, outputSlot]` to the node it names, or null when it is a literal. */
const linked = (graph, ref) => (Array.isArray(ref) && typeof ref[0] === 'string' ? graph[ref[0]] ?? null : null);

/** The inputs a node stores prose in, whatever this graph calls them. */
const TEXT_INPUTS = ['text', 'prompt'];

/**
 * Write the prompt where the sampler reads it.
 *
 * The API has no "prompt" field: the prompt is the string inside the conditioning node
 * wired to the sampler's `positive` input. So the wire is the address, and the node's own
 * widget is what gets replaced. A template saved with `__PROMPT__` in it fills the same
 * way — by the time it is here that placeholder is only text.
 *
 * Returns false when the positive input is not a node with a text field, because that is a
 * template Synapse does not understand and guessing would render somebody else's prompt.
 */
function writePrompt(graph, sampler, prompt) {
  const node = linked(graph, sampler.inputs?.positive);
  if (!node) return false;
  const field = TEXT_INPUTS.find((k) => typeof node.inputs?.[k] === 'string');
  if (field) {
    node.inputs[field] = String(prompt);
    return true;
  }
  // The text can also sit behind the encoder's wire: a PrimitiveStringMultiline, as the
  // edit workflow does, or a switch/composition in front of one. Writing the encoder's own
  // prompt input would replace the wire with prose and lock the node out of the editor.
  const holder = textHolder(graph, node.inputs?.prompt) ?? textHolder(graph, node.inputs?.text);
  if (!holder) return false;
  holder.node.inputs[holder.field] = String(prompt);
  return true;
}

const WRITABLE_TEXT = ['value', 'text', 'string', 'prompt'];

/**
 * Follow a text wire to the one plain string node the prompt belongs in.
 *
 * An editor export can put the prompt behind a switch and a concatenation: a style
 * string is prepended, an optional enhancer is skipped, and the node holding the user's
 * words is one PrimitiveStringMultiline further up. Only the branch the switch is set to
 * is searched, and more than one writable text node on that path is refused rather than
 * guessed — writing the style constant would silently replace the prompt.
 */
function textHolder(graph, ref, seen = new Set(), depth = 0) {
  if (!Array.isArray(ref)) return null;
  const node = linked(graph, ref);
  if (!node?.inputs || depth > 12) return null;
  const id = String(ref[0]);
  if (seen.has(id)) return null;
  seen.add(id);
  for (const field of WRITABLE_TEXT) {
    if (typeof node.inputs[field] === 'string') return { node, field };
  }
  if (node.inputs.on_true !== undefined && node.inputs.on_false !== undefined) {
    let choice = node.inputs.boolean;
    if (Array.isArray(choice)) {
      const source = linked(graph, choice);
      choice = source?.inputs?.value ?? source?.inputs?.boolean;
    }
    if (choice !== true && choice !== false) return null;
    return textHolder(graph, choice ? node.inputs.on_true : node.inputs.on_false, seen, depth + 1);
  }
  const found = [];
  for (const [key, input] of Object.entries(node.inputs)) {
    if (!Array.isArray(input) || !/string|text|value|prompt/i.test(key)) continue;
    const hit = textHolder(graph, input, new Set(seen), depth + 1);
    if (hit) found.push(hit);
  }
  const unique = found.filter(
    (item, index) =>
      found.findIndex((other) => other.node === item.node && other.field === item.field) === index,
  );
  return unique.length === 1 ? unique[0] : null;
}

/**
 * The seed, written where the sampler actually reads it.
 *
 * The sampler's own `noise_seed` is overridden by the Seed node linked into it, so writing
 * the sampler's widget would render the template's seed and say a different one in the
 * reply — two answers to one question, and the wrong one wins. Follow the link first, and
 * fall back to the literal only when there is no seed node to write.
 */
function writeSeed(graph, sampler, seed) {
  // KSamplerAdvanced calls it `noise_seed`; KSampler calls it `seed`. One field, two names,
  // and the wrong one is written into a widget nothing reads.
  const inputs = sampler.inputs || {};
  const field = 'noise_seed' in inputs ? 'noise_seed' : 'seed' in inputs ? 'seed' : 'noise_seed';
  const source = linked(graph, inputs[field]);
  if (source?.inputs && typeof source.inputs.seed === 'number') {
    source.inputs.seed = seed;
    return;
  }
  sampler.inputs = inputs;
  inputs[field] = seed;
}

/**
 * The size, written into the template's own latent when it has one, and into a new node
 * when it does not.
 *
 * Editing in place is the newer path: the current workflow has one EmptyLatentImage, so a
 * request is a number change rather than a node added. A template that picks its shape
 * through a chain of switches gets our node instead, and the chain is pruned — nothing is
 * mis-routed, it is simply never executed.
 */
/**
 * One side of the latent, written where the latent reads it.
 *
 * This workflow asks for its size through two Int nodes ("Output Width"/"Output Height"), so
 * the number belongs on those nodes, not on the latent: writing it on the latent would be
 * ignored, because the link wins (9 Dec).
 */
function writeSide(graph, inputs, key, value) {
  const node = linked(graph, inputs?.[key]);
  const holder = node && /int/i.test(String(node.class_type || '')) ? node : null;
  if (holder && holder.inputs && 'Number' in holder.inputs) {
    holder.inputs.Number = String(value);
    return;
  }
  inputs[key] = value;
}

/**
 * Follow a latent back through the switch that chooses it, to the node that holds its size.
 *
 * The edit workflow picks between "the size we were given" and "the reference's own" with a
 * ComfySwitchNode, where `switch: true` means the first branch. Reading the latent through
 * it keeps the size on the same Int nodes the cleanup pass's resolution also reads, so the
 * picture and the upscale cannot disagree about how big the render is.
 */
function latentSource(graph, ref) {
  let node = linked(graph, ref);
  for (let hop = 0; node && hop < 8; hop += 1) {
    if (node.class_type === 'EmptyLatentImage') return node;
    if (node.class_type === 'ComfySwitchNode') {
      node = linked(graph, node.inputs?.[node.inputs?.switch === true ? 'on_true' : 'on_false']);
      continue;
    }
    return null;
  }
  return null;
}

/** One side of a latent as a number: its widget, or the Int node it is linked to. */
function sideValue(graph, inputs, key) {
  const raw = inputs?.[key];
  const holder = linked(graph, raw);
  if (holder && 'Number' in (holder.inputs || {})) return Number(holder.inputs.Number);
  return Number(raw);
}

function writeSize(graph, sampler, size) {
  const source = latentSource(graph, sampler.inputs?.latent_image);
  if (source?.inputs) {
    writeSide(graph, source.inputs, 'width', size.width);
    writeSide(graph, source.inputs, 'height', size.height);
    return;
  }
  const id = freeId(graph, LATENT_ID);
  graph[id] = { class_type: 'EmptyLatentImage', inputs: { width: size.width, height: size.height, batch_size: 1 } };
  sampler.inputs.latent_image = [id, 0];
}

/**
 * Walk a consumer's picture back through the optional stages.
 *
 * The editor's group bypasser has no API form: an export taken while a group is bypassed
 * simply drops those nodes and reconnects the link through them. So a template that carries
 * the stages carries them permanently, and turning one on or off is a matter of what the
 * save node is pointed at. This finds the base (the picture as it leaves the sampler) and
 * remembers which stages were in the way.
 */
function tailOf(graph, consumer) {
  let ref = consumer?.inputs?.images;
  let joinId = null;
  let maskId = null;
  const seen = new Set();
  while (Array.isArray(ref) && typeof ref[0] === 'string' && !seen.has(ref[0])) {
    const id = ref[0];
    seen.add(id);
    const node = graph[id];
    if (!node) break;
    if (JOINERS.includes(node.class_type)) {
      joinId = id;
      const alpha = node.inputs?.alpha;
      const alphaNode = linked(graph, alpha);
      if (alphaNode && MASKS.includes(alphaNode.class_type)) maskId = alpha[0];
      ref = node.inputs?.image;
      continue;
    }
    break;
  }
  return { base: ref, joinId, maskId };
}

/**
 * Read the `loras` argument: a list of "name:strength" entries.
 *
 * Synapse does not check the files — the renderer's own LoRA list is the authority, and
 * ComfyUI rejects an unknown name when the prompt is submitted. What this enforces is the
 * shape: a name, an optional numeric strength (1 when left out), the last colon as the
 * split (Windows paths have none of their own), and the node's four slots. Entries after
 * the fourth are ignored.
 */
export function parseLoras(value) {
  if (value === undefined || value === null || value === '') return [];
  if (!Array.isArray(value)) {
    throw new Error('The `loras` argument must be a list of "name:strength" strings.');
  }
  const rows = [];
  for (const item of value) {
    if (rows.length >= 4) break;
    const text = String(item ?? '').trim();
    if (!text) continue;
    const at = text.lastIndexOf(':');
    const name = (at < 0 ? text : text.slice(0, at)).trim();
    if (!name) {
      throw new Error(`A LoRA entry needs a name before its strength: "${text}".`);
    }
    const raw = at < 0 ? '' : text.slice(at + 1).trim();
    const strength = raw === '' ? 1 : Number(raw);
    if (!Number.isFinite(strength)) {
      throw new Error(
        `The LoRA "${name}" has no numeric strength ("${raw}"). Use "name:strength", ` +
          'for example "my-lora.safetensors:0.8".',
      );
    }
    rows.push({ name, strength });
  }
  return rows;
}

/**
 * Start every Lora Loader Stack empty, then write this render's own list into the
 * first one. A saved row is never a default; no list means no LoRAs.
 */
function applyLoras(graph, loras) {
  const loraRows = parseLoras(loras);
  const stacks = Object.values(graph).filter(
    (node) => node?.class_type === 'Lora Loader Stack (rgthree)' && node.inputs,
  );
  for (const stack of stacks) {
    for (let slot = 1; slot <= 4; slot += 1) {
      const key = String(slot).padStart(2, '0');
      stack.inputs[`lora_${key}`] = 'None';
      stack.inputs[`strength_${key}`] = 1;
    }
  }
  if (stacks.length) {
    loraRows.forEach((row, index) => {
      const key = String(index + 1).padStart(2, '0');
      stacks[0].inputs[`lora_${key}`] = row.name;
      stacks[0].inputs[`strength_${key}`] = row.strength;
    });
  } else if (loraRows.length) {
    throw new Error(
      'This workflow has no Lora Loader Stack (rgthree) node, so the requested loras cannot be ' +
        'applied. Use a workflow whose Lora Loader Stack is wired into the model and clip path.',
    );
  }
}

/**
 * Turn the template into the graph for one attempt.
 *
 * The copy is what Synapse owns; the template is never edited in place. Four things happen
 * here, and each is an edit to the copy rather than a rewrite of the graph:
 *
 *  * the prompt, seed and size are written where the sampler reads them;
 *  * the picture's tail is re-pointed at the stage this render asked for (the colour key)
 *    — nothing else rewires the picture; any cleanup stage the template contains stays as it
 *    was saved;
 *  * the Lora Loader Stack is cleared to no LORAs, then this render's list is written;
 *  * the save node is given a name only this attempt can have.
 */
export function buildGraph(template, opts = {}) {
  const {
    prompt = '',
    negative = '',
    seed,
    width,
    height,
    prefix,
    folder = '',
    keepWarm = false,
    transparent = false,
    loras = [],
    key,
    model = 'krea2',
  } = opts;
  const graph = clone(template);
  const taken = Number.isFinite(seed) ? seed : Math.floor(Math.random() * 2 ** 48);

  const walk = (v) => {
    if (typeof v === 'string') {
      if (v === '__PROMPT__') return String(prompt);
      if (v === '__NEG__') return String(negative);
      if (v === '__SEED__') return taken;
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

  const samplers = Object.entries(patched).filter(([, n]) => SAMPLERS.includes(n?.class_type));
  if (!samplers.length) {
    throw new Error(
      'The workflow has no sampler, so there is nothing to render with. Point the image tool at an ' +
        'API export of a text-to-image workflow.',
    );
  }
  if (samplers.length === 1) {
    const [, sampler] = samplers[0];
    sampler.inputs = sampler.inputs || {};
    if (!writePrompt(patched, sampler, prompt)) {
      throw new Error(
        "The workflow's positive prompt is not a text node Synapse can write. Give the sampler a " +
          'CLIPTextEncode (or any node with a `text` input) as its positive input.',
      );
    }
    writeSeed(patched, sampler, taken);
    // A size from the call wins. With none, the template's own latent is brought onto the
    // same grid, so no render leaves here at a size this model does not work in — the
    // export's 720×1080 is 1080 tall, which is not a multiple of 16.
    const source = latentSource(patched, sampler.inputs?.latent_image);
    const size =
      fitSize(width, height, model) ??
      (source
        ? fitSize(sideValue(patched, source.inputs, 'width'), sideValue(patched, source.inputs, 'height'), model)
        : null);
    if (size) writeSize(patched, sampler, size);
  } else {
    // More than one sampler: which one is "the" prompt is the template's question, not ours.
    // The placeholders above are all this path can honour; the rest is the operator's graph.
    const text = String(prompt).trim();
    if (text) {
      throw new Error(
        'The workflow has more than one sampler, so Synapse will not guess which one the prompt ' +
          'belongs to. Point the image tool at a text-to-image workflow with one sampler.',
      );
    }
  }

  if (prefix) applySave(patched, { prefix, folder });

  applyLoras(patched, loras);

  // The picture's path: base -> [upscale] -> [key] -> the nodes that consume it. Rewiring
  // rather than removing is deliberate — a stage nobody is pointed at is never executed.
  const withPicture = Object.values(patched).filter(
    (n) => n?.inputs && Array.isArray(n.inputs.images),
  );
  // The save node is the authority; a preview is a diagnostic. This workflow previews the
  // picture *before* the cleanup pass as well as after it, and two bases would otherwise
  // read as "two different pictures" and stop the render (9 Dec).
  const savers = withPicture.filter((n) => SAVERS.includes(n.class_type));
  const consumers = savers.length ? savers : withPicture.filter((n) => PREVIEWS.includes(n.class_type));
  if (consumers.length) {
    const tails = consumers.map((n) => tailOf(patched, n));
    const base = tails[0].base;
    if (!Array.isArray(base)) {
      throw new Error("The workflow's save node is not fed by a picture Synapse can follow.");
    }
    if (tails.some((t) => String(t.base?.[0]) !== String(base[0]))) {
      throw new Error(
        'The workflow has two different picture paths (its save nodes take pictures from different ' +
          'places), so Synapse will not guess which one to render.',
      );
    }
    const { joinId, maskId } = tails[0];
    let source = base;
    if (transparent) {
      const colour = parseKeyColour(key);
      if (colour?.error) throw new Error(colour.error);
      let join = joinId;
      let mask = maskId;
      if (!join) {
        join = freeId(patched, 'synapse_alpha');
        patched[join] = { class_type: 'JoinImageWithAlpha', inputs: {} };
      }
      if (!mask) {
        mask = freeId(patched, 'synapse_key');
        patched[mask] = {
          class_type: 'MaskFromColor+',
          inputs: { image: source, ...(colour || KEY_COLOUR), threshold: KEY_THRESHOLD },
        };
      }
      patched[mask].inputs = patched[mask].inputs || {};
      patched[mask].inputs.image = source;
      if (colour) {
        patched[mask].inputs.red = colour.red;
        patched[mask].inputs.green = colour.green;
        patched[mask].inputs.blue = colour.blue;
      }
      patched[join].inputs = patched[join].inputs || {};
      patched[join].inputs.image = source;
      patched[join].inputs.alpha = [mask, 0];
      source = [join, 0];
    }
    for (const node of consumers) node.inputs.images = source;
  }

  // In a loop the renderer is loaded again for every attempt, which is most of the
  // wall clock. Warm keeps it resident; the template's own cleanup nodes are what
  // would have dropped it.
  applyWarm(patched, keepWarm);

  return patched;
}

/**
 * Point every save node at this attempt: its own name, and — when the node can be told one
 * — the project folder itself.
 *
 * A save node with an `output_folder` input (KJNodes' takes an absolute path and creates it)
 * writes the picture straight into `.project/art`. That is the whole rule the operator asked
 * for (10 Dec): ComfyUI is never asked to keep a copy, and Synapse never browses output. A
 * plain `SaveImage` has no such input, so the older path stands for those templates — the
 * prefix names a folder under output, and the tool moves the file afterwards.
 */
function applySave(graph, { prefix = '', folder = '' } = {}) {
  for (const node of Object.values(graph)) {
    if (!SAVERS.includes(node?.class_type) || !node.inputs) continue;
    const field = Object.keys(node.inputs).find((k) => /prefix/i.test(k));
    if (field && prefix) node.inputs[field] = prefix;
    if (folder && 'output_folder' in node.inputs) node.inputs.output_folder = folder;
  }
}

/** Can this template's save node be told where to write? */
export function savesInto(graph) {
  return Object.values(graph).some(
    (node) => SAVERS.includes(node?.class_type) && node?.inputs && 'output_folder' in node.inputs,
  );
}

/**
 * Keep the renderer resident: the template's own cleanup nodes are what would drop it.
 *
 * Only a cleanup that hands the finished picture to an output may be switched off. A
 * cleanup before another compute stage — the VRAM handover between the Qwen edit model
 * and SeedVR2 — is what makes room for that stage. Disabling it alongside the model would
 * keep both resident: on 17 Dec that left 50 MB of a 16 GB card free and wedged SeedVR2
 * with the GPU at 100% for over twenty minutes. That cleanup stays on in every job; warm
 * only keeps a model that the next job can load on its own.
 */
function applyWarm(graph, keepWarm) {
  if (!keepWarm) return;
  // Only nodes reachable backwards from the save nodes will run; a bypassed upscaler is
  // not one of them, and must not make the create workflow look like two live stages.
  const active = new Set();
  const visit = (id) => {
    const key = String(id);
    if (active.has(key) || !graph[key]) return;
    active.add(key);
    for (const value of Object.values(graph[key].inputs || {})) {
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string') visit(value[0]);
    }
  };
  const savers = Object.entries(graph).filter(([, n]) => SAVERS.includes(n?.class_type));
  for (const [id] of savers.length ? savers : Object.entries(graph).filter(([, n]) => PREVIEWS.includes(n?.class_type))) {
    visit(id);
  }
  const consumers = new Map();
  for (const id of active) {
    const add = (value) => {
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && active.has(value[0])) {
        const list = consumers.get(value[0]) || [];
        list.push(id);
        consumers.set(value[0], list);
      }
    };
    for (const value of Object.values(graph[id].inputs || {})) {
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string') add(value);
      else if (Array.isArray(value)) for (const item of value) add(item);
    }
  }
  const hasSwitch = (node) => node?.inputs && UNLOAD_SWITCHES.some((k) => k in node.inputs);
  const output = (node) => SAVERS.includes(node?.class_type) || PREVIEWS.includes(node?.class_type);
  const final = new Map();
  const isFinal = (id, seen = new Set()) => {
    if (final.has(id)) return final.get(id);
    if (seen.has(id)) return false;
    seen.add(id);
    const next = consumers.get(id) || [];
    const answer = next.every((child) => {
      const node = graph[child];
      if (output(node)) return true;
      const light = hasSwitch(node) || JOINERS.includes(node?.class_type) || MASKS.includes(node?.class_type);
      return light && isFinal(child, seen);
    });
    final.set(id, answer);
    return answer;
  };
  for (const [id, node] of Object.entries(graph)) {
    if (!hasSwitch(node) || !isFinal(id)) continue;
    for (const k of UNLOAD_SWITCHES) {
      if (node.inputs[k] === true) node.inputs[k] = false;
    }
  }
}

/**
 * How many pictures one edit may carry, baseline included.
 *
 * Four references beside the baseline, not the encoder's own ten: every reference is a
 * picture latched into the text encoder's sequence, and five is what fits on this card
 * beside the 7B cleanup pass (10 Dec — the operator's own call, to be raised only when a
 * five-image edit has been measured to fit).
 */
export const MAX_IMAGES = 5;
/** The references alone: what is left of the cap once the baseline is counted. */
export const MAX_REFERENCES = MAX_IMAGES - 1;

/**
 * The ceiling for a custom edit output. Qwen Image Edit 2.1 runs at the input
 * picture's own resolution unless asked otherwise; a larger latent costs memory
 * and time sharply, so a custom canvas is capped at 2560 on an edge and the same
 * 4.2 Mpx envelope as a new render.
 */
export const EDIT_MAX_SIDE = 2560;
export const EDIT_MAX_PIXELS = 2048 * 2048;

/**
 * Read a custom output resolution for an edit.
 *
 * Both sides together are one request: omitting both is not a resolution (the
 * editor keeps the input image's own size), while giving only one or an
 * oversized request is refused with a sentence the model can act on. There is no
 * preset list to snap to here: a reasonable number is written as given.
 */
export function parseEditResolution(width, height) {
  const present = (value) => value !== undefined && value !== null && value !== '';
  const hasWidth = present(width);
  const hasHeight = present(height);
  if (!hasWidth && !hasHeight) return null;
  if (!hasWidth || !hasHeight) {
    throw new Error(
      'A custom edit output resolution needs both width and height. Pass both, or leave both out ' +
        "to keep the input image's own resolution.",
    );
  }
  const w = Number(width);
  const h = Number(height);
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new Error(
      `A custom edit output resolution must be positive whole pixels (got ${String(width)}×${String(height)}). ` +
        'Pass a smaller width and height, or leave both out to keep the input image\'s own resolution.',
    );
  }
  if (w > EDIT_MAX_SIDE || h > EDIT_MAX_SIDE || w * h > EDIT_MAX_PIXELS) {
    throw new Error(
      `The custom edit output resolution ${w}×${h} is too large. Use at most ${EDIT_MAX_SIDE} ` +
        `pixels on either side and ${EDIT_MAX_PIXELS.toLocaleString('en-US')} pixels in total ` +
        '(for example 2048×2048). Pass a smaller width and height, or leave both out to keep ' +
        "the input image's own resolution.",
    );
  }
  return { width: w, height: h };
}

/**
 * The size an edit runs at when the caller gave no width or height.
 *
 * A picture already inside the edit envelope keeps its exact pixels. A larger one
 * is scaled down, shape kept, to the same side and pixel ceiling as a custom edit
 * size. Without this a 5760×5824 input asked the sampler for a 33.5-megapixel
 * latent on a 16 GB card. Downscaled dimensions are multiples of eight so the
 * latent and an ImageResizeKJv2 node agree on whole pixels.
 */
export function fitEditSize(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  if (w <= EDIT_MAX_SIDE && h <= EDIT_MAX_SIDE && w * h <= EDIT_MAX_PIXELS) {
    return { width: Math.floor(w), height: Math.floor(h) };
  }
  const scale = Math.min(
    EDIT_MAX_SIDE / w,
    EDIT_MAX_SIDE / h,
    Math.sqrt(EDIT_MAX_PIXELS / (w * h)),
  );
  const snap = (side) => Math.min(EDIT_MAX_SIDE, Math.max(8, Math.floor((side * scale) / 8) * 8));
  return { width: snap(w), height: snap(h) };
}

/** The sentence the model reads when an oversized input picture was scaled down. */
export function editResizeNote(original, fitted) {
  if (!original || !fitted) return '';
  const w = Number(original.width);
  const h = Number(original.height);
  if (!(w > 0) || !(h > 0) || (w === fitted.width && h === fitted.height)) return '';
  return (
    `The input picture was ${w}×${h}, above the edit limit of ${EDIT_MAX_SIDE} pixels per side ` +
    `and ${EDIT_MAX_PIXELS.toLocaleString('en-US')} pixels in total; it was resized to ` +
    `${fitted.width}×${fitted.height} for this edit.`
  );
}

/**
 * The chain from a reference image to the input the text encoder reads.
 *
 * An export drops a bypassed group, so the template carries one reference wired and the
 * others as groups the operator turned off. Walking that one back to its `LoadImage` is
 * what lets every extra reference get the same treatment — the resize, the crop, whatever
 * is in the chain — instead of a bare file the encoder has to swallow at whatever size it
 * arrived in.
 *
 * Returns the ids from the loader to the node that feeds the encoder, or null when the
 * template wires no reference at all.
 */
function referenceChain(graph, ref) {
  if (!Array.isArray(ref)) return null;
  let id = ref[0];
  const chain = [];
  while (id && graph[id] && chain.length < 8) {
    chain.unshift(id);
    if (graph[id].class_type === 'LoadImage') return { chain, slot: Number(ref[1]) || 0 };
    const next = graph[id].inputs?.image;
    if (!Array.isArray(next)) return null;
    id = next[0];
  }
  return null;
}

/**
 * The edit template's switch between the input picture's own latent and the
 * custom output latent. It is found by what it feeds, not by a node id: the
 * sampler's latent has to be a switch whose true branch reaches EmptyLatentImage.
 */
function customResolutionSwitch(graph, sampler) {
  const sw = linked(graph, sampler.inputs?.latent_image);
  if (sw?.class_type !== 'ComfySwitchNode' || typeof sw.inputs?.switch !== 'boolean') return null;
  if (!('on_true' in sw.inputs) || !('on_false' in sw.inputs)) return null;
  const latent = latentSource(graph, sw.inputs.on_true);
  return latent ? { node: sw, latent } : null;
}

/** Set every image-resize node in one reference's chain; say whether one existed. */
function setReferenceResize(graph, chain, width, height) {
  let found = false;
  for (const id of chain) {
    const node = graph[id];
    if (node?.class_type === 'ImageResizeKJv2' && node.inputs) {
      node.inputs.width = width;
      node.inputs.height = height;
      found = true;
    }
  }
  return found;
}

/**
 * Turn the edit template into the graph for one attempt.
 *
 * The copy is Synapse's; the template is never edited in place. What happens here, and
 * nothing else:
 *
 *  * the prompt is written where the encoder reads it, which is one link past the
 *    sampler's `positive` — a `PrimitiveStringMultiline` in this workflow, so the wire
 *    stays a wire;
 *  * the seed goes on the sampler's own field, `seed` for a `KSampler`;
 *  * with a custom size the switch is set true and its width/height Int nodes are
 *    written as given; with no size and a known baseline, a Qwen 2.1 template is
 *    kept at the baseline's exact pixels rather than its 1200-capped reference size;
 *  * the first reference is the baseline and the rest are modifiers: image 1 takes the
 *    template's own chain, every other image gets a copy of it;
 *  * a reference input nobody gave is deleted rather than left wired to a stale picture;
 *  * the Lora Loader Stack is cleared, then filled only with this call's `loras`.
 *
 * `references` are the names ComfyUI already knows (uploaded before this runs), in the
 * order the model gave them: first is the baseline.
 */
export function buildEditGraph(template, opts = {}) {
  const {
    prompt = '',
    seed,
    width,
    height,
    baselineSize,
    referenceSizes = [],
    prefix,
    folder = '',
    references = [],
    keepWarm = false,
    loras = [],
  } = opts;
  const graph = clone(template);
  const taken = Number.isFinite(seed) ? seed : Math.floor(Math.random() * 2 ** 48);

  const samplers = Object.entries(graph).filter(([, n]) => SAMPLERS.includes(n?.class_type));
  if (samplers.length !== 1) {
    throw new Error(
      'The edit workflow must have exactly one sampler: with two, Synapse would have to guess which ' +
        'one draws the picture.',
    );
  }
  const [, sampler] = samplers[0];
  sampler.inputs = sampler.inputs || {};
  if (!writePrompt(graph, sampler, prompt)) {
    throw new Error(
      "The edit workflow's prompt is not text Synapse can write: its sampler must be fed by a " +
        'conditioning node whose prompt is a string or a linked text node.',
    );
  }
  writeSeed(graph, sampler, taken);

  const encoder = linked(graph, sampler.inputs.positive);
  if (!encoder?.inputs) throw new Error("The edit workflow's sampler is not fed by a conditioning node.");
  const slotOf = (n) => `images.image_${n}`;
  const first = referenceChain(graph, encoder.inputs[slotOf(1)]);
  if (!first) {
    throw new Error(
      'The edit workflow has no reference image wired into its text encoder, so there is nowhere to ' +
        'put the picture being edited. Export it with image 1 connected — its group switched on.',
    );
  }
  if (!references.length) throw new Error('An edit needs at least one image.');

  const resolution = parseEditResolution(width, height);
  const custom = customResolutionSwitch(graph, sampler);
  if (resolution && !custom) {
    throw new Error(
      "The edit workflow has no custom output-resolution switch wired into the sampler's latent, " +
        'so Synapse cannot apply the requested width and height. Leave both out to use the ' +
        "input image's own resolution, or use an edit export that carries that switch.",
    );
  }
  // Qwen Image Edit 2.1's own-size mode normally keeps the baseline's exact pixels:
  // reset its resize to zero and give the encoder and sampler that same size. An
  // oversized baseline cannot be kept literally — cap it by the edit envelope and
  // tell ImageResizeKJv2 the capped pixels so every consumer agrees.
  const native =
    !resolution && custom && encoder.class_type === 'TextEncodeQwenImage21' && baselineSize
      ? fitEditSize(baselineSize.width, baselineSize.height)
      : null;
  const baselineResized = Boolean(
    native && (native.width !== Number(baselineSize.width) || native.height !== Number(baselineSize.height)),
  );
  if (native) {
    if ('resolution' in encoder.inputs) encoder.inputs.resolution = 0;
    custom.node.inputs.switch = true;
    writeSide(graph, custom.latent.inputs, 'width', native.width);
    writeSide(graph, custom.latent.inputs, 'height', native.height);
  }

  for (let n = 0; n < references.length; n += 1) {
    const name = String(references[n]);
    if (n === 0) {
      const loader = graph[first.chain[0]];
      loader.inputs = loader.inputs || {};
      loader.inputs.image = name;
      if (native) {
        const fitted = setReferenceResize(
          graph, first.chain,
          baselineResized ? native.width : 0,
          baselineResized ? native.height : 0,
        );
        if (baselineResized && !fitted) {
          throw new Error(
            `The input picture is ${baselineSize.width}×${baselineSize.height}, above the edit limit, ` +
              'but the edit workflow has no ImageResizeKJv2 node in its reference chain to shrink it safely.',
          );
        }
      }
      continue;
    }
    const loadId = freeId(graph, `synapse_ref_${n + 1}`);
    graph[loadId] = { class_type: 'LoadImage', inputs: { image: name } };
    let from = [loadId, 0];
    const copiedChain = [];
    for (const id of first.chain.slice(1)) {
      const copy = clone(template[id] ?? graph[id]);
      copy.inputs = copy.inputs || {};
      copy.inputs.image = from;
      const copyId = freeId(graph, `${id}_ref${n + 1}`);
      graph[copyId] = copy;
      copiedChain.push(copyId);
      from = [copyId, 0];
    }
    encoder.inputs[slotOf(n + 1)] = from;
    if (native) {
      const own = referenceSizes[n];
      const fit = own ? fitEditSize(own.width, own.height) : null;
      const resized = Boolean(fit && (fit.width !== Number(own.width) || fit.height !== Number(own.height)));
      const plan = resized
        ? { width: fit.width, height: fit.height }
        : fit || !baselineResized
          ? { width: 0, height: 0 }
          : { width: native.width, height: native.height };
      const changed = setReferenceResize(graph, copiedChain, plan.width, plan.height);
      if (resized && !changed) {
        throw new Error(
          `Reference picture ${n + 1} is ${own.width}×${own.height}, above the edit limit, ` +
            'but the edit workflow has no ImageResizeKJv2 node in its reference chain to shrink it safely.',
        );
      }
    }
  }
  // A reference nobody gave is removed, not left wired: the export's bypasser is gone, so
  // an input still pointing at a picture the model never mentioned would edit with it.
  for (const input of Object.keys(encoder.inputs)) {
    const m = /^images\.image_(\d+)$/.exec(input);
    if (m && Number(m[1]) > references.length) delete encoder.inputs[input];
  }

  if (resolution) {
    custom.node.inputs.switch = true;
    writeSide(graph, custom.latent.inputs, 'width', resolution.width);
    writeSide(graph, custom.latent.inputs, 'height', resolution.height);
  }

  applyLoras(graph, loras);
  applySave(graph, { prefix, folder });
  applyWarm(graph, keepWarm);
  return graph;
}

/**
 * The name this attempt's picture will carry: `Synapse/imagegen_<job>_00001_.png`.
 *
 * The save node adds the underscore and its own counter after whatever prefix it is given,
 * so the prefix never ends in one. The job token is ours — ComfyUI has no variable for it —
 * and it is what makes the file findable while the operator's own renders land beside it.
 */
export function jobPrefix(job) {
  return `Synapse/${job}`;
}

/**
 * The name one attempt's picture carries: the project's folder name and the clock.
 *
 * It used to be a base36 timestamp plus five random characters (`mxew3lkfdjq0x`), and a
 * Q3 model asked to copy that path put a zero-width space inside it and dropped a digit —
 * a name nobody can retype is a name that costs turns (8 Dec). `test_18-27-41` is a name a
 * person reads once and types right.
 *
 * Colons are illegal in a Windows file name, so the time is joined with hyphens. Seconds
 * are enough on their own: one renderer, one render at a time, half a minute each — the
 * queue makes a same-second collision impossible. If an old picture does carry the same
 * name (another day, the same second), the caller's destination gets a `-2` rather than
 * overwriting it.
 */
export function jobName(projectDir, at = Date.now()) {
  const folder = path.basename(String(projectDir || '')) || 'project';
  const slug =
    folder
      .replace(/[^A-Za-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || 'project';
  const two = (n) => String(n).padStart(2, '0');
  const clock = new Date(at);
  return `${slug}_${two(clock.getHours())}-${two(clock.getMinutes())}-${two(clock.getSeconds())}`;
}

/**
 * A path in `dir` that is not taken yet: `stem.png`, then `stem-2.png`, `stem-3.png`.
 *
 * The picture is the point; a second-old file is not worth losing to it.
 */
export function freePath(dir, stem) {
  let candidate = path.join(dir, `${stem}.png`);
  for (let n = 2; fs.existsSync(candidate); n += 1) candidate = path.join(dir, `${stem}-${n}.png`);
  return candidate;
}

/**
 * The pixel size of a saved PNG, read from its header.
 *
 * The reply must say what the picture is, and after an upscale the graph's own numbers are
 * a guess about somebody else's model: the file is the only authority on how big it came
 * out. Any other format returns null, and the caller falls back to what it asked for.
 */
export function pngSize(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(24);
    fs.readSync(fd, head, 0, 24, 0);
    if (head.toString('ascii', 1, 4) !== 'PNG') return null;
    return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
  } catch {
    // Unreadable or too short to be a PNG: the caller has a size it asked for.
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Already closed, or never opened: nothing to release.
      }
    }
  }
}

/** The folder the save node writes into, given the graph's prefix. */
export function prefixFolder(prefix) {
  const slash = String(prefix || '').lastIndexOf('/');
  return slash > 0 ? String(prefix).slice(0, slash) : '';
}

/**
 * The images an edit may touch: files inside the project, and nothing else.
 *
 * A tool runs inside Synapse, so the engine's permission rules — which refuse a read
 * outside the project — are not in the way here. The same line is drawn anyway: a model
 * edits what it is working on, and a path outside the project is somebody else's file. The
 * answer is a sentence naming the path, because the model is the one that has to fix it.
 */
export function resolveReferences(projectDir, list) {
  const root = path.resolve(String(projectDir || ''));
  const asked = Array.isArray(list) ? list : list == null || list === '' ? [] : [list];
  if (!asked.length) {
    return {
      error: 'An edit needs at least one image: pass the file to change first, then any pictures it should borrow from.',
    };
  }
  if (asked.length > MAX_IMAGES) {
    return {
      error:
        `An edit takes up to ${MAX_IMAGES} pictures: the first is the picture being changed and the other ` +
        `${MAX_REFERENCES} are references it borrows from. Pick the ones that matter.`,
    };
  }
  const files = [];
  for (const entry of asked) {
    const given = String(entry ?? '').trim();
    if (!given) return { error: 'One of the images has no path. Name every file you mean.' };
    const full = path.resolve(root, given);
    const inside = full === root || full.toLowerCase().startsWith(`${root.toLowerCase()}${path.sep}`);
    if (!inside) {
      return {
        error:
          `${given} is outside this project, and the image tool only reads what the project holds. ` +
          'Copy it into the project and pass the path inside.',
      };
    }
    let stat = null;
    try {
      stat = fs.statSync(full);
    } catch {
        // A path that does not exist is no file at all, which the caller says in words.
      stat = null;
    }
    if (!stat?.isFile()) return { error: `There is no file at ${given}. The path is relative to this project.` };
    if (!/\.(png|jpe?g|webp)$/i.test(full)) {
      return { error: `${given} is not an image this renderer reads: it takes PNG, JPEG or WebP.` };
    }
    files.push(full);
  }
  return { files };
}

/**
 * Where ComfyUI keeps the files its `LoadImage` nodes are allowed to read.
 *
 * There is no route that answers this, so it is worked out from what the config already
 * says, and only a folder that exists is believed: `input` beside `output` (the same install),
 * then `ComfyUI\input` under the portable home, then `input` under it. The first guess stands
 * when none of them exists — an upload still works, and only the cleanup is lost — but a
 * guess that happens to exist somewhere else is never used.
 *
 * Measured on this machine (10 Dec): the portable install keeps its folders two levels apart
 * (`portable\ComfyUI\input` beside `portable\ComfyUI\output`), so the sibling rule alone
 * missed it and the uploads were left behind.
 */
export function comfyInputDir(cfg) {
  const set = String(cfg?.input || '').trim();
  if (set) return set;
  const candidates = [];
  const out = String(cfg?.output || '').trim();
  if (out) candidates.push(path.join(path.dirname(out), 'input'));
  const home = String(cfg?.home || '').trim();
  if (home) candidates.push(path.join(home, 'ComfyUI', 'input'), path.join(home, 'input'));
  const isDir = (target) => {
    try {
      return fs.statSync(target).isDirectory();
    } catch {
        // Not a folder, so not this project: the caller carries on with the next candidate.
      return false;
    }
  };
  return candidates.find(isDir) || candidates[0] || '';
}

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

/**
 * Hand one file to ComfyUI's input folder, under a name this job owns.
 *
 * `LoadImage` reads only from ComfyUI's own `input` directory, so a project path cannot be
 * named in the graph: the file is posted to `/upload/image` in a per-job subfolder, and the
 * name that comes back is what the node is given. No dependency — a multipart body is a
 * boundary, a few fields and the bytes.
 */
export async function uploadReference(base, { file, name, subfolder = '' }) {
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (err) {
    return { error: `The image ${path.basename(file)} could not be read: ${err.message}` };
  }
  const boundary = `----synapse${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const safe = String(name).replace(/["\r\n]/g, '');
  const tail = Buffer.from(
    [['type', 'input'], ['subfolder', subfolder], ['overwrite', 'true']]
      .map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)
      .join('') + `--${boundary}--\r\n`,
    'utf8',
  );
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${safe}"\r\n` +
        `Content-Type: ${type}\r\n\r\n`,
      'utf8',
    ),
    bytes,
    Buffer.from('\r\n', 'utf8'),
    tail,
  ]);
  const res = await fetch(`${base}/upload/image`, {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body,
    signal: AbortSignal.timeout(30_000),
  }).catch((err) => ({ ok: false, status: 0, json: async () => ({ error: err.message }) }));
  const answer = await res.json().catch(() => ({}));
  if (!res.ok) {
    return {
      error:
        `ComfyUI would not take ${path.basename(file)} (${res.status}): ` +
        `${String(answer?.error || JSON.stringify(answer)).slice(0, 200)}`,
    };
  }
  const stored = String(answer.name || name);
  const folder = String(answer.subfolder ?? subfolder ?? '');
  return { name: folder ? `${folder}/${stored}` : stored, folder, stored };
}

/** Remove the copies this attempt left in ComfyUI's folders: output and input. */
function dropQuietly(file) {
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch {
        // The file is already gone, which is the outcome that was asked for.
    return false;
  }
}

/**
 * Take the picture out of the renderer's folder and into the project.
 *
 * A rename when both ends are on one drive — which is the normal case, and it is a move:
 * no second copy, nothing left behind, and no window in which two files claim to be the
 * render. Across drives a rename cannot work, so it is a copy and a delete, which is the
 * same outcome with one more step. The operator's rule (10 Dec): a picture lives in the
 * project, and nothing of ours stays in ComfyUI's output folder.
 */
function moveOut(from, to) {
  try {
    fs.renameSync(from, to);
    return;
  } catch {
    // Different volumes, or a handle still open: fall through to the slow, sure way.
  }
  fs.copyFileSync(from, to);
  dropQuietly(from);
}

/** Remove a folder that our own cleanup just emptied, and never the folder it lives in. */
function dropIfEmpty(dir, stopAt) {
  try {
    if (!dir || !stopAt) return;
    // Resolved and case-folded, because Windows hands back whichever case the caller typed:
    // a trailing separator or a capital letter must not turn "the root" into "a child".
    const target = path.resolve(dir);
    if (target.toLowerCase() === path.resolve(stopAt).toLowerCase()) return;
    if (fs.existsSync(target) && fs.readdirSync(target).length === 0) fs.rmdirSync(target);
  } catch {
    // Someone else's file is in there, or it is not ours to remove.
  }
}

/**
 * The pixel size of any picture the renderer reads, from its own header.
 *
 * PNG is in the first 24 bytes; JPEG keeps an SOF marker with the two dimensions, behind
 * whatever metadata the camera wrote; WebP has three flavours. Nothing is decoded and no
 * library is used — it only ever answers "how big is the picture I was handed".
 */
export function imageSize(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(65536);
    const read = fs.readSync(fd, head, 0, head.length, 0);
    const buf = head.subarray(0, read);
    if (buf.length >= 24 && buf.toString('ascii', 1, 4) === 'PNG') {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) return jpegSize(buf);
    if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      return webpSize(buf);
    }
    return null;
  } catch {
        // Unreadable, or not a picture: the caller draws nothing for it.
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Already closed, or never opened.
      }
    }
  }
}

/** JPEG: walk the markers to the frame header, which carries the height then the width. */
function jpegSize(buf) {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = buf[i + 1];
    // Stand-alone markers carry no length, and 0xff is padding between segments.
    if (marker === 0xff || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      i += 2;
      continue;
    }
    const length = buf.readUInt16BE(i + 2);
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
    if (length < 2) return null;
    i += 2 + length;
  }
  return null;
}

/** WebP: lossy (VP8), lossless (VP8L) and extended (VP8X) put the size in three shapes. */
function webpSize(buf) {
  const kind = buf.toString('ascii', 12, 16);
  if (kind === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
  if (kind === 'VP8 ' && buf.length >= 30) {
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (kind === 'VP8L' && buf.length >= 25) {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Has the operator stopped this batch? The heartbeat notices within a minute;
 * when the renderer just went silent, ask the arbiter now so recovery does not
 * restart a renderer the operator deliberately stopped.
 */
async function claimWasRevoked(claim) {
  if (claim?.revoked) return true;
  if (typeof claim?.refreshLease !== 'function') return false;
  try {
    const state = await claim.refreshLease();
    if (state?.revoked === true) {
      claim.revoked = true;
      return true;
    }
    return false;
  } catch {
    // An unreachable control server has not revoked the lease; let recovery try.
    return false;
  }
}

/**
 * Run one attempt and put the file in the project.
 *
 * Returns { ok, file, bytes, elapsedMs, why }: `file` is the path inside the
 * project, which is what the model opens. A failure comes back as a sentence, not
 * an exception, because it is the model that has to decide what to do next.
 */
export async function renderImage(cfg, call, options = {}) {
  const { projectDir, templateFile, timeoutMs: timeoutOverride, cancelGraceMs, cancelPollMs, pollMs, claim = null } = options;
  const base = String(cfg.url || '').replace(/\/+$/, '');
  if (!base) return { ok: false, why: 'No ComfyUI address is configured for the image tool.' };
  const stopWhy =
    'The image batch was stopped and its RAM and VRAM reservation was released.';
  if (claim?.revoked) {
    return { ok: false, rendererDown: true, elapsedMs: 0, why: stopWhy };
  }

  let template;
  try {
    template = JSON.parse(fs.readFileSync(templateFile, 'utf8'));
  } catch (err) {
    return { ok: false, why: `The workflow template could not be read (${templateFile}): ${err.message}` };
  }
  if (Array.isArray(template.nodes)) {
    return {
      ok: false,
      why:
        `The workflow at ${templateFile} is ComfyUI's editor format, which the API refuses. ` +
        'Export it with Workflow > Export (API) and point the image tool at that file.',
    };
  }

  // An edit is a different graph and a different question, and the same renderer, queue and
  // copy into the project behind it.
  const edit = call.mode === 'edit' || (Array.isArray(call.images) && call.images.length > 0);
  const notes = [];
  // A creation picks from its fixed list. An edit either carries a bounded custom
  // output resolution or leaves the workflow on the input picture's own resolution;
  // rejecting an oversized request here happens before any upload or render.
  let size = null;
  const createModel = String(call.model || '').trim().toLowerCase() === 'moss' ? 'moss' : 'krea2';
  if (edit) {
    try {
      size = parseEditResolution(call.width, call.height);
    } catch (err) {
      return { ok: false, why: err.message };
    }
  } else {
    size = fitSize(call.width, call.height, createModel);
  }
  const referenceSizes =
    edit && Array.isArray(call.images) ? call.images.map((file) => imageSize(String(file))) : [];
  const baselineSize = edit && !size ? referenceSizes[0] || null : null;
  const baselineFit = baselineSize ? fitEditSize(baselineSize.width, baselineSize.height) : null;
  const job = jobName(projectDir);
  // Where the picture will be written. A save node that takes a folder is pointed at the
  // project itself, so ComfyUI writes the picture where the model reads it and there is
  // nothing to move afterwards; the prefix is then just the attempt's name inside it. A
  // template whose save node cannot be told a folder keeps the older naming, and the file is
  // found under output and moved (10 Dec).
  const art = ensureArt(projectDir);
  const direct = savesInto(template);
  const prefix = direct ? job : jobPrefix(job);
  const folder = direct ? art : '';
  // A full 1440×2160 render with the cleanup pass measured 100–143 s with the old graph,
  // and a cold start adds ~25 s of loading before the first step. The default is eight
  // minutes; the deadline is now hard: at it the job is cancelled, or the renderer is
  // terminated and replaced so the next task starts clean (17 Dec).
  const timeoutMs =
    Number.isFinite(Number(timeoutOverride)) && Number(timeoutOverride) > 0
      ? Number(timeoutOverride)
      : Math.max(10, Number(cfg.timeoutSec) || 480) * 1000;
  const poll = Number.isFinite(Number(pollMs)) && Number(pollMs) > 0 ? Number(pollMs) : 1200;
  const started = Date.now();
  // The seed is this run's own record: an attempt that came out well can be asked
  // for again by number, and two attempts that share a seed are the same picture.
  const asked = call.seed === undefined || call.seed === null || call.seed === '' ? NaN : Number(call.seed);
  const seed = Number.isFinite(asked) && asked >= 0 ? Math.floor(asked) : Math.floor(Math.random() * 2 ** 48);

  // An edit is a different graph and a different question, and the same renderer, queue and
  // copy into the project behind it.
  const uploadFolder = `synapse-${job}`;
  const uploaded = [];
  /** The copies this attempt put in ComfyUI's input folder, and the folder itself if it is
   *  ours and now empty. The project is where the picture lives; nothing is left beside it. */
  const clearUploads = () => {
    const input = comfyInputDir(cfg);
    // Without a known input folder there is nothing to remove and nothing to guess at: a
    // relative path here would be under the project, which is not ours to clean.
    if (!input) return;
    for (const item of uploaded) {
      dropQuietly(path.join(input, item.folder || uploadFolder, item.stored));
    }
    dropIfEmpty(path.join(input, uploadFolder), input);
  };

  try {
    // The references go first: LoadImage reads only from ComfyUI's own input folder, and a
    // graph cannot name a project path. Each is posted under a name this job owns, so the
    // cleanup at the end can only remove what this attempt put there.
    let references = [];
    if (edit) {
      if (!Array.isArray(call.images) || !call.images.length) {
        return { ok: false, why: 'An edit needs at least one image to change.' };
      }
      for (const [n, file] of call.images.entries()) {
        if (claim?.revoked) return { ok: false, rendererDown: true, why: stopWhy };
        const up = await uploadReference(base, {
          file,
          name: `${n + 1}-${path.basename(String(file))}`,
          subfolder: uploadFolder,
        });
        if (up.error) return { ok: false, why: up.error };
        uploaded.push(up);
        references.push(up.name);
      }
    }

    let graph;
    try {
      graph = edit
        ? buildEditGraph(template, {
            prompt: call.prompt,
            seed,
            width: size?.width,
            height: size?.height,
            baselineSize,
            referenceSizes,
            prefix,
            folder,
            references,
            keepWarm: cfg.keepWarm === true,
            loras: call.loras,
          })
        : buildGraph(template, {
            prompt: call.prompt,
            negative: call.negative,
            seed,
            width: size?.width,
            height: size?.height,
            prefix,
            folder,
            keepWarm: cfg.keepWarm === true,
            transparent: call.transparent === true,
            upscale: call.upscale === true,
            loras: call.loras,
            key: call.key,
            model: createModel,
          });
    } catch (err) {
      // The graph was refused before anything was rendered: the sentence is the model's,
      // telling it what to change — a template fault is still not its fault, so no retry.
      return { ok: false, why: err.message };
    }

    let res = null;
    let transport = '';
    try {
      res = await fetch(`${base}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: graph, client_id: 'synapse-imagegen' }),
        // A renderer that accepts the connection and then says nothing must not hold the
        // model's turn open until the engine gives up on it.
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      transport = err?.cause?.code || err?.message || String(err);
    }
    if (!res) {
      return {
        ok: false,
        rendererDown: true,
        elapsedMs: Date.now() - started,
        why: `ComfyUI stopped answering before it accepted the graph (${transport}); nothing was rendered.`,
      };
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || (body.node_errors && Object.keys(body.node_errors).length)) {
      const detail = JSON.stringify(body.node_errors ?? body).slice(0, 600);
      return { ok: false, why: `ComfyUI refused the graph (${res.status}): ${detail}` };
    }
    const id = body.prompt_id;

    let entry = null;
    let lost = 0;
    let lostWhy = '';
    while (Date.now() - started < timeoutMs) {
      await sleep(poll);
      if (claim?.revoked) {
        return { ok: false, rendererDown: true, elapsedMs: Date.now() - started, why: stopWhy };
      }
      let history;
      try {
        const polled = await fetch(`${base}/history/${id}`, { signal: AbortSignal.timeout(15_000) });
        if (!polled.ok) throw new Error(`HTTP ${polled.status}`);
        history = await polled.json();
        lost = 0;
      } catch (err) {
        lost += 1;
        lostWhy = err?.cause?.code || err?.message || String(err);
        if (lost >= 2) {
          if (await claimWasRevoked(claim)) {
            return { ok: false, rendererDown: true, elapsedMs: Date.now() - started, why: stopWhy };
          }
          return {
            ok: false,
            rendererDown: true,
            needsRestart: true,
            elapsedMs: Date.now() - started,
            why: `ComfyUI stopped answering while this render was running (${lostWhy}); the render was cancelled.`,
          };
        }
        continue;
      }
      if (history?.[id]) { entry = history[id]; break; }
    }
    const elapsedMs = Date.now() - started;
    if (!entry) {
      if (await claimWasRevoked(claim)) return { ok: false, rendererDown: true, elapsedMs, why: stopWhy };
      // The wait is a hard limit. A prompt left behind would stay in ComfyUI's queue and
      // block every later task, as it did on 17 Dec; try to cancel it, and let the batch
      // terminate and restart the renderer afterwards either way: a render that ran
      // this far past its deadline can leave a GPU kernel or its memory unhealthy.
      const left = await cancelComfyJob(base, id, {
        graceMs: cancelGraceMs ?? 5000,
        intervalMs: cancelPollMs ?? 250,
        timeoutMs: 3000,
      });
      const baseWhy = `ComfyUI produced no result in ${Math.round(elapsedMs / 1000)}s; declared the render stuck`;
      if (!left.ok && left.reachable === false) {
        return {
          ok: false,
          rendererDown: true,
          needsRestart: true,
          elapsedMs,
          why: `${baseWhy}, but the renderer had stopped answering (${left.why || 'unreachable'}); the render was cancelled.`,
        };
      }
      if (left.ok) {
        return {
          ok: false,
          stuck: true,
          cancelled: true,
          needsRestart: true,
          elapsedMs,
          why: `${baseWhy} and cancelled the job.`,
        };
      }
      return {
        ok: false,
        stuck: true,
        needsRestart: true,
        cancelled: false,
        elapsedMs,
        why: `${baseWhy}, but the job did not leave the queue (${left.why || 'not cancelled'}).`,
      };
    }
    if ((entry.status?.status_str ?? 'success') !== 'success') {
      const said = (entry.status?.messages ?? []).map((m) => JSON.stringify(m)).join(' ').slice(0, 600);
      return { ok: false, why: `The render failed in ComfyUI: ${said || 'no reason given'}`, elapsedMs };
    }

    // The picture is already in the project when the save node could be told a folder; when
    // it could not, it is under output and gets moved in. One sentence either way: the file
    // that came out is the answer, and which folder it woke up in is not the model's problem.
    const saved = direct ? findInProject(art, job) : findSaved(cfg, prefix);
    if (!saved) {
      return {
        ok: false,
        why: direct
          ? `The graph ran, but nothing appeared in .project/art for "${job}*". The save node must be given ` +
            'its output folder and prefix by the tool — check that it still has them.'
          : `The graph ran, but no file appeared for "${prefix}*". Point the image tool at ComfyUI's output ` +
            'folder, or give the save node a filename prefix the tool can set.',
        elapsedMs,
      };
    }

    // The final name: the job's own, in the project, without the save node's counter. A
    // rename inside one folder — the picture does not move again.
    let dest = '';
    try {
      dest = freePath(art, job);
      if (saved.file === dest) {
        // Nothing to do: a previous attempt already used the exact name.
      } else if (direct) {
        fs.renameSync(saved.file, dest);
      } else {
        moveOut(saved.file, dest);
      }
    } catch (err) {
      return { ok: false, why: `The picture was made but could not be put into the project: ${err.message}`, elapsedMs };
    }

    // The file is the authority on the size: after an upscale the graph's model decides how
    // much bigger, and a reply that repeats the request would be a claim about somebody
    // else's upscaler. Read after the move: the project holds the only copy now.
    const actual = pngSize(dest);

    notes.push(sizeNote(call.width, call.height, size, createModel));
    if (edit && !size) notes.push(editResizeNote(baselineSize, baselineFit));
    if (call.upscale === true) {
      notes.push(actual ? `The upscaler doubled it to ${actual.width}×${actual.height}.` : 'The upscaler ran.');
    }
    return {
      ok: true,
      file: dest,
      bytes: saved.bytes,
      seed,
      elapsedMs,
      // What the picture actually is, and whether it is not what was asked for.
      size: actual ?? size,
      note: notes.filter(Boolean).join(' '),
    };
  } finally {
    clearUploads();
  }
}

/**
 * The folder a render lands in, and the one the chat shows pictures from.
 *
 * `.project/art` is where the picture goes. `.project/shots` is the folder the brief tells
 * a model to display pictures from, and it used to exist only after the first screenshot —
 * so a model that copied its render there hit "could not find a path" and lost a turn
 * (8 Dec). Making both is one empty directory; the render itself is not copied anywhere.
 */
export function ensureArt(projectDir) {
  const art = path.join(projectDir, '.project', 'art');
  fs.mkdirSync(art, { recursive: true });
  fs.mkdirSync(path.join(projectDir, '.project', 'shots'), { recursive: true });
  return art;
}

/**
 * The file this attempt wrote into the project, by the name it was given.
 *
 * The save node adds its own counter (`<job>_00001_.png`), which is why this looks for the
 * stem rather than the exact name: our own folder, our own prefix, so the only file that can
 * match is this attempt's. Nothing outside `.project/art` is ever read.
 */
export function findInProject(dir, job) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
        // No folder to read means no pictures here, which is not a failure.
    return null;
  }
  const found = entries
    .filter((d) => d.isFile() && d.name.startsWith(`${job}_`) && /\.(png|jpe?g|webp)$/i.test(d.name))
    .map((d) => {
      const file = path.join(dir, d.name);
      const s = fs.statSync(file);
      return { file, bytes: s.size, at: s.mtimeMs };
    })
    .sort((a, b) => b.at - a.at);
  return found[0] ?? null;
}

/**
 * The newest file this attempt wrote, found under ComfyUI's output folder.
 *
 * The fallback for a template whose save node cannot be told a folder: some save nodes report
 * their output in /history and some report nothing at all, so the name is the record — every
 * attempt carries its own prefix, which makes the scan unambiguous even while other renders
 * are landing beside it.
 */
export function findSaved(cfg, prefix) {
  const root = String(cfg.output || '').trim();
  if (!root) return null;
  const dir = path.join(root, prefixFolder(prefix));
  const stem = prefix.slice(prefix.lastIndexOf('/') + 1);
  let names = [];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // The folder does not exist yet, or is not readable: this attempt wrote nothing.
    return null;
  }
  const found = names
    .filter((d) => d.isFile() && d.name.startsWith(stem) && /\.(png|jpe?g|webp)$/i.test(d.name))
    .map((d) => {
      const file = path.join(dir, d.name);
      const s = fs.statSync(file);
      return { file, bytes: s.size, at: s.mtimeMs };
    })
    .sort((a, b) => b.at - a.at);
  return found[0] ?? null;
}
