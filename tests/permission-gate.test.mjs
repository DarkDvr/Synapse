// The gate: an engine event in, a reply out, or nothing for the operator.
//
// The policy itself is tested in permissions.test.mjs. This is the plumbing —
// which session asked, which directory it runs in, and what the engine is told.
//
// Run: node tests\permission-gate.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createPermissionGate } from '../src/permission-gate.js';
import { createDesk } from '../src/desk.js';
import { createResourceArbiter } from '../src/resource-arbiter.js';
import { ROOT } from '../src/paths.js';
import { normalizeSession } from '../src/engines/base.js';

const HOME = 'C:/Users/tester';
const PROJECT = 'F:/dev/Synapse.Projects/demo';
const quiet = { channel: () => ({ info() {}, warn() {}, error() {}, debug() {} }) };

function setup({ directory = PROJECT, metadata = { synapse: { role: 'coder-1', task: 'Add CSV import' } }, desk = null, timeoutMs = 20_000 } = {}) {
  const replies = [];
  const engine = {
    async getSession(id) {
      return { id, directory, metadata };
    },
    async replyPermission(sessionId, requestId, decision) {
      replies.push({ sessionId, requestId, decision });
    },
  };
  const gate = createPermissionGate({
    engine,
    logger: quiet,
    root: ROOT,
    home: HOME,
    // The shipped default: Synapse is a built-in prohibited entry.
    getProtection: () => [{ path: ROOT, label: 'Synapse', write: false, read: true }],
    desk,
    permissionTimeoutMs: timeoutMs,
  });
  return { gate, replies };
}

const event = (action, resources, extra = {}) => ({
  type: 'permission.asked',
  sessionId: 'ses_1',
  raw: {
    id: 'evt_1',
    type: 'permission.asked',
    data: {
      id: 'req_1',
      sessionID: 'ses_1',
      action,
      resources,
      source: { type: 'tool', messageID: 'msg_1', id: 'call_1' },
    },
  },
  ...extra,
});

test('a write inside the workspace is allowed with "once"', async () => {
  const { gate, replies } = setup();
  await gate.handle(event('edit', ['src/app.js']));
  assert.deepEqual(replies, [{ sessionId: 'ses_1', requestId: 'req_1', decision: 'once' }]);
});

