// How a turn ended decides whether the finished-work chime may sound.
//
// A refused call ends its turn with "Step interrupted" on the last message, and the
// harness then notes why in a synthetic message of its own. Both looked like an ordinary
// end, so the chime said "job complete" for a turn the policy had cut (7 Dec).
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { endedOnCut } = await import('../web/turn-live.js');

const cut = (created = 20) => ({
  id: 'a1',
  type: 'assistant',
  created,
  completed: created + 1,
  error: 'Step interrupted',
});

test('a turn whose last step was cut did not finish', () => {
  assert.equal(endedOnCut([{ id: 'u1', type: 'user', text: 'go on' }, cut()]), true);
  // The engine's own idle marker is not the verdict; the step before it is.
  assert.equal(endedOnCut([cut(), { id: 'i1', type: 'idle' }]), true);
});

test('a turn that ended on the refusal note did not finish either', () => {
  // The harness posts the note after the turn ends; nothing the model said followed it.
  assert.equal(endedOnCut([cut(), { id: 'i1', type: 'idle' }, { id: 's1', type: 'synthetic', description: 'PROHIBITED', text: 'PROHIBITED: …' }]), true);
  assert.equal(
    endedOnCut([{ id: 's2', type: 'synthetic', description: 'carrying on after a refusal', text: '[harness] That call was refused' }]),
    true,
  );
  // A note the harness writes as the user does not stop the scan: it is not the operator.
  assert.equal(
    endedOnCut([cut(), { id: 'n1', type: 'user', text: '[harness] Shell finished — reading the output.' }]),
    true,
  );
});

test('work after the cut, or an ordinary turn, still finishes and still chimes', () => {
  // The model carried on and said something: that is a real end.
  assert.equal(
    endedOnCut([cut(), { id: 'a2', type: 'assistant', completed: 40, parts: [{ type: 'text', text: 'Done, another way.' }] }]),
    false,
  );
  // The operator spoke after it: a new turn, not this one.
  assert.equal(endedOnCut([cut(), { id: 'u2', type: 'user', text: 'try again' }]), false);
  assert.equal(endedOnCut([{ id: 'a1', type: 'assistant', completed: 21, parts: [] }]), false);
  assert.equal(endedOnCut([]), false);
});
