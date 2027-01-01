// New Chat: a clean conversation in the same project, not a Compact.
//
// The operator asked for what most harnesses offer — start a new chat without
// starting a new project. A Compact condenses the same conversation and leaves it
// on screen; New Chat removes the old messages and starts a fresh context from the
// project's own records (plan, AGENTS.md, docs and files). The project document is
// conversation memory, so it goes with the old transcript. Nothing from the old
// conversation crosses over. The mode and the four automation switches do, because
// they are project settings rather than conversation history.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { installPage } from './fake-page.mjs';

const page = installPage();

const { createApi } = await import('../src/api.js');
const { createProjectStore } = await import('../src/projects.js');
const { appendEntry, appendRequest } = await import('../src/project-doc.js');
const { tmpdir } = await import('./tmpdir.mjs');
const { state } = await import('../web/state.js');
const { dirKey } = await import('../web/run-view.js');
const { openProjectMenu, startNewChat, projectMenuWiring } = await import('../web/project-menu.js');
const { projectsWiring } = await import('../web/projects.js');

const read = (rel) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

const quiet = {
  channel: () => ({ info() {}, debug() {}, warn() {}, error() {} }),
};

function harness({ sessions = [], active = [], liveRuns = [], waitingLease = null, failIds = [], createFails = false } = {}) {
  const log = [];
  const state = { sessions: sessions.map((s) => ({ ...s })), createFails };
  // The real memory is keyed by session id; this keeps the same shape for the
  // two facts this file checks: a grant moves to the replacement, and it comes
  // back when the replacement is withdrawn.
  const grants = new Map();
  const permissionMemory = {
    carry: (from, to) => {
      const src = grants.get(from);
      if (!src || from === to) return 0;
      const dest = new Set(grants.get(to) || []);
      for (const grant of src) dest.add(grant);
      grants.set(to, dest);
      grants.delete(from);
      return src.size;
    },
    forgetSession: (id) => {
      const had = grants.delete(id);
      return had ? 1 : 0;
    },
    has: (id, grant) => Boolean(grants.get(id)?.has(grant)),
  };
  let created = 0;
  const engine = {
    status: () => ({ ready: true, kind: 'stub' }),
    listSessions: async () => state.sessions.map((s) => ({ ...s })),
    getSession: async (id) => {
      const found = state.sessions.find((s) => s.id === id);
      if (!found) throw new Error(`no session ${id}`);
      return { ...found };
    },
    listActiveSessions: async () => active,
    listPendingPermissions: async () => [],
    listForms: async () => [],
    createSession: async (args) => {
      if (state.createFails) throw new Error('the engine refused to create a chat');
      created += 1;
      const single = (args.permissions || []).some((r) => r?.action === 'subagent' && r?.effect === 'deny');
      const s = {
        id: `ses_new_${created}`,
        directory: args.directory,
        title: args.title,
        single,
        internal: false,
        created: 500 + created,
        updated: 500 + created,
        permissions: args.permissions || [],
        automation: null,
        metadata: null,
      };
      log.push(['create', args]);
      state.sessions.push(s);
      return { ...s };
    },
    setInstruction: async (id, key) => {
      log.push(['instruction', id, key]);
      return true;
    },
    updateSessionMetadata: async (id, patch) => {
      const s = state.sessions.find((x) => x.id === id);
      if (!s) throw new Error(`no session ${id}`);
      s.metadata = { ...(s.metadata || {}), ...(patch || {}) };
      if (patch?.synapse) {
        s.automation = patch.synapse.automation;
        s.auto = patch.synapse.auto;
      }
      log.push(['metadata', id, patch]);
      return true;
    },
    deleteSession: async (id) => {
      if (failIds.includes(id)) throw new Error('the engine refused the delete');
      state.sessions = state.sessions.filter((s) => s.id !== id);
      log.push(['delete', id]);
      return true;
    },
  };
  const root = tmpdir('synapse-newchat-');
  const projectsRoot = path.join(root, 'projects');
  const dir = path.join(projectsRoot, 'Alpha');
  fs.mkdirSync(path.join(dir, '.project'), { recursive: true });
  const planText = JSON.stringify({
    goal: 'keep this plan',
    tasks: [{ id: 't1', role: 'coder-1', title: 'work', status: 'todo' }],
  }, null, 2);
  fs.writeFileSync(path.join(dir, '.project', 'plan.json'), planText);
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'Project notes that must survive.\n');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep my files\n');
  appendEntry(dir, 'request', 'keep the project document', { at: 1 });
  const docText = fs.readFileSync(path.join(dir, '.project', 'project.md'), 'utf8');
  const otherDir = path.join(projectsRoot, 'Other');
  const store = createProjectStore({
    file: path.join(root, 'data', 'projects.json'),
    rootDir: projectsRoot,
    logger: quiet,
  });
  const project = store.create({ name: 'Alpha', directory: dir });
  const api = createApi({
    getConfig: () => ({}),
    engine,
    logger: quiet,
    getBootError: () => null,
    projects: store,
    runs: { active: () => liveRuns },
    localLease: waitingLease ? { forDir: () => waitingLease } : null,
    permissionMemory,
    projectsRoot,
  });
  return { api, project, dir, otherDir, planText, docText, log, state, engine, grants };
}

