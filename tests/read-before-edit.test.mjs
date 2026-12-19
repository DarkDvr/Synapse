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
import { createHash } from 'node:crypto';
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

function memoryStorage() {
  const values = new Map();
  return {
    values,
    get: async (key) => values.get(key),
    set: async (key, value) => { values.set(key, value); },
    remove: async (key) => { values.delete(key); },
    scan: async ({ prefix = '', limit = 100, after = '' } = {}) => {
      const keys = [...values.keys()].filter((key) => key.startsWith(prefix) && key > after).sort();
      const page = keys.slice(0, limit);
      return {
        entries: page.map((key) => ({ key, value: values.get(key) })),
        next: keys.length > limit && page.length ? page.at(-1) : undefined,
      };
    },
  };
}

function harness(dir, storage = null) {
  return createReadBeforeEditGuard({
    directoryFor: async () => dir,
    fallbackDirectory: dir,
    storage,
  });
}

const event = (tool, id, input, sessionID = 'ses_model') => ({ tool, id, sessionID, input });
const completed = { status: 'completed' };
const permission = (ev, effect = 'allow') => ({
  sessionID: ev.sessionID,
  action: ev.tool,
  resources: [ev.input.path],
  source: { type: 'tool', messageID: 'msg_1', id: ev.id },
  effect,
});

/** The engine path for a stale edit: before records it, evaluate denies it, after closes it. */
async function refused(guard, ev, expected = /Edit refused:/) {
  await guard.before(ev);
  const decision = permission(ev);
  assert.equal(await guard.evaluate(decision), true, 'the pending refusal was not offered to permission.evaluate');
  assert.equal(decision.effect, 'deny');
  assert.match(decision.message, expected);
  assert.equal(isReadRefusal(decision.message), true);
  await guard.after({ ...ev, status: 'error', error: { message: decision.message } });
  return decision.message;
}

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
    const decision = permission(first);
    assert.equal(await guard.evaluate(decision), false);
    assert.equal(decision.effect, 'allow', 'a current read must not change the policy decision');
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
    const message = await refused(
      guard,
      edit,
      /^Edit refused: page\.html changed on disk since you last read it\./,
    );
    assert.match(message, /Read the updated version before editing it again\./);
    assert.match(message, /Nothing was written\./);
    assert.equal(fs.readFileSync(file, 'utf8'), '<h1>One</h1>\n<section>Operator edit</section>\n', 'a refused edit changed the file');
  });
});

test('a file not read at all is refused, naming the missing current version', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'new-page.html');
    fs.writeFileSync(file, 'operator content\n');
    const guard = harness(dir);
    for (const tool of ['edit', 'write']) {
      const message = await refused(
        guard,
        event(tool, 'x-' + tool, { path: 'new-page.html', content: 'replacement' }),
        /^Edit refused: you have not read the current version of new-page\.html\./,
      );
      assert.match(message, /Nothing was written\./);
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
    await refused(guard, event('edit', 'e1', { path: 'page.html' }));

    await read(guard, 'page.html', 'read-again');
    const retry = event('edit', 'e2', { path: 'page.html' });
    await guard.before(retry);
    const decision = permission(retry);
    assert.equal(await guard.evaluate(decision), false);
    assert.equal(decision.effect, 'allow');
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
    await refused(guard, event('edit', 'e1', { path: 'page.html' }), /you have not read the current version/);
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
    await refused(guard, event('edit', 'e1', { path: 'page.html' }));
    assert.equal(fs.readFileSync(file, 'utf8'), 'real content\n');
  });
});

