// What an outgoing message may carry.
//
// The operator can attach any file, so this is the one place between their disk
// and a provider that decides what is small enough to send and what shape the
// engine will accept. It must never throw: the sentence matters more than the file.
import { normalizeAttachments } from '../src/api.js';

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok });
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${ok || !detail ? '' : ` — ${detail}`}`);
};

const b64 = (bytes) => Buffer.alloc(bytes, 0x41).toString('base64');
const STAMP = /_\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}(?:_\d+)?\./;

{
  const out = normalizeAttachments([
    { name: 'notes.txt', mime: 'text/plain', data: b64(12) },
    { name: 'photo.png', mime: 'image/png', data: `data:image/png;base64,${b64(8)}` },
  ]);
  check('a plain attachment is kept', out.length === 2 && out[0].name.startsWith('notes_'),
    JSON.stringify(out.map((f) => f.name)));
  check('the data: prefix is stripped', !out[1].data.startsWith('data:'), out[1].data.slice(0, 12));
  check('the mime travels with it', out[1].mime === 'image/png');
  check('the name carries the time it was sent', STAMP.test(out[0].name) && out[0].name.endsWith('.txt'),
    out[0].name);
  check('the stem the operator names is kept', out[1].name.startsWith('photo_') && out[1].name.endsWith('.png'),
    out[1].name);
}

{
  // Two screenshots are both called pic1.png. Sent together, neither may shadow the other,
  // and both must differ from yesterday's pic1.png.
  const out = normalizeAttachments([
    { name: 'pic1.png', mime: 'image/png', data: b64(8) },
    { name: 'pic1.png', mime: 'image/png', data: b64(9) },
  ]);
  check('two files with one name both travel', out.length === 2, String(out.length));
  check('the second is numbered, not overwritten', out[0].name !== out[1].name, out.map((f) => f.name).join(' '));
  check('both are stamped', out.every((f) => STAMP.test(f.name)), out.map((f) => f.name).join(' '));
}

{
  // A file that already carries a stamp (a kept attachment put back through Reuse) is
  // not stamped twice.
  const once = normalizeAttachments([{ name: 'pic1_2026-12-02-15-12-03.png', data: b64(4) }]);
  check('an already-stamped name is left alone', once[0]?.name === 'pic1_2026-12-02-15-12-03.png', once[0]?.name);
}

{
  check('nothing sent is nothing kept', normalizeAttachments(undefined).length === 0);
  check('a string is not a list', normalizeAttachments('nope').length === 0);
  check('an entry with no bytes is dropped', normalizeAttachments([{ name: 'x' }]).length === 0);
  check('bytes that are not base64 are dropped', normalizeAttachments([{ name: 'x', data: 'not base64!!' }]).length === 0);
  const missingMime = normalizeAttachments([{ name: 'a.bin', data: b64(4) }]);
  check('a missing mime gets a safe default', missingMime[0]?.mime === 'application/octet-stream', missingMime[0]?.mime);
  const noName = normalizeAttachments([{ data: b64(4) }]);
  check('a missing name gets one', /^attachment_\d{4}-\d{2}-\d{2}-/.test(noName[0]?.name || ''), noName[0]?.name);
}

{
  // 8 MB before base64; one byte over is refused, and the others still go.
  const ok = normalizeAttachments([{ name: 'big', data: b64(8 * 1024 * 1024) }]);
  const tooBig = normalizeAttachments([{ name: 'big', data: b64(8 * 1024 * 1024 + 1) }]);
  check('8 MB is allowed', ok.length === 1);
  check('a byte over 8 MB is refused', tooBig.length === 0, `${tooBig.length}`);
  const mixed = normalizeAttachments([
    { name: 'huge', data: b64(9 * 1024 * 1024) },
    { name: 'small', data: b64(10) },
  ]);
  check('a refused file does not take the rest with it',
    mixed.length === 1 && mixed[0].name.startsWith('small_'), JSON.stringify(mixed.map((f) => f.name)));
}

{
  const many = Array.from({ length: 30 }, (_, i) => ({ name: `f${i}`, data: b64(10) }));
  const out = normalizeAttachments(many);
  check('24 is the count cap for one message', out.length === 24, String(out.length));
  const twelve = Array.from({ length: 12 }, (_, i) => ({ name: `small${i}.png`, data: b64(1024) }));
  check('twelve small files travel together', normalizeAttachments(twelve).length === 12);
  const longName = normalizeAttachments([{ name: 'a'.repeat(400), data: b64(4) }]);
  check('a huge name is cut short', longName[0].name.length <= 120 && longName[0].name.length > 20,
    String(longName[0].name.length));
}

{
  // The total is the real limit: the old six-file ceiling was also 48 MB, so a
  // message may carry six full-size files or many small ones, not both.
  const full = Array.from({ length: 6 }, (_, i) => ({ name: `big${i}`, data: b64(8 * 1024 * 1024) }));
  check('six full-size files are allowed', normalizeAttachments(full).length === 6);
  const over = normalizeAttachments([...full, { name: 'one-more', data: b64(2) }]);
  check('a file past the 48 MB total is dropped', over.length === 6, String(over.length));
}

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} passed`);
process.exit(failed.length ? 1 : 0);
