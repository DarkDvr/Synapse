// The image tool: a model writes a prompt, ComfyUI renders it, and the picture
// lands in the project where the model can look at it.
//
// This server is deliberately thin. The graph work is in src/imagegen.js; here we
// only answer JSON-RPC, note what the card holds, and phrase the result for a model to read.
//
// Before a batch Glia is force-stopped if it has a local model loaded, then its same
// profile is loaded back after the batch unless Keep Warm defers it. No state of Glia
// refuses a render, and Synapse never stops ComfyUI for a later local turn: Glia handles
// its own memory allocation.
// Any model may use the tool; the Architect and Designer roles are the only ones told it
// exists (src/plans.js).
//
// stdout carries JSON-RPC and nothing else. All logging goes to stderr.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, PROJECTS_ROOT, CONFIG_FILE, IMAGE_WORKFLOW_FILE, IMAGE_EDIT_WORKFLOW_FILE } from '../paths.js';
import {
  renderImage,
  resolveReferences,
  promptNeedsCoach,
  PROMPT_COACH,
  askedForTransparency,
  TRANSPARENCY_NOTE,
  askedForKey,
  KEY_COLOUR_NOTE,
  parseLoras,
  parseEditResolution,
  EDIT_MAX_SIDE,
  EDIT_MAX_PIXELS,
} from '../imagegen.js';
import { freeComfy, waitForComfy, restartComfy } from '../imagegen/launch.js';
import { createBatchQueue } from '../imagegen/queue.js';
import { runImageBatch } from '../imagegen/batch.js';
import {
  loadedModels,
  releaseHost,
  restoreHost,
} from '../imagegen/engine-release.js';
import {
  booleanArgSchema,
  normalizeBooleanArguments,
  normalizeCreateModel,
  workflowForCreateModel,
  DEFAULT_CREATE_MODEL,
} from '../imagegen/args.js';
import { HEAVY_RESOURCES } from '../resource-arbiter.js';
import { postLongJson, postError } from '../imagegen/control-post.js';

// The MCP process is separate: if it dies, no finally runs. Its lease is therefore
// short and renewed while the batch is alive. A crashed or frozen process loses its
// claim within five minutes instead of two hours; a live one keeps it across long renders.
const RESOURCE_HOLD_MS = 5 * 60 * 1000;
const RESOURCE_RENEW_MS = 60 * 1000;

const PROTOCOL_VERSION = '2024-11-05';
const PROJECT_ROOT = path.resolve(process.cwd());
const IN_PROJECT = PROJECT_ROOT.toLowerCase().startsWith(`${path.resolve(PROJECTS_ROOT).toLowerCase()}${path.sep}`);
// The engine starts this server with the project as its working directory. A process
// whose cwd is inside a folder keeps that folder undeletable on Windows, so step out
// after taking the path the tool needs; it holds nothing of the project after this.
try { process.chdir(DATA_DIR); } catch { /* the harness folder exists; nothing to do */ }

const LORAS_SCHEMA = {
  type: 'array',
  items: { type: 'string' },
  description:
    'LoRAs for this render, each as "name:strength" — for example ' +
    '"NS\\Krea2\\my-lora.safetensors:0.8". The name must be the exact full relative entry ' +
    'the renderer lists, folder and file extension included; never shorten it to the stem. ' +
    'limit: 4 — the first four are used and any after that are ignored. Every render starts ' +
    'with no LoRAs, so list the ones this picture needs on each call. Strength is a number ' +
    'from -10 to 10. The name is not checked here. Use only when the operator asked for ' +
    'specific LoRAs.',
};

