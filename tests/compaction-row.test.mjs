// A compaction is a moment in the conversation, not a banner under it.
//
// The row borrows the tool head's shape — dot, name, target — because that is what
// the operator already reads as "something happened here", and it belongs above the
// live thinking pane rather than below it. The transcript moves the compaction
// messages that follow the pane's post into that post's tail, before the pane.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { compactRow } from '../web/compact-row.js';
import { noteCompaction } from '../web/traces.js';
import { renderMessage } from '../web/transcript.js';
import { state } from '../web/state.js';

const read = (rel) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

test('the compaction is the ordinary tool card, with Synapse-yellow text', () => {
  const live = compactRow({ id: 'c1', running: true, size: 173000, limit: 205000 });
  assert.match(live, /class="tool-card is-compact-card"/);
  assert.match(live, /class="status-dot warn"/);
  assert.match(live, /<span class="tool-name">Compacting<\/span>/);
  assert.match(live, /context at 173K\/205K/);
  assert.match(live, /class="tool-state state-pill warn">running/);
  assert.doesNotMatch(live, /⏳/, 'the old banner glyph is gone');
  const done = compactRow({ id: 'c2', running: false, size: 165000, limit: 205000, status: 'completed' });
  assert.match(done, /<span class="tool-name">Compacted<\/span>/);
  assert.match(done, /class="status-dot ok"/);
  assert.match(done, /completed/);
  assert.doesNotMatch(done, /is-live/);
});

