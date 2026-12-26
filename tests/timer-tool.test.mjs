// The timer tool: a receipt a model can act on, and the parts of the page that show
// the wait it asked for.
//
// The tool itself does nothing. This tests what a model is told (it must not read the
// call as a pause, nor as a repeating alarm), that the engine is handed the server,
// that every role's brief names the tool, and that the card in the conversation
// carries the countdown instead of saying "completed".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { harnessCore } from '../src/plans.js';
import { timerClock } from '../web/chat-notes.js';

const ROOT = process.cwd();

function ask(child, message) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const onData = (chunk) => {
      buffer += chunk;
      let at;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          child.stdout.off('data', onData);
          resolve(parsed);
          return;
        } catch {
          // a stderr line slipped in; keep reading
        }
      }
    };
    child.stdout.on('data', onData);
    child.once('error', reject);
    child.stdin.write(`${JSON.stringify(message)}\n`);
  });
}

test('the timer tool is a receipt for a wake, not a pause', async () => {
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'mcp', 'timer-server.js')], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    const init = await ask(child, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    });
    assert.equal(init.result.serverInfo.name, 'synapse-timer');

    const list = await ask(child, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.deepEqual(list.result.tools.map((tool) => tool.name), ['timer']);
    const description = list.result.tools[0].description;
    assert.match(description, /wake you after a stretch of time/i, 'the model is not told what it is for');
    assert.match(description, /Nothing repeats on its own/, 'the receipt reads as a repeating alarm');
    assert.match(description, /not a pause/i, 'the model may read the call as a sleep');
    assert.match(description, /never to wait for a background command or download/, 'a timer is offered for a job that already notifies the chat');
    assert.match(description, /its result is sent to the chat when it finishes/, 'the background job notification is not named');
    assert.match(description, /After the receipt, make no further tool calls and end your turn/, 'the model is not told that only stopping its tool calls ends the turn');

    const set = await ask(child, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'timer', arguments: { minutes: 10, comment: 'check the download' } },
    });
    const text = set.result.content[0].text;
    assert.match(text, /Timer set: 10 minute/);
    assert.match(text, /check the download/);
    // What happens next, where it starts, and that the operator said nothing. A wake that
    // lands tomorrow carries the day too ("Sun 6 Dec 00:00"), so the assertion allows it —
    // otherwise this test fails for ten minutes every night, which is exactly what it did on
    // 5 Dec at 23:50.
    assert.match(text, /Synapse will wake you at (?:\w{3} \d{1,2} \w{3} )?\d{2}:\d{2}/, 'the receipt does not say when');
    // The time does not move. The old receipt added "or as soon as this turn ends if that
    // is later", which read as a wait that had not been accepted — a model ended its turn
    // and called timer again, nine times, each call a minute longer (13 Dec).
    assert.doesNotMatch(text, /as soon as this turn ends/, 'the receipt says the time can move');
    assert.match(text, /One timer per chat/, 'a model is not told that a second call replaces the first');
    assert.match(text, /never wakes you/, 'the replaced call is not said to be dead');
    assert.match(text, /the operator has not said anything/, 'the wake could read as the operator speaking');
    assert.match(text, /Nothing repeats on its own/);
    // 26 Dec: while waiting for a background job that would notify it anyway, the
    // local Architect called timer six times in one turn (3, 4, 4, 5, 6, 6 minutes,
    // 38 seconds apart at most) and kept calling other tools because it read the
    // receipt as a sleep. A tool result never pauses the engine: the model has to
    // stop making tool calls for the turn to end and the timer to arm.
    assert.match(text, /This receipt is not a pause or a sleep/, 'the receipt still lets the model think the timer paused it');
    assert.match(text, /your turn is still running/, 'the receipt does not say the turn is still active');
    assert.match(text, /make no more tool calls and end your turn/, 'the receipt does not tell the model how to end the turn');
    assert.equal(set.result.isError, false);

    // A timer with no comment is a wake with nothing to say.
    const noComment = await ask(child, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'timer', arguments: { minutes: 10 } },
    });
    assert.equal(noComment.result.isError, true);

    const zero = await ask(child, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'timer', arguments: { minutes: 0, comment: 'x' } },
    });
    assert.equal(zero.result.isError, true, 'a zero-minute timer is refused');

    const tooLong = await ask(child, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'timer', arguments: { minutes: 5000, comment: 'x' } },
    });
    assert.equal(tooLong.result.isError, true, 'more than a day is not a wake Synapse can keep');
  } finally {
    child.kill();
  }
});