const TOOL = {
  name: 'imagegen_create',
  description:
    'Render one image from a written prompt with the local image model, and save it into this ' +
    "project's .project/art/ folder. The chat shows a picture from a markdown link, so to show " +
    'this one, link the path it was saved to — no copy to .project/shots is needed. One call is one ' +
    'attempt: it returns the file path, and you ' +
    'open that file and look at the picture before deciding anything. A picture that is not right ' +
    'is usually the prompt, not the model — change what the prompt says, call again, and look ' +
    'again. Do not describe an image you have not opened, and do not assume two attempts with the ' +
    'same seed differ: pass a new seed, or leave it out, to get a different picture. Rendering ' +
    'takes a minute or two per picture. Up to three image calls in one step are queued into one ' +
    'batch, render one after another, and their results come back in the same step — queue them rather ' +
    'than asking for one at a time. It makes ' +
    'a new picture from a prompt: it cannot change a picture that already exists — that is ' +
    '`imagegen_edit`, which takes the pictures and a prompt. `transparent: true` keys out a plain ' +
    'background, and `key` names that colour; the prompt must ask for that colour, and never the ' +
    "subject's own. Use either of those only when the operator asked for a cut-out. `loras` takes a list " +
    'of `name:strength` entries (limit: 4) for LoRAs on this render; the name must be the full relative ' +
    'entry the renderer lists, folder and file extension included — for example ' +
    '`NS\\Krea2\\my-lora.safetensors:0.8` — never a shortened stem. Every render starts with none, so ' +
    'list them again when a picture needs them, and only if the operator asked. Only the Architect and ' +
    'the Designer are told this tool exists; if you are neither, leave it alone. The ' +
    '`image-prompting` skill carries the craft of writing these prompts; a thin prompt also gets ' +
    'the short version back in the reply.',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description:
          'What the picture should be, in plain prose: subject, pose or arrangement, style, ' +
          'lighting and background. It is sent to the image model as written, so be specific ' +
          'about the parts that matter and leave out anything you do not care about.',
      },
      transparent: booleanArgSchema(
          'Cut the background out and save a transparent PNG. Keyed by colour, not understood: the ' +
          'background has to be a plain colour the key can match, and the subject must not be that ' +
          'colour or it is cut away too. White unless `key` says otherwise.',
      ),
      key: {
        type: 'string',
        description:
          'The background colour to cut when `transparent` is true: white, black, grey, or six hex ' +
          'digits like #101010. Only useful if the prompt actually asks for that solid background — ' +
          'the key removes pixels, not intentions.',
      },
      loras: LORAS_SCHEMA,
      width: {
        type: 'integer',
        description:
          'Pick one of these resolutions — or its mirror — and pass its width and height: ' +
          '1440×1440, 1440×1800, 1216×2160, 1440×2160. These are the shapes this workflow is built ' +
          'for, so a size you invent is snapped to the nearest one (the reply says which) and the ' +
          'work you did choosing it is wasted.',
      },
      height: {
        type: 'integer',
        description:
          'The height of the resolution you picked: 1440×1440, 1440×1800, 1216×2160, 1440×2160, ' +
          'or the mirror that turns it portrait. Portrait stays portrait; anything else is ' +
          'snapped to the nearest of these.',
      },
      seed: {
        type: 'integer',
        description:
          'The seed this attempt ran with. Leave it out for a fresh one, or pass the seed you were ' +
          'given to reproduce that exact picture.',
      },
      model: {
        type: 'string',
        default: DEFAULT_CREATE_MODEL,
      },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
};

/**
 * The second tool: changing a picture instead of drawing one.
 *
 * It is a separate tool rather than a flag on the first because it is a different job with a
 * different contract — the first path is the baseline and the rest are references, and the
 * prompt has to name them by number. A flag would hide that in an argument description; a
 * tool name is what a model picks by.
 */
