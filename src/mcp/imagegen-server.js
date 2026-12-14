// The image tool: a model writes a prompt, ComfyUI renders it, and the picture
// lands in the project where the model can look at it.
//
// This server is deliberately thin. The graph work is in src/imagegen.js; here we
// only answer JSON-RPC, check that the card is in a state where a render is safe,
// and phrase the result for a model to read.
//
// Two gates, and both are about the operator's card:
//   1. The image model is a naming convention (`imagegen` in its name) because the
//      only models that fit beside the renderer are the ones built to. A model
//      without the marker is told why it cannot render, by name.
//   2. What is actually loaded is read from the engine, never assumed. A render
//      next to a 15 GB model would evict it or die, so a loaded stranger is a
//      refusal rather than an experiment.
//      One experiment changes that on purpose: `imagegen.unloadEngine` unloads the
//      host's model first and loads the same model back afterwards.
//
// stdout carries JSON-RPC and nothing else. All logging goes to stderr.
import fs from 'node:fs';
import path from 'node:path';
import { PROJECTS_ROOT, CONFIG_FILE, IMAGE_WORKFLOW_FILE, IMAGE_EDIT_WORKFLOW_FILE } from '../paths.js';
import {
  cardVerdict,
  renderImage,
  resolveReferences,
  promptNeedsCoach,
  PROMPT_COACH,
  askedForTransparency,
  TRANSPARENCY_NOTE,
  askedForKey,
  KEY_COLOUR_NOTE,
} from '../imagegen.js';
import { waitForComfy } from '../imagegen/launch.js';
import { createQueue } from '../imagegen/queue.js';
import {
  inspectHost,
  releaseVerdict,
  releaseHost,
  restoreHost,
  WORKING_WAIT_MS,
} from '../imagegen/engine-release.js';

const PROTOCOL_VERSION = '2024-11-05';
const PROJECT_ROOT = path.resolve(process.cwd());
const IN_PROJECT = PROJECT_ROOT.toLowerCase().startsWith(`${path.resolve(PROJECTS_ROOT).toLowerCase()}${path.sep}`);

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
    'takes a minute or two per attempt, so decide what you want before you spend one, and note ' +
    'that renders run one at a time in the order they were asked for: three calls are three waits. It makes ' +
    'a new picture from a prompt: it cannot change a picture that already exists — that is ' +
    '`imagegen_edit`, which takes the pictures and a prompt. `transparent: true` keys out a plain ' +
    'background, and `key` names that colour; the prompt must ask for that colour, and never the ' +
    "subject's own. Use either of those only when the operator asked for a cut-out. Only the Architect and " +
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
      transparent: {
        type: 'boolean',
        description:
          'Cut the background out and save a transparent PNG. Keyed by colour, not understood: the ' +
          'background has to be a plain colour the key can match, and the subject must not be that ' +
          'colour or it is cut away too. White unless `key` says otherwise.',
      },
      key: {
        type: 'string',
        description:
          'The background colour to cut when `transparent` is true: white, black, grey, or six hex ' +
          'digits like #101010. Only useful if the prompt actually asks for that solid background — ' +
          'the key removes pixels, not intentions.',
      },
      loras: {
        type: 'boolean',
        description:
          'Apply the LORAs saved in the workflow, every row at its saved strength. Use the LORAs flag ' +
          'only if the operator requested it: one changes the look and costs memory.',
      },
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
    'of two. That is also why an edit beats a fresh render for "same picture, one thing different". Choose ' +
    'a size close to the baseline\'s own shape — a large change of shape shifts the composition — and with ' +
    'no size the edit follows the baseline\'s shape itself. One call is one attempt: open the file ' +
    'it returns and look at the picture before deciding anything, and change the prompt rather than the ' +
    'seed when it is wrong. A render takes a few minutes — more with several references — and renders run one at a time. Only the Architect and ' +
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
          'The output width, from the same list a render uses — 1440×1440, 1440×1800, 1216×2160, ' +
          '1440×2160 — or its mirror. Choose the shape nearest the baseline\'s own; a big change of shape ' +
          'shifts the composition. Leave it out and the edit follows the baseline\'s own shape. A size you ' +
          'invent is snapped to the nearest one, and the reply says which.',
      },
      height: {
        type: 'integer',
        description: 'The output height for the width you picked. Portrait stays portrait.',
      },
      seed: {
        type: 'integer',
        description:
          'The seed this attempt ran with. Leave it out for a fresh one, or pass the seed you were given ' +
          'to reproduce that exact edit.',
      },
    },
    required: ['images', 'prompt'],
    additionalProperties: false,
  },
};

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
const result = (id, payload) => send({ jsonrpc: '2.0', id, result: payload });
const toolText = (id, text, isError = false) => result(id, { content: [{ type: 'text', text }], isError });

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

