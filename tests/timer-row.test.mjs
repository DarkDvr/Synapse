// An armed wake whose card is not on screen.
//
// The timer is owed whether or not the call that set it is drawn: the wake is a message
// into the session. The card is the only place the operator can cancel from, so when the
// call is not among the messages — an earlier page, a replaced chat, a transcript the
// engine trimmed — the chat draws the timer itself (30 Nov).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPage } from './fake-page.mjs';

installPage();
const { state } = await import('../web/state.js');
const { renderTranscript, transcriptWiring, orphanTimerHtml } = await import('../web/transcript.js');
const { chatScrollWiring } = await import('../web/chat-scroll.js');

chatScrollWiring({ renderTranscript, traceOf: () => null, currentRun: () => null, askHost: () => null });
transcriptWiring({ renderRoleActivity() {}, mountAskPost() {}, renderPermissions: () => '', compactPostOf: () => null });

const MINUTE = 60_000;

/** The chat as the page has it: one operator prompt and an answer, no timer call. */
const chat = (now) => [
  { id: 'm1', type: 'user', text: 'go', created: now - 20 * MINUTE },
  { id: 'm2', type: 'assistant', completed: true, created: now - 19 * MINUTE, parts: [{ type: 'text', text: 'Working on it.' }] },
];

const timer = (now, over = {}) => ({
  sessionId: 'ses_1',
  dir: 'F:/p',
  callId: 'call-77',
  comment: 'check if BodySlide has closed',
  askedAt: now - 2 * MINUTE,
  due: now + 8 * MINUTE,
  note: '',
  ...over,
});

function reset(messages, timers) {
  const page = installPage();
  state.messages = messages;
  state.sessionId = 'ses_1';
  state.timers = timers;
  state.timerRecent = [];
  state.earlierCursor = null;
  state.sessionTrace = { key: '', stream: null };
  state.traces = new Map();
  state.alarms = [];
  state.errors = [];
  state.leases = new Map();
  state.open = new Set();
  state.permissions = [];
  state.forms = [];
  state.renderSig = '';
  renderTranscript();
  return page.el('transcript').innerHTML;
}

test('a wake whose call is not on screen is drawn, with its countdown and its chips', () => {
  const now = Date.now();
  const html = reset(chat(now), [timer(now)]);
  assert.match(html, /data-timer-at="\d+"/, 'the pending timer has no countdown');
  assert.match(html, /check if BodySlide has closed/, 'the card does not say what the wait is for');
  assert.match(html, /data-timer-cancel="ses_1"/, 'the operator cannot cancel a wake they cannot see');
  assert.match(html, /data-timer-call="call-77"/, 'the Cancel chip does not name the timer it cancels');
  assert.match(html, /data-line="msg:timer:call-77"/, 'the row is not a named line');
});

test('a timer whose call is on screen is not drawn twice', () => {
  const now = Date.now();
  const messages = [
    ...chat(now),
    {
      id: 'm3',
      type: 'assistant',
      completed: true,
      created: now - MINUTE,
      parts: [
        {
          id: 'call-77',
          type: 'tool',
          name: 'synapse-timer_timer',
          status: 'completed',
          input: { comment: 'check if BodySlide has closed', minutes: 10 },
        },
      ],
    },
  ];
  const html = reset(messages, [timer(now)]);
  assert.equal((html.match(/data-line="msg:timer:call-77"/g) || []).length, 0, 'the same timer was drawn twice');
  assert.equal((html.match(/data-timer-cancel="ses_1"/g) || []).length, 1, 'the card on screen lost its chips');
});

test('the operator’s note is still on it, in the chip', () => {
  const now = Date.now();
  const html = reset(chat(now), [timer(now, { note: 'stop it if it is under 50%' })]);
  assert.match(html, /Note •/, 'the note was lost with the card');
  assert.match(html, /stop it if it is under 50%/, 'the note is not reachable from the row');
});

test('another chat’s timer is not this chat’s row', () => {
  const now = Date.now();
  const html = reset(chat(now), [timer(now, { sessionId: 'ses_other' })]);
  assert.equal(orphanTimerHtml(), '');
  assert.doesNotMatch(html, /data-line="msg:timer:/);
});
