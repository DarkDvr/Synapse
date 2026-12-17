// A failed chat-list read is not a project with no chat.
//
// 17 Dec, imagegen ns: a transient engine fetch failure made the project list
// return sessions: []. Opening the project immediately created a new empty chat
// beside the real one, so the operator saw an empty conversation and thought the
// history was lost. These tests keep the server honest about "not known" and stop
// the page creating a session from an unknown answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../src/api.js';
import { installPage } from './fake-page.mjs';

installPage();
const { state } = await import('../web/state.js');
const { loadProjects, openProjectChat, projectsWiring, newestSession } = await import('../web/projects.js');
const { reset: resetPrivacy } = await import('../src/privacy.js');

function makeApi({ list, engine, warnings = [] }) {
  return createApi({
    getConfig: () => ({}),
    applyConfig: async () => {},
    power: null,
    engine,
    logger: {
      channel: () => ({
        info() {},
        debug() {},
        warn: (line) => warnings.push(String(line)),
        error() {},
      }),
    },
    getBootError: () => null,
    projects: { list: () => list },
    toolStats: null,
    probe: null,
    modelCache: null,
    inspectModel: null,
    probeDir: null,
    runs: null,
    desk: null,
    localLease: null,
    engineUpdate: null,
    synapseUpdate: null,
    restart: null,
    stopSelf: null,
    pcShutdown: null,
    notify: () => {},
    providerSync: () => null,
  });
}

test('a failed session read is reported as unknown, never as a known empty project', async () => {
  const directory = 'F:\\dev\\Synapse.Projects\\project-read-failure';
  const warnings = [];
  const project = { id: 'p1', name: 'One', directory, private: false };
  const api = makeApi({
    list: [project],
    warnings,
    engine: {
      status: () => ({ ready: true, kind: 'stub' }),
      listSessions: async () => {
        throw new Error('fetch failed');
      },
    },
  });
  const out = await api.projects();
  assert.equal(out.sessionsKnown, false, 'a failed read said the chats were known');
  assert.deepEqual(out.projects[0].sessions, []);
  assert.match(warnings.join('\n'), /could not list sessions: fetch failed/);
  resetPrivacy();
});

test('a cold engine marks sessions unknown without pretending it listed them', async () => {
  const directory = 'F:\\dev\\Synapse.Projects\\project-read-cold';
  let asked = 0;
  const api = makeApi({
    list: [{ id: 'p1', name: 'One', directory, private: false }],
    engine: {
      status: () => ({ ready: false, kind: 'stub' }),
      listSessions: async () => {
        asked += 1;
        return [];
      },
    },
  });
  const out = await api.projects();
  assert.equal(out.sessionsKnown, false);
  assert.equal(asked, 0, 'the cold engine was asked for sessions it cannot answer');
  resetPrivacy();
});

const response = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', date: new Date().toUTCString() },
  });

function wireProjects() {
  const calls = { created: [], opened: [], chips: [] };
  projectsWiring({
    createChat: async (id) => {
      calls.created.push(id);
    },
    openSession: async (id) => {
      calls.opened.push(id);
    },
    setEventChip: (chip) => {
      calls.chips.push(chip);
    },
    showNothing() {},
  });
  return calls;
}

test('a failed project-list read keeps the last known chats instead of emptying them', async () => {
  const old = { id: 'old-chat', created: 1 };
  state.projects = [{ id: 'p1', name: 'One', directory: 'D:\\p1', sessions: [old], sessionsKnown: true }];
  state.sessionId = null;
  state.view = 'none';
  state.status = null;
  state.traces = new Map();
  state.rates = new Map();
  state.alarms = [];
  const calls = wireProjects();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    response({
      projects: [{ id: 'p1', name: 'One', directory: 'D:\\p1', sessions: [] }],
      sessionsKnown: false,
    });
  try {
    await loadProjects();
    assert.equal(state.projects[0].sessionsKnown, false);
    assert.deepEqual(state.projects[0].sessions.map((s) => s.id), ['old-chat'], 'the known chat was replaced by an empty list');
    assert.equal(newestSession(state.projects[0]).id, 'old-chat');
    await openProjectChat('p1');
    assert.deepEqual(calls.opened, ['old-chat'], 'the old chat was not opened');
    assert.deepEqual(calls.created, [], 'a new empty session was created from an unknown list');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a project whose chats are unknown never creates a new session on click', async () => {
  state.projects = [{ id: 'p1', name: 'One', directory: 'D:\\p1', sessions: [], sessionsKnown: false }];
  state.sessionId = null;
  state.view = 'none';
  state.status = null;
  const calls = wireProjects();
  const realFetch = globalThis.fetch;
  let reads = 0;
  globalThis.fetch = async () => {
    reads += 1;
    return response({
      projects: [{ id: 'p1', name: 'One', directory: 'D:\\p1', sessions: [] }],
      sessionsKnown: false,
    });
  };
  try {
    await openProjectChat('p1');
    assert.ok(reads >= 1, 'the click did not retry the unknown chat list');
    assert.deepEqual(calls.created, [], 'an unknown project was treated as a new chat');
    assert.deepEqual(calls.opened, []);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a known-empty project can still make its first chat', async () => {
  state.projects = [{ id: 'p1', name: 'One', directory: 'D:\\p1', sessions: [], sessionsKnown: true }];
  state.sessionId = null;
  state.view = 'none';
  state.status = null;
  const calls = wireProjects();
  try {
    await openProjectChat('p1');
    assert.deepEqual(calls.created, ['p1'], 'a genuinely new project could not create a chat');
    assert.deepEqual(calls.opened, []);
  } finally {
    state.sessionId = null;
  }
});

test('an HTTP failure loading projects keeps what the page knew', async () => {
  state.projects = [{ id: 'p1', name: 'One', directory: 'D:\\p1', sessions: [{ id: 'old-chat', created: 1 }], sessionsKnown: true }];
  state.sessionId = null;
  state.view = 'none';
  state.status = null;
  const calls = wireProjects();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => response({ error: 'temporarily unavailable' }, 503);
  try {
    await loadProjects();
    assert.deepEqual(state.projects[0].sessions.map((s) => s.id), ['old-chat'], 'the rail was emptied by a failed request');
    assert.ok(calls.chips.includes('projects unavailable'));
  } finally {
    globalThis.fetch = realFetch;
  }
});
