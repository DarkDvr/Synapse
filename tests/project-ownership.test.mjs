// Multi ownership ends only when no further work can happen without the
// operator: an error, no todo/doing plan row left, or Keep Building off with
// the Architect done. Pauses between workers and report wakes are not done.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { projectReleaseReason } from '../src/project-ownership.js';

const tasks = (...statuses) => statuses.map((status, i) => ({ id: `t${i + 1}`, status }));

test('a running plan with Keep Building on keeps the project active across pauses', () => {
  assert.equal(projectReleaseReason({ auto: true, tasks: tasks('done', 'doing', 'todo') }), '');
  assert.equal(projectReleaseReason({ auto: true, tasks: tasks('todo') }), '');
});

test('Keep Building off releases only after the Architect is done; removal from the caretaker is decided by the caller', () => {
  assert.equal(projectReleaseReason({ auto: false, tasks: tasks('done', 'todo') }), 'Keep Building is off and the Architect is done');
});

test('a terminal plan releases even with Keep Building on', () => {
  assert.equal(projectReleaseReason({ auto: true, tasks: [] }), 'plan complete');
  assert.equal(projectReleaseReason({ auto: true, tasks: tasks('done', 'done') }), 'plan complete');
  assert.equal(projectReleaseReason({ auto: true, tasks: tasks('done', 'failed', 'blocked') }), 'plan complete');
});

test('an error releases regardless of plan or Keep Building', () => {
  assert.equal(projectReleaseReason({ auto: true, tasks: tasks('doing'), error: true }), 'error');
});

test('turn-end wiring parks the lease and settles only after the runner has accepted or finished all work', () => {
  const index = fs.readFileSync('src/index.js', 'utf8');
  assert.match(index, /projectScoped: true/);
  assert.match(index, /if \(type === EV\.executionFailed\) settleProject\(dir, \{ error: true \}\)/);
  assert.match(index, /else if \(type === EV\.executionSucceeded\) settleProject\(dir\)/);
  assert.match(index, /engine\.getSession\(endedSession\)\)\?\.directory/, 'session events without a location resolve their project from the session');
  assert.doesNotMatch(index, /executionInterrupted[^\n]*settleProject/, 'a permission refusal interrupt is not project completion');
  assert.match(index, /if \(runner\.working\(dir\)\) return/);
  assert.match(index, /if \(ev\?\.kind === 'run' && ev\.type === 'run\.finished'\) \{[\s\S]{0,500}settleProject/);
  assert.match(index, /timers\?\.expire\(ev\.sessionId, 'the run it belonged to is over'\)/, 'a finished worker run also retires its timer');
});
