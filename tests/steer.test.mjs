// The operator's steer: guidance into work that is already running.
//
// The engine side is a prompt with `delivery: "steer"` (measured on 2.1.2: it
// joins the running turn and is read at the next step boundary). These tests
// pin the Synapse side: who receives it, what the model is told it is, what the
// record keeps, and what the Architect reads afterwards.
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunner } from '../src/runs.js';
import { briefSession, appendRun } from '../src/plans.js';
import { OpenCodeEngine } from '../src/engines/opencode.js';
import { steerNotes } from '../web/traces.js';
import { settleSteerCopies, isSteerEcho, steerStore } from '../web/steer.js';
import { state } from '../web/state.js';
import { tmpdir } from './tmpdir.mjs';

const ROOT = tmpdir('synapse-steer-test-');
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function project(name) {
  const dir = path.join(ROOT, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, '.project'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.project', 'plan.json'),
    JSON.stringify({
      version: 1,
      goal: 'test',
      summary: '',
      tasks: [
        { id: 't1', title: 'Do the thing', role: 'coder-1', status: 'todo', detail: 'd', dependsOn: [], result: null, note: null },
      ],
    }),
  );
  return dir;
}

function makeEngine(dir) {
  const sessions = new Map();
  const arch = [];
  const prompts = [];
  const synthetics = [];
  const interrupts = [];
  const woke = [];
  let seq = 0;

  const engine = {
    async getSession(id) {
      if (id === 'ses_arch') return { id, directory: dir, internal: false, single: false, auto: false };
      return { id, directory: dir, internal: true, role: sessions.get(id)?.role };
    },
    async createSession({ metadata }) {
      const id = `ses_w${(seq += 1)}`;
      sessions.set(id, { role: metadata?.synapse?.role || null, messages: [] });
      return { id };
    },
    async setInstruction() {},
    async prompt(id, text, opts = {}) {
      prompts.push({ id, text, ...opts });
      const s = sessions.get(id);
      if (s) s.messages.push({ id: `${id}-u${s.messages.length}`, type: 'user', parts: [{ type: 'text', text }] });
    },
    async synthetic(id, text) {
      synthetics.push({ id, text });
      if (id === 'ses_arch') {
        woke.push(text);
        arch.push({ id: `s${woke.length}`, type: 'synthetic', parts: [{ type: 'text', text }] });
        setTimeout(() => {
          arch.push({ id: `a${arch.length}`, type: 'assistant', parts: [{ type: 'text', text: 'noted' }] });
          arch.push({ id: `i${arch.length}`, type: 'idle', parts: [] });
        }, 20);
      }
    },
    async getMessages(id) {
      return id === 'ses_arch' ? [...arch] : [...(sessions.get(id)?.messages || [])];
    },
    async interrupt(id) { interrupts.push(id); },
    async updateSessionPermissions() {},
    async deleteSession(id) { sessions.delete(id); },
    async listActiveSessions() { return []; },
  };

  const finish = (id) => {
    const s = sessions.get(id);
    if (!s) return;
    s.messages.push({ id: `${id}-a`, type: 'assistant', parts: [{ type: 'text', text: 'done' }], completed: Date.now() });
    s.messages.push({ id: `${id}-i`, type: 'idle', parts: [] });
  };

  return { engine, sessions, arch, prompts, synthetics, interrupts, woke, finish };
}

function runnerFor(engine, dir, events = null) {
  return createRunner({
    engine,
    logger: { channel: () => quiet },
    getConfig: () => ({
      roles: { 'coder-1': { ref: 'opencode/one' } },
      worker: { ladder: ['coder-1'], stallSec: 30, resumeMax: 0, retryBaseSec: 1, retryCapSec: 2 },
    }),
    modelCache: { get: () => null, noteIssue: () => true },
    notify: (ev) => events?.push(ev),
  });
}

function archMessages(callId) {
  return [
    { id: 'u1', type: 'user', created: Date.now() - 2000, parts: [{ type: 'text', text: 'go' }] },
    {
      id: 'a1',
      type: 'assistant',
      created: Date.now() - 1000,
      parts: [{ type: 'tool', name: 'synapse-delegate_delegate', id: callId, input: { task: 't1' } }],
    },
  ];
}

