// The Get chip: a picture preview stays inline, while download=1 saves the file on the
// computer that asked for it. The route still fences the picture to the project.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createServer } from '../src/server.js';
import { tmpdir } from './tmpdir.mjs';

const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

test('a picture downloads as an attachment, while the same URL still previews inline', async () => {
  const root = tmpdir('synapse-image-download-');
  const project = path.join(root, 'project');
  const art = path.join(project, '.project', 'art');
  fs.mkdirSync(art, { recursive: true });
  fs.writeFileSync(path.join(art, 'bunny (1).png'), Buffer.from('89504e470d0a1a0a', 'hex'));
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
    const base =
      `http://127.0.0.1:${port}/api/image?dir=${encodeURIComponent(project)}` +
      `&path=${encodeURIComponent('.project/art/bunny (1).png')}`;

    const preview = await fetch(base);
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('content-type'), 'image/png');
    assert.equal(preview.headers.get('cache-control'), 'no-store', 'a rewritten project image must never be reused from HTTP cache');
    assert.equal(preview.headers.get('content-disposition'), null, 'a preview became a download');
    assert.equal(Buffer.from(await preview.arrayBuffer()).length, 8);

    const download = await fetch(`${base}&download=1`);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'image/png');
    assert.equal(download.headers.get('cache-control'), 'no-store');
    assert.equal(
      download.headers.get('content-disposition'),
      `attachment; filename="bunny (1).png"; filename*=UTF-8''bunny%20%281%29.png`,
    );
    assert.equal(Buffer.from(await download.arrayBuffer()).length, 8);
  } finally {
    await new Promise((resolve) => handler.server.close(resolve));
  }
});