const EDIT_TOOL = {
  name: 'imagegen_edit',
  description:
    'Change a picture that already exists, and save the result into this project\'s .project/art/ folder. ' +
    'The FIRST path is the baseline — the picture being changed, always. Up to four paths after it are ' +
    'references: other pictures whose subject, material or setting should be borrowed, one thing each. ' +
    'The prompt names them by their number in angle brackets — `<image1>` is the baseline, `<image2>` the ' +
    'second file you passed, `<image3>` the third — because those tokens are what the renderer reads. A ' +
    'prompt that says "the snail" when the snail is in the second picture is asking it to invent one. ' +
    'Compose freely: "the dress from <image2>, the shoes from <image3>, the room from <image4>" is one edit. ' +
    'Say what changes, and nothing else: everything you do not mention is kept exactly as `<image1>` has it, ' +
    'so listing the chair, the table and the walls costs words and buys nothing. The one thing worth naming ' +
    'is style and light — an object brought in from another picture arrives with its own, and an edit that ' +
    'does not say otherwise lands it under the baseline\'s shadow looking pasted in. So say it: "the pendant ' +
    'from <image2>, lit by <image1>\'s light and in its palette" is the sentence that makes one picture out ' +
    'of two. That is also why an edit beats a fresh render for "same picture, one thing different". ' +
    'Leave width and height out to keep the input image\'s own resolution; pass both together only when ' +
    'a custom output resolution is needed. A custom output is capped at 2560 pixels on either side and ' +
    'about 4.2 megapixels. `loras` takes the same optional list as `imagegen_create`: up to four ' +
    'name:strength entries, cleared at the start of every edit, and used only when the operator asked ' +
    'for specific LoRAs. One call is one attempt: open the file ' +
    'it returns and look at the picture before deciding anything, and change the prompt rather than the ' +
    'seed when it is wrong. A render takes a few minutes — more with several references. Up to three ' +
    'image calls in one step are queued into one batch, render one after another, and their results ' +
    'come back in the same step. Only the Architect and ' +
    'the Designer are told this tool exists; if you are neither, leave it alone.',
  inputSchema: {
    type: 'object',
    properties: {
      images: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: 5,
        description:
          'The pictures this edit may use, as paths inside this project (relative to it): the first is the ' +
          'baseline that changes, then up to four references. Each one after the first is named <image2>, ' +
          '<image3>, and so on, in the order you pass it.',
      },
      prompt: {
        type: 'string',
        description:
          'What to change, in plain prose, naming every picture by its bracketed number: "Put the snail ' +
          'from <image2> at the right edge, lit by <image1>\'s light and in its palette." Say nothing about ' +
          'what should stay — unmentioned is kept — except the style and the light, which you name so that ' +
          'anything brought in from another picture is not pasted in under its own lighting.',
      },
      width: {
        type: 'integer',
        description:
          'The custom output width in pixels. Pass width and height together only when a custom output ' +
          "resolution is needed; leave both out to keep the input image's own resolution. Up to " +
          `${EDIT_MAX_SIDE} pixels on either side and ${EDIT_MAX_PIXELS.toLocaleString('en-US')} pixels ` +
          'in total (for example 2048×2048). There is no preset list: a reasonable value is used as given.',
      },
      height: {
        type: 'integer',
        description:
          'The custom output height in pixels. Pass with width when a custom output resolution is needed; ' +
          "leave both out to keep the input image's own resolution. Same limit: " +
          `${EDIT_MAX_SIDE} pixels per side and ${EDIT_MAX_PIXELS.toLocaleString('en-US')} in total.`,
      },
      seed: {
        type: 'integer',
        description:
          'The seed this attempt ran with. Leave it out for a fresh one, or pass the seed you were given ' +
          'to reproduce that exact edit.',
      },
      loras: LORAS_SCHEMA,
    },
    required: ['images', 'prompt'],
    additionalProperties: false,
  },
};

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
const result = (id, payload) => send({ jsonrpc: '2.0', id, result: payload });
const toolPayload = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });
const toolText = (id, text, isError = false) => result(id, toolPayload(text, isError));

function readConfig() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return cfg?.imagegen && typeof cfg.imagegen === 'object' ? cfg.imagegen : null;
  } catch {
    // No config, or not JSON: the caller is told the tool is switched off, which is
    // the same thing from its side.
    return null;
  }
}

/**
 * Where the harness answers. Read from the config rather than assumed: the port is a
 * setting, and a machine that moved it would otherwise have a tool that can never ask for
 * permission — which reads as "the card never appears".
 */
function controlUrl() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return `http://127.0.0.1:${Number(cfg?.server?.port) || 8700}`;
  } catch {
    // No readable config: the default port is the best guess left, and being wrong here
    // produces a clear "could not ask the harness" instead of a silent hang.
    return 'http://127.0.0.1:8700';
  }
}

const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;
const BATCH_QUIET_MS = 500;
const BATCH_MAX_WAIT_MS = 2000;