function runs(dir) {
  const file = path.join(dir, '.project', 'runs.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

async function waitFor(pred, ms = 12000) {
  for (let i = 0; i < ms / 25; i += 1) {
    const v = pred();
    if (v) return v;
    await sleep(25);
  }
  return null;
}

test('the adapter sends delivery: steer', async () => {
  const engine = new OpenCodeEngine({}, { logger: { channel: () => quiet }, workspaceDir: 'C:/x' });
  engine.base = 'http://engine';
  engine.password = 'pw';
  let seen = null;
  const original = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    seen = { url: String(url), body: JSON.parse(opts.body) };
    return { ok: true, status: 200, text: async () => '{}' };
  };
  try {
    await engine.prompt('ses_1', 'hold on', { delivery: 'steer' });
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(seen.body.text, 'hold on');
  assert.equal(seen.body.delivery, 'steer');
});

test('a steer goes into the live worker, marked as guidance', async () => {
  const dir = project('live');
  const stub = makeEngine(dir);
  const events = [];
  const runner = runnerFor(stub.engine, dir, events);
  await runner.handleTurn('ses_arch', archMessages('call_steer'));
  const live = await waitFor(() => runner.active().find((r) => r.workerId));
  assert.ok(live, 'the run should have a worker session');
  // The UI only knows the worker exists from this event; the first `run.started`
  // fires before the session is created and carries `workerId: null`.
  assert.ok(
    events.some((e) => e.type === 'run.progress' && e.workerId === live.workerId),
    'the worker session is broadcast after it is created',
  );

  const result = await runner.steer(dir, { text: 'Use the other file, not main.cpp', actor: { name: 'PC-A' } });
  assert.equal(result.ok, true);
  assert.equal(result.target, 'worker');

  const sent = stub.prompts.find((p) => p.id === live.workerId && p.delivery === 'steer');
  assert.ok(sent, 'the worker should receive a steer prompt');
  assert.match(sent.text, /^\[steer \d{2}:\d{2}:\d{2}\] Use the other file, not main\.cpp$/);
  assert.doesNotMatch(sent.text, /new task/, 'the marker is the model-side signal; the brief carries the rule');

  const line = runs(dir).find((r) => r.kind === 'steer');
  assert.ok(line, 'a steer line should be journalled');
  assert.equal(line.by, 'PC-A');
  assert.equal(line.task, 't1');

  stub.finish(live.workerId);
  const done = await waitFor(() => runs(dir).find((r) => r.kind === 'result'));
  assert.ok(done, 'the run should finish');
  assert.equal(done.steers.length, 1);
  assert.equal(done.steers[0].text, 'Use the other file, not main.cpp');

  const report = stub.woke.find((t) => /steered this run/.test(t));
  assert.ok(report, 'the Architect should be told about the steer');
  assert.match(report, /Use the other file, not main\.cpp/);
  assert.match(report, /Judge the work against those instructions/);

  // The run is over, and a steer admitted just before the end could have started
  // a turn nobody is polling. The runner cuts that one.
  assert.ok(stub.interrupts.includes(live.workerId), 'the worker is interrupted after the run');
});

test('a steer is on the trace before the worker has read it', async () => {
  const dir = project('early');
  const stub = makeEngine(dir);
  const events = [];
  const runner = runnerFor(stub.engine, dir, events);
  await runner.handleTurn('ses_arch', archMessages('call_early'));
  const live = await waitFor(() => runner.active().find((r) => r.workerId));
  assert.ok(live, 'the run should have a worker session');

  // The engine's steer prompt does not come back until the worker reaches its
  // next step; holding it there is the case the operator hit at night (4 Nov).
  const real = stub.engine.prompt;
  let release = () => {};
  stub.engine.prompt = (id, text, opts) => {
    if (opts?.delivery !== 'steer') return real(id, text, opts);
    return new Promise((resolve, reject) => {
      release = () => real(id, text, opts).then(resolve, reject);
    });
  };

  const result = await runner.steer(dir, { text: 'change of plan', actor: { name: 'PC-A' } });
  assert.equal(result.ok, true, 'the operator is told it was taken at once');
  assert.ok(
    events.some((e) => e.type === 'run.steer' && e.text === 'change of plan' && !e.failed),
    'the line is broadcast before delivery',
  );
  assert.ok(
    !events.some((e) => e.type === 'run.steer' && e.delivered),
    'taking the request is not the same as the model reading it',
  );
  assert.ok(runs(dir).some((r) => r.kind === 'steer'), 'and journalled');
  release();
  const delivered = await waitFor(() => events.find((e) => e.type === 'run.steer' && e.delivered));
  assert.ok(delivered, 'the page is told when the worker reached the steer');
  assert.equal(delivered.text, 'change of plan');
  stub.finish(live.workerId);
});

test('a steer can be a file with no sentence, and still waits for the read', async () => {
  const dir = project('file-only');
  const stub = makeEngine(dir);
  const events = [];
  const runner = runnerFor(stub.engine, dir, events);
  await runner.handleTurn('ses_arch', archMessages('call_file_only'));
  const live = await waitFor(() => runner.active().find((r) => r.workerId));
  assert.ok(live, 'the run should have a worker session');

  const saved = [{ name: 'note.txt', path: path.join(dir, '.project', 'attachments', 'note.txt') }];
  const result = await runner.steer(dir, {
    text: '',
    files: [{ name: 'note.txt', mime: 'text/plain', data: 'aGVsbG8=' }],
    saved,
    actor: { name: 'PC-A' },
  });
  assert.equal(result.ok, true, 'an attachment is a steer even without words');
  assert.equal(result.target, 'worker');
  const sent = stub.prompts.find((p) => p.id === live.workerId && p.delivery === 'steer');
  assert.ok(sent, 'the worker should receive the attachment');
  assert.match(sent.text, /^\[steer \d{2}:\d{2}:\d{2}\]$/, 'a file-only steer has the marker and no trailing sentence');
  assert.deepEqual(sent.files, [{ name: 'note.txt', mime: 'text/plain', data: 'aGVsbG8=' }]);
  assert.ok(events.some((e) => e.type === 'run.steer' && e.files?.length === 1), 'the chip is on the run before the read');
  const delivered = await waitFor(() => events.find((e) => e.type === 'run.steer' && e.delivered));
  assert.ok(delivered, 'the file-only steer also reports when it was read');
  assert.equal(steerNotes({ steers: [{ text: '', files: saved, deliveredAt: 1 }] })[0].pending, undefined);
  assert.equal(steerNotes({ steers: [{ text: '', files: saved }] })[0].pending, true);
  stub.finish(live.workerId);
});

test('a steer the engine refuses is taken back off the trace', async () => {
  const dir = project('refused');
  const stub = makeEngine(dir);
  const events = [];
  const runner = runnerFor(stub.engine, dir, events);
  await runner.handleTurn('ses_arch', archMessages('call_refused'));
  const live = await waitFor(() => runner.active().find((r) => r.workerId));
  assert.ok(live);
  const real = stub.engine.prompt;
  stub.engine.prompt = (id, text, opts) => {
    if (opts?.delivery === 'steer') return Promise.reject(new Error('session gone'));
    return real(id, text, opts);
  };
  const result = await runner.steer(dir, { text: 'too late', actor: { name: 'PC-A' } });
  assert.equal(result.ok, true, 'the operator was told it was sent');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const failed = events.find((e) => e.type === 'run.steer' && e.failed);
  assert.ok(failed, 'the page is told the line did not land');
  assert.equal(failed.text, 'too late');
  assert.equal(runner.active().find((r) => r.task === 't1')?.steers.length, 0, 'the run does not claim it');
  stub.finish(live.workerId);
});

test('a steer is refused when nothing is running', async () => {
  const dir = project('idle');
  const stub = makeEngine(dir);
  const runner = runnerFor(stub.engine, dir);
  const result = await runner.steer(dir, { text: 'hello', actor: { name: 'PC-A' } });
  assert.equal(result.ok, false);
  assert.match(result.reason, /Nothing is running/);
});

test('an operator stop wakes nobody and explains nothing', async () => {
  const dir = project('stopped');
  const stub = makeEngine(dir);
  const runner = runnerFor(stub.engine, dir);
  await runner.handleTurn('ses_arch', archMessages('call_stop'));
  const live = await waitFor(() => runner.active().find((r) => r.workerId));
  assert.ok(live);
  runner.cancel(dir);
  const done = await waitFor(() => runs(dir).find((r) => r.kind === 'result'));
  assert.ok(done);
  assert.equal(done.stoppedBy, 'operator');
  assert.equal(stub.woke.length, 0, 'Stop must leave the system idle');
  const brief = briefSession({ dir, role: 'architect' });
  assert.doesNotMatch(brief, /stopped by the operator|do not retry/, 'the brief explains nothing');
  // A restart must not replay a stopped run or let the plan reminder start it.
  const boot = runnerFor(stub.engine, dir);
  assert.equal(await boot.recoverLostReports([dir]), 0, 'a stopped result is not replayed');
  assert.equal(await boot.recoverStops([dir]), 1, 'the stop is restored at boot');
});

test('a stopped run still carries its steer into the next brief', async () => {  const dir = project('stopped-steer');
  const stub = makeEngine(dir);
  const runner = runnerFor(stub.engine, dir);
  await runner.handleTurn('ses_arch', archMessages('call_stop_steer'));
  const live = await waitFor(() => runner.active().find((r) => r.workerId));
  assert.ok(live);
  await runner.steer(dir, { text: 'Use the US, not Canada', actor: { name: 'PC-A' } });
  runner.cancel(dir);
  const done = await waitFor(() => runs(dir).find((r) => r.kind === 'result'));
  assert.ok(done);
  assert.equal(done.stoppedBy, 'operator');
  const brief = briefSession({ dir, role: 'architect' });
  assert.match(brief, /Use the US, not Canada/, 'the steer survives the stop');
  assert.match(brief, /still stands/);
  assert.doesNotMatch(brief, /stopped by the operator/, 'the stop itself is not explained');
});

// 30 Oct, test5: after a stop the operator said "continue work" and the Architect
// answered "t4's resend hasn't reported back yet" beside a plan with three todo
// rows — its own conversation still ended on the delegate call. The ledger knows
// the run ended; the brief has to say so, without explaining the stop.
test('the brief says a stopped run ended and nothing started since', async () => {
  const dir = project('stopped-brief');
  const stub = makeEngine(dir);
  const runner = runnerFor(stub.engine, dir);
  await runner.handleTurn('ses_arch', archMessages('call_stop'));
  const live = await waitFor(() => runner.active().find((r) => r.workerId));
  assert.ok(live);
  runner.cancel(dir);
  const done = await waitFor(() => runs(dir).find((r) => r.kind === 'result'));
  assert.ok(done);

  const brief = briefSession({ dir, role: 'architect' });
  assert.match(brief, /ended without a report/, 'the Architect must not wait for one');
  assert.match(brief, /nothing has started since/);
  assert.match(brief, /back in todo/, 'the row the stop reopened is named');
  assert.doesNotMatch(brief, /stopped by the operator/, 'the brief states the end, not the reason');

  // A delegation after the result is a real run in flight: the line goes.
  appendRun(dir, { at: Date.now() + 1000, kind: 'delegate', callId: 'call_next', task: done.task, role: done.role });
  assert.doesNotMatch(briefSession({ dir, role: 'architect' }), /ended without a report/);
});

test('the first stop cuts at the step boundary, with no note to the model', async () => {
  const dir = project('graceful');
  const stub = makeEngine(dir);
  const runner = runnerFor(stub.engine, dir);
  await runner.handleTurn('ses_arch', archMessages('call_grace'));
  const live = await waitFor(() => runner.active().find((r) => r.workerId));
  assert.ok(live);

  // The step in flight: one assistant message, still open.
  stub.sessions.get(live.workerId).messages.push({
    id: 'a-current',
    type: 'assistant',
    parts: [{ type: 'text', text: 'working' }],
    completed: null,
  });

  const asked = await runner.requestStop(dir);
  assert.equal(asked.ok, true);
  assert.equal(runner.active()[0].stopping, true, 'the run says it is stopping');
  assert.equal(stub.synthetics.length, 0, 'nothing is said to the model');

  stub.finish(live.workerId);
  const done = await waitFor(() => runs(dir).find((r) => r.kind === 'result'));
  assert.ok(done);
  assert.equal(done.outcome, 'stopped');
  assert.equal(done.stoppedBy, 'operator');
  assert.equal(stub.woke.length, 0, 'a graceful stop still wakes nobody');
  assert.ok(stub.interrupts.includes(live.workerId), 'the boundary cut interrupts the worker');
  const brief = briefSession({ dir, role: 'architect' });
  assert.doesNotMatch(brief, /stopped by the operator|do not retry/, 'the brief explains nothing');
});

test('the second stop is immediate', async () => {
  const dir = project('hard');
  const stub = makeEngine(dir);
  const runner = runnerFor(stub.engine, dir);
  await runner.handleTurn('ses_arch', archMessages('call_hard'));
  const live = await waitFor(() => runner.active().find((r) => r.workerId));
  assert.ok(live);
  await runner.requestStop(dir);
  assert.equal(runner.cancel(dir), true);
  const done = await waitFor(() => runs(dir).find((r) => r.kind === 'result'));
  assert.ok(done);
  assert.equal(done.outcome, 'stopped');
  assert.equal(done.stoppedBy, 'operator');
  assert.equal(stub.woke.length, 0);
});

test('a stop request with nothing running is refused', async () => {
  const dir = project('nothing');
  const stub = makeEngine(dir);
  const runner = runnerFor(stub.engine, dir);
  assert.equal((await runner.requestStop(dir)).ok, false);
});

test('the briefs explain a steer and an interrupted turn', () => {
  const dir = project('briefs');
  const arch = briefSession({ dir, role: 'architect' });
  const worker = briefSession({ dir, role: 'coder-1' });
  assert.match(arch, /\[steer\]/);
  assert.doesNotMatch(arch, /Step interrupted/, 'a stop is not explained to the model');
  assert.match(arch, /guidance for the turn you are in/);
  assert.match(worker, /\[steer\]/);
  assert.match(worker, /guidance while you work/);
});

test('the first Stop says it is finishing the step', () => {
  const html = fs.readFileSync(path.join(process.cwd(), 'web', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(process.cwd(), 'web', 'synapse.css'), 'utf8');
  // 6 Nov: the Stop request lives in the composer's own module.
  const app = fs.readFileSync(path.join(process.cwd(), 'web', 'composer.js'), 'utf8');
  assert.match(html, /finish this step, then stop/);
  assert.match(html, /id="stopNotice"/);
  assert.match(css, /#stopBtn\.is-stopping/);
  assert.match(css, /body\.is-stopping \.chat-dock/);
  assert.match(app, /\/stop`/);
});

test('the composer says what a steer will do', () => {
  // 6 Nov: the steer line is drawn by ./transcript.js and pinned by ./traces.js, so
  // "the page" is the three files.
  const app = ['app.js', 'transcript.js', 'traces.js', 'composer.js']
    .map((f) => fs.readFileSync(path.join(process.cwd(), 'web', f), 'utf8'))
    .join('\n');
  const css = fs.readFileSync(path.join(process.cwd(), 'web', 'synapse.css'), 'utf8');
  // The worker hint is one word now (12 Dec): "Message Designer — seen at its next
  // step" wrapped to two lines and made the box taller than the row beside it.
  assert.match(app, /'Steer'/, 'the worker box says what pressing it does, in one word');
  assert.match(app, /seen mid-turn/, 'the Architect box still explains the timing');
  assert.match(app, /STEER:/);
  assert.match(app, /msg-steer/);
  assert.match(app, /'Steer' : 'Send'/);
  assert.match(css, /#sendBtn\.is-steer/);
  assert.match(app, /steerNotes/);
  assert.match(css, /\.trace-line\.is-steer/);
  assert.match(app, /\/steer`/);
});

test('a steer is painted before the request, and breathes until it is read', () => {
  const composer = fs.readFileSync(path.join(process.cwd(), 'web', 'composer.js'), 'utf8');
  const page = fs.readFileSync(path.join(process.cwd(), 'web', 'app.js'), 'utf8');
  const transcript = fs.readFileSync(path.join(process.cwd(), 'web', 'transcript.js'), 'utf8');
  const css = fs.readFileSync(path.join(process.cwd(), 'web', 'synapse.css'), 'utf8');
  const steerStart = composer.indexOf('async function sendSteer');
  assert.ok(steerStart > 0, 'the steer function is there');
  // 9 Dec: the painted copy goes to its own overlay list, not into the message merge.
  const paint = composer.indexOf('steer.pending.push(post)', steerStart);
  const request = composer.indexOf('const sent = await api(', steerStart);
  assert.ok(paint > 0, 'the Architect steer is given a post');
  assert.ok(request > 0, 'the steer is still sent to the server');
  assert.ok(paint < request, 'the post is on screen before the request that can take minutes');
  assert.match(composer, /pending: true/, 'the new post starts pending');
  assert.doesNotMatch(composer, /delete post\.pending/, 'the request is treated as proof of the read');
  // The engine echo is the switch, and the only one. One new echo retires one painted
  // copy; the transcript lifts an echoed steer that still trails the pane.
  assert.doesNotMatch(page, /readSteer/, 'no read heuristic: the engine echo is the receipt');
  assert.match(page, /state\.messages = \[\.\.\.earlier, \.\.\.loaded, \.\.\.live\]/);
  assert.match(page, /const steer = steerStore\(id\)/, 'pending steers are not owned by the chat being loaded');
  assert.match(page, /settleSteerCopies\(pending, loaded, steer\.echoes\)/, 'the echo does not settle the painted copy');
  assert.match(page, /steer\.pending = settled\.pending/, 'the settled pending list is dropped');
  assert.match(composer, /const sessionId = state\.sessionId;[\s\S]*steerStore\(sessionId\)/, 'the painted steer can follow a project switch');
  assert.doesNotMatch(page, /pending: false, read: true/, 'the old read-held copy is back');
  assert.match(composer, /\[steer \$\{new Date\(\)/, 'the painted copy carries the sending time');
  assert.match(transcript, /is-pending/);
  assert.match(css, /steer-breathe/);
  assert.match(css, /\.trace-line\.is-steer\.is-pending \.msg-steer/);
});

test('one engine steer echo retires exactly one painted copy', () => {
  const local = (text) => ({
    id: 'local-steer-x',
    type: 'user',
    text: `[steer 10:00:00] ${text}`,
    pending: true,
  });
  const echo = (id, text) => ({ id, type: 'user', text: `[steer 10:00:01] ${text}` });

  const first = settleSteerCopies([local('faster'), local('faster')], [echo('e1', 'faster')], new Set());
  assert.equal(first.pending.length, 1, 'one echo retired both painted copies');
  assert.deepEqual([...first.seen], ['e1']);

  // The same echo is old news on the next poll: it cannot retire the second copy.
  const again = settleSteerCopies(first.pending, [echo('e1', 'faster')], first.seen);
  assert.equal(again.pending.length, 1, 'the same echo retired the second copy');

  const second = settleSteerCopies(
    again.pending,
    [echo('e1', 'faster'), echo('e2', 'Faster!')],
    again.seen,
  );
  assert.equal(second.pending.length, 0, 'the second echo did not retire the second copy');
  assert.deepEqual([...second.seen].sort(), ['e1', 'e2']);
});

test('an older steer with the same words does not retire a new painted copy', () => {
  const old = { id: 'e-old', type: 'user', text: '[steer 09:00:00] faster' };
  const seeded = settleSteerCopies([], [old], new Set());
  const local = {
    id: 'local-steer-new',
    type: 'user',
    text: '[steer 10:00:00] faster',
    pending: true,
  };
  const waiting = settleSteerCopies([local], [old], seeded.seen);
  assert.equal(waiting.pending.length, 1, 'the old echo retired the new copy');

  const fresh = { id: 'e-new', type: 'user', text: '[steer 10:00:01] faster' };
  const done = settleSteerCopies(waiting.pending, [old, fresh], waiting.seen);
  assert.equal(done.pending.length, 0, 'the fresh echo did not retire the new copy');
});

test('a waiting steer and its receipts belong to one chat, not to the open page', () => {
  state.steerStores = new Map();
  state.sessionId = 'ses_a';
  const a = steerStore('ses_a');
  a.pending.push({
    id: 'local-steer-a',
    type: 'user',
    text: '[steer 10:00:00] faster',
    pending: true,
  });
  // Switching to B reads only B's store; A's waiting copy is not emptied or shown.
  state.sessionId = 'ses_b';
  const b = steerStore('ses_b');
  assert.equal(b.pending.length, 0);
  assert.equal(a.pending.length, 1, 'leaving a chat emptied its waiting steer');

  // An engine echo in B cannot retire A's copy; A's own echo still does.
  const echoB = { id: 'e-b', type: 'user', text: '[steer 10:00:01] faster' };
  const settledB = settleSteerCopies(b.pending, [echoB], b.echoes);
  b.echoes = settledB.seen;
  b.pending = settledB.pending;
  assert.equal(a.pending.length, 1, 'another chat consumed the waiting steer');
  state.sessionId = 'ses_a';
  assert.equal(steerStore('ses_a').pending.length, 1, 'coming back lost the painted steer');
  const echoA = { id: 'e-a', type: 'user', text: '[steer 10:00:02] faster' };
  const settledA = settleSteerCopies(a.pending, [echoA], a.echoes);
  assert.equal(settledA.pending.length, 0, 'the chat\'s own echo did not retire its copy');
  assert.deepEqual([...settledA.seen], ['e-a']);
  assert.equal(steerStore('ses_b').pending.length, 0);
  assert.deepEqual([...steerStore('ses_b').echoes], ['e-b']);
});

test('only the engine’s own user message is a steer echo', () => {
  assert.equal(isSteerEcho({ type: 'user', text: '[steer 10:00:00] stop' }), true);
  assert.equal(isSteerEcho({ type: 'user', text: '[steer] stop' }), true);
  assert.equal(isSteerEcho({ type: 'user', text: '[steer 10:00:00]' }), true);
  assert.equal(isSteerEcho({ type: 'assistant', text: '[steer 10:00:00] stop' }), false);
  assert.equal(isSteerEcho({ type: 'user', text: '[harness] stop' }), false);
  assert.equal(isSteerEcho({ type: 'user', text: 'stop' }), false);
});

// 30 Oct: a steer fell into the trace's "N earlier steps" fold while the run went
// on, and the tag sat a pixel and a half above the sentence's centre line.
test('a steer is pinned in the trace, centred and bright', () => {
  // 6 Nov: the trace moved to ./traces.js, so its half of this rule is read there.
  const app = fs.readFileSync(path.join(process.cwd(), 'web', 'traces.js'), 'utf8');
  const css = fs.readFileSync(path.join(process.cwd(), 'web', 'synapse.css'), 'utf8');
  // 8 Nov: a steer is pinned just above the live reasoning, not in the tail — at the
  // top of a long trace it was off the screen the operator was watching.
  assert.match(app, /const steps = notes\.filter\(\(n\) => !isSteer\(n\)\)/);
  assert.match(app, /const steers = notes\.filter\(isSteer\)/);
  assert.match(app, /for \(const s of steers\) entries\.push/);
  // 21 Nov: the lease card is pinned between them, so the pane is still last and the steer
  // is still inside the timeline — which is the rule this line exists for.
  assert.match(app, /const body = `\$\{timeline\}\$\{pinned\}\$\{streaming\}`/);
  assert.match(app, /trace-steer-text/);
  assert.match(css, /\.trace-line\.is-steer \{[^}]*align-items: center/);
  assert.match(css, /\.trace-line\.is-steer \{[^}]*white-space: normal/);
  assert.match(css, /\.trace-line\.is-steer \{[^}]*border-left: 2px solid var\(--violet-bright\)/, 'the steer wears the operator colour');
  assert.match(css, /\.msg-steer \{[^}]*var\(--violet-bright\)/);
  assert.match(css, /\.msg-steer \{[^}]*vertical-align: middle/);
});

// 12 Dec: the engine's inbox is the one place a steer can be taken back, and its own
// schema says so — "cancel an inbox item that has not yet been delivered. Unavailable
// items are a no-op". The page can only offer the ✕ while it still holds the id.
test('a waiting steer can be withdrawn, and only while it waits', () => {
  const read = (rel) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
  const engine = read('src/engines/opencode.js');
  const apiSrc = read('src/api.js');
  const server = read('src/server.js');
  const transcript = read('web/transcript.js');

  assert.match(engine, /\/inbox\/\$\{encodeURIComponent\(id\)\}/, 'the engine route is the inbox delete');
  assert.match(engine, /has not yet been delivered/, 'and it is a no-op once delivered');
  assert.match(apiSrc, /admitted\?\.data\?\.id/, 'the inbox id comes from the prompt answer');
  assert.match(apiSrc, /cancelSteer:/);
  assert.match(apiSrc, /\[A-Za-z0-9_-\]\{4,80\}/, 'an id from the page is shaped, not trusted');
  assert.match(server, /seg\[2\] === 'steer' && seg\[3\] && method === 'DELETE'/);
  assert.match(transcript, /data-steer-cancel/);
  assert.match(transcript, /m\.pending && m\.inboxID/, 'the button exists only while it waits');
});
