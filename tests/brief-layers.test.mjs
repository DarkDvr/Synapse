// The brief is three sections, in the order a reader needs them.
//
// It had become one pile: the rules that never bend, the habits of the harness, and
// whatever this round happens to be — with a project's own situation at the bottom of
// three thousand tokens. These tests are about the shape of the text a model actually
// receives, which is cheap to assert and easy to lose in a refactor.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { briefSession, harnessCore, handoverDigest } from '../src/plans.js';

const NOWHERE = 'F:/dev/Synapse.Projects/__no_such_project__';
const multi = (role) => briefSession({ dir: NOWHERE, role });

const headings = (text) => text.split('\n').filter((l) => l.startsWith('## '));
const at = (text, needle) => text.indexOf(needle);

test('the harness brief has its three sections, in order, and the chat does not', () => {
  for (const role of ['architect', 'coder-1', 'qc', 'designer']) {
    const brief = multi(role);
    assert.deepEqual(
      headings(brief),
      ['## What never changes', '## How we work', '## This round'],
      `${role}'s brief lost a section`,
    );
    assert.ok(at(brief, '## What never changes') < at(brief, '## How we work'), 'the laws come after the habits');
    assert.ok(at(brief, '## How we work') < at(brief, '## This round'), 'the round comes before the habits');
  }
  // Single is a chat, not this harness: no sections, and no laws about judging work.
  const single = briefSession({ dir: NOWHERE, role: 'architect', single: true });
  assert.deepEqual(headings(single), [], 'Single grew harness sections');
  assert.doesNotMatch(single, /You judge; you do not build/, 'Single was told to judge instead of act');
});

test('a law is moved, not copied: each one is said once', () => {
  const architect = multi('architect');
  const worker = multi('coder-1');
  const laws = [
    [/You judge; you do not build/g, 'judge, do not build', 'architect'],
    [/never do that work yourself/g, 'never do refused work', 'architect'],
    [/every piece of work goes through the plan/g, 'everything goes through the plan', 'architect'],
    [/Do not write "doing"/g, 'do not write doing', 'architect'],
    [/Stop a process you started by its id/g, 'stop by id', 'both'],
  ];
  for (const [re, label, who] of laws) {
    const texts = who === 'architect' ? [architect] : [architect, worker];
    for (const text of texts) assert.equal((text.match(re) || []).length, 1, `${label} is said more than once`);
  }
  // The one every role runs commands by is in every role's brief.
  assert.match(worker, /Stop a process you started by its id/, 'the worker lost the process law');
  // And a worker is not handed the Architect's laws.
  assert.doesNotMatch(worker, /You judge; you do not build/, 'a worker was told to judge');
  assert.doesNotMatch(worker, /Do not write "doing"/, 'a worker was told how to write the plan');
});

test('the laws are at the top, where a reader looks first', () => {
  const brief = multi('architect');
  const firstLaw = at(brief, '## What never changes');
  // Everything before the laws is identity and mechanics: where the scratch folder is,
  // where app data lives. Nothing about the work.
  const before = brief.slice(0, firstLaw);
  assert.ok(before.length < 1400, `the head before the laws is ${before.length} characters`);
  assert.match(before, /Scratch folder:/);
  // And the round is the tail, so a project's own situation never buries a rule.
  const round = brief.slice(at(brief, '## This round'));
  assert.match(round, /Current plan:|The plan file does not exist yet|The plan is empty/, 'the round carries no plan state');
});