// The engine lists a request as pending from the moment it raises it, so the page
// could paint a card for a request the policy was already answering — the flash
// that looked like "permissions appearing and disappearing" in a run where every
// call was allowed (30 Oct). The gate says which ones it is holding, and the list
// endpoint skips them.
test('the gate marks a request as answering only until its reply lands', async () => {
  let release;
  const engine = {
    async getSession(id) {
      return { id, directory: PROJECT, metadata: { synapse: { role: 'coder-1' } } };
    },
    async replyPermission() {
      await new Promise((resolve) => { release = resolve; });
    },
  };
  const gate = createPermissionGate({ engine, logger: quiet, root: ROOT, home: HOME });
  const running = gate.handle(event('edit', ['src/app.js']));
  for (let i = 0; i < 50 && !release; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(typeof release, 'function', 'the reply should be in flight');
  assert.equal(gate.answering('req_1'), true);
  release();
  await running;
  assert.equal(gate.answering('req_1'), false);
});

test('a request left to the operator is not marked as answering', async () => {
  const { gate } = setup();
  await gate.handle(event('edit', ['C:/Projects/other/main.js']));
  assert.equal(gate.answering('req_1'), false, 'the card is the operator’s, not the gate’s');
});

// The shell tool can run in a subfolder. The ask carries no workdir, so the gate
// used to resolve `../docs` against the project root and call a file inside the
// project an escape into Synapse.Projects (25 Nov). Use the workdir the call
// announced; without one, the project root is still the right answer.
test('a shell ask is judged from the workdir the call announced', async () => {
  const gate = createPermissionGate({
    engine: {
      async getSession(id) { return { id, directory: PROJECT, metadata: { synapse: { role: 'coder-1' } } }; },
      async replyPermission() {},
    },
    logger: quiet,
    root: ROOT,
    home: HOME,
    getProtection: () => [
      { path: ROOT, label: 'Synapse', write: false, read: true },
      { path: 'F:/dev/Synapse.Projects', label: 'Synapse projects', write: false, read: true },
    ],
    permissionTimeoutMs: 10,
  });
  gate.observe({
    type: 'session.tool.called',
    raw: { data: { sessionID: 'ses_1', id: 'call_1', name: 'shell', input: { command: 'git diff -- ../docs/design.md', workdir: `${PROJECT}/.project` } } },
  });
  const allowed = await gate.handle(event('shell', ['git diff -- ../docs/design.md']));
  assert.equal(allowed.effect, 'allow', 'a subfolder workdir was judged as the project root');

  const plain = setup();
  const refused = await plain.gate.handle(event('shell', ['git diff -- ../docs/design.md']));
  assert.equal(refused.effect, 'deny', 'the project fence was widened without a workdir');
});

// ── the screen ──────────────────────────────────────────────────
// The one thing the harness does that is not about files: a window brought to the
// front takes the operator's mouse, keyboard and focus. It asks, once, and the
// operator's own click is the only answer — no timeout, no Auto-Permissions, no
// remembered "Always Allow" (5 Nov).
const SHOT = '& "F:\\dev\\Synapse\\skills\\app-check\\bin\\window.ps1" -Action shot -TargetPid 111000 -Out shots\\t5.png';

test('a window grab asks the operator, and waits when the switch is off', async () => {
  const desk = createDesk();
  const { gate, replies } = setup({ desk, timeoutMs: 10 });
  const verdict = await gate.handle(event('shell', [SHOT]));
  assert.equal(verdict.effect, 'ask');
  assert.equal(verdict.scope, 'desk');
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(replies, [], 'the card is the operator’s: no timeout answers it');
  assert.equal(desk.holds(PROJECT), false, 'nothing is taken before the answer');
});

test('with Auto-Permissions on, the desk card is allowed after the same wait', async () => {
  // Overnight work has to be possible: the switch the operator turned on for this
  // project answers the screen card too, on the same cooldown. The card is still
  // drawn, so an operator who is awake sees it and can take the screen back.
  const desk = createDesk();
  const { gate, replies } = setup({ desk, timeoutMs: 10 });
  await gate.setAutoPermissions('ses_1', true, PROJECT);
  await gate.handle(event('shell', [SHOT]));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(replies.at(-1)?.decision, 'once');
  assert.equal(desk.holds(PROJECT), true, 'the screen was handed over by the switch');
});

test('a harness screen ask reads the saved Auto-Permissions after a restart', async () => {
  const engine = {
    async listSessions() {
      return [
        { id: 'ses_worker', directory: PROJECT, internal: true, updated: 20, metadata: { synapse: { automation: { autoPermissions: true } } } },
        { id: 'ses_chat', directory: PROJECT, internal: false, updated: 10, metadata: { synapse: { automation: { autoPermissions: true } } } },
      ];
    },
    async getSession() { throw new Error('no session fetch needed'); },
    async replyPermission() {},
  };
  const gate = createPermissionGate({ engine, logger: quiet, root: ROOT, home: HOME, permissionTimeoutMs: 7000 });
  assert.equal(await gate.autoTermsForDirectory(PROJECT), 7000, 'the saved project chat arms the screen ask');
  assert.equal(await gate.autoTermsForDirectory('F:/dev/Synapse.Projects/other'), null, 'another project stays manual');
  // A toggle in this run is authoritative, including an explicit off, over the saved value.
  await gate.setAutoPermissions('ses_chat', false, PROJECT);
  assert.equal(await gate.autoTermsForDirectory(PROJECT), null, 'an explicit off is not overridden by saved metadata');
});

test('an allowed screen permission waits for the queued desk grant before it may be replied', async () => {
  const resources = createResourceArbiter({ defaultHoldMs: 60_000 });
  const desk = createDesk({ resourceArbiter: resources });
  desk.take({ dir: 'F:/dev/Synapse.Projects/other', role: 'coder-2', task: 't9', reason: 'holding it' });
  const { gate, replies } = setup({ desk, timeoutMs: 10 });
  await gate.handle(event('shell', [SHOT]));
  let finished = false;
  const awaitingScreen = gate.prepareAnswer('req_1', 'once').then((out) => { finished = true; return out; });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(finished, false, 'the answer waits while another project owns the screen');
  assert.equal(resources.snapshot().queue.length, 1);
  assert.equal(replies.length, 0, 'the caller must not tell the engine "allow" yet');
  desk.release('first holder finished');
  const prepared = await awaitingScreen;
  assert.deepEqual([prepared.desk, prepared.ok, prepared.allowed], [true, true, true]);
  assert.equal(desk.holds(PROJECT), true, 'the grant exists before the API sends its reply');
  assert.equal(replies.length, 0, 'the API owns the engine reply after prepareAnswer returns');
  desk.release('test finished');
});

test('an auto-allowed screen permission also waits for the resource before replying', async () => {
  const resources = createResourceArbiter({ defaultHoldMs: 60_000 });
  const desk = createDesk({ resourceArbiter: resources });
  desk.take({ dir: 'F:/dev/Synapse.Projects/other', role: 'coder-2', task: 't9', reason: 'holding it' });
  const { gate, replies } = setup({ desk, timeoutMs: 10 });
  await gate.setAutoPermissions('ses_1', true, PROJECT);
  await gate.handle(event('shell', [SHOT]));
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(replies.length, 0, 'full-auto cannot answer allow until the grant is ready');
  desk.release('first holder finished');
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.deepEqual(replies.map((r) => r.decision), ['once']);
  assert.equal(desk.holds(PROJECT), true);
  desk.release('test finished');
});

test('stopping a turn cancels its queued screen permission before it can be granted', async () => {
  const resources = createResourceArbiter({ defaultHoldMs: 60_000 });
  const desk = createDesk({ resourceArbiter: resources });
  desk.take({ dir: 'F:/dev/Synapse.Projects/other', role: 'coder-2', task: 't9', reason: 'holding it' });
  const { gate, replies } = setup({ desk, timeoutMs: 10 });
  await gate.handle(event('shell', [SHOT]));
  const waiting = gate.prepareAnswer('req_1', 'once');
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(resources.snapshot().queue.length, 1);
  assert.equal(gate.cancelDesk('someone-else'), 0, 'another turn cannot cancel this wait');
  assert.equal(gate.cancelDesk('ses_1'), 1);
  const out = await waiting;
  assert.equal(out.cancelled, true);
  assert.equal(out.allowed, false);
  assert.equal(resources.snapshot().queue.length, 0);
  assert.equal(replies.length, 0, 'the stopped turn is not answered behind the operator');
  desk.release('first holder finished');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(desk.holds(PROJECT), false, 'a cancelled wait never receives a later grant');
});

test('allowing the card is what hands the screen over, and then it is not asked again', async () => {
  const desk = createDesk();
  const { gate, replies } = setup({ desk, timeoutMs: 10 });
  await gate.handle(event('shell', [SHOT]));
  assert.equal(desk.holds(PROJECT), false);
  gate.answered('req_1', 'once');
  assert.equal(desk.holds(PROJECT), true, 'the operator said yes');
  const second = await gate.handle(event('shell', [SHOT], { raw: { id: 'evt_2', type: 'permission.asked', data: { id: 'req_2', sessionID: 'ses_1', action: 'shell', resources: [SHOT] } } }));
  assert.equal(second.effect, 'allow');
  assert.deepEqual(replies.at(-1), { sessionId: 'ses_1', requestId: 'req_2', decision: 'once' });
});

test('rejecting the card takes nothing', async () => {
  const desk = createDesk();
  const { gate } = setup({ desk, timeoutMs: 10 });
  await gate.handle(event('shell', [SHOT]));
  gate.answered('req_1', 'reject');
  assert.equal(desk.holds(PROJECT), false);
});
test('a write into the harness is rejected', async () => {
  const { gate, replies } = setup();
  await gate.handle(event('edit', [`${ROOT}/src/api.js`]));
  assert.equal(replies.length, 1);
  assert.equal(replies[0].decision, 'reject');
});

test('a command that reads the harness log is allowed', async () => {
  const { gate, replies } = setup();
  await gate.handle(event('shell', [`Get-Content ${ROOT}/logs/app.log -Tail 5`]));
  assert.equal(replies[0]?.decision, 'once');
});

test('a command that writes the harness is rejected', async () => {
  const { gate, replies } = setup();
  await gate.handle(event('shell', [`Set-Content ${ROOT}/AGENTS.md hi`]));
  assert.equal(replies[0]?.decision, 'reject');
});

test('a write outside the workspace is left to the operator', async () => {
  const { gate, replies } = setup();
  await gate.handle(event('edit', ['C:/Projects/other/main.js']));
  assert.deepEqual(replies, []);
});

test('a secrets file is left to the operator, not decided silently', async () => {
  const { gate, replies } = setup();
  await gate.handle(event('read', ['.env']));
  assert.deepEqual(replies, []);
});

test('a session with no directory is left to the operator', async () => {
  const replies = [];
  const engine = {
    async getSession() { return null; },
    async replyPermission(...args) { replies.push(args); },
  };
  const gate = createPermissionGate({ engine, logger: quiet, root: ROOT, home: HOME });
  await gate.handle(event('edit', ['src/app.js']));
  assert.deepEqual(replies, []);
});

test('an event without a request id is ignored', async () => {
  const { gate, replies } = setup();
  await gate.handle({ type: 'permission.asked', sessionId: 'ses_1', raw: { data: { action: 'edit' } } });
  assert.deepEqual(replies, []);
});

test('a failed reply is logged, not thrown at the event loop', async () => {
  const engine = {
    async getSession() { return { directory: PROJECT, metadata: {} }; },
    async replyPermission() { throw new Error('engine gone'); },
  };
  const gate = createPermissionGate({ engine, logger: quiet, root: ROOT, home: HOME });
  const verdict = await gate.handle(event('edit', ['src/app.js']));
  assert.equal(verdict.effect, 'allow');
});

test('the request is read from the event envelope the engine actually sends', () => {
  const { gate } = setup();
  const request = gate.requestOf(event('edit', ['src/app.js']));
  assert.deepEqual(request, {
    requestId: 'req_1',
    sessionId: 'ses_1',
    action: 'edit',
    resources: ['src/app.js'],
    toolCallId: 'call_1',
  });
});

test('a decision is recorded against the tool call that asked', async () => {
  const seen = [];
  const engine = {
    async getSession() {
      return { directory: PROJECT, metadata: { synapse: { role: 'coder-1', task: 't1' } } };
    },
    async replyPermission() {},
  };
  const gate = createPermissionGate({
    engine,
    logger: quiet,
    root: ROOT,
    home: HOME,
    onDecision: (entry) => seen.push(entry),
  });
  await gate.handle(event('edit', ['src/app.js']));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].toolCallId, 'call_1');
  assert.equal(seen[0].outside, false);
  assert.equal(seen[0].scope, 'project');
  assert.equal(seen[0].decided, true);
  assert.equal(seen[0].decidedBy, 'harness');
  assert.equal(seen[0].asked, false, 'an auto-answer did not ask the operator');
});

