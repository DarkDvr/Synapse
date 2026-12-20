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

const attach = (id, data = 'AAAA') => ({ id, name: `${id}.png`, mime: 'image/png', size: data.length, data });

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

test('a picture whose file is gone says so, and in words that fit', async () => {
  installPage();
  const box = document.getElementById('attachPreview');
  const img = document.getElementById('attachPreviewImg');
  const label = document.getElementById('attachPreviewName');
  box.hidden = true;
  // A project has to be open: the chip's picture is read from the open project's folder.
  state.sessionId = 'ses_1';
  state.view = 'session';
  state.projects = [{ id: 'p1', name: 'P', directory: 'F:/proj', sessions: [{ id: 'ses_1' }] }];
  const realFetch = globalThis.fetch;
  let status = 404;
  globalThis.fetch = async () => ({ status });
  try {
    // The chip's picture is a file in the project: a 404 is a deleted shot, not a bug.
    composer.showChatImagePreview({ dataset: { src: '.project/shots/p004-794.png', alt: 'Page 4' } });
    img.onerror();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(box.hidden, false, 'a failed picture shows nothing at all');
    assert.match(label.textContent, /not there any more/, 'the failure does not say the file is gone');
    status = 403;
    composer.hideAttachPreview();
    composer.showChatImagePreview({ dataset: { src: '.project/shots/p004-794.png', alt: 'Page 4' } });
    img.onerror();
    await new Promise((r) => setTimeout(r, 10));
    assert.match(label.textContent, /will not show/, 'a refused picture is reported as a broken one');
  } finally {
    globalThis.fetch = realFetch;
  }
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

test('a rewritten project picture is fetched again when its chip is hovered after closing', () => {
  installPage();
  state.sessionId = 'ses_1';
  state.view = 'session';
  state.projects = [{ id: 'p1', name: 'Adamant', directory: 'F:/proj', sessions: [{ id: 'ses_1' }] }];
  const box = document.getElementById('attachPreview');
  const probe = counted();
  // Both assistant bubbles named the same project path, but the second picture
  // overwrote the first on disk before its message appeared.
  const chip = { dataset: { src: '.project/shots/ss-armor-card-preview.png', alt: 'Armor card preview.png' } };
  composer.showChatImagePreview(chip);
  const first = probe.src();
  assert.equal(probe.loads(), 1, 'the first hover did not fetch the project picture');
  assert.match(first, /^\/api\/image\?dir=F%3A%2Fproj&path=\.project%2Fshots%2Fss-armor-card-preview\.png&_preview=\d+-\d+$/);
  probe.img.onload();
  assert.equal(box.hidden, false);

  // Closing and reopening the same path must not reuse the already-decoded old bitmap.
  composer.hideAttachPreview();
  assert.equal(box.hidden, true);
  composer.showChatImagePreview(chip);
  const second = probe.src();
  assert.equal(probe.loads(), 2, 'the same path was treated as an immutable data URI');
  assert.notEqual(second, first, 'the reopened project URL was not refreshed');
  assert.match(second, /&_preview=\d+-\d+$/);
  assert.equal(box.hidden, true, 'the old decoded picture remained visible while the fresh one loaded');
  probe.img.onload();
  assert.equal(box.hidden, false, 'the fresh project picture did not appear');

  // Transcript redraws re-hover the same visible chip many times a minute; that
  // must still reuse the fresh picture instead of restarting every load.
  composer.showChatImagePreview(chip);
  composer.showChatImagePreview(chip);
  assert.equal(probe.loads(), 2, 'a redraw-driven re-hover reloaded the current picture');
});
