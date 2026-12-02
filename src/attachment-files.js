// The operator's attachments, written into the project.
//
// **Every file they send is saved**, from 2 Dec. Until then only the ones they ticked
// "Keep" were written, and the tick was a second place for one file to be or not be:
// the message carried the bytes, the folder sometimes carried a copy, and nothing in
// the conversation said which. An Architect went looking for the picture it had been
// shown, found a copy from the day before, and reported the wrong image. So the tick
// is gone and the rule is one sentence: what the operator attaches is written, always.
//
// What the folder is for: an agent can open the file a turn later, after a compaction,
// or in a fresh session — the transcript keeps the bytes, but a compacted or replaced
// conversation does not. What it is not: a place to look instead of reading the
// message. The brief says exactly that (src/plans.js).
//
// The name carries the moment it was sent, in local time, once —
// `pic1_2026-12-02-15-41-22.png` — so two days' `pic1.png` cannot be confused and the
// name on disk is the name in the transcript. The chat hides the stamp again
// (`displayName` in web/format.js): the model reads the name it can open, the operator
// reads `pic1`.
import fs from 'node:fs';
import path from 'node:path';
import { markWritten } from './synapse-writes.js';

/** A filename that cannot escape the folder, keeps the extension, and is short. */
export function safeAttachmentName(name) {
  const raw = String(name || 'attachment');
  const base = raw.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim();
  return (base || 'attachment').slice(-90);
}

/** `pic1.png` -> `{ stem: 'pic1', ext: '.png' }`; a dotfile has no extension. */
function splitName(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? { stem: name.slice(0, dot), ext: name.slice(dot) } : { stem: name, ext: '' };
}

/** Local time, because the operator and the model both read the clock on the wall.
 *  `2026-12-02-15-12-03`. */
export function attachmentStamp(at = Date.now()) {
  const d = new Date(at);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

const STAMPED = /_\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}(?:_\d+)?$/;

/**
 * `pic1.png` -> `pic1_2026-12-02-15-12-03.png`.
 *
 * A pasted screenshot is always called pic1.png (web/attach-names.js names it that on
 * purpose: the operator's sentence says "see pic1"), so every day's screenshot arrives
 * with yesterday's name. The stamp is what makes it unique without touching the stem
 * the operator names — and it is added once, at the message, so the name on disk is
 * the name the model was given.
 */
export function stampAttachmentName(name, at = Date.now()) {
  const safe = safeAttachmentName(name);
  const { stem, ext } = splitName(safe);
  if (STAMPED.test(stem)) return safe;
  return `${stem}_${attachmentStamp(at)}${ext}`;
}

/** A name no one in `taken` has: the second `x.png` of one message is `x_2.png`. */
export function uniqueAttachmentName(name, taken) {
  if (!taken || !taken.has || !taken.has(name)) return name;
  const { stem, ext } = splitName(name);
  let n = 2;
  let next = `${stem}_${n}${ext}`;
  while (taken.has(next)) next = `${stem}_${++n}${ext}`;
  return next;
}

/**
 * Write every attachment into `<project>/.project/attachments/`.
 *
 * Returns `{ name, path, mime, bytes }` for each file written, `path` project-relative
 * with `/` separators for the Log and the briefs. A file that cannot be written is
 * skipped, not fatal: the message still goes.
 */
export function saveAttachments(dir, files, { at = Date.now() } = {}) {
  const saved = [];
  if (!dir || !Array.isArray(files) || !files.length) return saved;
  const folder = path.join(dir, '.project', 'attachments');
  for (const file of files) {
    if (!file) continue;
    const bytes = Buffer.from(String(file.data || ''), 'base64');
    if (!bytes.length) continue;
    try {
      fs.mkdirSync(folder, { recursive: true });
      // The name already carries the time it was sent (stampAttachmentName, at the
      // message), so this writes it as it stands. A second stamp here made
      // `2026-12-02-15-12-03-pic1-2026-12-02-15-12-03.png`, and the folder lost the
      // one thing an agent needs from it — the name in the transcript.
      const taken = new Set(fs.readdirSync(folder));
      const name = uniqueAttachmentName(stampAttachmentName(file.name, at), taken);
      const full = path.join(folder, name);
      fs.writeFileSync(full, bytes);
      // Ours, not a worker's: the operator attached it. Without this the tamper
      // check reports it as a stray write by whichever worker was running (10 Nov).
      markWritten(full);
      saved.push({
        name,
        path: `.project/attachments/${name}`,
        mime: String(file.mime || 'application/octet-stream'),
        bytes: bytes.length,
      });
    } catch {
      // Best effort: a file that cannot be written must not lose the message.
    }
  }
  return saved;
}
