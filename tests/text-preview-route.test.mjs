// Saved pasted text is read back for its hover preview through its own route. The
// route serves only real .txt files inside the project, as inert UTF-8 text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createServer } from '../src/server.js';
import { tmpdir } from './tmpdir.mjs';

const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

test('a saved pasted text file previews as plain text while other files and escapes are refused', async () => {
  const root = tmpdir('synapse-text-preview-route-');
  const project = path.join(root, 'project');
  const folder = path.join(project, '.project', 'attachments');
  fs.mkdirSync(folder, { recursive: true });
  const saved = path.join(folder, 'pasted-text-110000_2026-12-21-11-00-00.txt');
  const body = 'First line\r\nSecond line — Ω\r\nlast\tline';
  fs.writeFileSync(saved, body, 'utf8');
  fs.writeFileSync(path.join(folder, 'page.html'), '<script>not a text preview</script>');
  fs.writeFileSync(path.join(root, 'outside.txt'), 'outside the project');
  const handler = createServer({
    api: {},
    engine: new EventEmitter(),
    logger: { channel: () => quiet },
    config: {},
    remote: { enabled: () => false, token: 'test-token', bindHost: () => '127.0.0.1', status: () => ({}) },
    onRemote: async () => ({}),
    workspaceDir: root,
  });
  await new Promise((resolve) => handler.server.listen(0, '127.0.0.1', resolve));
  try {
    const port = handler.server.address().port;
    const url = (rel) =>
      `http://127.0.0.1:${port}/api/text?dir=${encodeURIComponent(project)}&path=${encodeURIComponent(rel)}`;
    const good = await fetch(url('.project/attachments/pasted-text-110000_2026-12-21-11-00-00.txt'));
    assert.equal(good.status, 200);
    assert.equal(good.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(good.headers.get('cache-control'), 'no-store');
    assert.equal(good.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await good.text(), body);

    const html = await fetch(url('.project/attachments/page.html'));
    assert.equal(html.status, 403);
    assert.match(await html.text(), /not a text file in the project/);

    const escape = await fetch(url('../outside.txt'));
    assert.equal(escape.status, 403);
    assert.match(await escape.text(), /not a text file in the project/);

    const missing = await fetch(url('.project/attachments/gone.txt'));
    assert.equal(missing.status, 404);
  } finally {
    await new Promise((resolve) => handler.server.close(resolve));
  }
});