test('a shell ask with no source is pinned to the call it blocks', async () => {
  // Measured on 2.1.2: permission.asked for a shell has no `source`, so the
  // request id alone could never name the chip's tool call.
  const seen = [];
  const engine = {
    async getSession() { return { directory: PROJECT, metadata: {} }; },
    async replyPermission() {},
  };
  const gate = createPermissionGate({
    engine,
    logger: quiet,
    root: ROOT,
    home: HOME,
    onDecision: (entry) => seen.push(entry),
  });
  gate.observe({
    type: 'session.tool.input.started',
    sessionId: 'ses_1',
    raw: { data: { sessionID: 'ses_1', id: 'call_shell', name: 'shell' } },
  });
  gate.observe({
    type: 'session.tool.called',
    sessionId: 'ses_1',
    raw: {
      data: {
        sessionID: 'ses_1',
        id: 'call_shell',
        name: 'shell',
        input: { command: 'Set-Content D:/scratch/out.txt hi' },
      },
    },
  });
  const ask = event('shell', ['Set-Content D:/scratch/out.txt hi']);
  delete ask.raw.data.source;
  await gate.handle(ask);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].toolCallId, 'call_shell');
});

test('a source id still wins over the remembered calls', async () => {
  const seen = [];
  const engine = {
    async getSession() { return { directory: PROJECT, metadata: {} }; },
    async replyPermission() {},
  };
  const gate = createPermissionGate({
    engine,
    logger: quiet,
    root: ROOT,
    home: HOME,
    onDecision: (entry) => seen.push(entry),
  });
  gate.observe({
    type: 'session.tool.called',
    sessionId: 'ses_1',
    raw: { data: { sessionID: 'ses_1', id: 'call_other', name: 'edit', input: { filePath: 'src/app.js' } } },
  });
  await gate.handle(event('edit', ['src/app.js']));
  assert.equal(seen[0].toolCallId, 'call_1');
});

