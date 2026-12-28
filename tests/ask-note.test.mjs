// The line beside a question's title, and the clock Auto-Answer counts on.
//
// The line read "another chat is waiting on you · full auto answers on its next
// check" until 2 Nov: two clauses answering different questions, the first one
// false when the run answers itself. Then a longer sentence, which the operator
// cut back to one short countdown on 3 Nov. The wording and the page clock live in
// `web/ask-note.js` so they can be tested as sentences and numbers, not as a regex
// over app.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { askHeadNote, answerTimeline, permissionNote, toolRefusalText } from '../web/ask-note.js';
import { formPages } from '../src/auto-answer.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('a question in the open chat says what it wants, plainly', () => {
  assert.equal(askHeadNote({ here: true }), 'waiting for your answer');
});

test('a question from another chat says where it is and what to do', () => {
  assert.equal(askHeadNote({ here: false }), 'another chat — answer here to continue');
  // A worker has no chat to open: its question is answered here (8 Nov).
  assert.equal(askHeadNote({ here: false, worker: true }), 'a worker is waiting — answer here to continue');
});

test('under Auto-Answer the note is one short countdown', () => {
  assert.equal(askHeadNote({ here: true, autoAnswer: true, seconds: 10 }), 'Auto-Answering in 10 seconds…');
  assert.equal(askHeadNote({ here: true, autoAnswer: true, seconds: 1 }), 'Auto-Answering in 1 seconds…');
  assert.equal(askHeadNote({ here: true, autoAnswer: true, seconds: 0 }), 'Auto-Answering now…');
  // The location still matters when the question is elsewhere.
  assert.equal(
    askHeadNote({ here: false, autoAnswer: true, seconds: 7 }),
    'another chat — Auto-Answering in 7 seconds…',
  );
  assert.equal(
    askHeadNote({ here: false, worker: true, autoAnswer: true, seconds: 7 }),
    'a worker is waiting — Auto-Answering in 7 seconds…',
  );
  // No quantity, no options, no explanation — the operator asked for exactly this.
  assert.doesNotMatch(askHeadNote({ here: true, autoAnswer: true, seconds: 5 }), /question|recommended/i);
});

test('every page gets its own wait, in order', () => {
  const firstAt = 1_700_000_000_000;
  const wait = 10;
  const at = (s) => ({ firstAt, wait, pages: 3, now: firstAt + s * 1000 });
  assert.deepEqual(answerTimeline(at(0)), { page: 0, seconds: 10 });
  assert.deepEqual(answerTimeline(at(4)), { page: 0, seconds: 6 });
  assert.deepEqual(answerTimeline(at(10)), { page: 1, seconds: 10 });
  assert.deepEqual(answerTimeline(at(14)), { page: 1, seconds: 6 });
  assert.deepEqual(answerTimeline(at(20)), { page: 2, seconds: 10 });
  // Past the last page the clock stays on it — the reply is the sweep's job.
  assert.deepEqual(answerTimeline(at(45)), { page: 2, seconds: 0 });
  // A page appears a moment before the server said it would: still page one.
  assert.deepEqual(answerTimeline(at(-2)), { page: 0, seconds: 12 });
});

test('a form with no fields still has one page, and hidden ones do not count', () => {
  assert.equal(formPages({}), 1);
  assert.equal(formPages({ fields: [{ key: 'a' }, { key: 'b' }] }), 2);
  assert.equal(formPages({ fields: [{ key: 'a' }, { key: 'b', hidden: true }, { key: 'c', type: 'external' }] }), 1);
});

