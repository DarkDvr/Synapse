// The browser gets a bounded newest page, and each message carries only the
// normalized fields and the few raw fields the transcript actually reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createApi } from '../src/api.js';
import { MESSAGE_PAGE_SIZE, trimMessageForBrowser, trimMessagesForBrowser } from '../src/transcript-page.js';
import { stepRateOf } from '../web/rate.js';

const quiet = { channel: () => ({ info() {}, debug() {}, warn() {}, error() {} }) };

test('a transcript page is bounded and its duplicated raw payload is trimmed', async () => {
  const calls = [];
  const noise = 'x'.repeat(120_000);
  const tokens = { input: 123, output: 45, cache: { read: 200 } };
  const full = [
    {
      id: 'u1',
      type: 'user',
      created: 1,
      text: 'look at this',
      files: [{ name: 'a.png', mime: 'image/png' }],
      raw: {
        id: 'u1',
        type: 'user',
        text: 'look at this',
        files: [{ name: 'a.png', mime: 'image/png', data: 'QUJD', uri: 'data:image/png;base64,QUJD' }],
        content: noise,
      },
    },
    {
      id: 'a1',
      type: 'assistant',
      created: 2,
      completed: 3,
      parts: [{ type: 'text', text: 'done' }],
      raw: {
        id: 'a1',
        type: 'assistant',
        content: [{ type: 'text', text: 'done' }, { type: 'tool', state: { output: noise } }],
        tokens,
        time: { created: 2, completed: 3, firstToken: 1, streamed: 1001, compacted: noise },
        status: 'completed',
        error: { type: 'provider', message: 'reported', stack: noise },
        model: { id: 'large-metadata' },
      },
    },
    {
      id: 'c1',
      type: 'compaction',
      created: 4,
      raw: { status: 'completed', summary: noise, tokens: { input: 5 }, error: { message: '', detail: noise } },
    },
  ];
  const original = JSON.stringify(full);
  const engine = {
    status: () => ({ ready: true, kind: 'stub' }),
    getMessagesPage: async (id, options) => {
      calls.push({ id, options });
      return { messages: full, cursor: { older: 'older-page' } };
    },
  };
  const api = createApi({
    getConfig: () => ({}),
    applyConfig: async () => {},
    engine,
    logger: quiet,
    getBootError: () => null,
    projects: {},
    toolStats: null,
    probe: null,
    modelCache: null,
    inspectModel: null,
    probeDir: null,
    runs: null,
    engineUpdate: null,
    restart: null,
    notify: () => {},
    guard: null,
    permissionMemory: null,
  });

  const page = await api.messages('ses_x');
  assert.deepEqual(calls[0], { id: 'ses_x', options: { limit: MESSAGE_PAGE_SIZE } });
  assert.equal(MESSAGE_PAGE_SIZE, 80);
  assert.equal(page.cursor.older, 'older-page');
  const [user, assistant, compaction] = page.messages;

  // What the page uses survives exactly.
  assert.deepEqual(user.raw.files, full[0].raw.files, 'attachment bytes are needed for preview and reuse');
  assert.deepEqual(assistant.raw.tokens, tokens);
  assert.deepEqual(assistant.raw.time, { created: 2, completed: 3, firstToken: 1, streamed: 1001 });
  assert.deepEqual(
    stepRateOf(assistant.raw.tokens, assistant.raw.time),
    { written: 45, ms: 1000, tps: 45 },
    'the trimmed page must still measure a cloud step\'s speed',
  );
  assert.equal(assistant.raw.status, 'completed');
  assert.deepEqual(assistant.raw.error, { type: 'provider', message: 'reported' });
  assert.equal(compaction.raw.status, 'completed');
  assert.deepEqual(compaction.raw.tokens, { input: 5 });

  // The duplicate and private engine record does not cross the wire.
  assert.equal(user.raw.content, undefined);
  assert.equal(assistant.raw.content, undefined);
  assert.equal(assistant.raw.model, undefined);
  assert.equal(assistant.raw.time.compacted, undefined);
  assert.equal(compaction.raw.summary, undefined);
  assert.equal(compaction.raw.error.detail, undefined);
  assert.ok(
    Buffer.byteLength(JSON.stringify(page.messages)) < Buffer.byteLength(original) / 20,
    'the duplicate record still dominates the response',
  );
  assert.equal(JSON.stringify(full), original, 'trimming mutated the server-side messages');

  await api.messages('ses_x', { cursor: 'older-page' });
  assert.deepEqual(calls[1], {
    id: 'ses_x',
    options: { limit: MESSAGE_PAGE_SIZE, cursor: 'older-page' },
  });
  assert.equal((await api.messages('ses_x', { cursor: 'older-page' })).remove.available, false);
});

test('a message without raw passes through untouched', () => {
  const message = { id: 'm1', type: 'synthetic', text: 'note' };
  assert.equal(trimMessageForBrowser(message), message);
  assert.deepEqual(trimMessagesForBrowser(null), []);
});
