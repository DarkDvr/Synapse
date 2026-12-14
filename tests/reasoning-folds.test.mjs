// What a fold says, and what a compaction says while it runs.
//
// Two reports from the operator (8 Nov): a compaction line that only said
// "Compacting ×3" and not how full the window was, and reasoning folds that were
// one per step and all called "Reasoning".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { reasoningGist } from '../web/format.js';
import { renderTrace } from '../web/traces.js';
import { adoptRunMarks } from '../web/live-runs.js';
import { state } from '../web/state.js';
import { normalize } from '../src/config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('a fold carries the first sentence, flattened and whole', () => {
  assert.equal(
    reasoningGist('The menu is drawn by MainWindow. I should move it into its own file.'),
    'Reasoning • The menu is drawn by MainWindow.',
  );
  // Newlines and runs of spaces are one line, because the summary is one line.
  assert.equal(reasoningGist('First line\n\n  second   line'), 'Reasoning • First line second line');
  // A block with no sentence end is kept whole: the summary is `nowrap` with an
  // ellipsis, so the pane's edge is what shortens it. A character cap here cut the
  // sentence mid-word with two thirds of the line still empty (13 Nov).
  const long = 'word '.repeat(60).trim();
  assert.equal(reasoningGist(long), `Reasoning • ${long}`);
  assert.doesNotMatch(reasoningGist(long), /…/, 'no character cut: the browser cuts at the edge');
  // Nothing to say still names the thing.
  assert.equal(reasoningGist('   '), 'Reasoning');
  assert.equal(reasoningGist(''), 'Reasoning');
});

test('the fold summary is the gist, and every visible block is its own fold', () => {
  const source = read('web/transcript.js');
  assert.match(source, /<summary>\$\{esc\(reasoningGist\(part\.text\)\)\}<\/summary>/, 'each fold names its own sentence');
  // The old "N earlier reasoning" archive is gone: what is older than a post's window is
  // behind its Load Earlier chip now, and what is shown is a fold of its own (1 Dec).
  assert.doesNotMatch(source, /class="reasoning is-archive"/, 'the archive fold is back');
  assert.doesNotMatch(source, /REASONING_KEEP/, 'the ten-block rule is back');
});

test('a compaction in flight says how full the window was', () => {
  const live = renderTrace({
    key: 'k',
    role: 'coder-1',
    task: 't4',
    title: 'Pin the widget',
    startedAt: 1,
    notes: [],
    // The row is the mark now: the engine's start event writes it, with the size the
    // run last reported.
    marks: [{ kind: 'compact', at: 5, size: 47000, limit: 204800, running: true }],
  });
  assert.match(live, /<span class="tool-name">Compacting<\/span>/);
  assert.match(live, /context at 47K\/205K/);
  assert.doesNotMatch(live, /×/, 'the count is back');
  // The worker's own words are not needed for the line to be a line.
  assert.match(live, /is-compact/);
});

test('a finished compaction keeps the size the engine actually sent', () => {
  const done = renderTrace({
    key: 'k',
    role: 'coder-1',
    task: 't4',
    title: 'Pin the widget',
    startedAt: 1,
    finishedAt: 2,
    notes: [],
    marks: [{ kind: 'compact', at: 5, size: 165000, limit: 204800, measuredAt: 6 }],
  });
  assert.match(done, /<span class="tool-name">Compacted<\/span>/);
  assert.match(done, /context at 165K\/205K/);
  assert.match(done, / · compacted/, 'the folded line stopped saying a compaction happened');
  assert.doesNotMatch(done, /compacted ×/, 'the folded line still counts them');
});

test('a compaction stays where it happened, not pinned under later work', () => {
  const html = renderTrace({
    key: 'k',
    role: 'coder-1',
    task: 't4',
    startedAt: 1,
    notes: [{ at: 2000, steer: true, text: 'after the compaction' }],
    marks: [{ kind: 'compact', at: 1000, size: 50000, limit: 200000, measuredAt: 1000 }],
  });
  const compactAt = html.indexOf('<span class="tool-name">Compacted');
  const laterAt = html.indexOf('after the compaction');
  assert.ok(compactAt >= 0, 'the line exists');
  assert.ok(laterAt >= 0, 'the later work exists');
  assert.ok(compactAt < laterAt, 'the line travels with its moment, not the footer');
});

test('a loop rescue stays with its moment, not pinned under later work', () => {
  const html = renderTrace({
    key: 'k',
    role: 'coder-1',
    task: 't4',
    startedAt: 1,
    loops: 2,
    loopLimit: 5,
    notes: [{ at: 2000, steer: true, text: 'after the loop' }],
    marks: [{ kind: 'loop', at: 1000, count: 2, limit: 5, stop: false }],
  });
  const loopAt = html.indexOf('Loop detected ×2');
  const laterAt = html.indexOf('after the loop');
  assert.ok(loopAt >= 0, 'the line exists');
  assert.ok(laterAt >= 0, 'the later work exists');
  assert.ok(loopAt < laterAt, 'the rescue travels with its moment, not the footer');
  assert.match(html, /Loop detected ×2 of 5 — asking it to carry on/);
});

