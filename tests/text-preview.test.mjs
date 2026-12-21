// Pasted text on hover: the whole chip is a way to read the words, wherever the
// chip appears — composer (send), steer, queued message or sent chat. The pane
// wraps words, stays bounded to the chat frame and scrolls inside itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { installPage } from './fake-page.mjs';

const page = installPage();
const { state } = await import('../web/state.js');
const composer = await import('../web/composer.js');
const { fileChip, projectTextUrl } = await import('../web/format.js');
const { attachmentText, renderMessage } = await import('../web/transcript.js');
const { queuedMessageView } = await import('../src/queued-sends.js');
const { waitPostHtml } = await import('../web/wait-post.js');
const {
  TEXT_PREVIEW_MAX_CHARS,
  clipPreviewText,
  isTextAttachment,
  previewTextFromBase64,
} = await import('../web/text-preview.js');

const box = () => page.el('attachPreview');
const img = () => page.el('attachPreviewImg');
const pane = () => page.el('attachPreviewText');
const label = () => page.el('attachPreviewName');
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('plain text attachments are recognised, while pictures and binary files are not', () => {
  assert.equal(isTextAttachment({ name: 'pasted-text-123.txt', mime: 'text/plain' }), true);
  assert.equal(isTextAttachment({ name: 'notes.txt', mime: 'application/octet-stream' }), true);
  assert.equal(isTextAttachment({ name: 'shot.png', mime: 'image/png' }), false);
  assert.equal(isTextAttachment({ name: 'archive.zip', mime: 'application/zip' }), false);
});

test('pasted UTF-8 decodes intact, and a huge paste keeps its start and reports the whole length', () => {
  const short = 'First line\nSecond line — “quoted” Ω\tend\r\n';
  assert.deepEqual(previewTextFromBase64(b64(short)), {
    text: short,
    chars: short.length,
    truncated: false,
  });
  assert.equal(previewTextFromBase64('%%% not base64 %%%'), null);

  const long = `Beginning:\n${'word '.repeat(60000)}\nTHE END`;
  assert.ok(long.length > TEXT_PREVIEW_MAX_CHARS);
  const clipped = previewTextFromBase64(b64(long));
  assert.equal(clipped.text, long.slice(0, TEXT_PREVIEW_MAX_CHARS));
  assert.equal(clipped.chars, long.length);
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.text.startsWith('Beginning:\nword '), true);
  assert.deepEqual(clipPreviewText('short'), { text: 'short', chars: 5, truncated: false });
});

test('a composer text chip has a preview with a bounded pane and preserves scroll on redraw', () => {
  composer.hideAttachPreview();
  const words = 'Pasted guidance\n  keep this indentation\nand this last line';
  state.attachments = [
    { id: 'txt1', name: 'pasted-text-101500.txt', mime: 'text/plain', size: words.length, data: b64(words) },
  ];
  composer.renderAttachments();
  const html = page.el('attachStrip').innerHTML;
  assert.match(html, /class="attach-chip" data-attach="txt1" data-text-preview="1"/);
  assert.doesNotMatch(html, /data-image/);
  assert.doesNotMatch(html, /data-attach="txt1"[^>]* title=/, 'the native tooltip would cover the preview');

  composer.showAttachPreview('txt1');
  assert.equal(box().hidden, false);
  assert.equal(box().classList.contains('is-text'), true);
  assert.equal(img().hidden, true);
  assert.equal(pane().hidden, false);
  assert.equal(pane().textContent, words);
  assert.equal(label().textContent, 'pasted-text-101500.txt');
  assert.ok(Number.parseFloat(box().style.width) >= 320, 'the pane is a readable width');
  assert.ok(Number.parseFloat(pane().style.maxHeight) >= 120, 'the pane has a bounded height');

  pane().scrollTop = 37;
  composer.showAttachPreview('txt1');
  assert.equal(pane().scrollTop, 37, 'a redraw-driven re-hover moved the reader back to the top');
  composer.hideAttachPreview();
});

test('a huge pasted text is clipped to a scrollable first portion and says so', () => {
  const long = `${'abcdefghij'.repeat(25000)}\nEND`;
  state.attachments = [
    { id: 'txt-big', name: 'pasted-text-102000.txt', mime: 'text/plain', size: long.length, data: b64(long) },
  ];
  composer.renderAttachments();
  composer.showAttachPreview('txt-big');
  assert.equal(box().hidden, false);
  assert.equal(pane().textContent.length, TEXT_PREVIEW_MAX_CHARS);
  assert.equal(pane().textContent, long.slice(0, TEXT_PREVIEW_MAX_CHARS));
  assert.match(label().textContent, new RegExp(`showing the first ${TEXT_PREVIEW_MAX_CHARS} of ${long.length} characters`));
  composer.hideAttachPreview();
});