// ── the bare brief has a regression guard ───────────────────────
// This is not a real project budget: it measures a brief with no configured skills
// and no project document, which no working role receives. The fixed rules are what
// it guards. A real VPA brief is 1.4×–2.5× these numbers once skills and a project
// are present. Keep the base from growing; measure those other parts separately.
//
// The architect's guard rose by 107 on 17 Nov for the facts-file line: its path, its
// owner, its cap and its current size. The how-to is written in the file itself, so it
// is not repeated here — a brief that repeats the file doubles the cost of every step.
// Anything else that pushes this number up should displace something rather than add.
// The worker guards rose by ~150 on 17 Nov for the background-shell line: the engine moves
// a long command to the background and writes its output under the harness, so the brief
// has to say where the mirrored copy lives and that waiting is not finishing (a QC run
// ended without its report because it could not read the file). Short on purpose — it is
// re-read every step.
// The Architect's guard rose again by 90 on 17 Nov for the JSON rule: a plan written with a
// raw newline inside a string is not JSON, and the harness can only report "no task" for it.
const BARE_BRIEF_LIMIT = { architect: 15750, qc: 7300, designer: 5450, inventor: 4850, 'coder-1': 4200, 'coder-2': 4200, single: 2000 };

test('a bare role brief stays within its regression guard', () => {
  const dir = 'F:/dev/Synapse.Projects/__no_such_project__';
  for (const [role, max] of Object.entries(BARE_BRIEF_LIMIT)) {
    const brief =
      role === 'single' ? briefSession({ dir, role: 'architect', single: true }) : briefSession({ dir, role });
    assert.ok(
      brief.length <= max,
      `${role}'s bare brief is ${brief.length} characters, guard ${max} — this excludes skills and project data`,
    );
  }
});

// The short core is always present, unlike a skill, and must stay small enough to
// read in one glance. It names roots and the shell-path rule; it does not carry the
// project's own facts.
test('the harness core is small, and says where the project root is', () => {
  const core = harnessCore();
  // 7 Dec: the desktop line grew by the one rule two models went looking for — there is
  // no mouse/keyboard tool, so the route is UI Automation. The cap moved with it; the
  // core is still one glance, not a page.
  assert.ok(core.length < 1400, `the core is ${core.length} characters`);
  assert.match(core, /SYNAPSE_HARNESS=/);
  assert.match(core, /SYNAPSE_PROJECTS_ROOT=/);
  assert.match(core, /\.project\/scratch/);
  assert.doesNotMatch(core, /SYNAPSE_SCRATCH_ROOT/);
  assert.match(core, /\$PWD/);
  assert.match(core, /working directory/);
  assert.doesNotMatch(core, /SYNAPSE_PROJECT=/);
  // The screen tools only look; clicking is the lease's job, and the core names both
  // (7 Dec). A model that believes there must be a clicking tool searches instead of asking.
  assert.match(core, /neither clicks or types/, 'the core does not say the screen tools only look');
  assert.match(core, /take_control/, 'the core does not name the way to click');
});

