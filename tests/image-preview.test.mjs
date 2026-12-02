// The picture behind a chip: one preview, sized to the conversation.
//
// Two reports, one fix. A steer's picture only previewed once the line had scrolled up
// (the preview closed on every scroll, and a streaming turn scrolls by itself), and
// every preview was a 240px thumbnail when the operator wanted it to use the chat
// panel — *"they should open up to current chat panel's width or height"* (29 Nov).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPage } from './fake-page.mjs';

const page = installPage();
const { state } = await import('../web/state.js');
const { showChatImagePreview, showAttachPreview, hideAttachPreview, previewDeparture } = await import('../web/composer.js');
const { attachmentImage } = await import('../web/transcript.js');

const box = () => page.el('attachPreview');
const img = () => page.el('attachPreviewImg');
const label = () => page.el('attachPreviewName');

test('a steer’s own echo carries its picture, so the chip can preview it', () => {
  // The line painted when the operator presses Steer keeps its bytes on `_files`,
  // which is the shape a message has before the engine echoes it back.
  const echo = {
    id: 'local-steer-1',
    type: 'user',
    text: '[steer] More UI issues I found.',
    pending: true,
    files: [{ name: 'pic1.png', mime: 'image/png' }],
    _files: [{ name: 'pic1.png', mime: 'image/png', data: 'AAAB' }],
  };
  const image = attachmentImage(echo, 0);
  assert.ok(image, 'the echo has no picture to show');
  assert.equal(image.mime, 'image/png');
  assert.equal(image.data, 'AAAB');
});

test('the preview opens at the panel’s size, not as a thumbnail', () => {
  state.messages = [
    { id: 'm1', type: 'user', text: '[steer] look', files: [{ name: 'pic1.png', mime: 'image/png' }], raw: { files: [{ name: 'pic1.png', mime: 'image/png', data: 'AAAB' }] } },
  ];
  const chip = { dataset: { msg: 'm1', file: '0', alt: 'pic1.png' } };
  showChatImagePreview(chip);
  img().onload();

  assert.equal(box().hidden, false, 'the preview did not open');
  assert.equal(img().src, 'data:image/png;base64,AAAB');
  assert.equal(label().textContent, 'pic1.png');
  // The old box was 228×170 — a thumbnail. The frame is the chat panel now; without a
  // measurement (this page has none) it falls back to the window, which is larger
  // still. Either way the picture is not thumbnail-sized.
  const width = Number.parseFloat(img().style.maxWidth);
  const height = Number.parseFloat(img().style.maxHeight);
  assert.ok(width >= 320, `the preview is ${img().style.maxWidth} wide`);
  assert.ok(height >= 120, `the preview is ${img().style.maxHeight} tall`);
  // And it is placed inside the frame rather than anchored to a moving chip.
  assert.match(box().style.left, /^\d+px$/);
  assert.match(box().style.top, /^\d+px$/);
  assert.doesNotMatch(box().className, /is-large/, 'the size is one rule now, not a mode');
});

test('a composer attachment opens the same way, and closing it clears the size', () => {
  state.attachments = [{ id: 'a1', name: 'sketch.png', mime: 'image/png', data: 'QUJD' }];
  showAttachPreview('a1');
  img().onload();
  assert.equal(box().hidden, false);
  assert.ok(img().src.startsWith('data:image/png;base64,'), 'the attachment did not reach the preview');
  assert.equal(label().textContent, 'sketch.png');
  hideAttachPreview();
  assert.equal(box().hidden, true);
  // A stale size must not ride into the next picture.
  assert.equal(img().style.maxWidth, '');
  assert.equal(img().style.maxHeight, '');
});

test('a message with no bytes behind it opens nothing', () => {
  hideAttachPreview();
  state.messages = [{ id: 'm2', type: 'user', text: 'see attached', files: [{ name: 'pic2.png', mime: 'image/png' }], raw: { files: [{ name: 'pic2.png', mime: 'image/png' }] } }];
  showChatImagePreview({ dataset: { msg: 'm2', file: '0' } });
  assert.equal(box().hidden, true, 'a preview opened with no picture in it');
});

test('leaving the chip closes it — the pointer decides, not the scroll', () => {
  state.attachments = [{ id: 'a2', name: 'sketch.png', mime: 'image/png', data: 'QUJD' }];
  showAttachPreview('a2');
  assert.equal(box().hidden, false);
  // No scroll has been seen, so a departure is the operator leaving the chip.
  previewDeparture();
  assert.equal(box().hidden, true, 'the picture stayed open after the pointer left');
});