test('a sent chat message renders a text-preview chip and hovering decodes its own bytes', () => {
  composer.hideAttachPreview();
  const words = 'Sent words\nwith a second line & <markup>';
  const message = {
    id: 'msg-text-1',
    type: 'user',
    text: 'Read this',
    created: Date.now(),
    files: [{ name: 'pasted-text-103000.txt', mime: 'text/plain' }],
    raw: { files: [{ name: 'pasted-text-103000.txt', mime: 'text/plain', data: b64(words) }] },
  };
  state.messages = [message];
  assert.deepEqual(attachmentText(message, 0), {
    name: 'pasted-text-103000.txt',
    mime: 'text/plain',
    data: b64(words),
  });
  const html = renderMessage(message);
  assert.match(html, /class="chat-image is-file is-text-preview"/);
  assert.match(html, /data-msg="msg-text-1" data-file="0" data-alt="pasted-text-103000.txt" data-text-preview="1"/);

  composer.showChatImagePreview({
    dataset: { msg: 'msg-text-1', file: '0', alt: 'pasted-text-103000.txt', textPreview: '1' },
  });
  assert.equal(box().hidden, false);
  assert.equal(box().classList.contains('is-text'), true);
  assert.equal(pane().textContent, words);
  composer.hideAttachPreview();
});

test('a saved steer text attachment previews through /api/text in the open project', async () => {
  composer.hideAttachPreview();
  state.sessionId = 'ses_text_preview';
  state.view = 'session';
  state.projects = [
    { id: 'p1', name: 'Preview project', directory: 'F:/proj', sessions: [{ id: 'ses_text_preview' }] },
  ];
  const rel = '.project/attachments/pasted-text-104000_2026-12-21-10-40-00.txt';
  const chip = fileChip(
    { name: rel.split('/').pop(), mime: 'text/plain', path: rel },
    { src: rel },
  );
  assert.match(chip, /class="chat-image is-file is-text-preview"/);
  assert.match(chip, /data-text-preview="1"/);
  assert.match(chip, /data-src="\.project\/attachments\/pasted-text-104000_2026-12-21-10-40-00\.txt"/);
  assert.equal(
    projectTextUrl('F:/proj', rel),
    '/api/text?dir=F%3A%2Fproj&path=.project%2Fattachments%2Fpasted-text-104000_2026-12-21-10-40-00.txt',
  );

  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push([url, options]);
    return { ok: true, status: 200, text: async () => 'Steered text\nsecond line' };
  };
  try {
    composer.showChatImagePreview({
      dataset: {
        src: rel,
        alt: 'pasted-text-104000.txt',
        textPreview: '1',
      },
    });
    await pause(15);
    assert.equal(calls.length, 1);
    assert.match(calls[0][0], /^\/api\/text\?dir=F%3A%2Fproj&path=/);
    assert.equal(calls[0][1].cache, 'no-store');
    assert.equal(box().hidden, false);
    assert.equal(pane().textContent, 'Steered text\nsecond line');
  } finally {
    globalThis.fetch = realFetch;
    composer.hideAttachPreview();
  }
});

test('a missing saved text file is explained instead of opening an empty pane', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404 });
  try {
    composer.showChatImagePreview({
      dataset: { src: '.project/attachments/pasted-text-gone.txt', alt: 'pasted-text-gone.txt', textPreview: '1' },
    });
    await pause(15);
    assert.equal(box().hidden, false);
    assert.match(pane().textContent, /not there any more/);
  } finally {
    globalThis.fetch = realFetch;
    composer.hideAttachPreview();
  }
});

test('leaving a text preview is delayed so the pointer can reach its scrollbar', async () => {
  state.attachments = [
    { id: 'txt-leave', name: 'pasted-text-leave.txt', mime: 'text/plain', size: 4, data: b64('read') },
  ];
  composer.showAttachPreview('txt-leave');
  composer.previewDeparture();
  assert.equal(box().hidden, false, 'the pane vanished before the pointer could enter it');
  await pause(850);
  assert.equal(box().hidden, true, 'the pane stayed after the pointer left');
});

test('a queued message carries only its saved preview path, and its chip can open that file', () => {
  const rel = '.project/attachments/pasted-text-104500_2026-12-21-10-45-00.txt';
  const view = queuedMessageView({
    text: '',
    files: [{ name: 'pasted-text-104500.txt', mime: 'text/plain', data: b64('secret bytes') }],
    preview: [{ name: 'pasted-text-104500_2026-12-21-10-45-00.txt', path: rel, mime: 'text/plain' }],
    at: Date.now(),
  });
  assert.deepEqual(view.files, [{ name: 'pasted-text-104500.txt', mime: 'text/plain', path: rel }]);
  assert.equal(JSON.stringify(view).includes('secret bytes'), false);
  const html = waitPostHtml(null, null, view);
  assert.match(html, /class="chat-image is-file is-text-preview"/);
  assert.match(html, /data-text-preview="1"/);
  assert.match(html, /data-src="\.project\/attachments\/pasted-text-104500_2026-12-21-10-45-00\.txt"/);
});

test('the pane style wraps words, scrolls vertically and accepts the pointer for its scrollbar', () => {
  const css = fs.readFileSync('web/synapse.css', 'utf8');
  const at = css.indexOf('.attach-preview-text {');
  assert.notEqual(at, -1, 'the text pane style is missing');
  const rule = css.slice(at, css.indexOf('}', at));
  assert.match(rule, /overflow-y:\s*auto/);
  assert.match(rule, /white-space:\s*pre-wrap/);
  assert.match(rule, /overflow-wrap:\s*anywhere/);
  assert.match(css, /\.attach-preview\.is-text\s*\{[^}]*pointer-events:\s*auto/);
  assert.match(fs.readFileSync('web/index.html', 'utf8'), /id="attachPreviewText"[^>]*hidden/);
});
