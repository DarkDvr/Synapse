// The persona's visible contract: the card label and the yellow switch note.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { installPage } from './fake-page.mjs';

installPage();
const { state } = await import('../web/state.js');
const { architectLabel, loadPersona, savePersona, renderPersonaCard } = await import('../web/persona.js');
import { ICONS } from '../web/icons.js';
import {
  setModeNote,
  clearModeNote,
  modeNoteHtml,
  personaHasInstructions,
  compactionWouldHelp,
} from '../web/mode-note.js';

test('the card is named only in Single, and keeps the role in parentheses', () => {
  state.persona = { name: 'Vekra', instructions: 'Speak.' };
  state.mode = 'single';
  assert.equal(architectLabel(), 'Vekra (Architect)');
  state.mode = 'multi';
  assert.equal(architectLabel(), 'Architect');
  state.persona = null;
  state.mode = 'single';
  assert.equal(architectLabel(), 'Architect');
  // A voice without a name still counts as a persona for the glyph, but the
  // card label stays the role.
  state.persona = { name: '', instructions: 'Speak softly.' };
  assert.equal(architectLabel(), 'Architect');
});

test('the card carries the persona mark in Single and never in Multi', () => {
  const h3 = { innerHTML: '', title: '', _personaKey: '' };
  const edit = { title: '', getAttribute: () => '', setAttribute() {} };
  const card = {
    querySelector: (sel) => (sel === '.role-head h3' ? h3 : sel === '.ic-edit' ? edit : null),
  };
  const oldQuery = globalThis.document.querySelector;
  globalThis.document.querySelector = () => card;
  try {
    state.persona = { name: 'Vekra', instructions: 'Speak.' };
    state.mode = 'single';
    renderPersonaCard();
    assert.match(h3.innerHTML, /set-ic/);
    assert.match(h3.innerHTML, /Vekra \(Architect\)/);
    assert.match(h3.title, /Vekra/);
    state.mode = 'multi';
    renderPersonaCard();
    assert.doesNotMatch(h3.innerHTML, /set-ic/);
    assert.equal(h3.innerHTML, 'Architect');
    assert.equal(h3.title, '');
  } finally {
    globalThis.document.querySelector = oldQuery;
    state.persona = null;
    state.mode = 'single';
  }
});

test('a persona has a person mark, not an emoji', () => {
  assert.match(ICONS.person, /circle/);
  assert.match(ICONS.person, /path/);
  assert.doesNotMatch(ICONS.person, /👤/u);
});

test('switching off a persona leaves one yellow note with Compact', () => {
  const previous = { messages: state.messages, compacting: state.compacting, busyInfo: state.busyInfo };
  state.messages = [{ id: 'm1', type: 'user', text: 'work', created: 1 }];
  state.compacting = false;
  state.busyInfo = null;
  state.modeNote = null;
  setModeNote('Vekra');
  const html = modeNoteHtml();
  assert.match(html, /msg-mode-note/);
  assert.match(html, /Synapse · persona off/);
  assert.match(html, /Vekra was the Single-mode persona/);
  assert.match(html, /data-mode-compact/);
  assert.match(html, />Compact</);
  clearModeNote();
  assert.equal(modeNoteHtml(), '');
  state.messages = previous.messages;
  state.compacting = previous.compacting;
  state.busyInfo = previous.busyInfo;
});

test('a persona name alone changes no behaviour and earns no note', () => {
  assert.equal(personaHasInstructions({ name: 'Vekra' }), false);
  assert.equal(personaHasInstructions({ name: 'Vekra', instructions: '   ' }), false);
  assert.equal(personaHasInstructions({ name: 'Vekra', instructions: 'Speak.' }), true);
});

test('a completed compaction answers the recommendation, until the chat moves on', () => {
  const previous = {
    messages: state.messages,
    compacting: state.compacting,
    busyInfo: state.busyInfo,
    compaction: state.compaction,
  };
  state.compacting = false;
  state.busyInfo = null;
  state.modeNote = null;
  state.messages = [{ id: 'm1', type: 'user', created: 1000 }];
  assert.equal(compactionWouldHelp(), true);
  setModeNote('Vekra');
  assert.match(modeNoteHtml(), /data-mode-note/);
  state.messages.push(
    { id: 'm2', type: 'assistant', created: 2000, completed: 2500 },
    { id: 'c1', type: 'compaction', created: 3000, raw: { status: 'completed', time: { completed: 3000 } } },
  );
  assert.equal(compactionWouldHelp(), false, 'a freshly compacted context needs no warning');
  assert.equal(modeNoteHtml(), '', 'the note hides itself after a compaction');
  state.messages.push({ id: 'm3', type: 'user', created: 4000 });
  assert.equal(compactionWouldHelp(), true, 'new talk gives compaction something to do again');
  state.compacting = true;
  assert.equal(compactionWouldHelp(), false, 'a compaction in flight is not recommended again');
  state.compacting = false;
  state.messages = [{ id: 'm1', type: 'user', created: 1000 }];
  state.compaction = {
    startedId: '',
    activeSince: new Map(),
    terminal: new Map([['c1', { status: 'completed', at: 2000 }]]),
  };
  assert.equal(compactionWouldHelp(), false, 'a terminal event settles it before the message loads');
  state.compaction = { startedId: 'c2', activeSince: new Map(), terminal: new Map() };
  assert.equal(compactionWouldHelp(), false, 'an admitted compaction is already taking care of it');
  state.compacting = previous.compacting;
  state.busyInfo = previous.busyInfo;
  state.messages = previous.messages;
  state.compaction = previous.compaction;
  state.modeNote = null;
});