test('the handover digest keeps the sections that bind and drops the narrative', () => {
  const full = [
    '## Objective',
    'Ship the thing.',
    '## Requirements',
    '- The data stays in bin/data.',
    '## Decisions',
    '- Free tier only.',
    '## Long narrative',
    '- This is old detail that belongs in the full file.',
  ].join('\n');
  const digest = handoverDigest(full, 300);
  assert.match(digest, /## Objective/);
  assert.match(digest, /## Requirements/);
  assert.match(digest, /## Decisions/);
  assert.doesNotMatch(digest, /Long narrative|old detail/);
  assert.ok(digest.length <= 300);
  assert.equal(handoverDigest('Just prose with no headings.'), '', 'an unstructured handover is left to the full text');
});

// A tool's name is a literal. A model told "the delegate tool" invented a name, was
// refused, and concluded the tool did not exist — then did the work through the engine's
// own `subagent` (13 Nov). The brief names it, and says what a name error means.
test('the Architect is given the delegate tool’s exact name', () => {
  const architect = multi('architect');
  assert.match(architect, /synapse-delegate_delegate/, 'the delegate tool is named exactly');
  assert.match(architect, /No tool named/, 'a wrong name is distinguished from a missing tool');
  assert.match(architect, /`subagent` is\s+not a delegation/s, 'the engine’s subagent is ruled out for a plan task');
  // A worker does not delegate, so it is not handed the Architect's instruction.
  assert.doesNotMatch(multi('coder-1'), /synapse-delegate_delegate/);
});

// The same lesson for the browser, one day later: the brief said `open`, `read`, `click`,
// but the engine prefixes a server's tools with its key, so the model's list holds
// `synapse-browser_open`. The model could not have called what the brief named, and it
// fell back to guessing URLs with webfetch (17 Nov). The names now live in the harness
// core — one block, every role — because SynaBrowse ships with Synapse and is always on.
test('the browser and search tools are named in the core', () => {
  const core = harnessCore();
  assert.match(core, /`synapse-browser_open`/, 'the browser tools lost their prefix');
  assert.match(core, /`synapse-search_websearch`/, 'the search tool lost its prefix');
  assert.match(core, /bare `websearch` does not exist/, 'the name that is not a tool is not called out');
  assert.doesNotMatch(core, /`open`, `read`/, 'the core names bare tools again');
  assert.ok(core.length < 1400, `the core is ${core.length} characters`);
});

test('the server exports two roots to shells and keeps its own temp out of the projects', () => {
  const src = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(src, /process\.env\.SYNAPSE_HARNESS = ROOT/);
  assert.match(src, /process\.env\.SYNAPSE_PROJECTS_ROOT = PROJECTS_ROOT/);
  // There is no global scratch any more: a model's scratch is inside its project, so a
  // shared root variable would be a second place to write.
  assert.doesNotMatch(src, /SYNAPSE_SCRATCH_ROOT/);
  assert.match(src, /process\.env\.TEMP = TEMP_DIR/);
});

test('the Architect’s brief is the expensive one, and the layers are in it', () => {
  const dir = 'F:/dev/Synapse.Projects/__no_such_project__';
  const architect = briefSession({ dir, role: 'architect' });
  const worker = briefSession({ dir, role: 'coder-1' });
  // The Architect re-reads its whole conversation each turn; a worker does one task. If
  // the worker's brief ever approached the Architect's, the roles have drifted.
  assert.ok(worker.length < architect.length / 2, `worker ${worker.length} vs architect ${architect.length}`);
});

test('the image tool is described only to a model that can use it', () => {
  const dir = 'F:/dev/Synapse.Projects/__no_such_project__';
  // Single mode is where the Architect renders: it is the only agent in the chat.
  const can = briefSession({ dir, role: 'architect', single: true, imagegen: true });
  assert.match(can, /`imagegen_create` tool/);
  assert.match(can, /`image-prompting` skill/, 'it is told to read the craft before the first prompt');
  assert.match(can, /\.project\/art\//, 'and where the file lands');
  assert.match(can, /Queue up to three calls in one step/, 'the fast path is to queue a batch');
  assert.match(can, /you get all the results in the same step/, 'and the model gets every answer before moving on');
  // Measured: a transparent border was asked for in words and rendered with a background,
  // because nothing the model reads mentioned that the tool can cut one out (8 Dec).
  assert.match(can, /transparent: true/, 'the cut-out is offered, not left to be guessed');
  // 8 Dec: the x2 flag is off until the operator has tested Krea 2's own 1–4.2 Mpx range,
  // so a model is not told about it; the stage waits in the workflow.
  assert.doesNotMatch(can, /upscale/, 'the disabled flag is not offered');

  // The two roles that own pictures are told; every other role is not, even with a model
  // that could use it — the line in the brief IS the access (8 Dec).
  assert.match(briefSession({ dir, role: 'designer', imagegen: true }), /`imagegen_create` tool/);
  for (const role of ['coder-1', 'coder-2', 'inventor', 'qc']) {
    assert.doesNotMatch(briefSession({ dir, role, imagegen: true }), /imagegen/, `${role} must not be told`);
  }

  // No marker, no line: a model that would be refused is never handed the invitation.
  for (const brief of [
    briefSession({ dir, role: 'architect', single: true }),
    briefSession({ dir, role: 'architect' }),
    briefSession({ dir, role: 'coder-1' }),
  ]) {
    assert.doesNotMatch(brief, /imagegen|image-prompting/);
  }
});
