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

    const set = await ask(child, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'timer', arguments: { minutes: 10, comment: 'check the download' } },
    });
    const text = set.result.content[0].text;
    assert.match(text, /Timer set: 10 minute/);
    assert.match(text, /check the download/);
    // What happens next, where it starts, and that the operator said nothing.
    assert.match(text, /You will be woken at \d{2}:\d{2}/, 'the receipt does not say when');
    assert.match(text, /or as soon as this turn ends if that is later/, 'the receipt hides the end-of-turn rule');
    assert.match(text, /the operator has not said anything/, 'the wake could read as the operator speaking');
    assert.match(text, /Nothing repeats on its own/);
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
  assert.match(core, /Nothing repeats on its own|call it again/, 'the brief does not say a wait is one-shot');
  assert.ok(core.length < 1200, `the core is ${core.length} characters`);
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

  // A call whose time has passed says so, rather than counting to nothing.
  assert.match(timerClock({ ...part, _at: Date.now() - 11 * 60_000 }), />due</);

  // Only a timer wears this clock: a lease call has its own, and a shell call has none.
  assert.equal(timerClock({ type: 'tool', name: 'shell', input: { minutes: 10 }, _at: Date.now() }), '');
  assert.equal(timerClock({ type: 'tool', name: 'synapse-lease_lease', input: { minutes: 10 }, _at: Date.now() }), '');
});
