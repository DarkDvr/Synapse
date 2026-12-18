// A transcript fetch can report the bytes the browser has actually read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPage } from './fake-page.mjs';

installPage();
const { api } = await import('../web/api.js');

test('the streaming path decodes chunks and reports received bytes against Content-Length', async () => {
  const original = globalThis.fetch;
  const body = '{"messages":[{"text":"café"}]}';
  const bytes = new TextEncoder().encode(body);
  const chunks = [bytes.slice(0, 13), bytes.slice(13, 25), bytes.slice(25)];
  let index = 0;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: {
      get: (name) => (name === 'content-length' ? String(bytes.byteLength) : null),
    },
    body: {
      getReader() {
        return {
          read: async () => (index < chunks.length ? { done: false, value: chunks[index++] } : { done: true }),
          releaseLock() {},
        };
      },
    },
    text: async () => {
      throw new Error('the streaming path fell back to text()');
    },
  });
  const seen = [];
  try {
    const out = await api('GET', '/api/sessions/s1/messages', undefined, {
      onProgress: (p) => seen.push(p),
    });
    assert.deepEqual(out, { messages: [{ text: 'café' }] });
    assert.deepEqual(seen.map((p) => p.received), [0, 13, 25, bytes.byteLength]);
    assert.ok(seen.every((p) => p.total === bytes.byteLength && p.lengthComputable));
  } finally {
    globalThis.fetch = original;
  }
});