/** The engine is the authority on what holds the card. A failure here is not a refusal. */
async function loadedModels(engineUrl) {
  const base = String(engineUrl || '').replace(/\/+$/, '');
  if (!base) return null;
  try {
    const res = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(5000) });
    const body = await res.json();
    const rows = Array.isArray(body?.data) ? body.data : [];
    return rows.filter((m) => (m?.status?.value || '') === 'loaded').map((m) => String(m.id));
  } catch (err) {
    process.stderr.write(`imagegen: could not ask the engine what is loaded (${err.message})\n`);
    return null;
  }
}

/**
 * The gate before the permission card.
 *
 * Off the experiment switch this is exactly the old rule: a loaded model that does not
 * carry the imagegen marker is a refusal. On it, the model will be removed before the
 * render, so the marker no longer decides — the host being idle and able to answer
 * Glia's stop/restart calls does.
 */
async function enginePreflight(cfg) {
  if (cfg.unloadEngine === true) {
    const host = await inspectHost(cfg.engine, { waitMs: WORKING_WAIT_MS });
    if (!host.ok) return { ok: false, why: host.why };
    return releaseVerdict(host);
  }
  const loaded = await loadedModels(cfg.engine);
  if (loaded) {
    const verdict = cardVerdict(loaded, cfg.marker || 'imagegen');
    if (!verdict.ok) return verdict;
  }
  return { ok: true };
}



// One render at a time, across every session this engine serves — see ./queue.js for why.
const inQueue = createQueue();
const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;

/**
 * The whole of one render: what holds the card, the card itself, the launcher when it is
 * needed, and the picture into the project. Split out of the JSON-RPC switch so the queue
 * can hold it — see `inQueue`.
 */
