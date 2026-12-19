// The read-before-edit guard: a model changes only the version of a file it has seen.
//
// The operator and a model edit the same file in turns. These cases hold the file
// side of that rule: a fresh read allows the next edit, an operator save after it
// refuses the whole edit with "Edit refused:", and the refusal changes nothing.
// A successful edit advances the model's own baseline so ordinary iteration stays
// fluid. The bundled plugin is wired into the isolated engine config and the page
// paints its deliberate refusal as an amber warning, not a red failed call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createReadBeforeEditGuard, isReadRefusal, readRefusal } from '../src/engine-plugins/read-before-edit/index.js';
import plugin from '../src/engine-plugins/read-before-edit/index.js';
import { normalizeMessage } from '../src/engines/base.js';
import { READ_BEFORE_EDIT_PLUGIN } from '../src/paths.js';

const DIRECTORY = new Date(2026, 11, 19, 12, 0, 0).getTime();

async function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-read-guard-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function harness(dir) {
  return createReadBeforeEditGuard({
    directoryFor: async () => dir,
    fallbackDirectory: dir,
  });
}

const event = (tool, id, input, sessionID = 'ses_model') => ({ tool, id, sessionID, input });
const completed = { status: 'completed' };

async function read(guard, name, id = 'read-' + name, sessionID = 'ses_model', dir = '') {
  const ev = event('read', id, { path: dir ? path.join(dir, name) : name }, sessionID);
  await guard.before(ev);
  await guard.after({ ...ev, ...completed });
}

test('a fresh read then edit is allowed; the edit advances the model’s own baseline', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'page.html');
    fs.writeFileSync(file, '<h1>One</h1>\n');
    const guard = harness(dir);
    await read(guard, 'page.html');

    const first = event('edit', 'e1', { path: 'page.html', oldString: 'One', newString: 'Two' });
    await guard.before(first); // no throw: read the current hash
    fs.writeFileSync(file, '<h1>Two</h1>\n');
    await guard.after({ ...first, ...completed });

    // Its own write is the new baseline; no reread is needed between consecutive edits.
    const second = event('edit', 'e2', { path: 'page.html', oldString: 'Two', newString: 'Three' });
    await guard.before(second);
    fs.writeFileSync(file, '<h1>Three</h1>\n');
    await guard.after({ ...second, ...completed });
    assert.equal(fs.readFileSync(file, 'utf8'), '<h1>Three</h1>\n');
  });
});

test('an operator save after the read refuses the whole edit, even when oldString still matches', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'page.html');
    fs.writeFileSync(file, '<h1>One</h1>\n<section>Draft</section>\n');
    const guard = harness(dir);
    await read(guard, 'page.html');

    // The model's oldString still matches exactly. Only the file version changed.
    fs.writeFileSync(file, '<h1>One</h1>\n<section>Operator edit</section>\n');
    const edit = event('edit', 'e1', { path: 'page.html', oldString: 'One', newString: 'Two' });
    await assert.rejects(() => guard.before(edit), (err) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /^Edit refused: page\.html changed on disk since you last read it\./);
      assert.match(err.message, /Read the updated version before editing it again\./);
      assert.match(err.message, /Nothing was written\./);
      assert.equal(isReadRefusal(err.message), true);
      return true;
    });
    assert.equal(fs.readFileSync(file, 'utf8'), '<h1>One</h1>\n<section>Operator edit</section>\n', 'a refused edit changed the file');
  });
});

test('a file not read at all is refused, naming the missing current version', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'new-page.html');
    fs.writeFileSync(file, 'operator content\n');
    const guard = harness(dir);
    for (const tool of ['edit', 'write']) {
      await assert.rejects(
        () => guard.before(event(tool, 'x-' + tool, { path: 'new-page.html', content: 'replacement' })),
        (err) => {
          assert.match(err.message, /^Edit refused: you have not read the current version of new-page\.html\./);
          assert.match(err.message, /Nothing was written\./);
          return true;
        },
      );
    }
    assert.equal(fs.readFileSync(file, 'utf8'), 'operator content\n');
  });
});

test('reading the changed version is the way back; a changed file with no read is not allowed', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'page.html');
    fs.writeFileSync(file, 'version one\n');
    const guard = harness(dir);
    await read(guard, 'page.html');
    fs.writeFileSync(file, 'version two — operator\n');
    await assert.rejects(() => guard.before(event('edit', 'e1', { path: 'page.html' })), /Edit refused:/);

    await read(guard, 'page.html', 'read-again');
    const retry = event('edit', 'e2', { path: 'page.html' });
    await guard.before(retry);
    // The built-in edit has changed the file on disk; the model's own retry is now current.
    fs.writeFileSync(file, 'version two — operator + model\n');
    await guard.after({ ...retry, ...completed });
    assert.match(fs.readFileSync(file, 'utf8'), /model/);
  });
});

test('a read that overlaps an external save does not bless either version', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'page.html');
    fs.writeFileSync(file, 'before\n');
    const guard = harness(dir);
    const ev = event('read', 'r-overlap', { path: 'page.html' });
    await guard.before(ev);
    fs.writeFileSync(file, 'saved while reading\n');
    await guard.after({ ...ev, ...completed });
    await assert.rejects(() => guard.before(event('edit', 'e1', { path: 'page.html' })), /you have not read the current version/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'saved while reading\n');
  });
});

