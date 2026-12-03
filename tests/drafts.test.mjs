// The unsent message belongs to its project.
//
// Switching away and back used to cost the operator whatever was in the box, so a
// glance at another project threw away a half-written question and its screenshots
// (3 Dec). The store is per project and the box follows it: one project's words never
// appear in another chat — that was the reason the box was emptied on a switch in the
// first place (21 Nov, a draft went out as another project's Steer).
//
// The page's half is tested here: `boxDraft` reads the box, `fillDraft` writes one
// back, and the store keeps them apart. Memory only, by the operator's call: a reload
// forgets, a switch does not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { installPage } from './fake-page.mjs';

const page = installPage();
const { state } = await import('../web/state.js');
const { boxDraft, fillDraft } = await import('../web/composer.js');
const { stashDraft, readDraft, hasDraft } = await import('../web/drafts.js');

const read = (rel) => fs.readFileSync(rel, 'utf8');
const file = (id, name = `${id}.png`) => ({ id, name, mime: 'image/png', size: 10, data: 'AAAA' });

test('the box is read and written through one pair of functions', () => {
  const input = page.el('promptInput');
  input.value = 'half a thought';
  state.attachments = [file('a')];
  assert.deepEqual(boxDraft(), { text: 'half a thought', files: [file('a')] });

  fillDraft({ text: 'another thought', files: [file('b')] });
  assert.equal(input.value, 'another thought');
  assert.deepEqual(state.attachments.map((f) => f.id), ['b']);

  fillDraft({});
  assert.equal(input.value, '', 'an empty draft empties the box');
  assert.equal(state.attachments.length, 0);
});

test('a switch keeps each project its own draft', () => {
  const drafts = new Map();
  // In project one, with a sentence and a screenshot.
  fillDraft({ text: 'what about the roof?', files: [file('roof')] });
  stashDraft(drafts, 'p1', boxDraft());
  // Off to project two, where the box is empty and something else is typed.
  fillDraft(readDraft(drafts, 'p2'));
  assert.equal(page.el('promptInput').value, '', 'project two does not inherit project one’s words');
  assert.equal(state.attachments.length, 0, 'nor its screenshots');
  fillDraft({ text: 'unrelated', files: [] });
  stashDraft(drafts, 'p2', boxDraft());
  // Back to one.
  fillDraft(readDraft(drafts, 'p1'));
  assert.equal(page.el('promptInput').value, 'what about the roof?', 'the sentence came back');
  assert.deepEqual(state.attachments.map((f) => f.id), ['roof'], 'and its picture');

  // And two still has its own.
  fillDraft(readDraft(drafts, 'p2'));
  assert.equal(page.el('promptInput').value, 'unrelated');
});

test('an empty box leaves nothing behind for the next visit', () => {
  const drafts = new Map();
  stashDraft(drafts, 'p1', { text: 'gone on send', files: [] });
  assert.equal(hasDraft(drafts, 'p1'), true);
  // Sending empties the box, and the switch that follows stores that emptiness.
  stashDraft(drafts, 'p1', { text: '   ', files: [] });
  assert.equal(hasDraft(drafts, 'p1'), false, 'a sent message does not come back');
  assert.deepEqual(readDraft(drafts, 'p1'), { text: '', files: [] });
});

test('a draft is a copy: the box and the store do not share an array', () => {
  const drafts = new Map();
  const files = [file('x')];
  stashDraft(drafts, 'p1', { text: 'hi', files });
  files.push(file('y'));
  assert.equal(readDraft(drafts, 'p1').files.length, 1, 'the store kept what it was given');
  const back = readDraft(drafts, 'p1').files;
  back.push(file('z'));
  assert.equal(readDraft(drafts, 'p1').files.length, 1, 'and a restored list does not edit it');
});

test('a draft has no project, so it is not kept', () => {
  const drafts = new Map();
  assert.equal(stashDraft(drafts, '', { text: 'orphan', files: [] }), false);
  assert.equal(drafts.size, 0);
});

test('the page wires the store, not a second copy of it', () => {
  const app = read('web/app.js');
  assert.match(app, /stashDraft\(state\.drafts, leaving\?\.id, boxDraft\(\)\)/, 'the draft is stored on the way out');
  assert.match(app, /fillDraft\(readDraft\(state\.drafts, projectOf\(id\)\?\.id\)\)/, 'and restored on the way in');
  assert.match(app, /if \(!keepDraft\) \{[\s\S]{0,200}stashDraft/, 'a compact is left alone');
});