test('a new file can be created without a read; its own creation becomes its baseline', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'brand-new.html');
    const guard = harness(dir);
    const create = event('write', 'w-new', { path: 'brand-new.html', content: 'first\n' });
    await guard.before(create); // nonexistent: nothing to overwrite
    assert.equal(await guard.evaluate(permission(create)), false, 'creating a new file was turned into a refusal');
    assert.equal(fs.existsSync(file), false, 'the guard itself must not write');
    fs.writeFileSync(file, 'first\n');
    await guard.after({ ...create, ...completed });
    const next = event('write', 'w-next', { path: 'brand-new.html', content: 'second\n' });
    await guard.before(next);
    const decision = permission(next);
    assert.equal(await guard.evaluate(decision), false);
    assert.equal(decision.effect, 'allow');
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
    const allowed = event('edit', 'e1', { path: file }, 'ses_one');
    await guard.before(allowed);
    assert.equal(await guard.evaluate(permission(allowed)), false);
    // Another model (a worker or a second chat) has not seen it, even if this one has.
    await refused(
      guard,
      event('write', 'w2', { path: file }, 'ses_two'),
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
    await refused(guard, event('edit', 'e2', { path: 'page.html' }), /changed on disk since you last read/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'v3 operator after reading\n');
  });
});

test('a read baseline survives an engine location eviction and plugin reload', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'page.html');
    fs.writeFileSync(file, 'version one\n');
    const store = memoryStorage();
    const beforeEvict = harness(dir, store);
    await read(beforeEvict, 'page.html', 'r-old-instance');
    assert.equal(store.values.size, 1, 'the read baseline was not made durable');

    // The engine evicts the idle location, then boots a fresh plugin instance.
    // Its in-memory maps are empty; the unchanged file must still be recognised.
    const afterReload = harness(dir, store);
    const edit = event('edit', 'e-after-reload', { path: 'page.html', oldString: 'one', newString: 'two' });
    await afterReload.before(edit);
    const decision = permission(edit);
    assert.equal(await afterReload.evaluate(decision), false, 'an unchanged file was refused after location reload');
    assert.equal(decision.effect, 'allow');
    fs.writeFileSync(file, 'version two\n');
    await afterReload.after({ ...edit, ...completed });

    // The model’s own successful write updates the durable baseline too.
    const afterSecondReload = harness(dir, store);
    const next = event('edit', 'e-next-reload', { path: 'page.html', oldString: 'two', newString: 'three' });
    await afterSecondReload.before(next);
    assert.equal(await afterSecondReload.evaluate(permission(next)), false);
    assert.equal(store.values.size, 1, 'one file keeps one baseline instead of growing storage');
  });
});

test('after a location reload the durable baseline still refuses an operator-changed file', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'page.html');
    fs.writeFileSync(file, 'version one\n');
    const store = memoryStorage();
    await read(harness(dir, store), 'page.html', 'r-before');
    // Reload alone must not cause a refusal: only an actual content change does.
    fs.writeFileSync(file, 'operator saved this\n');
    const afterReload = harness(dir, store);
    const edit = event('edit', 'e-reloaded', { path: 'page.html' });
    await afterReload.before(edit);
    const decision = permission(edit);
    assert.equal(await afterReload.evaluate(decision), true);
    assert.match(decision.message, /^Edit refused: page\.html changed on disk since you last read it\./);
    await afterReload.after({ ...edit, status: 'error', error: { message: decision.message } });
    assert.equal(fs.readFileSync(file, 'utf8'), 'operator saved this\n');
  });
});

test('a read that overlaps a save clears the durable baseline too', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'page.html');
    fs.writeFileSync(file, 'old baseline\n');
    const store = memoryStorage();
    const guard = harness(dir, store);
    await read(guard, 'page.html', 'r-good');
    assert.equal(store.values.size, 1);
    const overlap = event('read', 'r-overlap', { path: 'page.html' });
    await guard.before(overlap);
    fs.writeFileSync(file, 'saved during read\n');
    await guard.after({ ...overlap, ...completed });
    assert.equal(store.values.size, 0, 'the superseded baseline survived a mixed read');
    const edit = event('edit', 'e-after-overlap', { path: 'page.html' });
    const afterReload = harness(dir, store);
    await afterReload.before(edit);
    const decision = permission(edit);
    assert.equal(await afterReload.evaluate(decision), true);
    assert.match(decision.message, /you have not read the current version/);
    await afterReload.after({ ...edit, status: 'error', error: { message: decision.message } });
  });
});

