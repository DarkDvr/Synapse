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
//  * The provider is the authority on what is on the card. Whether a render may run
//    is answered by the engine's own /v1/models, never by a guess about free VRAM.
//  * One job, one prefix. ComfyUI's save counters are shared across runs, and some
//    save nodes report nothing back, so the file is found by the name we gave it.
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_MIN_FREE_GB } from './imagegen/vram.js';

/** EmptyLatentImage we inject when the template's own latent is not a plain size node. */
const LATENT_ID = 'synapse_latent';

const SAMPLERS = ['KSamplerAdvanced', 'KSampler'];
const SAVERS = ['SaveImage', 'SaveImageKJ'];
const PREVIEWS = ['PreviewImage'];
const UPSCALERS = ['ImageUpscaleWithModel'];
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
 * Is this model one of ours? A provider is local when its own type says so, or when its
 * address is this machine. Everything else is somebody else's GPU, so a render costs this
 * machine nothing but the render itself.
 *
 * An unknown provider counts as not local: the answer only decides whether a model is
 * *told* about the tool, and a wrong "yes" there produces a clean refusal at the call
 * (the card is held by a local model, and the tool says so by name), never a surprise.
 */
export function isLocalModelRef(ref, config) {
  const providerId = String(ref || '').split('/')[0];
  if (!providerId) return true;
  const providers = config?.engine?.opencode?.providers || [];
  const provider = providers.find((p) => p?.id === providerId || p?.name === providerId);
  if (!provider) return false;
  const type = String(provider.type || '').toLowerCase();
  if (type === 'local' || type === 'llamacpp' || type === 'ollama' || type === 'lmstudio') return true;
  const url = String(provider.baseURL || '').trim();
  if (!url) return true;
  if (!/^https?:\/\//i.test(url)) return true;
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(:|\/|$)/i.test(url);
}

/**
 * May this session's model use the image tool?
 *
 * Two ways in, and the operator owns both: the name marker (a model built to fit beside
 * the renderer) or — when they have said so — a model that is not on this machine at all,
 * because rendering for a cloud model costs the card nothing but the render.
 */
export function mayRender({ model, config } = {}) {
  const box = config?.imagegen || {};
  if (box.enabled !== true) return false;
  if (markerAllows(model, box.marker || 'imagegen')) return true;
  return box.remote === true && !isLocalModelRef(model, config);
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

/**
 * The sentence a model gets when the card was too full to render.
 *
 * It is not a refusal that ends the work: the picture may be decoration, in which case the
 * job continues with words where it would have gone — and it may be the task itself, in
 * which case the honest thing is to stop and say why. A denial that only says "no" leaves
 * the model to guess which, and a model that guesses keeps calling.
 */
export function blockedNote(freeGb, minGb = DEFAULT_MIN_FREE_GB, { warm = false } = {}) {
  // When the renderer is already running its weights are in the card, so the number the
  // render is judged against is the smaller one — and the sentence says which, or the
  // operator reads "6 GB needed, 5.6 free" beside a renderer that is already holding it.
  const why = warm ? ' (the renderer is already running, so its weights are already loaded)' : '';
  return (
    `Image generation is not available right now: the card has ${freeGb} GB free and a render ` +
    `needs ${minGb} GB${why}. Use placeholders until the operator frees memory — describe the picture in ` +
    'words where it would go, or leave a note in the plan. If the picture is a direct blocker for ' +
    'the task, stop and say that is why.'
  );
}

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
 * May this model use the image tool? The marker is a naming convention, not a
 * model: any model that fits beside the renderer can carry it (AGENTS.md, rule 2
 * — the provider names its own models).
 */
export function markerAllows(modelId, marker = 'imagegen') {
  const id = String(modelId || '').toLowerCase();
  const mark = String(marker || '').toLowerCase();
  return mark.length > 0 && id.includes(mark);
}

/**
 * Which model may hold the card while a render runs, decided from what the engine
 * says is loaded — not from what Synapse hopes is loaded.
 *
 * Nothing loaded is allowed: Glia loads a model on demand, so a quiet card is the
 * normal state before the first request. A *different* model loaded is refused,
 * because a render needs its own ~7 GB and the card cannot hold both.
 */
export function cardVerdict(loaded, marker = 'imagegen') {
  const ids = (loaded || []).filter(Boolean);
  if (!ids.length) return { ok: true, why: '' };
  const stranger = ids.find((id) => !markerAllows(id, marker));
  if (stranger) {
    return {
      ok: false,
      why:
        `The card is held by ${stranger}. Image generation needs a model whose name contains ` +
        `"${marker}" — that is the only kind small enough to sit beside the renderer. Unload ` +
        `${stranger} (or pick the ${marker} model) and call again.`,
    };
  }
  return { ok: true, why: '' };
}

/**
 * The sentence a model gets when its size was reduced.
 *
 * A picture at a different size than the one asked for, with no explanation, reads as a
 * bug — or worse, as the model's own mistake, and it spends the next call re-asking. The
 * two numbers together say what happened and why in one line.
 */
export function sizeNote(askedWidth, askedHeight, fitted) {
  if (!fitted) return '';
  const w = Number(askedWidth);
  const h = Number(askedHeight);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return '';
  if (fitted.width === w && fitted.height === h) return '';
  const got = `${fitted.width}×${fitted.height}`;
  if (fitted.width * fitted.height < w * h) {
    return (
      `Size capped to ${got}: you asked for ${w}×${h}, and the largest this renderer draws is ` +
      `2048×2048 (${MAX_AREA_LABEL}), before any upscale. It kept your shape and came down to fit.`
    );
  }
  return (
    `Size raised to ${got}: you asked for ${w}×${h}, and this renderer's native range starts at ` +
    `1024×1024 (${MIN_AREA_LABEL}) — below that it draws noise rather than a subject.`
  );
}

/**
 * The size the sampler is asked for, or null when the template's own choice stands.
 *
 * Three bounds, and all three come from the model rather than the graph:
 *
 *  * **A multiple of 16.** This model works in 16-pixel patches, and a size that is not one
 *    leaves a half patch at the edge. Every bound below is.
 *  * **An edge between 1024 and 2560.** 1024×1024 is the smallest size this model draws
 *    natively (about a megapixel) and 2560 the longest edge it renders best at. The floor
 *    is a side rather than an area because a short edge is what makes a picture mush; a
 *    small request is raised rather than drawn as noise.
 *  * **An area between 1024×1024 and 2048×2048** (1,048,576 to 4,194,304 pixels). The
 *    model's own documented range, in megapixels: about 1 to 4.2. Sides may reach 2560
 *    while the total stays inside it — 2560×1600 is 4.1 Mpx and fine. Larger is a
 *    resolution this machine was never asked for; it is scaled down keeping the caller's
 *    shape, so the picture arrives instead of failing as an allocation error.
 *
 * What changed on 8 Dec: the renderer no longer dies when its vision is overloaded, it
 * just works slower, and the operator measured this range as Krea 2's own. The old bounds
 * — 480 to 2048 on a side, 1.4 Mpx — were this machine's guess.
 */
export const STEP = 16;
export const MIN_SIDE = 1024;
export const MAX_SIDE = 2560;
export const MIN_AREA = 1024 * 1024;
export const MAX_AREA = 2048 * 2048;
/** "4.2 Mpx": the ceiling said the way a person would, for the tool's own words. */
export const MAX_AREA_LABEL = `${(MAX_AREA / 1e6).toFixed(1)} Mpx`;
/** "1.0 Mpx": the floor, the same way. */
export const MIN_AREA_LABEL = `${(MIN_AREA / 1e6).toFixed(1)} Mpx`;

export function fitSize(width, height) {
  const asked = Number(width);
  const askedHeight = Number(height);
  if (!Number.isFinite(asked) || !Number.isFinite(askedHeight) || asked <= 0 || askedHeight <= 0) return null;
  const snap = (n) => Math.max(STEP, Math.round(n / STEP) * STEP);
  let w = snap(asked);
  let h = snap(askedHeight);

  // Up to the floor *keeping the shape*: a 720×1080 request is below the range and becomes
  // 1024×1536, not a square. An extreme shape (a 32:1 strip) then hits the longest-edge
  // cap instead, because no size satisfies both.
  const shortSide = Math.min(w, h);
  if (shortSide < MIN_SIDE) {
    const scale = MIN_SIDE / shortSide;
    w = Math.ceil((w * scale) / STEP) * STEP;
    h = Math.ceil((h * scale) / STEP) * STEP;
  }
  w = Math.min(MAX_SIDE, Math.max(MIN_SIDE, w));
  h = Math.min(MAX_SIDE, Math.max(MIN_SIDE, h));

  if (w * h > MAX_AREA) {
    // Down, and rounded down for the same reason: rounding up from the scale lands back over
    // the limit. The loop is the last few pixels of that.
    const scale = Math.sqrt(MAX_AREA / (w * h));
    w = Math.max(MIN_SIDE, Math.floor((w * scale) / STEP) * STEP);
    h = Math.max(MIN_SIDE, Math.floor((h * scale) / STEP) * STEP);
    while (w * h > MAX_AREA && (w > MIN_SIDE || h > MIN_SIDE)) {
      if (w >= h && w > MIN_SIDE) w -= STEP;
      else if (h > MIN_SIDE) h -= STEP;
      else break;
    }
  }
  return { width: w, height: h };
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
  if (!field) return false;
  node.inputs[field] = String(prompt);
  return true;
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
  const source = linked(graph, sampler.inputs?.noise_seed);
  if (source?.inputs && typeof source.inputs.seed === 'number') {
    source.inputs.seed = seed;
    return;
  }
  sampler.inputs.noise_seed = seed;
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
function writeSize(graph, sampler, size) {
  const source = linked(graph, sampler.inputs?.latent_image);
  if (source?.class_type === 'EmptyLatentImage' && source.inputs) {
    source.inputs.width = size.width;
    source.inputs.height = size.height;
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
  let upId = null;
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
    if (UPSCALERS.includes(node.class_type)) {
      upId = id;
      ref = node.inputs?.image;
      continue;
    }
    break;
  }
  return { base: ref, upId, joinId, maskId };
}

/**
 * Turn the template into the graph for one attempt.
 *
 * The copy is what Synapse owns; the template is never edited in place. Four things happen
 * here, and each is an edit to the copy rather than a rewrite of the graph:
 *
 *  * the prompt, seed and size are written where the sampler reads them;
 *  * the picture's tail is re-pointed at the stages this render asked for (upscale, the
 *    colour key), and the stages it did not ask for are left unreachable — ComfyUI runs only
 *    what the output needs, so an unused upscaler costs nothing;
 *  * every LORA row is turned off unless this render asked for them;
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
    keepWarm = true,
    transparent = false,
    upscale = false,
    loras = false,
    key,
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
    const source = linked(patched, sampler.inputs?.latent_image);
    const size =
      fitSize(width, height) ??
      (source?.class_type === 'EmptyLatentImage' ? fitSize(source.inputs?.width, source.inputs?.height) : null);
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

  if (prefix) {
    for (const node of Object.values(patched)) {
      if (!SAVERS.includes(node?.class_type) || !node.inputs) continue;
      const field = Object.keys(node.inputs).find((k) => /prefix/i.test(k));
      if (field) node.inputs[field] = prefix;
    }
  }

  // The editor's "Toggle All" is a canvas button that flips each row's `on` flag; the API has
  // no button, but the flag is an input, so asking for LORAs is the same edit here. Nothing
  // is switched off: the template is the operator's file and a workflow named for this tool
  // has its rows off until they turn one on. A row with no file named is never switched on.
  if (loras === true) {
    for (const node of Object.values(patched)) {
      if (!node?.inputs) continue;
      for (const [name, row] of Object.entries(node.inputs)) {
        if (!/^lora_\d+$/i.test(name) || !row || typeof row !== 'object' || !('on' in row)) continue;
        if (String(row.lora || '').trim()) row.on = true;
      }
    }
  }

  // The picture's path: base -> [upscale] -> [key] -> the nodes that consume it. Rewiring
  // rather than removing is deliberate — a stage nobody is pointed at is never executed.
  const consumers = Object.values(patched).filter(
    (n) => n?.inputs && Array.isArray(n.inputs.images) && (SAVERS.includes(n.class_type) || PREVIEWS.includes(n.class_type)),
  );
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
    const { upId, joinId, maskId } = tails[0];
    if (upscale && !upId) {
      throw new Error(
        'This workflow has no upscaler. Export it with the upscale group enabled, or call again ' +
          'without `upscale`.',
      );
    }

    let source = base;
    if (upscale) {
      patched[upId].inputs = patched[upId].inputs || {};
      patched[upId].inputs.image = base;
      source = [upId, 0];
    }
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
  if (keepWarm) {
    for (const node of Object.values(patched)) {
      for (const k of UNLOAD_SWITCHES) {
        if (node?.inputs && node.inputs[k] === true) node.inputs[k] = false;
      }
    }
  }

  return patched;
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Run one attempt and put the file in the project.
 *
 * Returns { ok, file, bytes, elapsedMs, why }: `file` is the path inside the
 * project, which is what the model opens. A failure comes back as a sentence, not
 * an exception, because it is the model that has to decide what to do next.
 */
export async function renderImage(cfg, call, { projectDir, templateFile }) {
  const base = String(cfg.url || '').replace(/\/+$/, '');
  if (!base) return { ok: false, why: 'No ComfyUI address is configured for the image tool.' };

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

  const size = fitSize(call.width, call.height);
  const job = jobName(projectDir);
  const prefix = jobPrefix(job);
  const timeoutMs = Math.max(10, Number(cfg.timeoutSec) || 300) * 1000;
  const started = Date.now();
  // The seed is this run's own record: an attempt that came out well can be asked
  // for again by number, and two attempts that share a seed are the same picture.
  const asked = call.seed === undefined || call.seed === null || call.seed === '' ? NaN : Number(call.seed);
  const seed = Number.isFinite(asked) && asked >= 0 ? Math.floor(asked) : Math.floor(Math.random() * 2 ** 48);

  let graph;
  try {
    graph = buildGraph(template, {
      prompt: call.prompt,
      negative: call.negative,
      seed,
      width: size?.width,
      height: size?.height,
      prefix,
      keepWarm: cfg.keepWarm !== false,
      transparent: call.transparent === true,
      upscale: call.upscale === true,
      loras: call.loras === true,
      key: call.key,
    });
  } catch (err) {
    // The graph was refused before anything was rendered: the sentence is the model's,
    // telling it what to change — a template fault is still not its fault, so no retry.
    return { ok: false, why: err.message };
  }

  const res = await fetch(`${base}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: graph, client_id: 'synapse-imagegen' }),
    // A renderer that accepts the connection and then says nothing must not hold the
    // model's turn open until the engine gives up on it.
    signal: AbortSignal.timeout(30_000),
  }).catch((err) => ({ ok: false, status: 0, json: async () => ({ error: err.message }) }));

  const body = await res.json().catch(() => ({}));
  if (!res.ok || (body.node_errors && Object.keys(body.node_errors).length)) {
    const detail = JSON.stringify(body.node_errors ?? body).slice(0, 600);
    return { ok: false, why: `ComfyUI refused the graph (${res.status}): ${detail}` };
  }
  const id = body.prompt_id;

  let entry = null;
  while (Date.now() - started < timeoutMs) {
    await sleep(1200);
    const history = await fetch(`${base}/history/${id}`, { signal: AbortSignal.timeout(15_000) })
      .then((r) => r.json())
      .catch(() => ({}));
    if (history[id]) { entry = history[id]; break; }
  }
  const elapsedMs = Date.now() - started;
  if (!entry) return { ok: false, why: `ComfyUI produced no result in ${Math.round(elapsedMs / 1000)}s.`, elapsedMs };
  if ((entry.status?.status_str ?? 'success') !== 'success') {
    const said = (entry.status?.messages ?? []).map((m) => JSON.stringify(m)).join(' ').slice(0, 600);
    return { ok: false, why: `The render failed in ComfyUI: ${said || 'no reason given'}`, elapsedMs };
  }

  const saved = findSaved(cfg, prefix);
  if (!saved) {
    return {
      ok: false,
      why:
        `The graph ran, but no file appeared for "${prefix}*". Point the image tool at ComfyUI's output ` +
        'folder, or give the save node a filename prefix the tool can set.',
      elapsedMs,
    };
  }

  // Into the project, where the model is allowed to read and the operator expects it.
  let dest = '';
  try {
    const art = ensureArt(projectDir);
    dest = freePath(art, job);
    fs.copyFileSync(saved.file, dest);
  } catch (err) {
    return { ok: false, why: `The picture was made but could not be copied into the project: ${err.message}`, elapsedMs };
  }

  // The file is the authority on the size: after an upscale the graph's model decides how
  // much bigger, and a reply that repeats the request would be a claim about somebody
  // else's upscaler.
  const actual = pngSize(saved.file);
  const notes = [sizeNote(call.width, call.height, size)];
  if (call.upscale === true) {
    notes.push(actual ? `The upscaler doubled it to ${actual.width}×${actual.height}.` : 'The upscaler ran.');
  }
  return {
    ok: true,
    file: dest,
    source: saved.file,
    bytes: saved.bytes,
    seed,
    elapsedMs,
    // What the picture actually is, and whether it is not what was asked for.
    size: actual ?? size,
    note: notes.filter(Boolean).join(' '),
  };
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
 * The newest file this attempt wrote.
 *
 * Some save nodes report their output in /history and some report nothing at all,
 * so the name is the record: every attempt carries its own prefix, which makes the
 * folder scan unambiguous even while other renders are landing beside it.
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