test('right-clicking a project row opens the project menu, not the text menu', () => {
  const app = read('web/app.js');
  assert.match(app, /\$\('projectTree'\)\.addEventListener\('contextmenu'/, 'no right-click handler on the rail');
  assert.match(app, /openProjectMenu\(row\.dataset\.projectRow, e\.clientX, e\.clientY\)/, 'right-click does not open the project menu');
  assert.match(app, /e\.stopPropagation\(\)/, 'the page text menu still receives the right-click');
  assert.match(read('web/context-menu.js'), /\.project-menu/, 'right-click inside the project menu opens the text menu over it');
});

test('the project menu offers New Chat…, disabled when there is no chat to replace', () => {
  state.projects = [
    { id: 'p1', name: 'One', directory: 'F:/one', sessions: [{ id: 'c1', created: 1 }], sessionsKnown: true },
    { id: 'p2', name: 'Two', directory: 'F:/two', sessions: [], sessionsKnown: true },
  ];
  openProjectMenu('p1', 10, 10);
  let html = page.el('projectMenu').innerHTML;
  assert.match(html, /data-menu-action="newchat"/, 'New Chat is missing from the menu');
  assert.match(html, />New Chat…<\/button>/, 'the label is not New Chat…');
  assert.doesNotMatch(html, /data-menu-action="newchat"[^>]*disabled/, 'New Chat is disabled for a project with a chat');
  openProjectMenu('p2', 10, 10);
  html = page.el('projectMenu').innerHTML;
  assert.match(html, /data-menu-action="newchat"[^>]*disabled/, 'New Chat is live for a project with no chat');
});

test('starting a new chat confirms, clears the page’s old traces and opens the replacement', async () => {
  const key = dirKey('F:/alpha');
  let project = {
    id: 'p1',
    name: 'Alpha',
    directory: 'F:/alpha',
    sessions: [{ id: 'old', created: 1, internal: false }],
    sessionsKnown: true,
  };
  state.projects = [project];
  state.sessionId = 'old';
  state.view = 'session';
  state.traces = new Map([['old-trace', { dir: 'F:/alpha' }]]);
  state.rates = new Map([[key, 1]]);
  state.runs = new Map([[key, { task: 't1' }]]);
  state.alarms = [{ at: 1, dir: 'F:/alpha' }];
  state.roleErrors = new Map([[`${key}|coder-1`, 'old']]);
  let dialog = null;
  let confirmation = true;
  const opened = [];
  const calls = [];
  const respond = (json) => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify(json),
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const method = options.method || 'GET';
    calls.push([method, url]);
    if (method === 'POST' && url === '/api/projects/p1/new-chat') {
      project = { ...project, sessions: [{ id: 'new1', created: 2, internal: false }] };
      return respond({ ok: true, projectId: 'p1', session: project.sessions[0], previous: 'old' });
    }
    if (method === 'GET' && url === '/api/projects') {
      return respond({ projects: [project], sessionsKnown: true });
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  };
  try {
    projectMenuWiring({
      openDialog: async (options) => {
        dialog = options;
        return confirmation;
      },
      showNothing: () => {},
      slug: (s) => s,
      openSession: async (id, options) => opened.push([id, options]),
    });
    projectsWiring({
      createChat: async () => null,
      openSession: async () => {},
      setEventChip: () => {},
      showNothing: () => {},
    });

    await startNewChat('p1');

    assert.ok(dialog, 'the restart asked no confirmation');
    assert.equal(dialog.title, 'New Chat');
    assert.equal(dialog.confirmLabel, 'New Chat');
    assert.equal(dialog.danger, true, 'clearing the conversation is not marked as destructive');
    assert.match(dialog.message, /conversation and project document are cleared/i, 'the dialog does not say the project document goes');
    assert.match(dialog.message, /plan, AGENTS\.md, project docs and the rest of the folder stay/i, 'the dialog does not say what stays');
    assert.match(dialog.message, /cannot be recovered/i, 'the dialog does not warn the conversation is gone');
    assert.deepEqual(calls, [
      ['POST', '/api/projects/p1/new-chat'],
      ['GET', '/api/projects'],
    ]);
    assert.deepEqual(opened, [['new1', { keepDraft: true, animate: true }]], 'the replacement chat was not opened with the draft kept');
    assert.equal(state.traces.size, 0, 'the old chat’s traces survived');
    assert.equal(state.rates.has(key), false, 'the old chat’s token rate survived');
    assert.equal(state.runs.has(key), false, 'the old chat’s run survived');
    assert.equal(state.alarms.some((a) => a.dir === 'F:/alpha'), false, 'the old chat’s alarms survived');
    assert.equal(state.roleErrors.has(`${key}|coder-1`), false, 'the old role error survived');
    assert.equal(state.projects[0].sessions[0].id, 'new1', 'the rail was not refreshed with the new chat');

    // Cancelling the dialog calls nothing.
    calls.length = 0;
    opened.length = 0;
    confirmation = false;
    await startNewChat('p1');
    assert.equal(calls.length, 0, 'Cancel still started a new chat');
    assert.equal(opened.length, 0, 'Cancel opened something');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a new chat clears the conversation memory but keeps the plan, files and AGENTS.md; old sessions go', async () => {
  const oldAutomation = { keepBuilding: true, autoPermissions: true, autoAnswer: false, autoShutdown: false };
  const h = harness({
    sessions: [
      { id: 'ses_chat', directory: '', created: 100, title: 'Alpha', single: true, automation: oldAutomation, internal: false },
      { id: 'ses_worker', directory: '', created: 50, internal: true },
      { id: 'ses_other', directory: 'F:/elsewhere', created: 60, internal: false, title: 'Other' },
    ],
  });
  for (const s of h.state.sessions) {
    if (s.id !== 'ses_other') s.directory = h.dir;
    else s.directory = h.otherDir;
  }
  h.grants.set('ses_chat', new Set(['edit|F:/shared']));
  const projectDir = path.join(h.dir, '.project');
  fs.writeFileSync(path.join(projectDir, 'requirement.md'), 'an old live request\n');
  fs.writeFileSync(path.join(projectDir, 'decisions.md'), 'an old live decision\n');
  fs.mkdirSync(path.join(projectDir, 'archive'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'archive', 'requirement.md'), 'archived history stays\n');
  let docAtCreate = true;
  const create = h.engine.createSession;
  h.engine.createSession = async (args) => {
    docAtCreate = fs.existsSync(path.join(projectDir, 'project.md'));
    return create(args);
  };

  const out = await h.api.newChat(h.project.id);

  assert.equal(out.ok, true);
  assert.equal(out.previous, 'ses_chat');
  assert.equal(out.removed, 2, 'the old chat and its hidden worker session did not both go');
  const left = h.state.sessions.filter((s) => s.directory === h.dir);
  assert.equal(left.length, 1, 'the project must have exactly one chat');
  assert.equal(left[0].id, out.session.id);
  assert.equal(left[0].single, true, 'the new chat lost Single mode');
  assert.deepEqual(left[0].automation, oldAutomation, 'the four automation switches did not cross over');
  assert.equal(left[0].auto, false, 'Single must keep Keep Building ineffective');
  assert.equal(h.state.sessions.some((s) => s.id === 'ses_other'), true, 'another project lost its chat');

  const createdArgs = h.log.find(([what]) => what === 'create')?.[1];
  assert.ok(createdArgs, 'the engine never created the new chat');
  assert.ok(createdArgs.permissions.some((r) => r.action === 'subagent' && r.effect === 'deny'), 'the new chat is not Single');
  assert.ok(createdArgs.permissions.some((r) => r.action === 'edit' && r.effect === 'ask'), 'the permission ladder was dropped');
  assert.ok(h.log.some(([what, id]) => what === 'metadata' && id === left[0].id), 'the automation switches were not written');
  assert.equal(h.grants.has('ses_chat'), false, 'the old chat kept its Always Allow grants');
  assert.equal(
    h.grants.get(left[0].id)?.has('edit|F:/shared'),
    true,
    'the Always Allow grants did not follow the operator to the new chat',
  );

  assert.equal(fs.readFileSync(path.join(h.dir, '.project', 'plan.json'), 'utf8'), h.planText, 'the plan changed');
  assert.equal(fs.readFileSync(path.join(h.dir, 'notes.txt'), 'utf8'), 'keep my files\n', 'a project file was removed');
  assert.match(
    fs.readFileSync(path.join(h.dir, 'AGENTS.md'), 'utf8'),
    /Project notes that must survive\./,
    'AGENTS.md lost the project notes',
  );
  assert.equal(docAtCreate, false, 'the replacement chat was briefed before the old project document was cleared');
  assert.equal(fs.existsSync(path.join(projectDir, 'project.md')), false, 'the old project document survived New Chat');
  assert.equal(fs.existsSync(path.join(projectDir, 'requirement.md')), false, 'the old live requirement survived New Chat');
  assert.equal(fs.existsSync(path.join(projectDir, 'decisions.md')), false, 'the old live decisions survived New Chat');
  assert.equal(
    fs.readFileSync(path.join(projectDir, 'archive', 'requirement.md'), 'utf8'),
    'archived history stays\n',
    'New Chat disturbed the archive',
  );

  // The next request starts a fresh document; none of the old conversation's
  // memory can reappear through the file Synapse creates for it.
  appendRequest(h.dir, 'A fresh request', { at: 2 });
  const fresh = fs.readFileSync(path.join(projectDir, 'project.md'), 'utf8');
  assert.match(fresh, /Request: A fresh request/, 'the fresh project document does not name the new request');
  assert.doesNotMatch(fresh, /keep the project document|old live request|old live decision/, 'old memory returned in the fresh document');
});

test('a working project, a live run, or a waiting local message refuses New Chat without touching anything', async () => {
  const base = [
    { id: 'ses_chat', directory: '', created: 100, title: 'Alpha', internal: false },
  ];
  const cases = [
    { name: 'active chat', opts: { active: ['ses_chat'] }, message: /busy|working/i },
    {
      name: 'live run',
      opts: { liveRuns: [{ dir: '', task: 't2', role: 'coder-1' }] },
      message: /busy|working/i,
    },
    { name: 'waiting local message', opts: { waitingLease: { kind: 'turn' } }, message: /waiting for a local model/i },
  ];
  for (const c of cases) {
    const h = harness({ sessions: base.map((s) => ({ ...s })), ...c.opts });
    for (const s of h.state.sessions) s.directory = h.dir;
    if (c.opts.liveRuns) c.opts.liveRuns[0].dir = h.dir;
    await assert.rejects(
      () => h.api.newChat(h.project.id),
      (err) => {
        assert.equal(err.status, 409, `${c.name} did not refuse with 409`);
        assert.match(err.message, c.message, `${c.name} did not say why`);
        return true;
      },
    );
    assert.deepEqual(h.state.sessions.map((s) => s.id), ['ses_chat'], `${c.name} changed the conversation`);
    assert.equal(h.log.some(([what]) => what === 'create' || what === 'delete'), false, `${c.name} touched the engine`);
  }
});

test('if the engine cannot create the replacement, the old chat stays', async () => {
  const h = harness({
    sessions: [{ id: 'ses_chat', directory: '', created: 100, title: 'Alpha', internal: false }],
    createFails: true,
  });
  h.state.sessions[0].directory = h.dir;
  await assert.rejects(() => h.api.newChat(h.project.id), /refused to create/);
  assert.deepEqual(h.state.sessions.map((s) => s.id), ['ses_chat'], 'the old chat was removed even though no new one was made');
  assert.equal(h.log.some(([what]) => what === 'delete'), false, 'something was deleted after creation failed');
  assert.equal(
    fs.readFileSync(path.join(h.dir, '.project', 'project.md'), 'utf8'),
    h.docText,
    'the project document was not restored after the replacement failed',
  );
});

test('if the old chat refuses to be deleted, the new chat is withdrawn and the old one remains', async () => {
  const h = harness({
    sessions: [{ id: 'ses_chat', directory: '', created: 100, title: 'Alpha', internal: false }],
    failIds: ['ses_chat'],
  });
  h.state.sessions[0].directory = h.dir;
  h.grants.set('ses_chat', new Set(['edit|F:/shared']));
  await assert.rejects(
    () => h.api.newChat(h.project.id),
    (err) => {
      assert.equal(err.status, 409);
      assert.match(err.message, /old conversation could not be removed/i);
      assert.match(err.message, /new chat was withdrawn/i);
      return true;
    },
  );
  assert.deepEqual(h.state.sessions.map((s) => s.id), ['ses_chat'], 'the project was left with the old chat and a new one, or none of them');
  const deletes = h.log.filter(([what]) => what === 'delete').map(([, id]) => id);
  assert.deepEqual(deletes, ['ses_new_1'], 'the new chat was not withdrawn after the old one refused to go');
  assert.equal(h.grants.has('ses_chat'), true, 'the old chat lost its Always Allow grants after a failed replacement');
  assert.equal(h.grants.has('ses_new_1'), false, 'the withdrawn chat kept the grants');
  assert.equal(
    fs.readFileSync(path.join(h.dir, '.project', 'project.md'), 'utf8'),
    h.docText,
    'the project document was not restored after the old chat refused to go',
  );
});

test('a hidden session that refuses to go stops the replacement before the old chat is touched', async () => {
  const h = harness({
    sessions: [
      { id: 'ses_chat', directory: '', created: 100, title: 'Alpha', internal: false },
      { id: 'ses_worker', directory: '', created: 50, internal: true },
    ],
    failIds: ['ses_worker'],
  });
  for (const s of h.state.sessions) s.directory = h.dir;
  h.grants.set('ses_chat', new Set(['edit|F:/shared']));
  await assert.rejects(
    () => h.api.newChat(h.project.id),
    (err) => {
      assert.equal(err.status, 409);
      assert.match(err.message, /new chat was withdrawn/i);
      return true;
    },
  );
  const left = h.state.sessions.map((s) => s.id).sort();
  assert.deepEqual(left, ['ses_chat', 'ses_worker'], 'the old chat or the hidden session is missing');
  assert.equal(h.log.some(([what, id]) => what === 'delete' && id === 'ses_chat'), false, 'the old chat was deleted despite an earlier failure');
  assert.equal(h.grants.has('ses_chat'), true, 'the old chat lost its grants after a failed replacement');
  assert.equal(
    fs.readFileSync(path.join(h.dir, '.project', 'project.md'), 'utf8'),
    h.docText,
    'the project document was not restored after a hidden session refused to go',
  );
});
