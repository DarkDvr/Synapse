// Drives the real delegation runner with a stubbed engine.
//
// What it guards, and why it is worth a test rather than a read:
//  - a rate limit must NOT end a run: the same session is nudged to continue,
//    with backoff, and nothing is counted as an attempt;
//  - a retired model must end it, and mark the model;
//  - a silent turn (no part changes at all) must be interrupted and resumed;
//  - Stop must cut a backoff short and leave no wake behind;
//  - the Architect's wake must retry when its own turn fails — the clock run died
//    in exactly that hole, with the report delivered and nobody reading it.
import fs from 'node:fs';
import path from 'node:path';
import { createRunner } from '../src/runs.js';
import { briefSession } from '../src/plans.js';
import { classifyFailure, PROVIDER_LOG } from '../src/provider-errors.js';
import { tmpdir } from './tmpdir.mjs';

const ROOT = tmpdir('synapse-provider-test-');
const RATE = 'Rate limit exceeded. Please try again later.';
const FREE_LIMIT =
  'Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.';
const DEPRECATED = 'Model muse-spark-1.3-contributor-free has been deprecated.';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

const logBefore = fs.existsSync(PROVIDER_LOG) ? fs.readFileSync(PROVIDER_LOG, 'utf8') : null;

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

/** A turn-by-turn stub. `script` is consumed one entry per turn; the last entry
 *  repeats. `{ silent: true }` starts a turn that never closes — the shape of a
 *  session the engine has silently lost. */
function makeEngine({ dir, script, wakeScript, hangWakeRead = false, hangWakeSession = false }) {
  const sessions = new Map();
  const woke = [];
  const descriptions = [];
  const interrupts = [];
  const created = [];
  const deleted = [];
  const prompts = [];
  let seq = 0;
  let hungWakeRead = false;
  let archSessionReads = 0;

  const startTurn = (id) => {
    const s = sessions.get(id);
    const step = s.script.length > 1 ? s.script.shift() : s.script[0];
    if (!step || step.silent) return;
    const n = (s.turn = (s.turn || 0) + 1);
    setTimeout(() => {
      if (!sessions.has(id)) return;
      const err = step.error || null;
      const text = err ? (step.text || '') : 'done';
      // A model that thinks and then ends its turn: no text, no tool call. The
      // report used to be empty and read as a finished task (4 Nov, t7).
      const parts = step.reasoning ? [{ type: 'reasoning', text: 'thinking it over' }] : [{ type: 'text', text }];
      s.messages.push({ id: `${id}-a${n}`, type: 'assistant', parts, completed: Date.now(), error: err });
      s.messages.push({ id: `${id}-i${n}`, type: 'idle', parts: [], error: err });
    }, 15);
  };

  const push = (id, msg) => {
    sessions.get(id).messages.push(msg);
    startTurn(id);
  };

  const engine = {
    async getSession(id) {
      if (id === 'ses_arch') {
        // The report path reads this for the automation switches after the run.
        // A read that never answers must not keep the report from the Architect.
        if (hangWakeSession && ++archSessionReads >= 3) return new Promise(() => {});
        return { id, directory: dir, internal: false, single: false, auto: false };
      }
      const s = sessions.get(id);
      return { id, directory: dir, internal: true, role: s?.role };
    },
    async createSession({ model, metadata }) {
      const id = `ses_w${(seq += 1)}`;
      created.push(id);
      // The first session gets the case's script. A replacement (a session after
      // a compaction reset) gets a clean turn, which is what the real reset is
      // for: the new transcript is short, so the same turn no longer fails.
      sessions.set(id, {
        role: metadata?.synapse?.role || null,
        model: model?.ref || null,
        messages: [],
        script: created.length === 1 ? [...script] : [{}],
      });
      return { id };
    },
    async setInstruction() {},
    async prompt(id, text) {
      prompts.push({ id, text });
      push(id, { id: `${id}-u`, type: 'user', parts: [{ type: 'text', text }] });
    },
    async synthetic(id, text, opts) {
      if (!sessions.has(id)) sessions.set(id, { messages: [], script: [...wakeScript] });
      woke.push(text);
      descriptions.push(opts?.description || '');
      push(id, { id: `${id}-s${woke.length}`, type: 'synthetic', parts: [{ type: 'text', text }] });
    },
    async getMessages(id) {
      // The wake path first reads the Architect's transcript only to remember
      // where its turn began. A read that never answers used to hold the whole
      // report; the runner must time it out and send the synthetic anyway.
      if (hangWakeRead && id === 'ses_arch' && !hungWakeRead) {
        hungWakeRead = true;
        return new Promise(() => {});
      }
      const s = sessions.get(id);
      return s ? [...s.messages] : [];
    },
    async interrupt(id) { interrupts.push(id); },
    async updateSessionPermissions() {},
    async deleteSession(id) {
      deleted.push(id);
      sessions.delete(id);
    },
  };
  return { engine, sessions, woke, descriptions, interrupts, created, deleted, prompts };
}