test('an outside ask is recorded as pending, not as a decided chip', async () => {
  const seen = [];
  const engine = {
    async getSession() {
      return { directory: PROJECT, metadata: {} };
    },
    async replyPermission() {
      throw new Error('the gate must not answer an outside request itself');
    },
  };
  const gate = createPermissionGate({
    engine,
    logger: quiet,
    root: ROOT,
    home: HOME,
    onDecision: (entry) => seen.push(entry),
  });
  await gate.handle(event('edit', ['D:/x.txt']));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].effect, 'ask');
  assert.equal(seen[0].decided, false);
  assert.equal(seen[0].outside, true);
  assert.equal(seen[0].scope, 'outside');
});

test('a refusal carries an explanation, an allow does not', async () => {
  const replies = [];
  const notes = [];
  const engine = {
    async getSession() {
      return { directory: PROJECT, metadata: { synapse: { role: 'coder-1' } } };
    },
    async replyPermission(sessionId, requestId, decision) {
      replies.push(decision);
    },
    async synthetic(sessionId, text) {
      notes.push(text);
    },
  };
  const gate = createPermissionGate({ engine, logger: quiet, root: ROOT, home: HOME });
  // A credential store: refused permanently, and the asking worker is told why.
  await gate.handle(event('read', [`${HOME}/.ssh/id_rsa`]));
  assert.equal(replies[0], 'reject');
  // The synthetic note is fired without awaiting; let its microtask run.
  await new Promise((r) => setImmediate(r));
  assert.equal(notes.length, 1);
  assert.match(notes[0], /permanently/);

  await gate.handle(event('edit', ['src/app.js']));
  await new Promise((r) => setImmediate(r));
  assert.equal(replies[1], 'once');
  assert.equal(notes.length, 1, 'an allow has nothing to explain');
});

