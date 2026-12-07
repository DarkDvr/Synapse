// The image tool's brain: turn a prompt into a ComfyUI graph, run it, and bring the
// picture into the project. The MCP shell beside it (src/mcp/imagegen-server.js)
// only speaks JSON-RPC; everything that can be reasoned about lives here.
//
// Three rules shape this file:
//
//  * The graph is the operator's, not Synapse's. It is an API-format export kept in
//    data\comfy, it carries __PROMPT__ / __NEG__ / __SEED__, and every run works on a
//    copy — a template is never edited in place. Synapse ships the machinery and
//    names no model of its own (AGENTS.md, rule 2).
//  * The provider is the authority on what is on the card. Whether a render may run
//    is answered by the engine's own /v1/models, never by a guess about free VRAM.
//  * One job, one prefix. ComfyUI's save counters are shared across runs, and some
//    save nodes report nothing back, so the file is found by the name we gave it.
import fs from 'node:fs';
import path from 'node:path';

/** EmptyLatentImage we inject to choose a size, instead of the template's own chain. */
const LATENT_ID = 'synapse_latent';

const SAMPLERS = ['KSamplerAdvanced', 'KSampler'];
const SAVERS = ['SaveImage', 'SaveImageKJ'];
const UNLOAD_SWITCHES = ['unload_all_models', 'offload_model', 'offload_cache'];

/**
 * The colour a transparent render keys out: white, with a little tolerance, because a
 * picture's "white" is never quite 255 — and a subject with white highlights loses
 * them anyway. `MaskFromColor+` marks the matched pixels, and `JoinImageWithAlpha`
 * inverts what it is given, so the two meet with no node between them (measured
 * against comfyui_essentials/mask.py and comfy_extras/nodes_compositing.py).
 */
const KEY_COLOUR = { red: 255, green: 255, blue: 255 };
const KEY_THRESHOLD = 16;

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
  return (
    `Size capped to ${fitted.width}×${fitted.height}: you asked for ${w}×${h}, and this workflow's ` +
    `largest is 1440×960 (${MAX_AREA_LABEL}). It kept your shape and came down to fit.`
  );
}

/**
 * The size the sampler is asked for, or null when the template's own choice stands.
 *
 * Bounded by area as well as by side, and the area is the workflow's own ceiling: the High
 * Resolution branch of this graph produces 1440×960 (and 960×1440), which is 1,382,400
 * pixels. Anything larger is a resolution ComfyUI was never asked for here, and its failure
 * is an allocation error that reads like a bug rather than a request that was too big. So an
 * oversized request is scaled down to the aspect the caller asked for: the shape survives,
 * the failure does not.
 */
export const MAX_SIDE = 2048;
export const MAX_AREA = 1440 * 960;
/** "1.4 Mpx": the ceiling said the way a person would, for the tool's own words. */
export const MAX_AREA_LABEL = `${(MAX_AREA / 1e6).toFixed(1)} Mpx`;

export function fitSize(width, height) {
  const asked = Number(width);
  const askedHeight = Number(height);
  if (!Number.isFinite(asked) || !Number.isFinite(askedHeight) || asked <= 0 || askedHeight <= 0) return null;
  const snap = (n) => Math.min(MAX_SIDE, Math.max(256, Math.round(n / 8) * 8));
  let w = snap(asked);
  let h = snap(askedHeight);
  const area = w * h;
  if (area > MAX_AREA) {
    // Rounded down, not to nearest: rounding up from the scale lands back over the limit,
    // which is the whole point of having one. The loop is the last few pixels of that.
    const down = (n) => Math.min(MAX_SIDE, Math.max(256, Math.floor(n / 8) * 8));
    const scale = Math.sqrt(MAX_AREA / area);
    w = down(w * scale);
    h = down(h * scale);
    while (w * h > MAX_AREA && w > 256 && h > 256) {
      if (w >= h) w -= 8;
      else h -= 8;
    }
  }
  return { width: w, height: h };
}

