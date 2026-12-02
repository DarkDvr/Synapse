// Every attachment the operator sends is written into the project (2 Dec).
//
// Until then only the ones they ticked "Keep" were written, so one file had two
// possible homes and nothing in the conversation said which — an Architect found
// yesterday's copy and reported the wrong picture. These checks are the rule as it
// stands now, plus the two things that can go wrong with it: a name escaping the
// folder, and a second attachment of the same name overwriting the first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { saveAttachments, safeAttachmentName, stampAttachmentName } from '../src/attachment-files.js';
import { tmpdir } from './tmpdir.mjs';

const b64 = (text) => Buffer.from(text).toString('base64');
const temp = () => tmpdir('synapse-attach-');
const STAMP = /_\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}/;

test('an attachment lands in .project/attachments with its bytes, ticked or not', () => {
  const dir = temp();
  const saved = saveAttachments(dir, [{ name: 'log.txt', mime: 'text/plain', data: b64('hello') }]);
  assert.equal(saved.length, 1, 'nothing has to be ticked any more');
  assert.match(saved[0].path, /^\.project\/attachments\//);
  assert.equal(fs.readFileSync(path.join(dir, saved[0].path), 'utf8'), 'hello');
  assert.equal(saved[0].bytes, 5);
  // The name on disk is the name in the transcript: stem, then the time it was sent.
  assert.match(saved[0].name, /^log_\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.txt$/);
});

test('every file of one message is written, not just the first', () => {
  const dir = temp();
  const saved = saveAttachments(dir, [
    { name: 'one.txt', data: b64('1') },
    { name: 'two.txt', data: b64('2') },
    { name: 'three.txt', data: b64('3') },
  ]);
  assert.deepEqual(saved.map((s) => s.name.startsWith('one-') || s.name.startsWith('one_')), [true, false, false]);
  assert.equal(fs.readdirSync(path.join(dir, '.project', 'attachments')).length, 3);
});

test('a message with no files writes nothing at all', () => {
  const dir = temp();
  assert.deepEqual(saveAttachments(dir, []), []);
  assert.equal(fs.existsSync(path.join(dir, '.project', 'attachments')), false);
});

test('two files with one name do not overwrite each other', () => {
  const dir = temp();
  const saved = saveAttachments(
    dir,
    [
      { name: 'same.txt', data: b64('one') },
      { name: 'same.txt', data: b64('two') },
    ],
    { at: Date.parse('2026-10-28T12:00:00Z') },
  );
  assert.equal(saved.length, 2);
  assert.notEqual(saved[0].name, saved[1].name);
  assert.equal(saved[1].name.endsWith('_2.txt'), true, saved[1].name);
  assert.equal(fs.readFileSync(path.join(dir, saved[1].path), 'utf8'), 'two');
});

test('a name with separators cannot escape the folder', () => {
  const dir = temp();
  const saved = saveAttachments(
    dir,
    [{ name: '../../evil.txt', data: b64('nope') }],
    { at: Date.parse('2026-10-28T12:00:00Z') },
  );
  assert.equal(saved.length, 1);
  assert.equal(saved[0].name.includes('/'), false);
  assert.equal(saved[0].name.includes('\\'), false);
  assert.equal(path.resolve(path.join(dir, saved[0].path)).startsWith(path.resolve(dir)), true);
});

test('a name that already carries a stamp is not stamped twice', () => {
  const once = stampAttachmentName('pic1.png', Date.parse('2026-12-02T12:41:22Z'));
  assert.equal(once, stampAttachmentName(once, Date.parse('2026-12-03T09:00:00Z')));
  assert.match(once, /^pic1_\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.png$/);
  assert.match(once, STAMP);
});

test('the safe name keeps a readable tail and drops a leading dot', () => {
  assert.equal(safeAttachmentName('../secret.txt'), '_secret.txt');
  assert.equal(safeAttachmentName('.env'), 'env');
  assert.equal(safeAttachmentName('a/b\\c.txt'), 'a_b_c.txt');
});