test('the engine is handed the timer server', () => {
  const engine = fs.readFileSync(path.join(ROOT, 'src', 'engines', 'opencode.js'), 'utf8');
  assert.match(engine, /servers\['synapse-timer'\]/);
  assert.match(engine, /TIMER_SERVER/);
  // A server that is gone must not linger in the engine's config.
  assert.match(engine, /delete servers\['synapse-timer'\]/);
});

test('every role is told the timer tool’s exact name', () => {
  const core = harnessCore();
  assert.match(core, /`synapse-timer_timer`/, 'the tool is not named for the models');
  assert.match(core, /never repeats|Nothing repeats on its own|call it again/i, 'the brief does not say a wait is one-shot');
  assert.match(core, /not a running background job/, 'the brief invites a timer to wait for a job that already notifies the chat');
  assert.match(core, /make no more tool calls/, 'the brief does not say the turn ends only when the model stops calling tools');
  // The cap is the core's "one glance" guard, not a byte budget: it moved by the desktop
  // line that says there is no mouse/keyboard tool (7 Dec).
  assert.ok(core.length < 1400, `the core is ${core.length} characters`);
});

test('a run waits for the wake instead of judging the worker finished', () => {
  const runs = fs.readFileSync(path.join(ROOT, 'src', 'runs.js'), 'utf8');
  // The turn's own `idle` is not the end of a task that asked to be woken.
  assert.match(runs, /timer\$\//, 'the timer call is matched by suffix');
  assert.match(
    runs,
    /if \(timerUntil\) \{[\s\S]{0,400}?lastActivity = Date\.now\(\);\s*continue;/,
    'the wait ends the task at the worker\'s idle',
  );
  assert.match(runs, /timerLost/, 'a wake that never arrives is not reported');
  // And the engine's own config carries the server, so the model can call it at all.
  const engine = fs.readFileSync(path.join(ROOT, 'src', 'engines', 'opencode.js'), 'utf8');
  assert.match(engine, /TIMER_SERVER/);
});

test('the operator’s chips are on the call while the wake can still be stopped', async () => {
  const { state } = await import('../web/state.js');
  const { timersIn, timerFor, timerChips } = await import('../web/timers-ui.js');
  const part = { type: 'tool', name: 'synapse-timer_timer', id: 'call-1', input: { minutes: 10 }, _at: Date.now() };
  state.sessionId = 'ses_1';
  state.timers = [];

  // Not armed yet — the turn that asked is still running. The wake is still coming, so
  // the operator can still say no: the chip was missing here on 13 Dec, and the only
  // thing offered on a counting card was to watch it count.
  const pending = timerChips(part);
  assert.match(pending, /data-timer-cancel="ses_1"/, 'a counting card cannot be cancelled');
  assert.match(pending, /data-timer-call="call-1"/, 'the chip does not name the call it cancels');
  assert.match(pending, />Cancel</, 'the chip is not a Title Case button');
  assert.doesNotMatch(pending, /Add Note/, 'a note was offered with no timer to keep it on');
  // A call whose time has already passed is history: nothing left to stop.
  const past = { ...part, _at: Date.now() - 60 * 60_000 };
  assert.equal(timerChips(past), '', 'a timer that is already due still offers Cancel');

  state.timers = [
    { sessionId: 'ses_1', dir: 'F:/one', callId: 'call-1', comment: 'check the download', due: Date.now() + 600_000, note: '' },
  ];
  assert.ok(timerFor(part), 'an armed timer is not found from its call');
  const html = timerChips(part);
  assert.match(html, /data-timer-cancel="ses_1"/, 'no Cancel chip');
  assert.match(html, /data-timer-call="call-1"/, 'the chip does not name the call it cancels');
  assert.match(html, />Cancel</, 'the chip is not a Title Case button');
  assert.match(html, />Add Note</, 'no Add Note chip');
  // Red is the operator's ask, and it is the colour that means "this throws work away".
  assert.match(html, /class="timer-chip is-cancel"/);

  // A note turns the second chip into a marker, so it is visible before opening it.
  state.timers[0].note = 'stop it if it is under 50%';
  const noted = timerChips(part);
  assert.match(noted, /Note •/);
  assert.match(noted, /is-noted/);
  assert.match(noted, /stop it if it is under 50%/, 'the note is not in the chip’s tooltip');

  // Another chat's armed timer is not this call's — but this call is still counting, so
  // the chip offered is this chat's own, not the other project's.
  state.timers = [{ sessionId: 'ses_2', dir: 'F:/two', callId: 'call-1', due: Date.now() + 1000 }];
  const mine = timerChips(part);
  assert.match(mine, /data-timer-cancel="ses_1"/, 'a chip was drawn for another chat');
  assert.match(mine, /data-timer-call="call-1"/);

  // A card whose timer is over offers nothing to do about it — even if the armed list
  // still names the call, which is exactly how a cancelled card kept both chips (30 Nov).
  state.timers = [
    { sessionId: 'ses_1', dir: 'F:/one', callId: 'call-1', comment: 'check the download', due: Date.now() + 600_000 },
  ];
  state.timerRecent = [{ callId: 'call-1', state: 'cancelled', at: Date.now() }];
  assert.equal(timerChips(part), '', 'a cancelled timer still offers Cancel');
  state.timerRecent = [{ callId: 'call-1', state: 'woke', at: Date.now() }];
  assert.equal(timerChips(part), '', 'a spent timer still offers Cancel');
  state.timerRecent = [];

  // The rail: one glyph per project that has a wake coming, soonest first.
  state.timers = [
    { sessionId: 'a', dir: 'F:/one', callId: 'x', due: 2000, comment: 'later' },
    { sessionId: 'b', dir: 'F:/one/', callId: 'y', due: 1000, comment: 'sooner' },
    { sessionId: 'c', dir: 'F:/two', callId: 'z', due: 3000 },
  ];
  const one = timersIn('F:/one');
  assert.equal(one.length, 2, 'the folder match is not normalised');
  assert.equal(one[0].comment, 'sooner', 'the soonest wake is not first');
  assert.equal(timersIn('F:/none').length, 0);
});

test('Cancel and Add Note belong only to a timer call, never a lease', async () => {
  const { state } = await import('../web/state.js');
  const { timerChips } = await import('../web/timers-ui.js');
  const now = Date.now();
  state.sessionId = 'ses_1';
  state.timers = [];
  state.timerRecent = [];
  const lease = {
    type: 'tool',
    id: 'call-lease',
    name: 'synapse-lease_lease',
    status: 'completed',
    input: { minutes: 30, reason: 'building the NSIS setup' },
    _at: now,
  };
  // The lease is completed but its own minutes have not passed; it is not a timer.
  assert.equal(timerChips(lease), '', 'a lease card offers timer Cancel');
  assert.equal(timerChips({ ...lease, name: 'shell' }), '', 'a non-timer call with minutes offers timer Cancel');
  assert.equal(timerChips({ ...lease, name: 'synapse-imagegen_imagegen_create' }), '', 'an image call with minutes offers timer Cancel');
  // Even an armed timer sharing the call id cannot put its chips on another tool.
  state.timers = [{ sessionId: 'ses_1', dir: 'F:/one', callId: 'call-lease', comment: 'wake', due: now + 600_000 }];
  assert.equal(timerChips(lease), '', 'a non-timer call wears another call id timer chips');
  // The timer itself still gets both chips.
  const timer = {
    type: 'tool',
    id: 'call-timer',
    name: 'synapse-timer_timer',
    status: 'completed',
    input: { minutes: 10, comment: 'wake me' },
    _at: now,
  };
  state.timers = [{ sessionId: 'ses_1', dir: 'F:/one', callId: 'call-timer', comment: 'wake me', due: now + 600_000, note: '' }];
  const html = timerChips(timer);
  assert.match(html, /data-timer-cancel="ses_1"/, 'the timer lost Cancel');
  assert.match(html, /Add Note/, 'the timer lost Add Note');
});

test('a timer is armed however the turn ended', () => {
  // A model that asked to be woken and was then stopped still meant it. Arming only on
  // a clean turn is how the 13 Dec loop lost its last timer: the operator pressed Stop,
  // afterTurn never read the call, and the wake the model was waiting for never came.
  const index = fs.readFileSync(path.join(ROOT, 'src', 'index.js'), 'utf8');
  assert.match(index, /\n\s*timers\.observe\(sessionId, messages/, 'the timer is read only on a clean turn');
  assert.doesNotMatch(
    index,
    /if \(type === EV\.executionSucceeded\) \{\s*\n\s*timers\.observe/,
    'a stopped turn still drops its timer',
  );
});

test('a chat with two timers in flight is not cancelled by one chip', () => {
  const timers = fs.readFileSync(path.join(ROOT, 'src', 'timers.js'), 'utf8');
  // One timer per chat, and only the newest call is armed. The others are told so, or
  // their cards count down to a wake that cannot happen (13 Dec: eight of them).
  assert.match(timers, /function replaceOthers\(/, 'nothing marks the calls that lost');
  assert.match(timers, /replaceOthers\(list, call\.callId, sessionId\)/);
});

test('the page has a route to cancel and note a timer', () => {
  const server = fs.readFileSync(path.join(ROOT, 'src', 'server.js'), 'utf8');
  assert.match(server, /seg\[0\] === 'timers' && seg\.length === 1 && method === 'GET'/);
  assert.match(server, /seg\[1\] === 'cancel' && method === 'POST'/);
  assert.match(server, /seg\[1\] === 'note' && method === 'POST'/);
  // A private project's timer is not described to a LAN view.
  assert.match(server, /fromLan \? \(out\?\.timers \|\| \[\]\)\.filter\(\(t\) => !isPrivateDir\(t\.dir\)\)/);
  const css = fs.readFileSync(path.join(ROOT, 'web', 'synapse.css'), 'utf8');
  assert.match(css, /\.timer-chip\.is-cancel/);
  assert.match(css, /\.tree-timer/);
});

test('Cancel and Add Note reach the timers and answer the page', async () => {
  const { createApi } = await import('../src/api.js');
  const calls = [];
  const api = createApi({
    getConfig: () => ({}),
    applyConfig: async () => {},
    engine: { status: () => ({ ready: false, kind: 'stub' }) },
    logger: { channel: () => ({ info() {}, debug() {}, warn() {}, error() {} }) },
    getBootError: () => null,
    projects: {},
    toolStats: null,
    probe: null,
    modelCache: null,
    inspectModel: null,
    probeDir: null,
    runs: null,
    engineUpdate: null,
    restart: null,
    notify: () => {},
    guard: null,
    listTimers: () => ({ timers: [{ sessionId: 'ses_1', callId: 'c1', dir: 'F:/p', comment: 'x', due: 1 }], recent: [] }),
    cancelTimer: (sessionId, callId) => {
      calls.push(['cancel', sessionId, callId]);
      return { ok: true };
    },
    addTimerNote: (sessionId, callId, note) => {
      calls.push(['note', sessionId, callId, note]);
      return { ok: true, note };
    },
  });
  assert.equal((await api.timers()).timers.length, 1, 'the page cannot see what is armed');
  await api.cancelTimer({ sessionId: 'ses_1', callId: 'c1' });
  const noted = await api.timerNote({ sessionId: 'ses_1', callId: 'c1', note: '  the note  ' });
  assert.equal(noted.note, 'the note', 'the note is stored untrimmed');
  assert.deepEqual(calls, [['cancel', 'ses_1', 'c1'], ['note', 'ses_1', 'c1', 'the note']]);
  await assert.rejects(() => api.cancelTimer({}), /a session is required/);
  await assert.rejects(() => api.timerNote({}), /a session is required/);
});

test('the card for the call counts down instead of saying completed', () => {
  const part = {
    type: 'tool',
    name: 'synapse-timer_timer',
    input: { minutes: 10, comment: 'check the download' },
    // A hair in the future, so the countdown reads as the full ten minutes.
    _at: Date.now() + 100,
  };
  const html = timerClock(part);
  assert.match(html, /data-timer-at="\d+"/, 'the clock is not wired to the page ticker');
  assert.match(html, /wake in 00:10:00/, 'the card shows no time left');
  assert.match(html, /check the download/, 'the card does not say what the wait is for');

  // A call whose time has passed and that is not armed is not going to fire: it says
  // so, instead of counting to nothing or sitting at "due" for ever.
  assert.match(timerClock({ ...part, _at: Date.now() - 12 * 60_000 }), />missed</, 'a dead call still reads as due');
  // An armed call whose time has just come is "due": the wake is landing now.
  assert.match(
    timerClock({ ...part, _at: Date.now() - 12 * 60_000 }, { sessionId: 'ses_1', callId: 'call-1', due: Date.now() - 1000 }),
    />due</,
  );

  // Every way a wait can end is named on the card, and none of them keeps counting.
  const ends = {
    cancelled: /cancelled/,
    woke: /woke/,
    replaced: /replaced/,
    expired: /expired/,
  };
  for (const [state, words] of Object.entries(ends)) {
    const html = timerClock(part, null, { callId: 'call-1', state });
    assert.match(html, words, `a ${state} timer is not named on its card`);
    assert.match(html, /is-ended/, `a ${state} timer still counts down`);
    assert.doesNotMatch(html, /data-timer-at=/, `a ${state} timer was left ticking`);
  }

  // Only a timer wears this clock: a lease call has its own, and a shell call has none.
  assert.equal(timerClock({ type: 'tool', name: 'shell', input: { minutes: 10 }, _at: Date.now() }), '');
  assert.equal(timerClock({ type: 'tool', name: 'synapse-lease_lease', input: { minutes: 10 }, _at: Date.now() }), '');
});

test('the countdown is plain yellow status text, not a button-like chip', () => {
  const css = fs.readFileSync(path.join(ROOT, 'web', 'synapse.css'), 'utf8');
  const rule = /\.tool-lease-clock\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, 'the countdown has no style rule');
  assert.match(rule[1], /font-size:\s*inherit/, 'the countdown does not share the live word size');
  assert.match(rule[1], /font-weight:\s*600/, 'the countdown does not share the live word weight');
  assert.match(rule[1], /color:\s*var\(--yellow\)/, 'the countdown is not yellow');
  assert.doesNotMatch(rule[1], /border|background|padding/, 'the countdown is styled like a button');
});

test('a LAN view cannot cancel or note a timer it is not shown', async () => {
  const { createApi } = await import('../src/api.js');
  const { setPrivateDirs } = await import('../src/privacy.js');
  const calls = [];
  const stub = (dir) =>
    createApi({
      getConfig: () => ({}),
      applyConfig: async () => {},
      engine: { status: () => ({ ready: true, kind: 'stub' }) },
      logger: { channel: () => ({ info() {}, debug() {}, warn() {}, error() {} }) },
      getBootError: () => null,
      projects: {},
      toolStats: null,
      probe: null,
      modelCache: null,
      inspectModel: null,
      probeDir: null,
      runs: null,
      engineUpdate: null,
      restart: null,
      notify: () => {},
      guard: null,
      listTimers: () => ({ timers: [{ sessionId: 'ses_1', callId: 'c1', dir, comment: 'x', due: 1 }], recent: [] }),
      cancelTimer: (sessionId, callId) => {
        calls.push(['cancel', sessionId, callId]);
        return { ok: true };
      },
      addTimerNote: (sessionId, callId, note) => {
        calls.push(['note', sessionId, callId, note]);
        return { ok: true, note };
      },
    });

  try {
    setPrivateDirs(['F:/secret']);
    const api = stub('F:/secret');
    // The armed list hides it, so the two things a chip could do must be refused too.
    await assert.rejects(() => api.cancelTimer({ sessionId: 'ses_1', callId: 'c1' }, { remote: true }), /private project/);
    await assert.rejects(() => api.timerNote({ sessionId: 'ses_1', note: 'x' }, { remote: true }), /private project/);
    assert.deepEqual(calls, [], 'a hidden timer was cancelled or noted from another device');

    // On this PC it is the operator's own project, and the chips work.
    assert.equal((await api.cancelTimer({ sessionId: 'ses_1', callId: 'c1' })).ok, true);

    // A LAN view of a public project is allowed.
    const open = stub('F:/public');
    setPrivateDirs([]);
    assert.equal((await open.cancelTimer({ sessionId: 'ses_1', callId: 'c1' }, { remote: true })).ok, true);
  } finally {
    setPrivateDirs([]);
  }
});

test('removing the exchange that set a timer takes the timer with it', async () => {
  const { createApi } = await import('../src/api.js');
  const dropped = [];
  // The last prompt is the one that set the timer, so the removal takes its call —
  // and the wake must not arrive into the chat afterwards (30 Nov).
  const messages = [
    { id: 'u1', type: 'user', created: 1, text: 'first' },
    { id: 'a1', type: 'assistant', created: 2, completed: true, parts: [{ type: 'text', text: 'ok' }] },
    { id: 'u2', type: 'user', created: 3, text: 'wake me in ten' },
    {
      id: 'a2',
      type: 'assistant',
      created: 4,
      completed: true,
      parts: [{ id: 'call-9', type: 'tool', name: 'synapse-timer_timer', input: { minutes: 10 } }],
    },
  ];
  const api = createApi({
    getConfig: () => ({}),
    applyConfig: async () => {},
    engine: {
      status: () => ({ ready: true, kind: 'stub' }),
      getSession: async () => ({ id: 'ses_1', single: true, raw: {} }),
      listActiveSessions: async () => [],
      listForms: async () => [],
      listSessionPermissions: async () => [],
      listInbox: async () => [],
      getMessages: async () => messages,
      stageRevert: async () => {},
      commitRevert: async () => {},
      clearRevert: async () => {},
    },
    logger: { channel: () => ({ info() {}, debug() {}, warn() {}, error() {} }) },
    getBootError: () => null,
    projects: {},
    toolStats: null,
    probe: null,
    modelCache: null,
    inspectModel: null,
    probeDir: null,
    runs: null,
    engineUpdate: null,
    restart: null,
    notify: () => {},
    guard: null,
    listTimers: () => ({ timers: [{ sessionId: 'ses_1', callId: 'call-9', dir: 'F:/p', due: 1 }], recent: [] }),
    dropTimer: (sessionId) => {
      dropped.push(sessionId);
      return true;
    },
  });
  await api.removeLastExchange('ses_1');
  assert.deepEqual(dropped, ['ses_1'], 'the removed exchange left its wake armed');
});

test('a timer set in an earlier exchange survives a removal', async () => {
  const { createApi } = await import('../src/api.js');
  const dropped = [];
  const messages = [
    { id: 'u1', type: 'user', created: 1, text: 'wake me in ten' },
    {
      id: 'a1',
      type: 'assistant',
      created: 2,
      completed: true,
      parts: [{ id: 'call-9', type: 'tool', name: 'synapse-timer_timer', input: { minutes: 10 } }],
    },
    { id: 'u2', type: 'user', created: 3, text: 'something else' },
    { id: 'a2', type: 'assistant', created: 4, completed: true, parts: [{ type: 'text', text: 'ok' }] },
  ];
  const api = createApi({
    getConfig: () => ({}),
    applyConfig: async () => {},
    engine: {
      status: () => ({ ready: true, kind: 'stub' }),
      getSession: async () => ({ id: 'ses_1', single: true, raw: {} }),
      listActiveSessions: async () => [],
      listForms: async () => [],
      listSessionPermissions: async () => [],
      listInbox: async () => [],
      getMessages: async () => messages,
      stageRevert: async () => {},
      commitRevert: async () => {},
      clearRevert: async () => {},
    },
    logger: { channel: () => ({ info() {}, debug() {}, warn() {}, error() {} }) },
    getBootError: () => null,
    projects: {},
    toolStats: null,
    probe: null,
    modelCache: null,
    inspectModel: null,
    probeDir: null,
    runs: null,
    engineUpdate: null,
    restart: null,
    notify: () => {},
    guard: null,
    listTimers: () => ({ timers: [{ sessionId: 'ses_1', callId: 'call-9', dir: 'F:/p', due: 1 }], recent: [] }),
    dropTimer: (sessionId) => {
      dropped.push(sessionId);
      return true;
    },
  });
  await api.removeLastExchange('ses_1');
  assert.deepEqual(dropped, [], 'a wake from an earlier turn was cancelled by an unrelated undo');
});