test('a protected-path refusal tells the model the exact path, entry and rule that stopped it', async () => {
  const replies = [];
  const notes = [];
  const engine = {
    async getSession() {
      return { directory: PROJECT, metadata: { synapse: { role: 'architect' } } };
    },
    async replyPermission(sessionId, requestId, decision) {
      replies.push(decision);
    },
    async synthetic(sessionId, text, meta) {
      notes.push({ text, meta });
    },
  };
  const gate = createPermissionGate({
    engine,
    logger: quiet,
    root: ROOT,
    home: HOME,
    getProtection: () => [{ path: 'F:/AI/models', label: 'models', write: false, read: true }],
  });
  const command = "ReadSpeed 'F:/AI/models/mmproj.gguf' 256";
  await gate.handle(event('shell', [command]));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(replies, ['reject']);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].meta.description, 'PROHIBITED');
  assert.match(notes[0].text, /F:\/AI\/models\/mmproj\.gguf/);
  assert.match(notes[0].text, /protected by F:\/AI\/models \(Write cleared\)/);
  assert.match(notes[0].text, /Shell statement "ReadSpeed" is not a recognised read-only command/);
  assert.match(notes[0].text, /counts as a possible change/);
  assert.match(notes[0].text, /If you only meant to read, use Get-Content or Get-Item; that is allowed\./);
  assert.match(notes[0].text, /If you were trying to change it, stop and say so in your report/);
  assert.doesNotMatch(notes[0].text, /Program Files/);
});