test('the row never says how many compactions a chat has had', () => {
  // "Compacting ×2" counted them. The operator does not want the number — one chat with
  // four compactions says nothing a reader needs (14 Dec) — so no part of the row may
  // print one, and nothing may be passed in to print.
  const live = compactRow({ id: 'c1', running: true, size: 173000, limit: 205000 });
  const done = compactRow({ id: 'c1', running: false, size: 173000, limit: 205000, status: 'completed' });
  for (const html of [live, done]) {
    assert.doesNotMatch(html, /×\d/, 'a compaction count is still drawn');
    assert.doesNotMatch(html, /compaction 2|#2\b/, 'the row still numbers itself');
  }
  // The old callers' habit would be harmless if it silently did nothing, but a stray
  // `×1` is what this test exists to catch: the string has to be gone from the source.
  const src = read('web/compact-row.js');
  assert.doesNotMatch(src, /×\$\{/, 'the row can still print a count');
  assert.doesNotMatch(src, /count\b/, 'the row still takes a count');
});

test('the transcript draws a compaction as that tool card', () => {
  state.messages = [{ type: 'compaction', id: 'c1', created: 1, raw: { status: 'running' } }];
  const html = renderMessage(state.messages[0]);
  assert.match(html, /class="tool-card is-compact-card"/);
  assert.match(html, /data-line="msg:c1"/);
  assert.match(html, /Compacting<\/span>/);
});

test('a running compaction carries a clock the ticker can move', () => {
  const html = compactRow({
    id: 'c1',
    running: true,
    since: Date.now() - 5000,
    size: 173000,
    limit: 205000,
  });
  assert.match(html, /<span class="compact-for" data-compact-since="\d+">/, 'no clock for the ticker');
  assert.match(html, / · 5s/, 'the page did not say how long it has been');
});

test('a completed card reports its duration and the context after it', () => {
  const done = compactRow({
    id: 'c1',
    running: false,
    size: 110000,
    limit: 205000,
    after: 12000,
    durationMs: 65000,
    status: 'completed',
  });
  assert.match(done, /110K\/205K → 12K\/205K/);
  assert.match(done, /1m 5s/);
  assert.match(done, /completed/);
});

test('a status arriving after the card was drawn changes it to Compacted', () => {
  state.messages = [{ type: 'compaction', id: 'c1', created: 1, raw: { status: 'running' } }];
  assert.match(renderMessage(state.messages[0]), /Compacting<\/span>/);
  state.messages[0].raw.status = 'completed';
  assert.match(renderMessage(state.messages[0]), /Compacted<\/span>/);
  assert.doesNotMatch(renderMessage(state.messages[0]), /×/, 'a count appeared with the status change');
});

test('compaction messages after the pane are moved into the pane post', () => {
  const js = read('web/transcript.js');
  assert.match(js, /const movedCompactions = new Set\(\)/, 'no move is prepared');
  assert.match(js, /paneTail = lines\.join\(''\) \+ (powerRow \+ )?liveTail/, 'the line is not placed before the pane');
  assert.match(js, /const tailHere = i === paneAt \? paneTail : ''/, 'the pane post does not use the moved tail');
  assert.match(js, /movedCompactions\.has\(m\)/, 'a moved message would be drawn twice');
});

test('the row keeps the same breath above and below, wherever it lands', () => {
  // A compaction lands in one of two places: between two posts (a reload, no pane
  // open), or in the tail of the post it happened in — the live pane moves it there so
  // it never sits under the thinking line. In the tail it used to inherit the post's
  // bottom margin and the next post's divider on top of its own: 2px above, 33px below,
  // which read as a hole under the row (operator, 14 Dec).
  const css = read('web/synapse.css');
  // The row's own gap is the post's speech-against-work gap, so the two sides match.
  assert.match(css, /\.tool-card\.is-compact-card \{ margin: 20px 0; \}/, 'the row has its own margins');
  // In the tail: the post's bottom margin and the next post's divider are dropped, or
  // they stack under the row and the gap below is twice the one above.
  assert.match(
    css,
    /\.msg:has\(> \.msg-body > \.tool-card\.is-compact-card:last-child\) \{ margin-bottom: 0; \}/,
    'the post keeps its bottom margin under the row',
  );
  assert.match(
    css,
    /\.msg:has\(> \.msg-body > \.tool-card\.is-compact-card:last-child\) \+ \.msg \{ padding-top: 0; border-top: 0; \}/,
    'the next post draws its divider beside the row',
  );
  // Between posts: the post above must not add its own margin to the row's.
  assert.match(css, /\.msg:has\(\+ \.tool-card\.is-compact-card\) \{ margin-bottom: 0; \}/);
});

test('a repeated note lands on the row that is already there', () => {
  // One compaction, one row. The note with the engine's own sizes can arrive twice (a
  // re-sent event, two pages open); its moment is what says it is the same one.
  const trace = { marks: [{ kind: 'compact', at: 10, running: true }] };
  noteCompaction(trace, { used: 165000, context: 204800, at: 20 });
  assert.equal(trace.marks.length, 1);
  assert.equal(trace.marks[0].running, false, 'the row is still drawn as running');
  assert.equal(trace.marks[0].size, 165000);
  noteCompaction(trace, { used: 165000, context: 204800, at: 20 });
  assert.equal(trace.marks.length, 1, 'a repeated note made a second row');
  // A note for a compaction the page never saw start, then its own repeat.
  const late = { marks: [] };
  noteCompaction(late, { used: 50000, context: 200000, at: 30 });
  noteCompaction(late, { used: 50000, context: 200000, at: 30 });
  assert.equal(late.marks.length, 1, 'the late note doubled');
  // And two real compactions are two rows, in the order they happened.
  noteCompaction(late, { used: 90000, context: 200000, at: 40 });
  assert.deepEqual(late.marks.map((m) => m.size), [50000, 90000]);
});

test('a completed row prints the change only when both ends of it are known', () => {
  // Both numbers when there are both: the prompt that caused it, and the prompt that
  // followed it.
  const both = compactRow({ id: 'c1', running: false, size: 428000, limit: 717000, after: 56000, status: 'completed' });
  assert.match(both, /context at 428K\/717K → 56K\/717K/, 'the change is not printed');
  // Without the second number the row says nothing about it: no placeholder, no sentence
  // explaining the gap (operator, 14 Dec).
  const waiting = compactRow({ id: 'c2', running: false, size: 428000, limit: 717000, status: 'completed' });
  assert.match(waiting, /context at 428K\/717K/);
  assert.doesNotMatch(waiting, /→/, 'an arrow points at a number that does not exist');
  assert.doesNotMatch(waiting, /next step|not report|measured/i, 'the row explains a number it does not have');
  assert.doesNotMatch(waiting, /→ 0\b/, 'an unknown size was printed as zero');
});

test('the row fills in the new size once a step has measured it', () => {
  state.messages = [
    { type: 'compaction', id: 'c1', created: 1000, raw: { status: 'completed' } },
    { type: 'assistant', id: 'a1', created: 2000, raw: { tokens: { input: 40115, cache: { read: 0 } } } },
  ];
  // The size the compaction's own prompt reported, from the step before it.
  state.messages.unshift({ type: 'assistant', id: 'a0', created: 500, raw: { tokens: { input: 304000, cache: { read: 0 } } } });
  const html = renderMessage(state.messages[1]);
  assert.match(html, /context at 304K → 40K/, 'the measured change is not drawn');
  // And before the step exists, the same row carries no arrow at all.
  state.messages.splice(2, 1);
  assert.doesNotMatch(renderMessage(state.messages[1]), /→/, 'the row anticipates a number it does not have');
});

test('the row fills in the new size once a step has measured it', () => {
  state.messages = [
    { type: 'compaction', id: 'c1', created: 1000, raw: { status: 'completed' } },
    { type: 'assistant', id: 'a1', created: 2000, raw: { tokens: { input: 40115, cache: { read: 0 } } } },
  ];
  // The size the compaction's own prompt reported, from the step before it.
  state.messages.unshift({ type: 'assistant', id: 'a0', created: 500, raw: { tokens: { input: 304000, cache: { read: 0 } } } });
  const html = renderMessage(state.messages[1]);
  assert.match(html, /context at 304K → 40K/, 'the measured change is not drawn');
  assert.doesNotMatch(html, /next step/, 'a measured row still says the size is missing');
});

test('the card keeps the tool shape and the yellow tint', () => {
  const css = read('web/synapse.css');
  assert.match(css, /\.tool-card\.is-compact-card \.tool-name \{ color: var\(--yellow\); \}/);
  assert.match(css, /\.tool-card\.is-compact-card \.tool-target \{ color: rgba\(237, 194, 90, 0\.72\); \}/);
  assert.doesNotMatch(css, /\.trace-is-compact-post|\.trace\.is-compact-post/, 'no special vertical interruption');
});