async function renderOne({ id, cfg, args, prompt }) {
  const pre = await enginePreflight(cfg);
  if (!pre.ok) return toolText(id, pre.why, true);

  // Every render is asked for: the card is the permission, and the launch — when it is
  // needed at all — is what the harness does after the answer. The harness knows
  // whether the renderer is already up, so the card says the true sentence either way.
  // The card is the operator's chance to see what this render is asking for beyond the
  // prompt itself — a cut-out is work they are paying for.
  //
  // No scale argument and no LORAs in `args`: the cleanup pass (SeedVR2) runs at the
  // resolution drawn and is never optional, so there is nothing to expose (9 Dec), and the
  // LORAs flag is the operator's alone.
  // The card names what it is about: an edit says which picture changes and how many
  // references it borrows, because that is the question the operator is answering. The
  // prompt itself is cut short either way — the card is a permission, not a reading.
  const editing = Array.isArray(args.images) && args.images.length > 0;
  const about = editing
    ? `edit ${path.basename(String(args.images[0]))}` +
      (args.images.length > 1 ? ` + ${args.images.length - 1} reference${args.images.length > 2 ? 's' : ''}` : '')
    : '';
  const freeing = cfg.unloadEngine === true && (pre.loaded?.length || 0) > 0;
  let why = [about, prompt.slice(0, editing ? 80 : 120)].filter(Boolean).join(': ');
  if (freeing) why += ' (the local model host will be unloaded first)';
  const marks = [
    args.transparent === true && 'cut-out',
    args.transparent === true && args.key && `keying ${args.key}`,
  ].filter(Boolean);
  let allowed = null;
  try {
    const res = await fetch(`${controlUrl()}/api/imagegen/use`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        why: why + (marks.length ? ` — ${marks.join(', ')}` : ''),
        directory: PROJECT_ROOT,
        // The card will be freed by the unload this render is about to do, so the
        // full-card refusal is looking at memory that is about to stop being used.
        freesCard: freeing,
      }),
      // Long, because this request stays open while the operator reads the card — but
      // not infinite: a card nobody answers must end with a sentence, not a hung turn.
      signal: AbortSignal.timeout(10 * 60_000),
    });
    allowed = await res.json();
  } catch (err) {
    return toolText(id, `The harness could not be asked for permission: ${err.message}`, true);
  }
  if (!allowed?.allowed) {
    // A full card is not a refusal to argue with: the sentence already says what to do
    // instead and when to stop, and "carry on without the picture" would contradict it.
    if (allowed?.blocked) return toolText(id, String(allowed.reason || 'Image generation is not available.'), true);
    return toolText(
      id,
      `${allowed?.reason || 'The operator did not allow an image render.'} Carry on without the picture.`,
      true,
    );
  }
  let released = null;
  let restore = null;
  let failure = null;
  let out = null;
  try {
    if (cfg.unloadEngine === true) {
      const done = await releaseHost(cfg.engine);
      if (!done.ok) {
        failure = `${done.why} The render was not started.`;
      } else {
        released = done;
        if (done.released) {
          process.stderr.write(
            `imagegen: unloaded ${done.models.join(', ')} from the model host in ${seconds(done.unloadMs)}\n`,
          );
        }
      }
    }
    if (!failure && allowed.started) {
      const ready = await waitForComfy(cfg.url, cfg.readySec);
      if (!ready.ok) {
        failure =
          `ComfyUI was started but did not answer within ${Math.round(ready.waitedMs / 1000)}s. ` +
          'It may still be loading — give it a minute and call again.';
      }
    }
    if (!failure) {
      const templateFile = String(
        editing ? cfg.editWorkflow || IMAGE_EDIT_WORKFLOW_FILE : cfg.workflow || IMAGE_WORKFLOW_FILE,
      );
      if (editing && !fs.existsSync(templateFile)) {
        failure =
          'This harness has no edit workflow: the image tool can draw pictures here, but nothing is set up to ' +
          'change one. Tell the operator that the edit workflow is missing; do not pretend a render is an edit.';
      } else {
        out = await renderImage(
          cfg,
          { ...args, prompt, mode: editing ? 'edit' : 'create' },
          { projectDir: PROJECT_ROOT, templateFile },
        );
      }
    }
  } finally {
    if (released?.released) {
      try {
        restore = await restoreHost(cfg.engine, released.models[0]);
      } catch (err) {
        restore = { ok: false, why: err.message, loadMs: 0 };
      }
      process.stderr.write(
        restore.ok
          ? `imagegen: loaded back ${released.models[0]} in ${seconds(restore.loadMs)}\n`
          : `imagegen: could not load back ${released.models[0]}: ${restore.why}\n`,
      );
    }
  }

  // The operator asked to see the real cost of the experiment: the renderer's own time
  // and the time the host's model spent being out of the card are two different numbers.
  const handoff = released?.released
    ? restore?.ok
      ? `\nThe local model ${released.models[0]} was unloaded for the render (${seconds(released.unloadMs)}) ` +
        `and loaded back (${seconds(restore.loadMs)}); that added ${seconds(released.unloadMs + restore.loadMs)} ` +
        'to this call.'
      : `\nThe local model ${released.models[0]} was unloaded for the render (${seconds(released.unloadMs)}), ` +
        `but could not be loaded back: ${restore?.why || 'unknown reason'}. The chat will load it on its next message.`
    : '';

  if (failure) return toolText(id, `${failure}${handoff}`, true);
  if (!out?.ok) {
    process.stderr.write(`imagegen failed: ${out?.why}\n`);
    return toolText(
      id,
      `${out?.why || 'The render failed.'}${out?.elapsedMs ? ` (${seconds(out.elapsedMs)})` : ''}${handoff}`,
      true,
    );
  }

  const rel = path.relative(PROJECT_ROOT, out.file).replace(/\\/g, '/');
  process.stderr.write(
    `imagegen ${editing ? 'edit ' : ''}${rel} ${out.bytes} bytes ${seconds(out.elapsedMs)} seed=${out.seed}\n`,
  );
  const sizeNote = out.note ? `\n${out.note}` : '';
  if (editing) {
    return toolText(
      id,
      `Edited in ${seconds(out.elapsedMs)}${out.size ? ` at ${out.size.width}×${out.size.height}` : ''} and saved to ` +
        `${rel} (seed ${out.seed}).${sizeNote}\n` +
        'Open that file and look at it now. If the change did not land, say the change differently and call ' +
        'again — and name the pictures by number when the edit has to pick between them.' +
        ` Then post it in the chat: ![what it shows](${rel}).` +
        handoff,
    );
  }
  const coach = promptNeedsCoach(prompt) ? `\n\n${PROMPT_COACH}` : '';
  const missed = askedForTransparency(prompt) && args.transparent !== true;
  const transparentNote = missed ? `\n\n${TRANSPARENCY_NOTE}` : '';
  const keyNote =
    args.transparent === true && args.key && !askedForKey(prompt, args.key) ? `\n\n${KEY_COLOUR_NOTE}` : '';
  return toolText(
    id,
    `Rendered in ${seconds(out.elapsedMs)}${out.size ? ` at ${out.size.width}×${out.size.height}` : ''} and saved to ${rel} (seed ${out.seed}).${sizeNote}\n` +
      'Open that file and look at it now. If it is not what you wanted, change the prompt and ' +
      'call again.' +
          ` Then post it in the chat, so the operator sees it: ![what it shows](${rel}). Do that for ` +
          'every picture you make — a file they cannot see is not a picture they have.' +
      transparentNote +
      keyNote +
      coach +
      handoff,
  );
}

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
      const args = params?.arguments || {};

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

      // The references, resolved before the queue: a path outside the project or a file that
      // is not there is the model's own mistake to fix, and it costs nothing to say so now.
      let images = [];
      if (name === EDIT_TOOL.name) {
        const refs = resolveReferences(PROJECT_ROOT, args.images);
        if (refs.error) return toolText(id, refs.error, true);
        images = refs.files;
      }

      // One render at a time. The engine runs one step's tool calls in parallel, so three
      // pictures asked for together arrive together; without this they all open a card at
      // once and all render at once (8 Dec: three cards, one GPU).
      return await inQueue(() => renderOne({ id, cfg, args: { ...args, images }, prompt }));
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