test('a refusal to the Architect is told too, so its turn can carry on', async () => {
  const replies = [];
  const notes = [];
  const engine = {
    async getSession() {
      return { directory: PROJECT, metadata: {} }; // the Architect has no role metadata
    },
    async replyPermission(sessionId, requestId, decision) {
      replies.push(decision);
    },
    async synthetic(sessionId, text) {
      notes.push(text);
    },
  };
  const gate = createPermissionGate({ engine, logger: quiet, root: ROOT, home: HOME });
  // The engine ends the model's turn when a call is declined ("Step interrupted"), so
  // a refusal nobody explains leaves it stopped with no way to change course. The
  // Architect is no different from a worker here (18 Nov: three attempts to stop one
  // process ended three turns with nothing said).
  await gate.handle(event('read', [`${HOME}/.ssh/id_rsa`]));
  await new Promise((r) => setImmediate(r));
  assert.equal(replies[0], 'reject');
  assert.equal(notes.length, 1, 'the turn is over; the note is the only thing the model hears');
  assert.match(notes[0], /permanently/);
  assert.doesNotMatch(notes[0], /They said/, 'a policy refusal did not decline anything the operator said');
});

test('a refused kill tells the model how to stop one process', async () => {
  const notes = [];
  const engine = {
    async getSession() {
      return { directory: PROJECT, metadata: {} };
    },
    async replyPermission() {},
    async synthetic(sessionId, text, meta) {
      notes.push({ text, meta });
    },
  };
  const gate = createPermissionGate({ engine, logger: quiet, root: ROOT, home: HOME });
  const verdict = await gate.handle(
    event('shell', ['Get-Process python | ForEach-Object { Stop-Process -Id $_.Id -Force }']),
  );
  assert.equal(verdict.effect, 'deny');
  assert.equal(verdict.scope, 'processes');
  await new Promise((r) => setImmediate(r));
  assert.equal(notes.length, 1);
  // The policy's own sentence, not a general "do not try again": it names the shape
  // that is allowed, which is the only thing that can set the model back on course.
  assert.match(notes[0].text, /not the work/);
  assert.match(notes[0].text, /by its id/);
  assert.equal(notes[0].meta.description, 'permission refused');
});

test('a multi-line command sent as resources still asks', async () => {
  const { gate, replies } = setup();
  await gate.handle(
    event('shell', ['Test-Path F:\\perm-test', 'Set-Content -Path F:\\perm-test\\newline.txt -Value x']),
  );
  assert.deepEqual(replies, [], 'the outside write must be left to the operator');
});

test('a remembered request is allowed once without asking again', async () => {
  const seen = [];
  const replies = [];
  const engine = {
    async getSession() {
      return { directory: PROJECT, metadata: {} };
    },
    async replyPermission(sessionId, requestId, decision) {
      replies.push(decision);
    },
  };
  const gate = createPermissionGate({
    engine,
    logger: quiet,
    root: ROOT,
    home: HOME,
    onDecision: (entry) => seen.push(entry),
  });
  gate.remember('ses_1', 'edit', ['D:/x.txt']);
  await gate.handle(event('edit', ['D:/x.txt']));
  // The engine is told "once", never "always": its own always would save a
  // project-wide pattern.
  assert.deepEqual(replies, ['once']);
  assert.equal(seen[0].effect, 'allow');
  assert.equal(seen[0].asked, false);
  assert.equal(seen[0].decidedBy, 'operator');
  assert.match(seen[0].reason, /earlier/);
});

test('a remembered request does not widen to a different path', async () => {
  const replies = [];
  const engine = {
    async getSession() {
      return { directory: PROJECT, metadata: {} };
    },
    async replyPermission(sessionId, requestId, decision) {
      replies.push(decision);
    },
  };
  const gate = createPermissionGate({ engine, logger: quiet, root: ROOT, home: HOME });
  gate.remember('ses_1', 'edit', ['D:/x.txt']);
  await gate.handle(event('edit', ['D:/y.txt']));
  assert.deepEqual(replies, []);
});

test('a remembered shell command covers the same script with a different tail', async () => {
  const { gate, replies } = setup();
  const script = 'D:/scratch/probe.ps1';
  gate.remember('ses_1', 'shell', [`powershell -NoProfile -File "${script}"`]);
  await gate.handle(
    event('shell', [`powershell -NoProfile -ExecutionPolicy Bypass -File "${script}" 2>&1 | Select-Object -First 30`]),
  );
  assert.deepEqual(replies, [{ sessionId: 'ses_1', requestId: 'req_1', decision: 'once' }]);
});