test('a file rewritten by the model’s own shell command advances its baseline', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'manual.html');
    fs.writeFileSync(file, '<h1>Old wording</h1>\n');
    const store = memoryStorage();
    const guard = harness(dir, store);
    await read(guard, 'manual.html');

    const command = event('shell', 'python-fix', { command: 'python .project/scratch/fix_manual.py' });
    await guard.before(command);
    fs.writeFileSync(file, '<h1>New wording</h1>\n');
    await guard.after({ ...command, ...completed });

    const edit = event('edit', 'edit-after-python', { path: 'manual.html', oldString: 'New', newString: 'Final' });
    await guard.before(edit);
    const decision = permission(edit);
    assert.equal(await guard.evaluate(decision), false, 'the model’s own Python rewrite was treated as an operator save');
    assert.equal(decision.effect, 'allow');
    assert.match(store.values.get([...store.values.keys()][0]).hash, /^[0-9a-f]{64}$/);
    assert.equal(store.values.get([...store.values.keys()][0]).path, file);
  });
});

test('a shell-written baseline is durable and refreshes after another location reload', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'manual.html');
    fs.writeFileSync(file, 'first\n');
    const store = memoryStorage();
    await read(harness(dir, store), 'manual.html');

    // A fresh plugin instance has no in-memory path list. The durable record
    // identifies the file, so a script it runs can still advance that baseline.
    const afterReload = harness(dir, store);
    const command = event('shell', 'python-fix', { command: 'python write_manual.py' });
    await afterReload.before(command);
    fs.writeFileSync(file, 'second\n');
    await afterReload.after({ ...command, ...completed });

    const edit = event('edit', 'e-after-reload', { path: 'manual.html', oldString: 'second', newString: 'third' });
    const nextInstance = harness(dir, store);
    await nextInstance.before(edit);
    assert.equal(await nextInstance.evaluate(permission(edit)), false);
  });
});

test('a shell command does not bless an operator save made outside that command', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'manual.html');
    fs.writeFileSync(file, 'read version\n');
    const guard = harness(dir);
    await read(guard, 'manual.html');

    fs.writeFileSync(file, 'operator save before the command\n');
    const command = event('shell', 'readonly-command', { command: 'python sim.py' });
    await guard.before(command);
    await guard.after({ ...command, ...completed });
    await refused(
      guard,
      event('edit', 'e-after-command', { path: 'manual.html' }),
      /changed on disk since you last read it/,
    );
    assert.equal(fs.readFileSync(file, 'utf8'), 'operator save before the command\n');
  });
});

test('a failed shell command does not bless its partial file rewrite', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'manual.html');
    fs.writeFileSync(file, 'read version\n');
    const guard = harness(dir);
    await read(guard, 'manual.html');
    const command = event('shell', 'failing-python', { command: 'python broken_fix.py' });
    await guard.before(command);
    fs.writeFileSync(file, 'partial rewrite\n');
    await guard.after({ ...command, status: 'error', error: { message: 'exit 1' } });
    await refused(guard, event('edit', 'e-after-failure', { path: 'manual.html' }), /changed on disk since you last read it/);
  });
});

