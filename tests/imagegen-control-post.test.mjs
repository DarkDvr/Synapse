// Tool → harness POSTs wait for an operator card or a RAM/VRAM turn. They use
// Node's http request with no inactivity timeout instead of fetch, whose hidden
// five-minute headers timeout aborted valid waits with only "fetch failed".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { postLongJson, postError } from '../src/imagegen/control-post.js';

async function receiver(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/api/resources/request`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('a long POST keeps its body and returns a response after an open-ended wait', async () => {
  let seen = null;
  const box = await receiver((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen = { method: req.method, json: JSON.parse(body), reqTimeout: req.socket.timeout };
      setTimeout(() => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, token: 'res_abc' }));
      }, 80);
    });
  });
  try {
    const out = await postLongJson(box.url, { resources: ['ram', 'vram'], waitMs: 5000 });
    assert.equal(out.ok, true);
    assert.equal(out.status, 200);
    assert.equal(JSON.parse(out.text).token, 'res_abc');
    assert.equal(seen.method, 'POST');
    assert.deepEqual(seen.json, { resources: ['ram', 'vram'], waitMs: 5000 });
    assert.equal(seen.reqTimeout, undefined, 'the request carries no inactivity timeout');
  } finally {
    await box.close();
  }
});

test('the caller signal still cancels a queued POST promptly', async () => {
  const box = await receiver((_req, _res) => { /* never answer */ });
  try {
    const controller = new AbortController();
    const pending = postLongJson(box.url, { wait: true }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(pending, (err) => /abort/i.test(String(err?.name || err?.message)));
  } finally {
    await box.close();
  }
});

test('a socket error keeps its system code for a useful operator message', () => {
  const err = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8700'), { code: 'ECONNREFUSED' });
  assert.equal(postError(err), 'connect ECONNREFUSED 127.0.0.1:8700', 'the code already in the node message is not repeated');
  assert.equal(postError(Object.assign(new Error('connection failed'), { code: 'ECONNREFUSED' })), 'connection failed (ECONNREFUSED)');
  assert.equal(postError(new Error('connection closed')), 'connection closed');
});

test('permission defers renderer launch to the tool, which starts it only after the grant', () => {
  const api = fs.readFileSync('src/api.js', 'utf8');
  const use = api.slice(api.indexOf('imagegenUse: async'), api.indexOf('permission: async'));
  assert.doesNotMatch(use, /startRenderer\(/, 'imagegenUse must not launch while the render is still queued');
  assert.match(use, /deferred: true/);
  const mcp = fs.readFileSync('src/mcp/imagegen-server.js', 'utf8');
  assert.match(mcp, /startRenderer: async \([^)]*\) =>[\s\S]{0,600}\/api\/imagegen\/start/);
  const batch = fs.readFileSync('src/imagegen/batch.js', 'utf8');
  const acquireAt = batch.indexOf('await ops.acquireResources');
  const startAt = batch.indexOf('await ops.startRenderer');
  assert.ok(acquireAt > 0 && startAt > acquireAt, 'the resource grant precedes renderer launch');
});
