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
//
// stdout carries JSON-RPC and nothing else. All logging goes to stderr.
import fs from 'node:fs';
import path from 'node:path';
import { PROJECTS_ROOT, CONFIG_FILE, IMAGE_WORKFLOW_FILE } from '../paths.js';
import {
  cardVerdict,
  renderImage,
  promptNeedsCoach,
  PROMPT_COACH,
  askedForTransparency,
  TRANSPARENCY_NOTE,
  askedForKey,
  KEY_COLOUR_NOTE,
} from '../imagegen.js';
import { waitForComfy } from '../imagegen/launch.js';

const PROTOCOL_VERSION = '2024-11-05';
const PROJECT_ROOT = path.resolve(process.cwd());
const IN_PROJECT = PROJECT_ROOT.toLowerCase().startsWith(`${path.resolve(PROJECTS_ROOT).toLowerCase()}${path.sep}`);

const TOOL = {
  name: 'imagegen',
  description:
    'Render one image from a written prompt with the local image model, and save it into this ' +
    "project's .project/art/ folder. One call is one attempt: it returns the file path, and you " +
    'open that file and look at the picture before deciding anything. A picture that is not right ' +
    'is usually the prompt, not the model — change what the prompt says, call again, and look ' +
    'again. Do not describe an image you have not opened, and do not assume two attempts with the ' +
    'same seed differ: pass a new seed, or leave it out, to get a different picture. Rendering ' +
    'takes about half a minute per attempt, so decide what you want before you spend one. It makes ' +
    'a new picture from a prompt: it cannot edit or re-cut an image that already exists, so do not ' +
    'promise that. `transparent: true` keys out a plain background, and `key` names that colour; ' +
    '`upscale: true` doubles the picture after it is drawn. LORAs are off unless the operator asked ' +
    'for them for this render — never pass `loras` on your own initiative. Only the Architect and ' +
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
      upscale: {
        type: 'boolean',
        description:
          'Run the workflow\'s upscaler after the picture is drawn, which doubles its pixels. Costs ' +
          'extra seconds and memory; pass it only when the operator asked for a larger file, and ' +
          'expect the reply to report the final size.',
      },
      loras: {
        type: 'boolean',
        description:
          'Apply the LORAs saved in the workflow. They are off unless the operator asked for them for ' +
          'this render; a LORA changes the look and costs memory, so do not pass this on your own ' +
          'initiative.',
      },
      width: {
        type: 'integer',
        description:
          'Pixels wide: 256-2048 on a side, a multiple of 16, and the two sides together at least ' +
          '480×480 — a smaller request is raised, because below that this model draws noise rather ' +
          'than a subject. Leave it out to use the workflow\'s own size, rounded onto the same grid. ' +
          'Width and height together decide ' +
          'the shape. The largest this renderer is allowed here is 1440×960 (about 1.4 Mpx), so a ' +
          'bigger request is scaled down to keep its shape.',
      },
      height: {
        type: 'integer',
        description:
          'Pixels high: the same limits as the width, and the two together decide the shape. Anything ' +
          'larger than 1440×960 in total is scaled down to keep the shape you asked for.',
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

const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;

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
      return result(id, { tools: [TOOL] });

    case 'tools/call': {
      const name = params?.name;
      if (name !== TOOL.name) return toolText(id, `Unknown tool: ${name}`, true);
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

      const loaded = await loadedModels(cfg.engine);
      if (loaded) {
        const verdict = cardVerdict(loaded, cfg.marker || 'imagegen');
        if (!verdict.ok) return toolText(id, verdict.why, true);
      }

      // Every render is asked for: the card is the permission, and the launch — when it is
      // needed at all — is what the harness does after the answer. The harness knows
      // whether the renderer is already up, so the card says the true sentence either way.
      // The card is the operator's chance to see what this render is asking for beyond the
      // prompt itself — an x2 upscale and a LORA are both memory they are spending.
      const marks = [
        args.transparent === true && 'cut-out',
        args.transparent === true && args.key && `keying ${args.key}`,
        args.upscale === true && 'x2 upscale',
        args.loras === true && 'LORAs on',
      ].filter(Boolean);
      let allowed = null;
      try {
        const res = await fetch(`${controlUrl()}/api/imagegen/use`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            why: prompt.slice(0, 120) + (marks.length ? ` — ${marks.join(', ')}` : ''),
            directory: PROJECT_ROOT,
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
        return toolText(
          id,
          `${allowed?.reason || 'The operator did not allow an image render.'} Carry on without the picture.`,
          true,
        );
      }
      if (allowed.started) {
        const ready = await waitForComfy(cfg.url, cfg.readySec);
        if (!ready.ok) {
          return toolText(
            id,
            `ComfyUI was started but did not answer within ${Math.round(ready.waitedMs / 1000)}s. ` +
              'It may still be loading — give it a minute and call again.',
            true,
          );
        }
      }

      const out = await renderImage(cfg, { ...args, prompt }, {
        projectDir: PROJECT_ROOT,
        templateFile: String(cfg.workflow || IMAGE_WORKFLOW_FILE),
      });

      if (!out.ok) {
        process.stderr.write(`imagegen failed: ${out.why}\n`);
        return toolText(id, `${out.why}${out.elapsedMs ? ` (${seconds(out.elapsedMs)})` : ''}`, true);
      }

      const rel = path.relative(PROJECT_ROOT, out.file).replace(/\\/g, '/');
      process.stderr.write(`imagegen ${rel} ${out.bytes} bytes ${seconds(out.elapsedMs)} seed=${out.seed}\n`);
      const coach = promptNeedsCoach(prompt) ? `\n\n${PROMPT_COACH}` : '';
      const missed = askedForTransparency(prompt) && args.transparent !== true;
      const transparentNote = missed ? `\n\n${TRANSPARENCY_NOTE}` : '';
      const keyNote =
        args.transparent === true && args.key && !askedForKey(prompt, args.key) ? `\n\n${KEY_COLOUR_NOTE}` : '';
      // The template's own state, said out loud: a LORA switched on in the workflow and
      // dropped by the tool is exactly the kind of difference that is silent otherwise.
      const loraNote = out.forcedLoras
        ? `\n\nThe workflow has ${out.forcedLoras} LORA${out.forcedLoras > 1 ? 's' : ''} switched on, and ` +
          `this render ran without ${out.forcedLoras > 1 ? 'them' : 'it'}: LORAs are the operator's to ask for.`
        : '';
      const sizeNote = out.note ? `\n${out.note}` : '';
      return toolText(
        id,
        `Rendered in ${seconds(out.elapsedMs)}${out.size ? ` at ${out.size.width}×${out.size.height}` : ''} and saved to ${rel} (seed ${out.seed}).${sizeNote}\n` +
          'Open that file and look at it now. If it is not what you wanted, change the prompt — ' +
          'the parts you would change, not the whole thing — and call again.' +
          transparentNote +
          keyNote +
          loraNote +
          coach,
      );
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
