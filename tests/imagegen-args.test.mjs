// Some local models write a JSON boolean as the text "True"/"False". The imagegen tool
// accepts both and reads them as booleans; a real JSON boolean is unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';

import {
  booleanArgSchema,
  normalizeBooleanArguments,
  readBoolean,
} from '../src/imagegen/args.js';

const ROOT = process.cwd();

function ask(child, message) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const onData = (chunk) => {
      buffer += chunk;
      let at;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          child.stdout.off('data', onData);
          resolve(parsed);
          return;
        } catch {
          // Not a protocol line; keep reading.
        }
      }
    };
    child.stdout.on('data', onData);
    child.once('error', reject);
    child.stdin.write(`${JSON.stringify(message)}\n`);
  });
}

test('a JSON boolean and its text spellings read the same, and other values do not', () => {
  for (const [value, want] of [
    [true, true],
    [false, false],
    ['true', true],
    ['false', false],
    ['True', true],
    ['False', false],
    [' TRUE ', true],
    [' FALSE ', false],
  ]) {
    assert.equal(readBoolean(value), want, JSON.stringify(value));
  }
  for (const bad of [1, 0, '1', 'yes', '', null, {}, []]) {
    assert.equal(readBoolean(bad), undefined, JSON.stringify(bad));
  }
});

test('normalization keeps the other arguments and refuses a value that is neither spelling', () => {
  const ok = normalizeBooleanArguments({
    prompt: 'x',
    loras: ['a.safetensors:0.8'],
    transparent: 'False',
    width: 1440,
  });
  assert.equal(ok.error, undefined);
  assert.deepEqual(ok.args, {
    prompt: 'x',
    loras: ['a.safetensors:0.8'],
    transparent: false,
    width: 1440,
  });

  const absent = normalizeBooleanArguments({ prompt: 'x' });
  assert.equal(absent.error, undefined);
  assert.equal('loras' in absent.args, false, 'an omitted flag stays omitted');
  assert.equal('transparent' in absent.args, false);

  const bad = normalizeBooleanArguments({ prompt: 'x', transparent: 'on' });
  assert.match(bad.error, /must be true or false/);
});

test('the tool schema allows a JSON boolean and the text forms a serializer may send', () => {
  const schema = booleanArgSchema('flag');
  assert.equal(schema.description, 'flag');
  assert.deepEqual(schema.anyOf[0], { type: 'boolean' });
  assert.deepEqual(schema.anyOf[1], {
    type: 'string',
    enum: ['true', 'false', 'True', 'False', 'TRUE', 'FALSE'],
  });
});

test('the image tool advertises both forms for transparent and a list for loras', async () => {
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'mcp', 'imagegen-server.js')], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    const listed = await ask(child, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const create = listed.result.tools.find((tool) => tool.name === 'imagegen_create');
    assert.ok(create, 'imagegen_create is listed');
    const edit = listed.result.tools.find((tool) => tool.name === 'imagegen_edit');
    assert.ok(edit, 'imagegen_edit is listed');
    assert.match(create.description, /Up to three image calls in one step/);
    assert.match(edit.description, /Up to three image calls in one step/);
    const transparent = create.inputSchema.properties.transparent;
    assert.ok(Array.isArray(transparent.anyOf), 'transparent is a union');
    assert.ok(transparent.anyOf.some((branch) => branch.type === 'boolean'), 'transparent accepts a boolean');
    const text = transparent.anyOf.find((branch) => branch.type === 'string');
    assert.ok(text.enum.includes('True'), 'transparent accepts the capitalized spelling');
    const loras = create.inputSchema.properties.loras;
    assert.equal(loras.type, 'array');
    assert.deepEqual(loras.items, { type: 'string' });
    assert.match(loras.description, /limit: 4/);
    assert.match(loras.description, /exact full relative entry/);
    assert.match(loras.description, /folder and file extension included/);
    assert.match(loras.description, /NS\\Krea2\\my-lora\.safetensors:0\.8/);
    assert.match(create.description, /limit: 4/);
    assert.match(create.description, /NS\\Krea2\\my-lora\.safetensors:0\.8/);
    const negative = edit.inputSchema.properties.negative_prompt;
    assert.equal(negative.type, 'string', 'imagegen_edit exposes an additional negative prompt');
    assert.equal('negative_prompt' in create.inputSchema.properties, false, 'only the edit tool exposes it');
    assert.match(negative.description, /Appended to the edit workflow's own default negative prompt/);
    assert.match(negative.description, /only effective when the workflow sampler CFG is above 1/i);
    assert.match(negative.description, /At CFG 1 .* skipped|At CFG 1 .* ignored/i);
    assert.match(edit.description, /CFG is above 1/);
    assert.ok(negative.maxLength > 0);
  } finally {
    child.stdin.end();
    child.kill();
  }
});