test('the page turns itself while Auto-Answer counts, and is never forced back', () => {
  const js = read('web/ask-panel.js');
  assert.match(js, /import \{ askHeadNote, answerTimeline \} from '\.\/ask-note\.js';/);
  assert.match(js, /const timeline = answerTimeline\(\{ firstAt: n\.firstAt, wait: n\.wait, pages: n\.pages, now \}\)/);
  // Forward only: an operator who clicked ahead is not dragged back by the clock.
  assert.match(js, /const page = Math\.max\(state\.askPage, timeline\.page\);/);
  assert.match(js, /askTick = setInterval\(paintAskNote, 1000\)/);
  // Paging itself is untouched by the switch: one question at a time, always.
  const start = js.indexOf('function applyAskPage');
  const body = js.slice(start, js.indexOf('\nfunction ', start + 10));
  assert.doesNotMatch(body, /autoAnswer/, 'the switch has no say in paging');
  assert.match(body, /ask-page-off/);
});

test('the server sends one page per wait, and the reply after the last one', () => {
  const api = read('src/api.js');
  assert.match(api, /const pages = formPages\(f\);/);
  assert.match(api, /const firstAt = Number\(seen\) \|\| Date\.now\(\);/);
  assert.match(api, /autoAnswerFirstAt: autoAnswer \? firstAt : null/);
  assert.match(api, /autoAnswerPages: pages/);
  assert.match(api, /autoAnswerAt: autoAnswer \? firstAt \+ pages \* waitMs : null/);
  // The sweep must wait the same total, or it answers before the last page is read.
  assert.match(read('src/form-auto.js'), /const wait = waitMs\(\) \* formPages\(form\);/);
});

test('the note reads the asking chat’s Auto-Answer, not the one on screen', () => {
  assert.match(read('src/api.js'), /const autoAnswer = await formAuto\.enabledFor\(f\.sessionID\)/);
  assert.match(read('web/ask-panel.js'), /autoAnswer: \(form\.autoAnswer \?\? state\.automation\?\.autoAnswer\) === true/);
});

test('a permission card counts down to its automatic Allow Once', () => {
  const now = 1_700_000_000_000;
  assert.equal(permissionNote(now + 10_000, now), 'Auto-Permission: Allow Once will be picked in 10 seconds… ');
  assert.equal(permissionNote(now + 1_400, now), 'Auto-Permission: Allow Once will be picked in 2 seconds… ');
  assert.equal(permissionNote(now - 500, now), 'Auto-Permission: Allow Once will be picked now… ');
  const js = read('web/app.js');
  assert.match(read('web/permission-card.js'), /data-perm-due=/);
  assert.match(read('web/permission-card.js'), /permTick = setInterval\(paintPermissionNotes, 1000\)/);
  // The sentence is written once, in the module, like the question's.
  assert.match(read('src/api.js'), /autoPermissionsAt: permissionGate\?\.autoAllowAt/);
  assert.match(read('src/permission-gate.js'), /autoAllowAt: \(id\) => pendingAsks\.get\(id\)\?\.autoAt \?\? null/);
  // The head is two rows: role/task stay whole on the first, the countdown gets
  // the second. A wrapped "QC needs your screen" or a vertical "r3" is the old
  // flex squeeze (24 Nov).
  const css = read('web/synapse.css');
  assert.match(css, /\.perm-head \{[^}]*grid-template-areas:/);
  assert.match(css, /\.perm-head-text \{[^}]*white-space: nowrap/);
  assert.match(css, /\.perm-head-note \{[^}]*grid-area: note/);
  assert.match(css, /\.perm-who \{[^}]*white-space: nowrap/);
});