/**
 * Turn the template into the graph for one attempt.
 *
 * `width`/`height` skip the template's aspect logic entirely: the sampler's latent
 * input is repointed at one EmptyLatentImage of our own, so a graph that picks a
 * shape through twenty boolean nodes still takes a size from us.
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

  const size = fitSize(width, height);
  const samplers = Object.entries(patched).filter(([, n]) => SAMPLERS.includes(n?.class_type));
  if (size && samplers.length === 1) {
    const [, sampler] = samplers[0];
    sampler.inputs = sampler.inputs || {};
    const lid = freeId(patched, LATENT_ID);
    sampler.inputs.latent_image = [lid, 0];
    patched[lid] = {
      class_type: 'EmptyLatentImage',
      inputs: { width: size.width, height: size.height, batch_size: 1 },
    };
  }

  // The template's own shape switches are deliberately not exposed: a requested size
  // replaces the sampler's latent outright, so the chain that reads them is pruned and
  // setting them would be a second answer to a question already answered. Resolution is
  // the one authority; the workflow keeps its switches for the operator's own use.

  if (prefix) {
    for (const node of Object.values(patched)) {
      if (!SAVERS.includes(node?.class_type) || !node.inputs) continue;
      const key = Object.keys(node.inputs).find((k) => /prefix/i.test(k));
      if (key) node.inputs[key] = prefix;
    }
  }

  // Transparency, when asked for: the picture's background is keyed out by colour and
  // the save node writes RGBA instead of RGB. It is a colour key, not a model — free
  // and instant, and wrong for any background that is not plain.
  if (transparent) {
    for (const node of Object.values(patched)) {
      if (!SAVERS.includes(node?.class_type) || !node.inputs?.images) continue;
      const source = node.inputs.images;
      const keyId = freeId(patched, 'synapse_key');
      const alphaId = freeId(patched, 'synapse_alpha');
      patched[keyId] = {
        class_type: 'MaskFromColor+',
        inputs: { image: source, ...KEY_COLOUR, threshold: KEY_THRESHOLD },
      };
      patched[alphaId] = {
        class_type: 'JoinImageWithAlpha',
        inputs: { image: source, alpha: [keyId, 0] },
      };
      node.inputs.images = [alphaId, 0];
    }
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

/** The name this attempt's picture will carry: `Synapse/job-<id>_00001_.png`. */
export function jobPrefix(job) {
  return `Synapse/${job}_`;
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
  const job = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const prefix = jobPrefix(job);
  const timeoutMs = Math.max(10, Number(cfg.timeoutSec) || 300) * 1000;
  const started = Date.now();
  // The seed is this run's own record: an attempt that came out well can be asked
  // for again by number, and two attempts that share a seed are the same picture.
  const asked = call.seed === undefined || call.seed === null || call.seed === '' ? NaN : Number(call.seed);
  const seed = Number.isFinite(asked) && asked >= 0 ? Math.floor(asked) : Math.floor(Math.random() * 2 ** 48);

  const graph = buildGraph(template, {
    prompt: call.prompt,
    negative: call.negative,
    seed,
    width: size?.width,
    height: size?.height,
    prefix,
    keepWarm: cfg.keepWarm !== false,
    transparent: call.transparent === true,
  });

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
  const destDir = path.join(projectDir, '.project', 'art');
  const dest = path.join(destDir, `${job}.png`);
  try {
    fs.mkdirSync(destDir, { recursive: true });
    fs.copyFileSync(saved.file, dest);
  } catch (err) {
    return { ok: false, why: `The picture was made but could not be copied into the project: ${err.message}`, elapsedMs };
  }

  return {
    ok: true,
    file: dest,
    source: saved.file,
    bytes: saved.bytes,
    seed,
    elapsedMs,
    // What the picture actually is, and whether it is not what was asked for.
    size,
    note: sizeNote(call.width, call.height, size),
  };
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