test('a trace rebuilt from the run adopts the runner’s loop marks', () => {
  const trace = { marks: [] };
  adoptRunMarks(trace, {
    loopMarks: [{ at: 1000, times: 1, limit: 5, stop: false }],
    compactMarks: [{ at: 2000, used: 50000, context: 200000 }],
  });
  assert.equal(trace.marks.length, 2);
  assert.equal(trace.marks.find((m) => m.kind === 'loop')?.count, 1);
  assert.equal(trace.marks.find((m) => m.kind === 'compact')?.size, 50000);
  assert.equal(trace.marks.find((m) => m.kind === 'compact')?.count, undefined, 'a compaction still carries a number');
  // A second progress tick must not duplicate them.
  adoptRunMarks(trace, {
    loopMarks: [{ at: 1000, times: 1, limit: 5, stop: false }],
    compactMarks: [{ at: 2000, used: 50000, context: 200000 }],
  });
  assert.equal(trace.marks.length, 2);
});

test('a compaction with no size says nothing it cannot support', () => {
  const bare = renderTrace({
    key: 'k',
    role: 'coder-1',
    task: 't4',
    startedAt: 1,
    notes: [],
    marks: [{ kind: 'compact', at: 5, running: true }],
  });
  assert.match(bare, /<span class="tool-name">Compacting<\/span>/);
  assert.doesNotMatch(bare, /context at/);
});

test('a finished worker step folds into one line in its trace', () => {
  const html = renderTrace({
    key: 'k',
    role: 'coder-1',
    task: 't6',
    title: 'Build the revised tooltip',
    startedAt: 1,
    reasons: [{ text: 'The bar is drawn by Taskbar.cs. I should change its fill to the value.', at: 5 }],
    notes: [],
  });
  assert.match(html, /class="reasoning is-trace"/);
  assert.match(html, /Reasoning • The bar is drawn by Taskbar\.cs\./);
  assert.match(html, /<pre>The bar is drawn by Taskbar\.cs\./);
  assert.match(html, /data-k="k:r5"/, 'the fold remembers whether it was opened');
});

test('a long run keeps its newest twenty nodes and one chip', () => {
  // The trace uses the chat's window now: twenty nodes (thinking and steps, in the order
  // they happened), the rest behind one Load Earlier chip — not ten folds plus an
  // "Older entries" archive (1 Dec).
  const reasons = Array.from({ length: 15 }, (_, i) => ({ text: `Thought number ${i} about the bar.`, at: i + 1 }));
  const html = renderTrace({
    key: 'k',
    role: 'coder-1',
    task: 't6',
    startedAt: 1,
    reasons,
    notes: [
      { at: 0.1, text: 'ran the probe' },
      { at: 0.2, text: 'read the file' },
      { at: 0.3, text: 'wrote the patch' },
      { at: 0.4, text: 'ran the check' },
      { at: 0.5, text: 'looked at the shot' },
      { at: 0.6, text: 'summarised' },
    ],
  });
  assert.equal((html.match(/class="reasoning is-trace"/g) || []).length, 15, 'the twenty-node window is not drawn');
  assert.equal((html.match(/class="trace-line"/g) || []).length, 5, 'the steps are missing from the window');
  assert.match(html, /Load Earlier<span class="load-nodes-count">×1<\/span>/, 'the chip does not say what it holds');
  assert.match(html, /data-load-nodes="nodes:trace:k"/, 'the chip names no window');
  assert.doesNotMatch(html, /Older entries/, 'the old archive is still drawn');
  // Fifteen thoughts and six steps are twenty-one nodes: the oldest step is the one that
  // drops, and it is the step, not a thought, because the window is by time.
  assert.doesNotMatch(html, /ran the probe/, 'a node older than the window is drawn');
  assert.match(html, /Thought number 0 about the bar/, 'the newest twenty are not all there');
});

