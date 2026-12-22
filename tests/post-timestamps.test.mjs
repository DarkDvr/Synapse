// A model's later text is its own post inside a turn. It needs its own clock: the
// mid-turn statement uses the empty line above it; the closing statement anchors its
// clock to the first line so text wraps clear of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { installPage } from './fake-page.mjs';

const page = installPage();
const { state } = await import('../web/state.js');
const { renderTranscript, transcriptWiring } = await import('../web/transcript.js');
const { chatScrollWiring } = await import('../web/chat-scroll.js');

chatScrollWiring({ renderTranscript, traceOf: () => null, currentRun: () => null, askHost: () => null });
transcriptWiring({ renderRoleActivity() {}, mountAskPost() {}, renderPermissions: () => '', compactPostOf: () => null });

const at = (hour, minute) => new Date(2026, 11, 22, hour, minute, 0).getTime();

function reset(messages) {
  state.messages = messages;
  state.sessionId = 'ses_test';
  state.busy = false;
  state.sessionTrace = { key: '', stream: null };
  state.traces = new Map();
  state.turnNotes = [];
  state.forms = [];
  state.permissions = [];
  state.runs = new Map();
  state.open = new Set();
  state.errors = [];
  state.alarms = [];
  state.timers = [];
  state.leases = new Map();
  state.compactPost = null;
  state.renderSig = '';
  page.el('transcript').innerHTML = '';
  renderTranscript();
  return page.el('transcript').innerHTML;
}

test('a single-post turn keeps one timestamp on its header', () => {
  const html = reset([
    { id: 'u1', type: 'user', created: at(9, 19), text: 'go' },
    {
      id: 'a1',
      type: 'assistant',
      created: at(9, 20),
      completed: at(9, 21),
      parts: [{ type: 'text', text: 'Just the answer.' }],
    },
  ]);
  assert.equal((html.match(/class="msg-time"/g) || []).length, 2, 'one header stamp for each speaker');
  assert.equal((html.match(/class="msg-answer-time"/g) || []).length, 0, 'no duplicate over the text');
  assert.match(html, /class="msg-time">09:20<\/span><span class="msg-role">Architect/);
});

test('mid-turn and closing posts carry their own step times, not the turn start', () => {
  const html = reset([
    { id: 'u1', type: 'user', created: at(9, 14), text: 'go' },
    {
      id: 'a1',
      type: 'assistant',
      created: at(9, 15),
      completed: at(9, 16),
      parts: [
        { type: 'reasoning', text: 'Looking at the files first.' },
        { type: 'text', text: 'Checking the first thing.' },
      ],
    },
    {
      id: 'a2',
      type: 'assistant',
      created: at(9, 16),
      completed: at(9, 17),
      parts: [{ type: 'tool', id: 'call_1', name: 'shell', status: 'completed', output: 'ok' }],
    },
    {
      id: 'a3',
      type: 'assistant',
      created: at(9, 17),
      completed: at(9, 18),
      parts: [{ type: 'text', text: 'All done.' }],
    },
  ]);
  assert.equal((html.match(/class="msg-answer-time"/g) || []).length, 2, 'one for each later post');
  assert.match(
    html,
    /class="msg-answer has-time"[^>]*><span class="msg-answer-time">09:15<\/span><p>Checking the first thing\.<\/p>/,
    'the mid-turn statement uses its own step time, in the empty line above the prose',
  );
  assert.match(
    html,
    /class="msg-answer is-answer is-closing has-time"[^>]*><span class="msg-answer-time">09:17<\/span><p>All done\.<\/p>/,
    'the closing post uses the final step time and keeps its own segment',
  );
  assert.match(html, /class="msg-time">09:15<\/span><span class="msg-role">Architect/, 'header still shows the turn start');
});

test('mid-turn clocks own their empty line and the closing clock anchors to its first line', () => {
  const css = fs.readFileSync(new URL('../web/synapse.css', import.meta.url), 'utf8');
  assert.match(
    css,
    /\.msg-answer-time\s*\{[^}]*position:\s*absolute[^}]*right:\s*0[^}]*font-size:\s*calc\(var\(--chat-fs\) \* 0\.8\)/,
    'the post clock is right-aligned, sized like the header clock, and out of flow',
  );
  assert.match(
    css,
    /\.msg\.assistant \.msg-answer\.has-time\s*\{[^}]*margin-top:\s*20px/,
    'mid-turn posts keep the empty line the clock sits in',
  );
  assert.match(
    css,
    /\.msg\.assistant \.msg-answer\.is-closing\s*\{[^}]*margin-top:\s*30px[^}]*position:\s*relative/,
    'the closing rule keeps its original gap around the post',
  );
  assert.match(
    css,
    /\.msg\.assistant \.msg-answer\.is-closing > \.msg-answer-time\s*\{[^}]*float:\s*right[^}]*margin-left:\s*14px[^}]*line-height:\s*calc\(var\(--chat-fs\) \* 1\.55\)/,
    'the closing clock floats on the first line and reserves its width plus breathing room',
  );
  assert.match(
    css,
    /\.msg-answer > \.msg-answer-time \+ \*\s*\{[^}]*margin-top:\s*0/,
    'the first prose block still has no stray top margin behind the absolute clock',
  );
});