test('a remembered shell command does not cover another script', async () => {
  const { gate, replies } = setup();
  gate.remember('ses_1', 'shell', ['powershell -NoProfile -File "D:/scratch/probe.ps1"']);
  await gate.handle(event('shell', ['powershell -NoProfile -File "D:/scratch/other.ps1"']));
  assert.deepEqual(replies, [], 'a different file still asks');
});

test('a remembered request never overrides a refusal', async () => {
  const seen = [];
  const replies = [];
  const engine = {
    async getSession() {
      return { directory: PROJECT, metadata: {} };
    },
    async replyPermission(sessionId, requestId, decision) {
      replies.push(decision);
    },
  };
  const gate = createPermissionGate({
    engine,
    logger: quiet,
    root: ROOT,
    home: HOME,
    getProtection: () => [{ path: ROOT, label: 'Synapse', write: false, read: true }],
    onDecision: (entry) => seen.push(entry),
  });
  gate.remember('ses_1', 'edit', [`${ROOT}/src/api.js`]);
  await gate.handle(event('edit', [`${ROOT}/src/api.js`]));
  assert.deepEqual(replies, ['reject']);
  assert.equal(seen[0].effect, 'deny');
});

// A permission that nobody answers, when the operator has turned the timeout on:
// it is allowed once after the wait, so an unattended project keeps moving. The
// gate is the only thing that may answer it, and only for `ask` verdicts — a
// harness write or a credential store is denied before a card exists.
test('an unanswered ask is allowed once after the timeout', async () => {
  const seen = [];
  const replies = [];
  const engine = {
    async getSession() { return { directory: PROJECT, metadata: {} }; },
    async replyPermission(sessionId, requestId, decision) { replies.push(decision); },
  };
  const gate = createPermissionGate({
    engine, logger: quiet, root: ROOT, home: HOME, permissionTimeoutMs: 30,
    onDecision: (entry) => seen.push(entry),
  });
  gate.setFullAuto('ses_1', true);
  await gate.handle(event('shell', ['Set-Content D:/scratch/timeout.txt hi']));
  assert.deepEqual(replies, [], 'nothing is answered while the card is up');
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(replies, ['once'], 'the timeout answers once');
  const decided = seen.find((entry) => entry.decided);
  assert.equal(decided?.decidedBy, 'timeout');
  assert.equal(decided?.effect, 'allow');
});

test('a zero wait answers at once and never leaves a card', async () => {
  const seen = [];
  const replies = [];
  const engine = {
    async getSession() { return { directory: PROJECT, metadata: {} }; },
    async replyPermission(sessionId, requestId, decision) { replies.push(decision); },
  };
  const gate = createPermissionGate({
    engine, logger: quiet, root: ROOT, home: HOME, getTimeoutMs: () => 0,
    onDecision: (entry) => seen.push(entry),
  });
  gate.setFullAuto('ses_1', true);
  await gate.handle(event('shell', ['Set-Content D:/scratch/zero.txt hi']));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(replies, ['once'], 'answered immediately, not after a timer');
  assert.equal(gate.answered('req_1'), false, 'no pending card is left behind');
  const decided = seen.find((entry) => entry.decided);
  assert.equal(decided?.decidedBy, 'full-auto');
  assert.equal(decided?.asked, false, 'the operator was never shown a card');
});

test('changing the wait re-arms a card that is already open', async () => {
  const replies = [];
  const seen = [];
  let wait = 60_000;
  const engine = {
    async getSession() { return { directory: PROJECT, metadata: {} }; },
    async replyPermission(sessionId, requestId, decision) { replies.push(decision); },
  };
  const gate = createPermissionGate({
    engine, logger: quiet, root: ROOT, home: HOME, getTimeoutMs: () => wait,
    onDecision: (entry) => seen.push(entry),
  });
  gate.setFullAuto('ses_1', true);
  await gate.handle(event('shell', ['Set-Content D:/scratch/retime.txt hi']));
  assert.deepEqual(replies, [], 'the card is waiting on the old number');
  wait = 0;
  gate.retime();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(replies, ['once'], 'the new zero answers it at once');
  assert.equal(seen.find((entry) => entry.decided)?.decidedBy, 'full-auto');
});