test('shell tracking hashes only tracked files whose disk fingerprint changed', async () => {
  await withDir(async (dir) => {
    const changedFile = path.join(dir, 'changed.txt');
    const untouchedFile = path.join(dir, 'untouched.txt');
    fs.writeFileSync(changedFile, 'old\n');
    fs.writeFileSync(untouchedFile, 'same\n');
    let hashes = 0;
    const guard = createReadBeforeEditGuard({
      directoryFor: async () => dir,
      fallbackDirectory: dir,
      storage: memoryStorage(),
      hash: async (file) => {
        hashes++;
        return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      },
    });
    await read(guard, 'changed.txt', 'r1');
    await read(guard, 'untouched.txt', 'r2');
    hashes = 0;

    const command = event('shell', 'python-script', { command: 'python rewrite_one.py' });
    await guard.before(command);
    assert.equal(hashes, 0, 'the pre-command snapshot read file contents instead of metadata');
    fs.writeFileSync(changedFile, 'new\n');
    await guard.after({ ...command, ...completed });
    assert.equal(hashes, 1, 'the post-command pass hashed an unchanged tracked file');

    const edit = event('edit', 'edit-changed', { path: 'changed.txt' });
    await guard.before(edit);
    assert.equal(await guard.evaluate(permission(edit)), false);
    assert.equal(hashes, 2, 'only the edited tracked file should be hashed on its next access');
  });
});

test('an explicit permission deny keeps precedence; the pending read refusal is not used', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'prohibited.html');
    fs.writeFileSync(file, 'protected\n');
    const guard = harness(dir);
    const edit = event('edit', 'e-deny', { path: 'prohibited.html' });
    await guard.before(edit);
    // The engine resolves a final deny before plugin evaluate hooks, so this hook
    // is not called. The engine's own policy error is the result the model sees.
    await guard.after({ ...edit, status: 'error', error: { message: 'PROHIBITED: protected location' } });
    const stale = permission(edit);
    assert.equal(await guard.evaluate(stale), false, 'a stale refusal survived a final policy deny');
    assert.equal(stale.effect, 'allow', 'the guard mutated a decision it was not asked to make');
    assert.equal('message' in stale, false);
    assert.equal(fs.readFileSync(file, 'utf8'), 'protected\n');

    // With no final deny, the same kind of call still reaches our deliberate denial.
    const retry = event('edit', 'e-retry', { path: 'prohibited.html' });
    await refused(guard, retry, /you have not read the current version/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'protected\n');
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

test('the default export registers tool hooks and permission.evaluate for the refusal', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'page.html');
    fs.writeFileSync(file, 'before\n');
    assert.equal(plugin.id, 'synapse.read-before-edit');
    const toolHooks = {};
    const permissionHooks = {};
    const store = memoryStorage();
    await plugin.setup({
      location: { directory: dir },
      session: { get: async () => ({ location: { directory: dir } }) },
      storage: store,
      tool: { hook: async (name, callback) => { toolHooks[name] = callback; return { dispose() {} }; } },
      permission: { hook: async (name, callback) => { permissionHooks[name] = callback; return { dispose() {} }; } },
    });
    assert.deepEqual(Object.keys(toolHooks).sort(), ['execute.after', 'execute.before']);
    assert.deepEqual(Object.keys(permissionHooks), ['evaluate']);
    // Relative input resolves through ctx.session.get; a bare before/after pair works.
    const r = event('read', 'r1', { path: 'page.html' });
    await toolHooks['execute.before'](r);
    await toolHooks['execute.after']({ ...r, ...completed });
    assert.equal(store.values.size, 1, 'plugin setup did not hand durable storage to the guard');
    fs.writeFileSync(file, 'operator\n');
    const edit = event('edit', 'e1', { path: file });
    await toolHooks['execute.before'](edit);
    const decision = permission(edit);
    assert.equal(await permissionHooks.evaluate(decision), true);
    assert.equal(decision.effect, 'deny');
    assert.match(decision.message, /^Edit refused:/);
    await toolHooks['execute.after']({ ...edit, status: 'error', error: { message: decision.message } });
    assert.equal(fs.readFileSync(file, 'utf8'), 'operator\n');
    assert.equal(fs.existsSync(READ_BEFORE_EDIT_PLUGIN), true);
  });
});