// A batch takes one permission for up to three tool calls. The count lets the card say
// "3 images" instead of "one image". The first job's prompt names the batch; all three
// tool rows are already in the chat beside the card.
const batchOps = {
  loadedModels: (engine) => loadedModels(engine),
  recoverRenderer: (cfg, { claim } = {}) => {
    if (claim?.revoked) {
      return { ok: false, cancelled: true, why: 'the image batch was stopped and its RAM and VRAM reservation was released' };
    }
    return restartComfy(cfg, {
      log: {
        info: (line) => process.stderr.write(`${line}\n`),
      },
      claim,
    });
  },

  ask: async ({ jobs, freeing }) => {
    const first = jobs[0];
    const editing = first.editing;
    const about = editing
      ? `edit ${path.basename(String(first.args.images[0]))}` +
        (first.args.images.length > 1
          ? ` + ${first.args.images.length - 1} reference${first.args.images.length > 2 ? 's' : ''}`
          : '')
      : '';
    let why = [about, first.prompt.slice(0, editing ? 80 : 120)].filter(Boolean).join(': ');
    if (freeing) why += ' (the loaded local model will be unloaded first)';
    const marks = [
      first.args.transparent === true && 'cut-out',
      first.args.transparent === true && first.args.key && `keying ${first.args.key}`,
    ].filter(Boolean);
    const res = await postLongJson(
      `${controlUrl()}/api/imagegen/use`,
      {
        why: why + (marks.length ? ` - ${marks.join(', ')}` : ''),
        directory: PROJECT_ROOT,
        count: jobs.length,
      },
      // Long, because this request stays open while the operator reads the card — but not
      // infinite: a card nobody answers must end with a sentence, not a hung turn.
      { signal: AbortSignal.timeout(10 * 60_000) },
    );
    return JSON.parse(res.text);
  },

  // The whole batch owns RAM+VRAM from before Glia is unloaded until after its model is
  // restored (or the batch fails trying). The server's arbiter may keep this POST waiting
  // in line; a close/cancel removes this request, and the opaque token is the only way to
  // release a grant. No other project's active turn is stopped to make room.
  acquireResources: async (_cfg, jobs) => {
    try {
      const res = await postLongJson(
        `${controlUrl()}/api/resources/request`,
        {
          resources: HEAVY_RESOURCES,
          holdMs: RESOURCE_HOLD_MS,
          waitMs: 6 * 60 * 60 * 1000,
          owner: {
            kind: 'imagegen',
            label: `${path.basename(PROJECT_ROOT)} image tool`,
            dir: PROJECT_ROOT,
            reason: jobs.length === 1 ? 'render one picture' : `render ${jobs.length} pictures`,
          },
        },
        { signal: AbortSignal.timeout(6 * 60 * 60 * 1000 + 60_000) },
      );
      let answer = {};
      try { answer = JSON.parse(res.text); } catch { /* a proxy's HTML error is reported as HTTP below */ }
      if (!res.ok || answer?.ok !== true) {
        return {
          ok: false,
          why: answer?.reason || answer?.error || `The resource arbiter refused the request (HTTP ${res.status}).`,
        };
      }
      answer.revoked = false;
      let heartbeat = null;
      const renewLease = async ({ quiet = false } = {}) => {
        if (answer.revoked) return { active: false, revoked: true };
        try {
          const renewed = await fetch(`${controlUrl()}/api/resources/renew`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: answer.token, holdMs: RESOURCE_HOLD_MS }),
            signal: AbortSignal.timeout(10_000),
          });
          const status = await renewed.json().catch(() => ({}));
          if (!renewed.ok || status?.renewed !== true) {
            // The arbiter refuses a token it revoked. The operator stopping the
            // renderer ends this batch's claim; do not keep renewing or rendering.
            answer.revoked = true;
            if (heartbeat) clearInterval(heartbeat);
            const why = status?.reason || `HTTP ${renewed.status}`;
            process.stderr.write(`imagegen: RAM/VRAM lease ended (${why})\n`);
            return { active: false, revoked: true, why };
          }
          return { active: true, revoked: false };
        } catch (err) {
          if (!quiet) process.stderr.write(`imagegen: could not renew RAM/VRAM lease: ${err.message}\n`);
          return { active: false, revoked: false, unknown: true, why: err.message };
        }
      };
      heartbeat = setInterval(() => { void renewLease(); }, RESOURCE_RENEW_MS);
      heartbeat.unref?.();
      // A render that loses its renderer asks now instead of waiting for the next
      // minute's heartbeat: an operator Stop revoked this token, so no auto-restart.
      answer.refreshLease = () => renewLease({ quiet: true });
      answer.stopHeartbeat = () => { if (heartbeat) clearInterval(heartbeat); };
      return answer;
    } catch (err) {
      return { ok: false, why: `The resource arbiter could not be reached: ${postError(err)}` };
    }
  },

  releaseResources: async (claim) => {
    if (!claim?.token) return;
    try { claim.stopHeartbeat?.(); } catch { /* timer already gone */ }
    await fetch(`${controlUrl()}/api/resources/release`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: claim.token, why: 'image batch finished' }),
    }).catch(() => {});
  },

  releaseHost: (engine) => releaseHost(engine),
  startRenderer: async (_cfg, { claim } = {}) => {
    if (claim?.revoked) {
      return { ok: false, cancelled: true, why: 'The image batch was stopped and its RAM and VRAM reservation was released.' };
    }
    try {
      const res = await fetch(`${controlUrl()}/api/imagegen/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(20_000),
      });
      const answer = await res.json().catch(() => ({}));
      if (!res.ok || answer?.ok === false) {
        return { ok: false, why: answer?.why || `The renderer could not be started (HTTP ${res.status}).` };
      }
      return answer;
    } catch (err) {
      return { ok: false, why: `The renderer could not be started: ${postError(err)}` };
    }
  },
  waitForComfy: (url, sec, { claim } = {}) => waitForComfy(url, sec, { claim }),

  render: async (job, { warm, claim } = {}) => {
    const templateFile = String(
      job.editing
        ? job.cfg.editWorkflow || IMAGE_EDIT_WORKFLOW_FILE
        : workflowForCreateModel(job.args.model, job.cfg.workflow || IMAGE_WORKFLOW_FILE),
    );
    if (job.editing && !fs.existsSync(templateFile)) {
      return {
        ok: false,
        why:
          'This harness has no edit workflow: the image tool can draw pictures here, but nothing is set up to ' +
          'change one. Tell the operator that the edit workflow is missing; do not pretend a render is an edit.',
      };
    }
    return renderImage(
      { ...job.cfg, keepWarm: warm },
      { ...job.args, prompt: job.prompt, mode: job.editing ? 'edit' : 'create' },
      { projectDir: PROJECT_ROOT, templateFile, claim },
    );
  },

  restoreHost: (engine, model) => restoreHost(engine, model),

  // Runs once after the imagegen jobs finish, never when a local turn starts.
  freeRenderer: async (url) => {
    const done = await freeComfy(url);
    if (!done?.ok) throw new Error(done?.why || 'The renderer could not be freed.');
  },

  log: (line) => process.stderr.write(line),
};

function batchPermissionText(allowed) {
  return `${allowed?.reason || 'The operator did not allow an image render.'} Carry on without the picture.`;
}

function batchFailureText(failure) {
  if (failure?.stage === 'stopped') {
    return failure.why || 'The image batch was stopped.';
  }
  if (failure?.stage === 'unload') {
    return `${failure.why || 'The local model could not be unloaded.'} The render was not started.`;
  }
  if (failure?.stage === 'start') {
    return (
      `ComfyUI was started but did not answer within ${Math.round(Number(failure.waitedMs || 0) / 1000)}s. ` +
      'It may still be loading — give it a minute and call again.'
    );
  }
  if (failure?.stage === 'resources') {
    return `The render did not start: ${failure.why || 'the resource arbiter did not grant RAM and VRAM.'}`;
  }
  return 'The render was not started.';
}

function batchHandoff({ released, restore }, count) {
  if (!released?.released) return '';
  if (restore?.deferred) {
    return (
      `\nThe local model ${released.models[0]} was unloaded for the batch and left unloaded because the image model ` +
      'was kept warm. Synapse will not stop ComfyUI to make room; Glia allocates memory for the next local turn.'
    );
  }
  const model = released.models[0];
  const unload = seconds(released.unloadMs);
  const settleMs = Number(released.settleMs) || 0;
  const settle = settleMs ? `; Synapse waited ${seconds(settleMs)} for its memory to clear` : '';
  const load = seconds(restore?.loadMs);
  const total = seconds(released.unloadMs + settleMs + restore?.loadMs);
  const many = count > 1;
  if (restore?.ok) {
    if (many) {
      return (
        `\nThe local model ${model} was unloaded once for the batch of ${count} calls (${unload})${settle}, ` +
        `and it was loaded back once (${load}); the batch added ${total} in total.`
      );
    }
    return (
      `\nThe local model ${model} was unloaded for the render (${unload})${settle}, and it was loaded back ` +
      `(${load}); that added ${total} to this call.`
    );
  }
  if (many) {
    return (
      `\nThe local model ${model} was unloaded once for the batch of ${count} calls (${unload}), but could ` +
      `not be loaded back: ${restore?.why || 'unknown reason'}. The chat will load it on its next message.`
    );
  }
  return (
    `\nThe local model ${model} was unloaded for the render (${unload}), but could not be loaded back: ` +
    `${restore?.why || 'unknown reason'}. The chat will load it on its next message.`
  );
}

function withHandoff(payload, handoff) {
  if (!handoff) return payload;
  const first = payload?.content?.[0];
  if (!first) return payload;
  return { ...payload, content: [{ ...first, text: `${first.text}${handoff}` }] };
}

function imageBatchPayload(job, out, handoff) {
  if (!out?.ok) {
    if (out?.why) process.stderr.write(`imagegen failed: ${out.why}\n`);
    const text =
      `${out?.why || 'The render failed.'}${out?.elapsedMs ? ` (${seconds(out.elapsedMs)})` : ''}`;
    return withHandoff(toolPayload(text, true), handoff);
  }

  const rel = path.relative(PROJECT_ROOT, out.file).replace(/\\/g, '/');
  process.stderr.write(
    `imagegen ${job.editing ? 'edit ' : ''}${rel} ${out.bytes} bytes ${seconds(out.elapsedMs)} seed=${out.seed}\n`,
  );
  const sizeNote = out.note ? `\n${out.note}` : '';
  if (job.editing) {
    return withHandoff(
      toolPayload(
        `Edited in ${seconds(out.elapsedMs)}${out.size ? ` at ${out.size.width}×${out.size.height}` : ''} and saved to ` +
          `${rel} (seed ${out.seed}).${sizeNote}\n` +
          'Open that file and look at it now. If the change did not land, say the change differently and call ' +
          'again — and name the pictures by number when the edit has to pick between them.' +
          ` Then post it in the chat: ![what it shows](${rel}).`,
      ),
      handoff,
    );
  }
  const coach = promptNeedsCoach(job.prompt) ? `\n\n${PROMPT_COACH}` : '';
  const missed = askedForTransparency(job.prompt) && job.args.transparent !== true;
  const transparentNote = missed ? `\n\n${TRANSPARENCY_NOTE}` : '';
  const keyNote =
    job.args.transparent === true && job.args.key && !askedForKey(job.prompt, job.args.key)
      ? `\n\n${KEY_COLOUR_NOTE}`
      : '';
  return withHandoff(
    toolPayload(
      `Rendered in ${seconds(out.elapsedMs)}${out.size ? ` at ${out.size.width}×${out.size.height}` : ''} and saved to ${rel} (seed ${out.seed}).${sizeNote}\n` +
        'Open that file and look at it now. If it is not what you wanted, change the prompt and ' +
        'call again.' +
        ` Then post it in the chat, so the operator sees it: ![what it shows](${rel}). Do that for ` +
        'every picture you make — a file they cannot see is not a picture they have.' +
        transparentNote +
        keyNote +
        coach,
    ),
    handoff,
  );
}

async function renderBatchJobs(jobs, answer) {
  const batch = await runImageBatch(jobs, {
    ...batchOps,
    // A finished picture is its own answer: the engine marks that call done while the
    // remaining pictures render. The batch's shared handoff belongs to the final answer.
    emit: (index, outcome) => {
      answer?.(index, imageBatchPayload(jobs[index], outcome?.out, ''));
    },
  });
  if (batch.permissionError) {
    const text = `The harness could not be asked for permission: ${batch.permissionError.message}`;
    return jobs.map(() => toolPayload(text, true));
  }
  if (batch.denied) {
    const payload = toolPayload(batchPermissionText(batch.denied), true);
    return jobs.map(() => payload);
  }
  const handoff = batchHandoff(batch, jobs.length);
  if (batch.failure) {
    const payload = toolPayload(`${batchFailureText(batch.failure)}${handoff}`, true);
    return jobs.map(() => payload);
  }
  return jobs.map((job, i) => imageBatchPayload(job, batch.outcomes[i]?.out, handoff));
}

// One batch runs at a time, across every session this engine serves. The queue gathers
// calls that arrive together before the batch reloads the chat model once; each call gets
// its own answer while the batch runs, and the last answer carries the shared handoff.
const inBatch = createBatchQueue({
  windowMs: BATCH_QUIET_MS,
  maxWaitMs: BATCH_MAX_WAIT_MS,
  run: renderBatchJobs,
});

async function handle(msg) {
  const { id, method, params } = msg;

  switch (method) {
    case 'initialize':
      return result(id, {
        protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'synapse-imagegen', version: '1.0.0' },
      });

    case 'notifications/initialized':
    case 'notifications/cancelled':
      return undefined;

    case 'ping':
      return result(id, {});

    case 'tools/list':
      return result(id, { tools: [TOOL, EDIT_TOOL] });

    case 'tools/call': {
      const name = params?.name;
      if (name !== TOOL.name && name !== EDIT_TOOL.name) return toolText(id, `Unknown tool: ${name}`, true);
      const normalized = normalizeBooleanArguments(params?.arguments || {});
      if (normalized.error) return toolText(id, normalized.error, true);
      const args = normalized.args;
      if (name === TOOL.name) {
        const picked = normalizeCreateModel(args.model);
        if (picked.error) return toolText(id, picked.error, true);
        args.model = picked.model;
      }

      const cfg = readConfig();
      if (!cfg || cfg.enabled !== true) {
        return toolText(
          id,
          'The image tool is switched off in this harness: there is no renderer behind it. ' +
            'Nothing is broken — write the work without pictures, or tell the operator you need it on.',
          true,
        );
      }
      if (!IN_PROJECT) {
        return toolText(
          id,
          `This conversation is not inside a project folder (${PROJECT_ROOT}), so there is nowhere to put the ` +
            'picture that you are allowed to read back.',
          true,
        );
      }

      const prompt = String(args.prompt || '').trim();
      if (!prompt) {
        return toolText(id, 'An image needs a prompt: say what the picture should be.', true);
      }
      if (prompt.length > 4000) {
        return toolText(id, 'That prompt is too long to be useful (over 4000 characters). Condense it to what matters.', true);
      }
      if (args.loras !== undefined) {
        try {
          parseLoras(args.loras);
        } catch (err) {
          return toolText(id, err.message, true);
        }
      }

      // The references, resolved before the queue: a path outside the project or a file that
      // is not there is the model's own mistake to fix, and it costs nothing to say so now.
      let images = [];
      if (name === EDIT_TOOL.name) {
        try {
          parseEditResolution(args.width, args.height);
        } catch (err) {
          return toolText(id, err.message, true);
        }
        const refs = resolveReferences(PROJECT_ROOT, args.images);
        if (refs.error) return toolText(id, refs.error, true);
        images = refs.files;
      }

      // The engine runs one step's tool calls in parallel, so the calls from that step
      // arrive together. The batch queue gathers them before the permission card and the
      // first unload, then answers each call as its own render finishes.
      const job = { id, cfg, args: { ...args, images }, prompt, editing: name === EDIT_TOOL.name };
      const payload = await inBatch(job);
      // result() writes the JSON-RPC answer. Never wrap it in a second send(): that
      // wrote a literal "undefined" line after every call and broke the MCP stream.
      return result(id, payload ?? toolPayload('The image batch returned no result for this call.', true));
    }

    case 'resources/list':
      return result(id, { resources: [] });
    case 'resources/templates/list':
      return result(id, { resourceTemplates: [] });
    case 'prompts/list':
      return result(id, { prompts: [] });

    default:
      if (id !== undefined) {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
      return undefined;
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      // A line that is not JSON is not a request: skip it and keep reading.
      continue;
    }
    Promise.resolve(handle(msg)).catch((err) => {
      if (msg?.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message } });
    });
  }
});
process.stdin.on('end', () => process.exit(0));
process.stderr.write('synapse-imagegen MCP ready\n');
