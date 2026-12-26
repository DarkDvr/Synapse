// A timer is the model's last action of a turn.
//
// OpenCode asks the model again after every tool result. On 26 Dec Yuliya's local
// Architect called timer six times in one turn, because the receipt let it think it
// had slept while the turn was still running. After a successful timer call the
// bundled plugin removes all tools from exactly the next request for that session:
// the model can answer in words, the turn ends, and the timer arms. The wake opens
// the next turn with every tool available again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import plugin, { PLUGIN_ID, createTimerStopGuard } from '../src/engine-plugins/timer-stop/index.js';

const tools = () => ({
  read: { description: 'read a file' },
  shell: { description: 'run a command' },
  'synapse-timer_timer': { description: 'timer' },
});

test('a timer receipt removes every tool from the next request, then restores them', () => {
  const guard = createTimerStopGuard();
  assert.equal(guard.after({ tool: 'synapse-timer_timer', status: 'completed', sessionID: 's1' }), true);
  const sameTurn = { sessionID: 's1', tools: tools() };
  assert.equal(guard.context(sameTurn), true);
  assert.deepEqual(sameTurn.tools, {}, 'the model could call timer or another tool again instead of ending');
  assert.deepEqual(guard.waiting(), [], 'the suppression was not consumed');

  const newTurn = { sessionID: 's1', tools: tools() };
  assert.equal(guard.context(newTurn), false, 'the wake was left without tools');
  assert.deepEqual(Object.keys(newTurn.tools), ['read', 'shell', 'synapse-timer_timer']);
});

test('only a successful timer call in that session arms the stop', () => {
  const guard = createTimerStopGuard();
  assert.equal(guard.after({ tool: 'synapse-timer_timer', status: 'error', sessionID: 's1' }), false);
  assert.equal(guard.after({ tool: 'read', status: 'completed', sessionID: 's1' }), false);
  assert.equal(guard.after({ tool: 'synapse-browser_read', status: 'completed', sessionID: 's1' }), false);
  assert.equal(guard.after({ tool: 'synapse-lease_lease', status: 'completed', sessionID: 's1' }), false);
  assert.equal(guard.after({ tool: 'synapse-timer_timer', status: 'completed', sessionID: '' }), false);
  assert.deepEqual(guard.waiting(), []);

  guard.after({ tool: 'synapse-timer_timer', status: 'completed', sessionID: 's1' });
  const other = { sessionID: 's2', tools: tools() };
  assert.equal(guard.context(other), false, 'one chat stopped another chat’s tools');
  assert.deepEqual(Object.keys(other.tools), ['read', 'shell', 'synapse-timer_timer']);
  guard.clear();
});

test('the engine loads the plugin and it registers both hooks', async () => {
  assert.equal(plugin.id, PLUGIN_ID);
  assert.equal(PLUGIN_ID, 'synapse.timer-stop');
  const hooks = {};
  await plugin.setup({
    tool: {
      hook: async (name, callback) => {
        hooks[name] = callback;
        return { dispose() {} };
      },
    },
    session: {
      hook: async (name, callback) => {
        hooks[name] = callback;
        return { dispose() {} };
      },
    },
  });
  assert.deepEqual(Object.keys(hooks).sort(), ['context', 'execute.after']);
  await hooks['execute.after']({ tool: 'synapse-timer_timer', status: 'completed', sessionID: 's1' });
  const call = { sessionID: 's1', tools: tools() };
  await hooks.context(call);
  assert.deepEqual(call.tools, {});
});