test('a failed read does not become evidence of seeing the file', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'page.html');
    fs.writeFileSync(file, 'real content\n');
    const guard = harness(dir);
    const ev = event('read', 'r-failed', { path: 'page.html' });
    await guard.before(ev); // hash seen before the attempt
    await guard.after({ ...ev, status: 'error', error: { message: 'read failed' } });
    await assert.rejects(() => guard.before(event('edit', 'e1', { path: 'page.html' })), /Edit refused:/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'real content\n');
  });
});

test('a new file can be created without a read; its own creation becomes its baseline', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'brand-new.html');
    const guard = harness(dir);
    const create = event('write', 'w-new', { path: 'brand-new.html', content: 'first\n' });
    await guard.before(create); // nonexistent: nothing to overwrite
    assert.equal(fs.existsSync(file), false, 'the guard itself must not write');
    fs.writeFileSync(file, 'first\n');
    await guard.after({ ...create, ...completed });
    const next = event('write', 'w-next', { path: 'brand-new.html', content: 'second\n' });
    await guard.before(next);
    fs.writeFileSync(file, 'second\n');
    await guard.after({ ...next, ...completed });
    assert.equal(fs.readFileSync(file, 'utf8'), 'second\n');
  });
});

test('the baseline is per model session, and absolute and relative names identify one file', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'shared.html');
    fs.writeFileSync(file, 'same\n');
    const guard = harness(dir);
    await read(guard, 'shared.html', 'r-s1', 'ses_one');
    // The same file named absolutely matches what ses_one read relatively.
    await guard.before(event('edit', 'e1', { path: file }, 'ses_one'));
    // Another model (a worker or a second chat) has not seen it, even if this one has.
    await assert.rejects(
      () => guard.before(event('write', 'w2', { path: file }, 'ses_two')),
      /Edit refused: you have not read the current version/,
    );
    // Tools that do not change a file and are not read are ignored.
    await guard.before(event('grep', 'g1', { path: file, pattern: 'same' }, 'ses_two'));
    await guard.after({ ...event('grep', 'g1', { path: file, pattern: 'same' }, 'ses_two'), ...completed });
  });
});

test('a later operator save after the model’s own edit is refused again', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'page.html');
    fs.writeFileSync(file, 'v1\n');
    const guard = harness(dir);
    await read(guard, 'page.html');
    const own = event('edit', 'e1', { path: 'page.html' });
    await guard.before(own);
    fs.writeFileSync(file, 'v2 model\n');
    await guard.after({ ...own, ...completed });

    fs.writeFileSync(file, 'v3 operator after reading\n');
    await assert.rejects(() => guard.before(event('edit', 'e2', { path: 'page.html' })), /changed on disk since you last read/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'v3 operator after reading\n');
  });
});

test('the refusal wording is one explicit warning, distinguishable from a broken edit', () => {
  const changed = readRefusal('src/app.js', true);
  assert.match(changed, /^Edit refused: src\/app\.js changed on disk since you last read it\./);
  assert.equal(isReadRefusal(changed), true);
  assert.equal(isReadRefusal('Could not find oldString in src/app.js.'), false);
  assert.equal(isReadRefusal(null), false);
});

test('normalized tool parts carry warning, don’t count as a failed tool, and ordinary errors stay errors', () => {
  const raw = (message) => ({
    id: 'msg_1',
    type: 'assistant',
    time: { created: DIRECTORY },
    content: [{ id: 'call_1', type: 'tool', name: 'edit', state: { status: 'error', input: { path: 'page.html' }, error: { message } } }],
  });
  const refused = normalizeMessage(raw(readRefusal('page.html', true))).parts[0];
  assert.equal(refused.warning, true);
  assert.equal(refused.failed, false);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /^Edit refused:/);

  const broken = normalizeMessage(raw('Could not find oldString in page.html.')).parts[0];
  assert.equal(broken.warning, false);
  assert.equal(broken.failed, true);
});

test('the default export is a V2 local plugin registering both tool hooks', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'page.html');
    fs.writeFileSync(file, 'before\n');
    assert.equal(plugin.id, 'synapse.read-before-edit');
    const hooks = {};
    await plugin.setup({
      location: { directory: dir },
      session: { get: async () => ({ location: { directory: dir } }) },
      tool: { hook: async (name, callback) => { hooks[name] = callback; return { dispose() {} }; } },
    });
    assert.deepEqual(Object.keys(hooks).sort(), ['execute.after', 'execute.before']);
    // Relative input resolves through ctx.session.get; a bare before/after pair works.
    const r = event('read', 'r1', { path: 'page.html' });
    await hooks['execute.before'](r);
    await hooks['execute.after']({ ...r, ...completed });
    fs.writeFileSync(file, 'operator\n');
    await assert.rejects(
      () => hooks['execute.before'](event('edit', 'e1', { path: file })),
      /Edit refused:/,
    );
    assert.equal(fs.existsSync(READ_BEFORE_EDIT_PLUGIN), true);
  });
});