test('a steer and a compaction sit just above the live reasoning', () => {
  const html = renderTrace({
    key: 'k',
    role: 'coder-1',
    task: 't6',
    startedAt: 1,
    notes: [{ at: 20, steer: true, text: 'PawnIO is running here' }, { at: 5, text: 'ran the probe' }],
    reasons: [{ text: 'The PDH counter returns invalid data.', at: 9 }],
    // A compaction is a moment like a steer: it sits where it happened, between the
    // steer that followed it and the live reasoning that comes last.
    marks: [{ kind: 'compact', at: 25, size: 47000, limit: 204800, running: true }],
    stream: { kind: 'think', text: 'currently thinking', ended: false },
  });
  const fold = html.indexOf('class="reasoning is-trace"');
  const compact = html.indexOf('Compacting');
  const steer = html.indexOf('STEER:');
  const panel = html.indexOf('trace-flow is-think');
  assert.ok(fold > 0 && panel > 0, 'both the fold and the live panel are rendered');
  assert.ok(steer > fold, 'the steer is after the thought it answered');
  assert.ok(steer < panel, 'and stays in its place above the live reasoning');
  assert.ok(compact > steer && compact < panel, 'the compaction sits in the stream above the panel');
  // With no panel, the same lines are the bottom of the trace.
  const quiet = renderTrace({
    key: 'k', role: 'coder-1', task: 't6', startedAt: 1,
    notes: [{ at: 20, steer: true, text: 'still here' }],
    reasons: [{ text: 'a thought', at: 1 }],
    stream: null,
  });
  assert.ok(quiet.lastIndexOf('STEER:') > quiet.indexOf('class="reasoning is-trace"'));
});

// The worker's tool calls are drawn as the Architect's one-line cards, and one
// switch puts the old plain line back. Rendered from the same notes either way.
test('a worker tool note is a card, and the switch brings the old line back', () => {
  const trace = {
    key: 'k',
    role: 'coder-1',
    task: 't11',
    startedAt: 1,
    notes: [{ text: 'shell cd .\\sysmoninor; .\\probe.exe', tool: { name: 'shell', target: 'cd .\\sysmoninor; .\\probe.exe' } }],
  };
  state.config = { ui: { workerCards: true } };
  const on = renderTrace(trace);
  assert.match(on, /class="tool-card trace-card"/);
  assert.match(on, /<span class="tool-name">shell<\/span>/);
  assert.match(on, /class="trace-role">Coder 1</, 'the role is the bright word in the head');

  state.config = { ui: { workerCards: false } };
  const off = renderTrace(trace);
  assert.doesNotMatch(off, /class="tool-card trace-card"/);
  assert.match(off, /class="trace-line"[^>]*>shell cd/);
  state.config = null;
});

test('the worker-card switch is on unless it was turned off', () => {
  assert.equal(normalize({}).ui.workerCards, true);
  assert.equal(normalize({ ui: { workerCards: false } }).ui.workerCards, false);
  assert.equal(normalize({ ui: { workerCards: 'off' } }).ui.workerCards, true);
  assert.match(read('web/settings-panes.js'), /'ui\.workerCards'/, 'the switch is in Settings');
});

test("a worker's words are a paragraph, with the chat's markdown", () => {
  const trace = {
    key: 'k', role: 'coder-1', task: 't11', startedAt: 1,
    notes: [{ text: 'The **PDH** counter returns invalid data.\n\nSecond thought.', prose: true }],
  };
  state.config = { ui: { workerCards: true } };
  const on = renderTrace(trace);
  assert.match(on, /class="trace-prose msg-answer"/);
  assert.match(on, /<strong>PDH<\/strong>/, 'markdown, not escaped text');
  assert.match(on, /<p>/, 'a paragraph');
  state.config = { ui: { workerCards: false } };
  assert.doesNotMatch(renderTrace(trace), /trace-prose/, 'the switch hides it too');
  state.config = null;
  // The stream becomes a paragraph when its step ends, not a frozen panel.
  assert.match(read('web/chat-scroll.js'), /prose: true/);
  assert.match(read('web/chat-scroll.js'), /trace\.proseBuf/, 'speech is collected, not streamed into the pane');
});

// 8 Nov: the tool said "Queued: t12… you will be told the outcome", the runner
// refused the delegation silently (Keep Building off), and the Architect answered
// the operator's "continue" with "t12 is already running". The receipt now says
// what it can keep.
test('the delegate receipt does not promise a run it cannot guarantee', () => {
  const src = read('src/mcp/delegate-server.js');
  assert.doesNotMatch(src, /Queued: /, 'no word that reads as already running');
  assert.doesNotMatch(src, /You will be told the outcome when it finishes/, 'no promise of a report');
  assert.match(src, /was never started/, 'the plan is named as the record of what is running');
  assert.match(src, /Keep Building off/, 'and the condition is named up front');
  assert.match(read('src/plans.js'), /if the plan still says the task is todo, it never/, 'the brief says the same');
});