test('a refused tool call names who refused it, and why', () => {
  const generic = 'The user declined this tool call';
  const policy = {
    effect: 'deny',
    asked: false,
    decidedBy: 'harness',
    scope: 'temp',
    outside: true,
    toolCallId: 'call_1',
    reason: "That is Synapse's own temp folder; models may not read or write there.",
  };
  assert.equal(
    toolRefusalText(generic, policy),
    "Synapse refused this tool call: That is Synapse's own temp folder; models may not read or write there.",
  );
  assert.equal(
    toolRefusalText(generic, { ...policy, reason: '' }),
    'Synapse refused this tool call.',
  );
  const byOperator = { effect: 'deny', asked: true, decidedBy: 'operator', outside: true };
  assert.equal(
    toolRefusalText(generic, { ...byOperator, note: 'Use the project temp folder.' }),
    'You declined this tool call. Use the project temp folder.',
  );
  assert.equal(toolRefusalText(generic, byOperator), 'You declined this tool call.');
  assert.equal(toolRefusalText(generic, { ...byOperator, note: 'Stop Run' }), 'You stopped the run.');
  assert.equal(toolRefusalText(generic, { ...policy, effect: 'allow' }), generic,
    'an allow is not relabelled as a refusal');
  assert.equal(toolRefusalText(generic, null), generic, 'no decision means no attribution');
  assert.equal(toolRefusalText('Could not find oldString in app.js', policy),
    'Could not find oldString in app.js', 'an ordinary tool error must stay as the tool wrote it');

  // After a restart the decision log is gone; the harness note in the transcript still says it.
  assert.equal(
    toolRefusalText(generic, null, "That is Synapse's own temp folder, not yours — nothing of a model's belongs there and nothing in it is kept. A command that needs a temp directory writes into your project."),
    "Synapse refused this tool call: That is Synapse's own temp folder, not yours — nothing of a model's belongs there and nothing in it is kept.",
  );
  assert.equal(
    toolRefusalText(generic, null, 'The operator declined this request, not the work. They said: "Use the project scratch folder." Act on that and keep working.'),
    'You declined this tool call. Use the project scratch folder.',
  );
  assert.equal(
    toolRefusalText(generic, null, 'The operator declined this request, not the work. Try a different approach and keep working.'),
    'You declined this tool call.',
  );
  assert.equal(
    toolRefusalText(generic, null, 'The harness refused that command, not the work. That is not one process it started. Carry on another way.'),
    'Synapse refused this tool call: That is not one process it started.',
  );
});

// 4 Nov: on a remote PC the countdown said "picked now" the moment it started.
// Both numbers compare a timestamp the server wrote with "now" on the page, so
// both clocks have to be reconciled — the HTTP Date header is the reconciler.
test('every countdown runs on the server’s clock, not the page’s', () => {
  const js = read('web/ask-panel.js');
  // 6 Nov: the question's clock moved to ./ask-panel.js. 20 Nov: the permission card
  // moved to ./permission-card.js, so it draws its own countdown there.
  const permissionCard = read('web/permission-card.js');
  // serverNow moved to web/api.js with the fetch wrapper; it is still the same
  // function, so the assertion follows it there.
  assert.match(read('web/api.js'), /export const serverNow = \(\) => Date\.now\(\) \+ \(Number\(state\.clockSkew\) \|\| 0\)/);
  assert.match(read('web/api.js'), /state\.clockSkew = server - Date\.now\(\)/);
  assert.match(read('web/api.js'), /res\.headers\.get\('date'\)/);
  assert.match(permissionCard, /permissionNote\(due, serverNow\(\)\)/);
  assert.match(permissionCard, /permissionNote\(el\.dataset\.permDue, serverNow\(\)\)/);
  assert.match(js, /const now = serverNow\(\);/);
  assert.match(
    js,
    /answerTimeline\(\{ firstAt: n\.firstAt, wait: n\.wait, pages: n\.pages, now: serverNow\(\) \}\)/,
  );
});

test('the note sits flush with the panel, and no nav reserve is left behind', () => {
  const css = read('web/synapse.css');
  assert.match(css, /\.ask-head \{[^}]*padding-right:\s*0/);
  assert.doesNotMatch(css, /\.ask-head \{[^}]*padding-right:\s*104px/, 'the old reserve is gone');
  assert.doesNotMatch(css, /body:has\(\.chat-nav/, 'and so is the rule that stepped aside for it');
});
