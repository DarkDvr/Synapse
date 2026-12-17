// Rapid rail clicks. The newest click owns the open, older replies cannot steal it
// back, and repeated clicks on a project without a chat share one creation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPage } from './fake-page.mjs';

installPage();
const { state } = await import('../web/state.js');
const { openProjectChat, projectsWiring } = await import('../web/projects.js');

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

const project = (id, sessions = [], sessionsKnown = true) => ({
  id,
  name: id,
  directory: `F:/projects/${id}`,
  exists: true,
  sessions,
  sessionsKnown,
});

function wire({ createChat = async () => null, openSession = async () => {} } = {}) {
  const calls = { created: [], opened: [] };
  projectsWiring({
    createChat: async (id) => {
      calls.created.push(id);
      return createChat(id);
    },
    openSession: async (id, options) => {
      calls.opened.push({ id, animate: options?.animate });
      await openSession(id, options);
    },
    setEventChip() {},
    showNothing() {},
  });
  return calls;
}

test('back-and-forth clicks are all sent and only a visible old chat animates', async () => {
  state.projects = [project('pa', [{ id: 'a', created: 1 }]), project('pb', [{ id: 'b', created: 1 }])];
  state.view = 'session';
  state.sessionId = 'seed';
  const calls = wire({
    openSession: async (id) => { state.sessionId = id; },
  });
  await Promise.all([
    openProjectChat('pa'),
    openProjectChat('pb'),
    // Back to A while its first open's promise has not settled yet. The old
    // `openingChats` guard dropped this click; the newest click must be able to win.
    openProjectChat('pa'),
  ]);
  assert.deepEqual(calls.opened, [
    { id: 'a', animate: true },
    { id: 'b', animate: true },
    { id: 'a', animate: true },
  ]);
});

test('repeated clicks on the chat already open do nothing', async () => {
  state.projects = [project('pa', [{ id: 'a', created: 1 }])];
  state.view = 'session';
  state.sessionId = 'seed';
  const calls = wire({
    openSession: async (id) => { state.sessionId = id; },
  });
  openProjectChat('pa');
  openProjectChat('pa');
  openProjectChat('pa');
  await Promise.resolve();
  assert.deepEqual(calls.opened.map((x) => x.id), ['a'], 'the same chat was reopened by repeated clicks');
});

test('opening the first project from the landing page does not animate', async () => {
  state.projects = [project('pa', [{ id: 'a', created: 1 }])];
  state.view = 'none';
  state.sessionId = null;
  const calls = wire({ openSession: async (id) => { state.sessionId = id; state.view = 'session'; } });
  await openProjectChat('pa');
  assert.equal(calls.opened[0].animate, false);
});

test('a first chat is created once for a burst of clicks and a stale creation cannot steal the view', async () => {
  const gate = deferred();
  state.projects = [
    project('pa', [], true),
    project('pb', [{ id: 'b', created: 1 }]),
  ];
  state.view = 'session';
  state.sessionId = 'seed';
  const calls = wire({
    createChat: () => gate.promise,
    openSession: async (id) => { state.sessionId = id; },
  });
  const first = openProjectChat('pa');
  const second = openProjectChat('pa');
  const other = openProjectChat('pb');
  await other;
  assert.deepEqual(calls.opened.map((x) => x.id), ['b']);
  await Promise.resolve();
  assert.deepEqual(calls.created, ['pa'], 'two clicks made two sessions');
  gate.resolve('new-a');
  await Promise.all([first, second]);
  assert.deepEqual(calls.created, ['pa']);
  assert.deepEqual(calls.opened.map((x) => x.id), ['b'], 'the abandoned creation pulled the view back');
  assert.equal(state.sessionId, 'b');
});

test('returning to a creating project joins its one creation and becomes the winner', async () => {
  const gate = deferred();
  state.projects = [
    project('pa', [], true),
    project('pb', [{ id: 'b', created: 1 }]),
  ];
  state.view = 'session';
  state.sessionId = 'seed';
  const calls = wire({
    createChat: () => gate.promise,
    openSession: async (id) => { state.sessionId = id; },
  });
  const first = openProjectChat('pa');
  await openProjectChat('pb');
  await Promise.resolve();
  assert.deepEqual(calls.created, ['pa']);
  const back = openProjectChat('pa');
  gate.resolve('new-a');
  await Promise.all([first, back]);
  assert.deepEqual(calls.created, ['pa'], 'returning started a second creation');
  assert.deepEqual(calls.opened.map((x) => x.id), ['b', 'new-a']);
  assert.equal(state.sessionId, 'new-a');
});