test('an operator answer cancels the timeout', async () => {
  const replies = [];
  const engine = {
    async getSession() { return { directory: PROJECT, metadata: {} }; },
    async replyPermission(sessionId, requestId, decision) { replies.push(decision); },
  };
  const gate = createPermissionGate({ engine, logger: quiet, root: ROOT, home: HOME, permissionTimeoutMs: 30 });
  gate.setFullAuto('ses_1', true);
  await gate.handle(event('shell', ['Set-Content D:/scratch/timeout2.txt hi']));
  gate.answered('req_1');
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(replies, [], 'the card was answered, so the timer must not fire');
});

test('the timeout is off unless the session says so', async () => {
  const replies = [];
  const engine = {
    async getSession() { return { directory: PROJECT, metadata: {} }; },
    async replyPermission(sessionId, requestId, decision) { replies.push(decision); },
  };
  const gate = createPermissionGate({ engine, logger: quiet, root: ROOT, home: HOME, permissionTimeoutMs: 30 });
  await gate.handle(event('shell', ['Set-Content D:/scratch/timeout3.txt hi']));
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(replies, [], 'the card still waits for the operator');
});

test('a session saved with the timeout on honours it without a fresh toggle', async () => {
  const replies = [];
  const engine = {
    async getSession() { return { directory: PROJECT, metadata: { synapse: { permissionTimeout: true } } }; },
    async replyPermission(sessionId, requestId, decision) { replies.push(decision); },
  };
  const gate = createPermissionGate({ engine, logger: quiet, root: ROOT, home: HOME, permissionTimeoutMs: 30 });
  await gate.handle(event('shell', ['Set-Content D:/scratch/timeout4.txt hi']));
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(replies, ['once']);
});

test('the session payload carries the permission timeout flag', () => {
  const on = normalizeSession({ id: 's1', metadata: { synapse: { permissionTimeout: true, auto: true } } });
  assert.equal(on.fullAuto, true);
  assert.equal(on.auto, true);
  assert.equal(normalizeSession({ id: 's2' }).fullAuto, false);
});

// Full auto is the chat's switch. A worker asking for a shell command belongs to
// the same project, and its session metadata does not carry the switch; before
// 30 Oct the card sat under a note that promised "answer immediately" and was
// never armed.
const askFor = (sessionId, requestId, resource) => ({
  type: 'permission.asked',
  sessionId,
  raw: {
    id: `evt_${requestId}`,
    type: 'permission.asked',
    data: {
      id: requestId,
      sessionID: sessionId,
      action: 'shell',
      resources: [resource],
      source: { type: 'tool', messageID: 'msg_w', id: `call_${requestId}` },
    },
  },
});

test('full auto on the chat answers a worker ask in the same project', async () => {
  const replies = [];
  const engine = {
    async getSession(id) {
      return { id, directory: PROJECT, metadata: { synapse: { role: 'coder-1' } } };
    },
    async replyPermission(sessionId, requestId, decision) { replies.push({ sessionId, requestId, decision }); },
  };
  const gate = createPermissionGate({
    engine, logger: quiet, root: ROOT, home: HOME, permissionTimeoutMs: 30,
  });
  gate.setFullAuto('ses_arch', true, PROJECT);
  await gate.handle(askFor('ses_worker', 'req_w', 'Set-Content D:/scratch/worker.txt hi'));
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(replies, [{ sessionId: 'ses_worker', requestId: 'req_w', decision: 'once' }]);
});

test('turning full auto off on the chat overrides a worker saved with it on', async () => {
  const replies = [];
  const engine = {
    async getSession(id) {
      return { id, directory: PROJECT, metadata: { synapse: { role: 'coder-1', fullAuto: true } } };
    },
    async replyPermission(sessionId, requestId, decision) { replies.push(decision); },
  };
  const gate = createPermissionGate({
    engine, logger: quiet, root: ROOT, home: HOME, permissionTimeoutMs: 30,
  });
  gate.setFullAuto('ses_arch', false, PROJECT);
  await gate.handle(askFor('ses_worker', 'req_w2', 'Set-Content D:/scratch/worker2.txt hi'));
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(replies, [], 'the operator turned it off; the worker metadata is older news');
});