test('an empty chat has nothing to compact and no recommendation', () => {
  const previous = state.messages;
  state.messages = [];
  assert.equal(compactionWouldHelp(), false);
  state.messages = previous;
});

test('loadPersona reads the open project and clears on a null answer', async () => {
  const oldFetch = globalThis.fetch;
  let asked = '';
  state.projects = [{ id: 'p1', directory: 'F:/p1', sessions: [{ id: 's1' }] }];
  state.sessionId = 's1';
  state.persona = null;
  state.personaFor = null;
  try {
    globalThis.fetch = async (url) => {
      asked = String(url);
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({ persona: { name: 'Vekra', instructions: 'Speak.' } }),
      };
    };
    await loadPersona({ force: true });
    assert.equal(asked, '/api/projects/p1/persona');
    assert.equal(state.persona?.name, 'Vekra');
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({ persona: null }),
    });
    await loadPersona({ force: true });
    assert.equal(state.persona, null);
  } finally {
    globalThis.fetch = oldFetch;
    state.projects = [];
    state.sessionId = null;
    state.persona = null;
    state.personaFor = null;
  }
});

test('a persona load that lands after a remove cannot put the voice back', async () => {
  const oldFetch = globalThis.fetch;
  state.projects = [{ id: 'p-race', directory: 'F:/p-race', sessions: [{ id: 's-race' }] }];
  state.sessionId = 's-race';
  state.persona = null;
  state.personaFor = null;
  let release = () => {};
  const response = (obj) => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify(obj),
  });
  try {
    globalThis.fetch = async (url, opts) => {
      if (String(opts?.method || 'GET') === 'PUT') return response({ persona: null });
      return new Promise((resolve) => {
        release = () => resolve(response({ persona: { name: '', instructions: 'Only a voice.' } }));
      });
    };
    const loading = loadPersona({ force: true });
    await new Promise((r) => setTimeout(r, 0));
    await savePersona('p-race', null);
    release();
    await loading;
    assert.equal(state.persona, null, 'the late GET overwrote the remove');
  } finally {
    globalThis.fetch = oldFetch;
    state.projects = [];
    state.sessionId = null;
    state.persona = null;
    state.personaFor = null;
  }
});

test('the app wires the mode note and the shared role dialog', () => {
  const app = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  assert.match(app, /if \(hadVoice && was === 'single' && mode === 'multi' && compactionWouldHelp\(\)\)/);
  assert.match(app, /setModeNote\(state\.persona\?\.name \|\| ''\)/);
  assert.doesNotMatch(app, /setModeNote\('on'/);
  assert.match(app, /clearModeNote\(\);\s*\n\s*const effect = noteCompactionLifecycle\(ev\);/);
  assert.match(app, /clearModeNote\(\);\s*\n\s*beginCompactionStandIn\(ev\.sessionId, Number\(ev\.at\) \|\| Date\.now\(\), 'quiet'\);/);
  assert.match(app, /if \(role\) editRoleSettings\(role\);/);
  assert.match(app, /clearModeNote\(\);/);
  const roleModels = fs.readFileSync(new URL('../web/role-models.js', import.meta.url), 'utf8');
  assert.match(roleModels, /roleId === 'architect' && state\.mode === 'single'/);
  assert.match(roleModels, /label: isPersona \? 'Instructions' : 'Instructions for this role'/);
  assert.match(roleModels, /savePersona\(project\.id/);
  const composer = fs.readFileSync(new URL('../web/composer.js', import.meta.url), 'utf8');
  assert.match(composer, /clearModeNote\(\);/);
  const compact = fs.readFileSync(new URL('../web/compact.js', import.meta.url), 'utf8');
  assert.match(compact, /clearModeNote\(\);\s*\n\s*state\.compactUntil = 0;/);
});