test('a tool call sits between the thoughts that surround it', () => {
  const html = renderTrace({
    key: 'k', role: 'coder-1', task: 't12', startedAt: 1,
    notes: [
      { at: 10, text: 'read MainWindow.xaml.cs', tool: { name: 'read', target: 'MainWindow.xaml.cs' } },
      { at: 30, text: 'read Autostart.cs', tool: { name: 'read', target: 'Autostart.cs' } },
    ],
    reasons: [
      { text: 'First I need the window code.', at: 5 },
      { text: 'Now the older half of the file.', at: 20 },
      { text: 'The startup shortcut lives here.', at: 40 },
    ],
    stream: null,
  });
  const at = (s) => html.indexOf(s);
  assert.ok(at('First I need the window code.') < at('MainWindow.xaml.cs'), 'thought before its call');
  assert.ok(at('MainWindow.xaml.cs') < at('Now the older half of the file.'), 'call before the next thought');
  assert.ok(at('Now the older half of the file.') < at('Autostart.cs'), 'and the second call after it');
  assert.ok(at('Autostart.cs') < at('The startup shortcut lives here.'), 'closing thought last');
});

// An empty reasoning part is a step that has not thought yet: the engine opens the
// part before the first token, and it showed in the chat as a fold labelled
// "Reasoning" with nothing in it while the tools ran (8 Nov).
test('an empty reasoning part is not a fold', () => {
  const src = read('web/transcript.js');
  // The test is the same rule in the new window logic: a node is a block that thought.
  assert.match(src, /part\?\.type === 'reasoning' && String\(part\.text \|\| ''\)\.trim\(\)/);
});

// 9 Nov, the rewrite: the pane lives in ./thinking-pane.js — one text tail, one
// ease, two states. chat-scroll keeps only the data decisions around it.
test('the pane is its own module: a tail, an ease, two states', () => {
  const pane = read('web/thinking-pane.js');
  const scroll = read('web/chat-scroll.js');
  assert.match(pane, /export function paneMarkup/, 'the pane draws itself');
  assert.match(pane, /export const paneEase/, 'the slide is one ease');
  assert.match(pane, /export function paneTrim/, 'and the text is a tail');
  assert.match(pane, /trace\.reserved = true/, 'the height is reserved once full');
  assert.match(pane, /Thinking…/, 'the collapsed line is here');
  assert.match(pane, /classList\.toggle\('is-idle'/, 'the step dims the node, not a render');
  assert.match(scroll, /paneAdd\(trace, '\\n\\n'\)/, 'a new block starts with a blank line');
  assert.match(scroll, /trace\.thinkCollapsed = false/, 'a new pane is drawn open');
  assert.match(scroll, /export function foldStream/);
  assert.doesNotMatch(scroll, /pumpStream|streamEl|nextOffset/, 'the old pump is gone');
  assert.match(read('web/traces.js'), /paneMarkup/, 'the trace asks the module for markup');
  assert.match(read('web/app.js'), /paneToggle/, 'the click goes through the module');
  assert.match(
    read('web/synapse.css'),
    /\.trace-flow\.is-reserved \.trace-flow-view \{ height: calc\(11 \* 1\.45em\)/,
    'eleven lines reserved',
  );
});

// 9 Nov: speech was streaming into the thinking pane, then the pane emptied and the
// speech appeared in the chat. Speech is collected and becomes a paragraph only.
test('speech never takes the thinking pane', () => {
  const js = read('web/chat-scroll.js');
  assert.match(js, /trace\.proseBuf = String\(trace\.proseBuf \|\| ''\) \+ delta/);
  assert.match(js, /function flushProse/);
  assert.match(js, /if \(!trace\.stream\) \{/, 'a speech block with no pane flushes at its end');
  // The Architect's pane is the same log: no session-only reset branch.
  assert.doesNotMatch(js, /if \(kind === 'think' && trace !== state\.sessionTrace && trace\.stream\?\.kind === 'think'\)/);
});

test('the pane controls are visible', () => {
  const css = read('web/synapse.css');
  assert.match(css, /\.think-toggle \{[^}]*font-size: calc\(var\(--chat-fs\) \* 2\)/, 'the chevron is readable');
  assert.match(css, /\.trace-flow \{[^}]*border: 2px solid/, 'the pane border is 2px');
  assert.match(css, /streamEl\.scrolling|is-scrolling/, 'the fade still tracks overflow');
});

// The fold is the step's own words, not the whole log. Reading the log made every
// fold start with the same sentence: three identical reasoning lines (9 Nov).
test('a fold is the step, not the log', () => {
  const scroll = read('web/chat-scroll.js');
  const pane = read('web/thinking-pane.js');
  assert.match(scroll, /stream\.block \|\| stream\.text/, 'the fold reads the block');
  assert.match(scroll, /stream\.block = ''/, 'and clears it after folding');
  assert.match(pane, /s\.block = /, 'the pane adds each block to it');
  assert.match(read('web/stream-view.js'), /block: ''/, 'a new stream starts with an empty block');
});