async function runCase({ name, script, wakeScript = [{}], ladder = ['coder-1'], roleRef = 'opencode/deepseek-v4.1-flash-free', cancelAfter = 0, stopWakeAfter = 0, untilWoke = 1, harnessStopAfter = 0, harnessReason = '', delegates = 1, hangWakeRead = false, hangWakeSession = false, localLease = null, localArchitect = false }) {
  const dir = project(name);
  const runsFile = path.join(dir, '.project', 'runs.jsonl');
  const { engine, sessions, woke, descriptions, interrupts, created, deleted, prompts } = makeEngine({ dir, script, wakeScript, hangWakeRead, hangWakeSession });
  const events = [];
  const noted = [];
  const logged = [];
  const runner = createRunner({
    engine,
    logger: {
      channel: () => ({
        info: () => {},
        debug: () => {},
        warn: (m) => logged.push(`warn ${m}`),
        error: (m) => logged.push(`error ${m}`),
      }),
    },
    getConfig: () => ({
      roles: {
        'coder-1': { ref: roleRef },
        ...(localArchitect ? { architect: { ref: 'local/arch' } } : {}),
      },
      ...(localArchitect
        ? { engine: { opencode: { providers: [{ id: 'local', type: 'local', baseURL: 'http://127.0.0.1:9/v1', models: [] }] } } }
        : {}),
      worker: { ladder, stallSec: 30, resumeMax: 2, retryBaseSec: 5, retryCapSec: 10 },
    }),
    modelCache: { get: () => null, noteIssue: (ref, issue) => { noted.push({ ref, issue }); return true; } },
    notify: (ev) => events.push(ev),
    localLease,
  });

  const parts = [];
  for (let i = 0; i < delegates; i += 1) {
    parts.push({ type: 'tool', name: 'synapse-delegate_delegate', id: `call_${name}_${i}`, input: { task: 't1' } });
  }
  runner.handleTurn('ses_arch', [
    { id: 'u1', type: 'user', created: 1000, parts: [{ type: 'text', text: 'go' }] },
    {
      id: 'a1',
      type: 'assistant',
      created: 3000,
      parts,
    },
  ]);

  if (cancelAfter) {
    setTimeout(() => runner.cancel(dir), cancelAfter);
  }

  // Stop on the Architect's chat: the report loop must end, not retry. This is the
  // 4 Nov bug — three stops, three "(retry)" wakes.
  if (stopWakeAfter) {
    (async () => {
      for (let i = 0; i < 200 && woke.length < 1; i += 1) await sleep(20);
      runner.stopWake(dir);
    })();
  }

  // A harness stop is the question-loop guard's verdict: the worker asked the
  // same thing three times and had the answer. It must reach the Architect, so
  // this finds the worker session as soon as the run creates it and stops *it*.
  if (harnessStopAfter) {
    setTimeout(async () => {
      for (let i = 0; i < 50 && sessions.size === 0; i += 1) await sleep(20);
      const workerId = [...sessions.keys()][0];
      if (workerId) runner.stopWithReason(workerId, harnessReason);
    }, harnessStopAfter);
  }

  // Wait for the result line (the run is detached), then for the wake it sends.
  // The stall case needs ~35s of real time, so this is generous on purpose.
  let result = null;
  for (let i = 0; i < 900 && !result; i += 1) {
    await sleep(100);
    if (fs.existsSync(runsFile)) {
      const lines = fs.readFileSync(runsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      result = lines.find((r) => r.kind === 'result') || null;
    }
  }
  for (let i = 0; i < 200 && woke.length < untilWoke; i += 1) await sleep(100);
  await sleep(400);
  const lines = fs.existsSync(runsFile)
    ? fs.readFileSync(runsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  return { dir, result, runs: lines, woke, descriptions, interrupts, events, noted, logged, created, deleted, prompts, runner, sessions: [...sessions.values()] };
}

const checks = [];
const expect = (label, ok, detail) => checks.push(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  <- ${detail}` : ''}`);

// 1. classification
expect('rate limit is transient', classifyFailure(RATE).kind === 'transient');
expect('rate limit is named', classifyFailure(RATE).reason === 'rate-limit');
expect('connection is transient', classifyFailure('read ECONNRESET').kind === 'transient');
expect('deprecated is terminal', classifyFailure(DEPRECATED).kind === 'terminal');
// A server that cannot load the model has answered the question: the same prompt
// cannot make the weights fit, so the run must stop and the operator is told.
expect(
  'a model that cannot be loaded is terminal',
  classifyFailure('Error loading model: failed to load /models/qwen.gguf').kind === 'terminal',
  JSON.stringify(classifyFailure('Error loading model: failed to load /models/qwen.gguf')),
);
expect(
  'and it is named model-load',
  classifyFailure('model cannot be loaded: out of memory').reason === 'model-load',
  JSON.stringify(classifyFailure('model cannot be loaded: out of memory')),
);
expect('a free usage cap is transient, not a rate limit', classifyFailure(FREE_LIMIT).kind === 'transient', JSON.stringify(classifyFailure(FREE_LIMIT)));
expect('and it is named', classifyFailure(FREE_LIMIT).reason === 'usage-limit');
expect(
  'a compaction that produced no summary is named',
  classifyFailure('Compaction produced no summary').kind === 'transient' &&
    classifyFailure('Compaction produced no summary').reason === 'compaction',
);
expect('invalid key is terminal', classifyFailure('Invalid API key').kind === 'terminal');
expect('bad request is terminal', classifyFailure('Invalid request: text is required').kind === 'terminal');
// A session the operator deleted answers 404. It is terminal, and the runner
// treats `gone` as "stopped", not as an error: a retry cannot reach a session
// that no longer exists, and the work was cancelled on purpose.
expect(
  'a deleted session is gone, not transient',
  classifyFailure('POST /api/session/ses_x/synthetic -> 404 Session not found: ses_x').kind === 'terminal' &&
    classifyFailure('POST /api/session/ses_x/synthetic -> 404 Session not found: ses_x').reason === 'gone',
  JSON.stringify(classifyFailure('404 Session not found: ses_x')),
);
expect(
  'a deleted project folder is gone too',
  classifyFailure('LocationNotFoundError: location not found').reason === 'gone',
);
// LM Studio refuses an oversized prompt with a 400 that reads like a bad request.
// It is a context failure: compaction makes it fit, and Shift Test 2 lost a task
// to this exact sentence being classified as terminal.
expect(
  'LM Studio context refusal is a context failure, not terminal',
  classifyFailure(
    'Engine protocol predict request returned 400: {"error":{"code":400,"message":"request (17704 tokens) exceeds the available context size (16384 tokens)"}}',
  ).kind === 'context',
  classifyFailure('request (17704 tokens) exceeds the available context size (16384 tokens)').kind,
);
expect('unknown defaults to transient', classifyFailure('a brand new sentence').kind === 'transient');
expect(
  'a programmer error is terminal, not retried',
  classifyFailure('path is not defined').kind === 'terminal' &&
    classifyFailure('path is not defined').reason === 'programmer',
  JSON.stringify(classifyFailure('path is not defined')),
);
// A prompt that does not fit is neither: retrying it cannot help, and it is not
// the end of the run - a compaction makes it fit. Local servers set to "Stop at
// Limit" answer this way, and OpenAI wraps it in a 400, so this rule is tested
// before bad-request.
expect(
  'context overflow is its own kind',
  classifyFailure('This model\'s maximum context length is 39168 tokens. However, you requested 42000 tokens.').kind === 'context',
);
expect(
  'context overflow beats the 400 in the same sentence',
  classifyFailure('400 Bad Request: context_length_exceeded').kind === 'context',
);
expect('the reason is named', classifyFailure('prompt is too long: 42000 tokens').reason === 'context');

// 2. a rate limit is retried, not an attempt
const retried = await runCase({ name: 'retried', script: [{ error: RATE }, {}] });
expect('rate limit: run completes', retried.result?.outcome === 'completed', retried.result?.outcome);
expect('rate limit: one retry recorded', retried.result?.retries === 1, String(retried.result?.retries));
expect('rate limit: model not marked', retried.noted.length === 0, JSON.stringify(retried.noted));
expect('rate limit: same worker session reused', retried.sessions.filter((s) => s.role === 'coder-1').length === 1);
expect(
  'rate limit: a retry event was emitted',
  retried.events.some((e) => e.kind === 'role-error' && e.retrying),
);
expect('rate limit: report delivered to the Architect', retried.woke.some((t) => /finished/.test(t)), `woke=${retried.woke.length}`);
// The diary is deliberately silent under `node --test` (provider-errors.js says
// why: the ladder tests wrote their fake failures beside a real usage cap). So the
// assertion is about the sentence the diary would file, not the file: the same
// classifier the diary uses must call this a rate limit. Reading the log here only
// passed on a machine that already had one from a real run.
expect('rate limit: classified as a rate limit', classifyFailure(RATE).reason === 'rate-limit', classifyFailure(RATE).reason);
// The worker session is single-use: at the end of the run it is interrupted, and
// remembered as retired, so a note queued as the turn ended cannot start an
// unwatched turn (4 Nov: 27 minutes of two conversations alternating).
expect(
  'the worker is cut when its run ends',
  retried.interrupts.includes(retried.created[0]),
  JSON.stringify(retried.interrupts),
);
expect('the worker session is retired', retried.runner.retired(retried.created[0]) === true);

// 3. a retired model ends the run and is marked
const dead = await runCase({ name: 'dead', script: [{ error: DEPRECATED }] });
expect('deprecated: outcome error', dead.result?.outcome === 'error', dead.result?.outcome);
expect('deprecated: model marked', dead.noted.some((n) => n.issue.kind === 'provider'));
expect('deprecated: no retry', !dead.result?.retries, String(dead.result?.retries));

// 4. silence: interrupted and resumed, not failed
const stalled = await runCase({ name: 'stalled', script: [{ silent: true }, {}] });
expect('silence: run completes after resume', stalled.result?.outcome === 'completed', stalled.result?.outcome);
expect('silence: one resume recorded', stalled.result?.resumes === 1, String(stalled.result?.resumes));
expect('silence: the worker was interrupted', stalled.interrupts.length >= 1);
// The diary is silent under test (see the note above), so this is the event the
// page and the card read: the run said it was restarting, and why.
expect('silence: reported as a stall', stalled.events.some((e) => e.kind === 'role-error' && /nothing happened|restarting/i.test(String(e.reason || e.message || ''))), JSON.stringify(stalled.events.filter((e) => e.kind === 'role-error').map((e) => e.reason || e.message)));
// The red "nothing happened — restarting" line must go when the worker starts
// doing something, not when the whole turn ends. One clear is the resume, one is
// the clean turn; before 30 Oct there was only the second.
const stallClears = stalled.events.filter((e) => e.kind === 'role-error' && e.clear).length;
expect('silence: the restart line clears when the worker resumes', stallClears >= 2, `clears=${stallClears}`);

// 5. Stop cuts a backoff short and wakes nobody: Stop means the system is idle.
// It explains nothing to the model either — a stop is a cut, not a story.
const stopped = await runCase({ name: 'stopped', script: [{ error: RATE }], cancelAfter: 900, untilWoke: 0 });
expect('stop: outcome stopped', stopped.result?.outcome === 'stopped', stopped.result?.outcome);
expect('stop: the Architect was not woken', stopped.woke.length === 0, String(stopped.woke.length));
const stoppedBrief = briefSession({ dir: stopped.dir, role: 'architect' });
expect(
  'stop: the brief explains nothing',
  !/stopped by the operator|do not retry/.test(stoppedBrief),
  stoppedBrief.match(/The last run[^\n]*/)?.[0] || '',
);

// 5b. A harness stop with a reason still reports. It used to be handed the run's
// own aborted signal, which wake() reads as "the operator said stop, say
// nothing": the reason was written, logged, and never delivered, so the screen
// said "Waiting on you" with no question to answer (shift-test-5).
const LOOP =
  'Stopped: the worker asked the same question 3 times and had the answer. ' +
  'Question: "Overtime flag style | Invalid input style". The operator answered: "Grouped". ' +
  'Do not re-delegate this task as it is: split it, or make the decision yourself and say what you chose.';
const looped = await runCase({
  name: 'looped',
  script: [{ silent: true }],
  harnessStopAfter: 400,
  harnessReason: LOOP,
});
expect('harness stop: outcome failed', looped.result?.outcome === 'failed', looped.result?.outcome);
expect('harness stop: the reason is the report', looped.result?.text === LOOP, String(looped.result?.text).slice(0, 200) || looped.logged.join(' / '));
expect('harness stop: the Architect was told', looped.woke.length === 1, `woke=${looped.woke.length}`);
expect(
  'harness stop: the report says who stopped it',
  /stopped by the harness, not by the operator/.test(looped.woke[0] || ''),
  (looped.woke[0] || '').slice(0, 80),
);
expect('harness stop: the reason survives the trip', /asked the same question/.test(looped.woke[0] || ''), (looped.woke[0] || '').slice(-260));
expect(
  // This is the header of the yellow Synapse line in the chat: it is what the
  // operator reads first, so it must name the stop rather than say "failed".
  'harness stop: the chat header names it',
  /stopped by the harness/.test(looped.descriptions[0] || ''),
  looped.descriptions[0],
);
expect(
  'harness stop: it is not called "could not run"',
  !/could not run/.test(looped.woke[0] || ''),
  (looped.woke[0] || '').slice(0, 80),
);
expect(
  'harness stop: the operator is told',
  looped.events.some((e) => e.kind === 'note' && /Harness/.test(e.title || '')),
);

// 6. the Architect's failed wake is retried
const woken = await runCase({ name: 'woken', script: [{}], wakeScript: [{ error: RATE }, {}], untilWoke: 2 });
expect('wake: sent twice', woken.woke.length === 2, String(woken.woke.length));
expect('wake: second attempt says continue', /continue/i.test(woken.woke[1] || ''));
expect(
  'wake: retry announced',
  woken.events.some((e) => e.kind === 'role-error' && e.role === 'architect' && e.retrying),
);

// 6a. The baseline read is not the report. If it never answers, the wake must
// still go out: three runs on 27 Nov completed with no synthetic and no error.
const hungRead = await runCase({ name: 'hung-wake-read', script: [{}], hangWakeRead: true });
expect(
  'wake: a transcript read that never answers does not swallow the report',
  hungRead.woke.length === 1,
  `woke=${hungRead.woke.length}`,
);

// 6a2. The automation read after the result is the other blocker before the
// report. It gets the same deadline, then the default switches are used.
const hungSession = await runCase({ name: 'hung-wake-session', script: [{}], hangWakeSession: true });
expect(
  'wake: a session read that never answers does not swallow the report',
  hungSession.woke.length === 1,
  `woke=${hungSession.woke.length}`,
);

// 6a3. The local-lease branch is the one that used to ReferenceError before any
// HTTP was composed. Exercise it with a real lease-shaped stub.
const localWake = await runCase({
  name: 'local-wake',
  script: [{}],
  localArchitect: true,
  localLease: {
    acquire: async (request) => ({ ...request }),
    releaseSession: () => {},
  },
});
expect(
  'wake: a local Architect still gets the report through the lease',
  localWake.woke.length === 1,
  `woke=${localWake.woke.length}`,
);

// 6b. Stop on the Architect ends the wake loop: no retry, no second synthetic.
// The run's own control is deleted before the report is delivered, so the wake is
// the one part of a run that Stop could not reach (4 Nov).
const halted = await runCase({
  name: 'halted-wake',
  script: [{}],
  wakeScript: [{ error: RATE }, {}],
  untilWoke: 1,
  stopWakeAfter: 120,
});
expect('wake stop: one synthetic only', halted.woke.length === 1, `woke=${halted.woke.length}`);
await sleep(1400);
expect('wake stop: still stopped after the backoff', halted.woke.length === 1, `woke=${halted.woke.length}`);
expect(
  'wake stop: the run itself still completed',
  halted.result?.outcome === 'completed',
  halted.result?.outcome,
);

// 6c. A turn that ends with only reasoning is not a finished task: the report says
// so instead of handing the Architect an empty "completed" body.
const empty = await runCase({ name: 'reasoning-only', script: [{ reasoning: true }] });
expect('reasoning-only: outcome completed', empty.result?.outcome === 'completed', empty.result?.outcome);
expect(
  'reasoning-only: the report says nothing was done',
  /reasoning only/.test(empty.result?.text || ''),
  String(empty.result?.text).slice(0, 120),
);

// 6d. A stop that lands before the worker's first token is not the worker's fault.
// The report used to say "its last step was reasoning only. Treat the task as not
// done" — true of a model that thought and stopped, and a lie about a run the
// operator ended at once (6 Nov).
const cut = await runCase({ name: 'cut-before-token', script: [{ silent: true }], cancelAfter: 150 });
expect('cut before a token: outcome stopped', cut.result?.outcome === 'stopped', cut.result?.outcome);
expect(
  'cut before a token: the report says it was cut, not that it failed',
  /stopped this run before it produced anything/.test(cut.result?.text || ''),
  String(cut.result?.text).slice(0, 140),
);
expect(
  'cut before a token: it is not blamed for reasoning',
  !/reasoning only/.test(cut.result?.text || ''),
  String(cut.result?.text).slice(0, 140),
);

// 7. a failed compaction replaces the worker session with a handover
const reset = await runCase({
  name: 'compaction-reset',
  script: [{ error: 'Compaction produced no summary', text: 'The frame is half built.' }, {}],
});
expect('compaction reset: the run completed', reset.result?.outcome === 'completed', reset.result?.outcome);
expect('compaction reset: a second session was created', reset.created.length === 2, String(reset.created.length));
expect('compaction reset: the old session was deleted', reset.deleted.length === 1, String(reset.deleted.length));
const handover = reset.prompts.at(-1)?.text || '';
expect('compaction reset: the handover names the replacement', /replaced because/.test(handover), handover.slice(0, 100));
expect('compaction reset: the files are the state', /files are the work/.test(handover));
expect("compaction reset: the worker's last words carry over", /The frame is half built/.test(handover));
expect('compaction reset: it says not to repeat work', /Do not repeat finished work/.test(handover));

// 8. a provider context-limit error takes the same road: a fresh worker with the
// handover, not the engine's compaction of the transcript that was just refused.
const ctxReset = await runCase({
  name: 'context-reset',
  script: [{ error: "This model's maximum context length is 4096 tokens. However, your messages resulted in 6000 tokens." }, {}],
});
expect('context reset: the run completed', ctxReset.result?.outcome === 'completed', ctxReset.result?.outcome);
expect('context reset: a second session was created', ctxReset.created.length === 2, String(ctxReset.created.length));
expect('context reset: the old session was deleted', ctxReset.deleted.length === 1, String(ctxReset.deleted.length));
expect(
  'context reset: the handover says the prompt was too large',
  /larger than the model window/.test(ctxReset.prompts.at(-1)?.text || ''),
  (ctxReset.prompts.at(-1)?.text || '').slice(0, 120),
);

// 9. Two asks for the same task in one turn: one worker, and the second ask is
// deferred without a turn of its own. Measured 5 Nov: three delegate calls in one
// turn bought three Architect turns, two of them only to say "I'll hold" while the
// worker was still working.
const dupes = await runCase({ name: 'dupes', script: [{}], delegates: 2 });
expect('duplicate asks: one worker', dupes.created.length === 1, JSON.stringify(dupes.created));
expect('duplicate asks: one wake, the report', dupes.woke.length === 1, `woke=${dupes.woke.length}`);
expect(
  'duplicate asks: no wake of its own for the deferred ask',
  !dupes.descriptions.some((d) => /deferred/.test(d)),
  JSON.stringify(dupes.descriptions),
);
expect(
  'duplicate asks: the report says it was deferred',
  /deferred it/.test(dupes.woke[0] || ''),
  (dupes.woke[0] || '').slice(-220),
);
const deferredLines = dupes.runs.filter((r) => r.kind === 'delegate' && r.outcome === 'deferred');
expect('duplicate asks: the deferral is journalled', deferredLines.length === 1, String(deferredLines.length));

// restore the operator's diary — a test must not write into a month of evidence
if (logBefore === null) fs.rmSync(PROVIDER_LOG, { force: true });
else fs.writeFileSync(PROVIDER_LOG, logBefore, 'utf8');

console.log(checks.join('\n'));
const failed = checks.filter((c) => c.startsWith('FAIL')).length;
console.log(`\n${checks.length - failed}/${checks.length} passed`);
process.exit(failed ? 1 : 0);