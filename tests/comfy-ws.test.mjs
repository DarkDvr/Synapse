// The renderer's socket: ComfyUI only tells the client that queued the prompt how far the
// render has got, so Synapse speaks the one protocol it needs — text frames, masked in,
// unmasked out — with no dependency and no claim it cannot prove.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFrame, decodeFrames } from '../src/comfy-ws.js';
import { applyComfyEvent, comfyProgress, clearComfyProgress, progressKind } from '../src/imagegen/progress.js';

const serverFrame = (text, { opcode = 0x1, fin = true } = {}) => {
  const payload = Buffer.from(text, 'utf8');
  const head = Buffer.from([(fin ? 0x80 : 0) | opcode, payload.length]);
  return Buffer.concat([head, payload]);
};

test('a server text frame decodes to its own JSON text', () => {
  const { messages, rest } = decodeFrames(serverFrame('{"type":"progress","data":{"value":3,"max":9}}'));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'text');
  assert.equal(JSON.parse(messages[0].text).data.value, 3);
  assert.equal(rest.length, 0);
});

test('a frame split across reads is kept, not guessed', () => {
  const whole = serverFrame('{"type":"status"}');
  const first = decodeFrames(whole.subarray(0, 5));
  assert.equal(first.messages.length, 0);
  assert.equal(first.rest.length, 5);
  const second = decodeFrames(Buffer.concat([first.rest, whole.subarray(5)]));
  assert.equal(second.messages.length, 1);
  assert.equal(second.messages[0].text, '{"type":"status"}');
});

test('two frames in one read are two messages', () => {
  const { messages } = decodeFrames(Buffer.concat([serverFrame('a'), serverFrame('b')]));
  assert.deepEqual(messages.map((m) => m.text), ['a', 'b']);
});

test('a ping and a close are reported as themselves', () => {
  const ping = Buffer.from([0x89, 0x00]);
  const close = Buffer.from([0x88, 0x02, 0x03, 0xe8]);
  const { messages } = decodeFrames(Buffer.concat([ping, close]));
  assert.equal(messages[0].type, 'ping');
  assert.equal(messages[1].type, 'close');
  assert.equal(messages[1].code, 1000);
});

test('a client frame is masked, as the protocol demands', () => {
  const frame = encodeFrame('hello');
  assert.equal(frame[0], 0x81);
  assert.equal(frame[1] & 0x80, 0x80, 'the mask bit is not set');
  const unmasked = Buffer.from(frame.subarray(6));
  // Unmasking at the server is the same xor: the mask key is the four bytes before it.
  for (let i = 0; i < unmasked.length; i += 1) unmasked[i] ^= frame[2 + (i % 4)];
  assert.equal(unmasked.toString('utf8'), 'hello');
});

test('the live step is the sampler’s number, and it clears when the graph ends', () => {
  clearComfyProgress();
  assert.equal(comfyProgress(), null);
  applyComfyEvent({ type: 'execution_start', data: {} });
  assert.deepEqual(comfyProgress(), { step: 0, steps: 0, node: '' });
  applyComfyEvent({ type: 'progress', data: { value: 3, max: 9, node: '58' } });
  assert.deepEqual(comfyProgress(), { step: 3, steps: 9, node: '58' });
  // A sample that never advances is dropped: a dead socket must not leave a number up.
  assert.equal(comfyProgress({ staleMs: 1, now: Date.now() + 10 }), null);
  applyComfyEvent({ type: 'progress', data: { value: 4, max: 9 } });
  applyComfyEvent({ type: 'executing', data: { node: null } });
  assert.equal(comfyProgress(), null);
});

test('a progress event with no total is not a step', () => {
  clearComfyProgress();
  applyComfyEvent({ type: 'progress', data: { value: 2, max: 0 } });
  const p = comfyProgress();
  assert.equal(p === null || p.steps === 0, true);
});

// 10 Dec: the cleanup pass reports itself as N/100, and it runs at the same resolution —
// so the card says Cleanup with its percentage, never "Upscaling".
test('the progress node is named for the work it does', () => {
  const graph = {
    '58': { class_type: 'KSamplerAdvanced' },
    '1146:21': { class_type: 'SeedVR2VideoUpscaler' },
    '1088': { class_type: 'SaveImageKJ' },
  };
  assert.equal(progressKind('58', graph), 'generating');
  assert.equal(progressKind('1146:21', graph), 'cleanup');
  assert.equal(progressKind('1088', graph), '', 'a saver is neither');
  assert.equal(progressKind('missing', graph), '');
  assert.equal(progressKind('58', null), '');
});