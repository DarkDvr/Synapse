// The picture behind a chip, hovered during a live turn.
//
// Reported 2 Dec: the preview appeared, vanished, and came back with only its name line —
// because a transcript redraw replaced the chip (a `mouseout` with no `relatedTarget`, read
// as the operator leaving) and the next hover assigned `img.src` again, so the browser threw
// the decoded picture away and started a fresh load of a full-page screenshot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPage } from './fake-page.mjs';

installPage();
const { state } = await import('../web/state.js');
const composer = await import('../web/composer.js');
const { showAttachPreview } = composer;

/** Count what the box is actually asked to load. */
function counted() {
  const img = document.getElementById('attachPreviewImg');
  let loads = 0;
  let src = '';
  Object.defineProperty(img, 'src', {
    configurable: true,
    get: () => src,
    set: (v) => {
      loads += 1;
      src = v;
    },
  });
  return { img, loads: () => loads, src: () => src };
}

const attach = (id, data = 'AAAA') => ({ id, name: `${id}.png`, mime: 'image/png', size: data.length, data, keep: true });

test('the same picture is not loaded twice, however often it is hovered', () => {
  installPage();
  state.attachments = [attach('a1')];
  document.getElementById('attachPreview').hidden = true;
  const probe = counted();
  showAttachPreview('a1');
  assert.equal(probe.loads(), 1, 'the first hover does not load the picture');
  assert.equal(document.getElementById('attachPreview').hidden, true, 'an empty frame shows before the bytes are in');
  probe.img.onload();
  showAttachPreview('a1');
  showAttachPreview('a1');
  assert.equal(probe.loads(), 1, 'a redraw-driven re-hover reloaded the same picture');
  assert.equal(document.getElementById('attachPreview').hidden, false, 'the box is not open');
});

test('a hidden box keeps its picture, so showing it again is instant', () => {
  installPage();
  state.attachments = [attach('b1', 'CCCC'), attach('b2', 'BBBBBB')];
  const probe = counted();
  showAttachPreview('b1');
  probe.img.onload();
  composer.hideAttachPreview();
  showAttachPreview('b1');
  assert.equal(probe.loads(), 1, 'closing and reopening re-downloaded the picture');
  // A different chip is a different picture, and that one does load.
  showAttachPreview('b2');
  assert.equal(probe.loads(), 2, 'a new picture was not loaded');
  assert.equal(probe.src(), `data:image/png;base64,BBBBBB`);
});
