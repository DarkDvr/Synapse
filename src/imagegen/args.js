// Boolean arguments as models actually send them.
//
// A tool schema can say `type: "boolean"` and a local model may still write the value as
// the text "true"/"True" in its tool call. The harness validates the call against the
// schema before this MCP server runs, so the schema has to let the text through and the
// server has to read it. JSON booleans are unchanged.
import path from 'node:path';
import { DATA_DIR } from '../paths.js';

/** The string spellings accepted in addition to a real JSON boolean. */
export const BOOLEAN_STRINGS = ['true', 'false', 'True', 'False', 'TRUE', 'FALSE'];

/** A JSON Schema for one boolean that also accepts its text spellings. */
export function booleanArgSchema(description) {
  return {
    description,
    anyOf: [
      { type: 'boolean' },
      { type: 'string', enum: BOOLEAN_STRINGS },
    ],
  };
}

/** Read a boolean or its text spelling; `undefined` when the value is neither. */
export function readBoolean(value) {
  if (value === true || value === false) return value;
  if (typeof value !== 'string') return undefined;
  const text = value.trim().toLowerCase();
  if (text === 'true') return true;
  if (text === 'false') return false;
  return undefined;
}

/**
 * Normalize every named boolean argument in one tool call.
 *
 * Returns `{ args }` or `{ error }`. A value that is neither a boolean nor a boolean
 * spelling is an error rather than silently false: a render requested with "yes" must
 * not quietly run without the flag.
 */
export function normalizeBooleanArguments(args, names = ['transparent']) {
  const out = { ...args };
  for (const name of names) {
    if (!(name in out)) continue;
    const parsed = readBoolean(out[name]);
    if (parsed === undefined) {
      return {
        error:
          `The \`${name}\` argument must be true or false. ` +
          'Some tool-call serializers send a boolean as "True" or "False"; those spellings are accepted.',
      };
    }
    out[name] = parsed;
  }
  return { args: out };
}

/** The image models `imagegen_create` can select. */
export const CREATE_MODELS = ['krea2', 'dirtymoss'];
export const DEFAULT_CREATE_MODEL = 'krea2';

const CREATE_WORKFLOWS = {
  dirtymoss: path.join(DATA_DIR, 'comfy', 'synapse_dirty_moss_v3_api.json'),
};

/**
 * Normalize `imagegen_create`'s optional `model` argument.
 *
 * Omitted, null or blank always means Krea2. A supplied name is matched without
 * regard to case or surrounding spaces; a name this harness does not offer is an
 * error rather than a silent fallback. The error never names the accepted values.
 */
export function normalizeCreateModel(value) {
  const text = value === undefined || value === null ? '' : String(value).trim().toLowerCase();
  if (!text) return { model: DEFAULT_CREATE_MODEL };
  if (!CREATE_MODELS.includes(text)) {
    return {
      error: `This harness does not have image model "${String(value).trim()}".`,
    };
  }
  return { model: text };
}

/**
 * The workflow a normalized create model renders with.
 *
 * Krea2 is the configured create workflow. A named alternative uses its own template;
 * an unrecognized name never reaches this function because normalization refuses it.
 */
export function workflowForCreateModel(model, configuredWorkflow) {
  return CREATE_WORKFLOWS[model] || configuredWorkflow;
}
