// Kept attachments: the operator's deliberate copy in the project.
//
// An attachment is normally inline in the message and exists only in the
// engine's transcript; after a compaction that transcript may be summarised and,
// for a project compact, deleted. "Keep" writes the bytes into
// `.project/attachments/` before the message is sent, so the file survives and a
// later Architect or worker can read it. This is not a temp file: it is a project
// file the operator asked to keep, and deleting the project deletes it.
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

const STAMPED = /-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}(?:-\d+)?$/;

/**
 * `pic1.png` -> `pic1-2026-12-02-15-12-03.png`.
 *
 * A pasted screenshot is always called pic1.png (web/attach-names.js names it that on
 * purpose: the operator's sentence says "see pic1"), so every day's screenshot arrives
 * with yesterday's name. An agent that goes looking for it on disk then finds the copy
 * kept yesterday and reads the wrong picture — one Architect read a 12-01 file and
 * reported the operator had attached an old image (2 Dec). The stamp makes every
 * attachment name unique without touching the stem the operator names.
 */
export function stampAttachmentName(name, at = Date.now()) {
  const safe = safeAttachmentName(name);
  const { stem, ext } = splitName(safe);
  if (STAMPED.test(stem)) return safe;
  return `${stem}-${attachmentStamp(at)}${ext}`;
}

/** A name no one in `taken` has: the second `x.png` of one message is `x-2.png`. */
export function uniqueAttachmentName(name, taken) {
  if (!taken || !taken.has || !taken.has(name)) return name;
  const { stem, ext } = splitName(name);
  let n = 2;
  let next = `${stem}-${n}${ext}`;
  while (taken.has(next)) next = `${stem}-${++n}${ext}`;
  return next;
}

/**
 * Write every attachment marked `keep` into `<project>/.project/attachments/`.
 *
 * Returns `{ name, path, mime, bytes }` for each file written. The path is the
 * project-relative one (`/` separators) for the Log and the briefs. A failure on
 * one file is skipped, not fatal: the message still goes.
 */
export function keepAttachments(dir, files, { at = Date.now() } = {}) {
  const kept = [];
  if (!dir || !Array.isArray(files) || !files.length) return kept;
  const folder = path.join(dir, '.project', 'attachments');
  for (const file of files) {
    if (!file || file.keep !== true) continue;
    const bytes = Buffer.from(String(file.data || ''), 'base64');
    if (!bytes.length) continue;
    try {
      fs.mkdirSync(folder, { recursive: true });
      // The name already carries the time it was sent (stampAttachmentName, at the
      // message). Write it as it stands: a second stamp here made
      // `2026-12-02-15-12-03-pic1-2026-12-02-15-12-03.png`, and the folder lost the
      // one thing an agent needs from it — the name in the transcript.
      const taken = new Set(fs.readdirSync(folder));
      const name = uniqueAttachmentName(stampAttachmentName(file.name, at), taken);
      const full = path.join(folder, name);
      fs.writeFileSync(full, bytes);
      // Ours, not a worker's: the operator attached it. Without this the tamper
      // check reports it as a stray write by whichever worker was running (10 Nov).
      markWritten(full);
      kept.push({
        name,
        path: `.project/attachments/${name}`,
        mime: String(file.mime || 'application/octet-stream'),
        bytes: bytes.length,
      });
    } catch {
      // Best effort: a kept file that cannot be written must not lose the message.
    }
  }
  return kept;
}
