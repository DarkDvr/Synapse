// Small, pure formatting helpers: no DOM, no fetch, no state.
//
// They lived in the middle of app.js, which is where everything that used them also
// lived. They are the first thing a new screen needs, so they are their own module
// now: a settings page, a transcript and a card can all import the same `esc` and
// the same clock formatting instead of each growing its own.
//
// Nothing here may read `state` or touch the document — that is what keeps it
// importable from anywhere without a cycle.

import { isTextAttachment } from './text-preview.js';

/** HTML-escape. Everything drawn into a template string goes through this. */
export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// The setup Synapse's windows-utf8 engine plugin puts before a PowerShell
// command. It must stay first for execution; the operator reads the command
// the model actually wrote. Kept in step with the plugin by tests/windows-utf8.
export const SHELL_UTF8_SETUP =
  '$__synapseUtf8=[Text.UTF8Encoding]::new($false);' +
  '[Console]::InputEncoding=[Console]::OutputEncoding=$__synapseUtf8;' +
  '$OutputEncoding=$__synapseUtf8; ';

/** A recorded shell command without Synapse's execution-only UTF-8 setup. */
export const withoutShellSetup = (command) => {
  const text = String(command ?? '');
  return text.startsWith(SHELL_UTF8_SETUP) ? text.slice(SHELL_UTF8_SETUP.length) : text;
};

/** "now", "4m ago", "3h ago", then a date. For ages on a card. */
export const relTime = (ts) => {
  if (!ts) return '';
  const d = Date.now() - ts;
  if (d < 60000) return 'now';
  if (d < 3600000) return `${Math.floor(d / 60000)}m ago`;
  if (d < 86400000) return `${Math.floor(d / 3600000)}h ago`;
  return new Date(ts).toLocaleDateString();
};

/** 24-hour HH:MM for message timestamps. */
export const hhmm = (ts) => {
  if (!ts) return '';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/** HH:MM:SS, hours not padded — a stopwatch, read at a glance. */
export function hhmmss(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** `2.1.0` -> `v2.1.0`; a value that already says v keeps its own. */
export const versionTag = (v) => {
  const s = String(v || '').trim();
  if (!s) return '';
  return /^v/i.test(s) ? s : `v${s}`;
};

/** 10s, 2m, 3h: a unit that never makes you do arithmetic, rounded down. */
export function shortSpan(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** Bytes as the operator reads them: 940 B, 12 KB, 1.4 MB, 1.5 GB. */
export function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${Math.round(v / 1024)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`;
  if (v < 1024 * 1024 * 1024 * 1024) return `${(v / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  return `${(v / (1024 * 1024 * 1024 * 1024)).toFixed(1)} TB`;
}

/**
 * A tool's arguments, however the engine delivered them.
 *
 * Most calls arrive as an object, some as a JSON string, and MCP calls from this
 * engine arrive as a query string (`minutes=5&reason=the+suite`). The last shape
 * made a lease invisible: its minutes never reached the runner or the card's clock
 * (24 Nov).
 */
export function parseToolInput(input) {
  if (input && typeof input === 'object') return input;
  if (typeof input !== 'string' || !input.trim()) return null;
  try {
    const parsed = JSON.parse(input);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    // Not JSON: a query string is the other shape the engine uses.
  }
  try {
    const params = new URLSearchParams(input);
    const out = {};
    for (const [key, value] of params) out[key] = value;
    return Object.keys(out).length ? out : null;
  } catch {
    // A title that is plain prose is not arguments.
    return null;
  }
}

/**
 * The file a tool call names, if it names one.
 *
 * A card's right-click menu can open that file or its folder, so the path has to
 * come from the call rather than from the one-line target: a target can be a
 * command, a search pattern or a URL. Only the argument names the engine uses for
 * a file are read; anything else stays a target and gets no file menu.
 */
export function toolFile(part) {
  const input = parseToolInput(part?.input) || parseToolInput(part?.title);
  if (!input || typeof input !== 'object') return '';
  for (const key of ['filePath', 'file_path', 'path', 'notebook_path', 'filename', 'file']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  // A call that carries a list of files: the first is the one the operator sees
  // named in the target, so it is the one a menu should open.
  if (Array.isArray(input.files)) {
    for (const file of input.files) {
      const value = typeof file === 'string' ? file : file?.path || file?.uri;
      if (typeof value === 'string' && value.trim() && !value.startsWith('data:')) return value.trim();
    }
  }
  return '';
}

/**
 * The picture an imagegen call saved, when it made one.
 *
 * The output file is not an argument: the model only learns its name from the tool's
 * reply. The reply's own success sentence carries it — "Rendered in 7.2s at ... and
 * saved to .project/art/foo.png (seed 1)." — so a failed, denied or still-running call
 * has no path and draws no Open chip. The path is project-relative; the server's open
 * route still resolves and fences it inside the project.
 */
export function toolGeneratedImage(part) {
  const name = String(part?.name || '');
  if (!/(^|[_:])imagegen(_(create|edit))?$/i.test(name)) return '';
  if (part?.failed || part?.ok === false) return '';
  const status = String(part?.status || '').toLowerCase();
  if (/run|stream|pend|progress|error|fail/.test(status)) return '';
  const output = typeof part?.output === 'string'
    ? part.output
    : part?.output && typeof part.output === 'object'
      ? JSON.stringify(part.output)
      : '';
  const match = /\bsaved to\s+([^\r\n]+?)\s+\(seed\s*[\d]/i.exec(output);
  if (!match) return '';
  const rel = match[1].trim().replace(/^[`'"]+|[`'"]+$/g, '');
  return rel && !/[<>]/.test(rel) ? rel : '';
}

/** A tool's name as the operator reads it, without the MCP server prefix. */
export function toolNameLabel(name) {
  const raw = String(name || 'tool');
  if (/(^|[_:])lease$/i.test(raw)) return 'Lease';
  // The image tools arrive as `synapse-imagegen_imagegen_edit`: the server prefix is a
  // wire detail, and the operator reads the tool's own name (11 Dec).
  const image = /(^|[_:])(imagegen_(?:create|edit))$/i.exec(raw);
  if (image) return image[2].toLowerCase();
  return raw;
}

/** A tool call's one-line description: what it is actually running. */
export function toolTarget(part) {
  const name = String(part?.name || '');
  const i = parseToolInput(part?.input) || parseToolInput(part?.title);
  const clean = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
  // A lease's useful target is what the time is for, not its wire arguments.
  if (/(^|[_:])lease$/i.test(name)) {
    const reason = clean(i?.reason);
    if (reason) return reason;
    const minutes = Number(i?.minutes);
    if (Number.isFinite(minutes) && minutes > 0) return `${minutes} minute lease`;
  }
  // Both image tools say what they are making or changing: the prompt, like every
  // other call's target. An edit's arguments lead with its pictures, so the generic
  // walk below would pick a path instead (16 Dec).
  if (/(^|[_:])imagegen(?:_(?:create|edit))?$/i.test(name)) {
    const prompt = clean(i?.prompt);
    if (prompt) return prompt;
  }
  if (i && typeof i === 'object') {
    const named = clean(i.command) || clean(i.path) || clean(i.filePath) || clean(i.pattern)
      || clean(i.query) || clean(i.url) || clean(i.name);
    if (named) return named;
    // A window handle is the whole identity of a screen capture, and it is a number: a
    // card that said nothing at all left the operator guessing which window (30 Nov).
    const hwndValue = Number(i.hwnd);
    if (Number.isFinite(hwndValue) && hwndValue > 0) return `hwnd ${hwndValue}`;
    for (const v of Object.values(i)) {
      const s = clean(v);
      if (s) return s;
    }
  }
  return clean(part?.title);
}

/** Forward slashes, no trailing separator, lower case: one spelling per path.
 *  The same rule as `normDir` in src/paths.js, and for the same reason - a path
 *  that arrives with a different separator is the same folder, and comparing the
 *  raw strings says it is not. */
export const normDir = (value) =>
  String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** Are these the same folder, however each was spelled? */
export const samePath = (a, b) => normDir(a) === normDir(b);

/** The tag a chip carries: the file's extension, not a generic word. PNG says
 *  more than IMG about what the operator is about to open. */
export function fileTag(name, mime) {
  const clean = String(name || '').split(/[?#]/)[0];
  const dot = clean.lastIndexOf('.');
  const ext = dot > 0 ? clean.slice(dot + 1).toLowerCase() : '';
  if (ext) return ext === 'jpg' || ext === 'jpeg' ? 'JPEG' : ext.toUpperCase();
  const sub = String(mime || '').split('/')[1] || '';
  if (sub) return sub === 'jpeg' ? 'JPEG' : sub.toUpperCase();
  return 'FILE';
}

/** A file name that fits a chip: the last 14 characters, with an ellipsis. */
/**
 * A path as the model wrote it, minus the characters nobody can see.
 *
 * Measured 8 Dec, the "test" project: the model's own tool call carried a zero-width space
 * inside the folder's name and another inside a file name (U+200B appears only in its
 * reasoning and its arguments, never in anything the harness sent). The policy names that
 * character, but a *link* in an answer is only display: the file it means is the one with
 * the invisible characters taken out, so the chip opens it instead of showing a 404.
 */
export function cleanImageSrc(src) {
  return String(src || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u00ad\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '');
}

/** Where the server reads one project picture; the path is still fenced there. */
export function projectImageUrl(dir, rel) {
  const base = String(dir || '');
  const file = cleanImageSrc(rel).replace(/^[\\/]+/, '');
  if (!base || !file) return '';
  return `/api/image?dir=${encodeURIComponent(base)}&path=${encodeURIComponent(file)}`;
}

/** Where the server reads a saved text attachment for a hover preview. */
export function projectTextUrl(dir, rel) {
  const base = String(dir || '');
  const file = cleanImageSrc(rel).replace(/^[\\/]+/, '');
  if (!base || !file) return '';
  return `/api/text?dir=${encodeURIComponent(base)}&path=${encodeURIComponent(file)}`;
}

export function shortName(name) {
  const s = String(name || '');
  return s.length <= 14 ? s : `${s.slice(0, 13)}…`;
}

/**
 * The name the operator typed, without the time Synapse added to it.
 *
 * `pic1_2026-12-02-15-56-27.png` is `pic1` on the chip and in a sentence: the stamp
 * exists so that two days' `pic1.png` cannot be confused on disk
 * (src/attachment-files.js), and a chip that shows `pic1_2026-12-…` tells the operator
 * nothing they asked for. The second file of one message keeps its number, `pic1_2`,
 * because that is the one thing that tells two identically named attachments apart.
 */
export function displayName(name) {
  const text = String(name || '');
  const m = /^(.*?)_\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}(?:_(\d+))?(\.[^.]*)?$/.exec(text);
  if (!m) return text;
  return `${m[1]}${m[2] ? `_${m[2]}` : ''}${m[3] || ''}`;
}

/** `pic1.png` -> `pic1`: the chip already carries the type, so the name need not. */
function stemOf(name) {
  const text = String(name || '');
  const dot = text.lastIndexOf('.');
  return dot > 0 ? text.slice(0, dot) : text;
}

/**
 * One attachment, drawn the one way Synapse draws attachments.
 *
 * This is the chat's chip — the tag, the short name, the picture on hover — and it
 * is here so that every place an attachment can appear uses the same one: a
 * message, a model's answer, and the operator's steer to a worker (7 Nov). A
 * picture is a chip only when there is something behind it: `msgId` reads the
 * bytes off a message's own record, `src` a file in the project.
 */
export function fileChip(file, { src = '', msgId = '', index = 0 } = {}) {
  const f = file || {};
  const tag = fileTag(f.name, f.mime);
  // The chip shows the operator's name; a file's title carries the name on disk, which
  // is the one an agent will quote. A picture has a hover preview instead, and the
  // browser's own tooltip covered that preview (16 Dec). See `displayName`.
  const shown = displayName(f.name);
  const name = esc(shortName(stemOf(shown)));
  const alt = esc(f.name || '');
  const tip = esc(f.name || shown);
  const inner =
    `<span class="chat-image-tag" aria-hidden="true">${esc(tag)}</span>` +
    `<span class="chat-image-name">${name}</span>`;
  const image = /^image\//i.test(f.mime || '') || /\.(png|jpe?g|webp|gif)$/i.test(f.name || '');
  const text = !image && isTextAttachment(f);
  // Pasted text has a hover preview wherever its bytes are available: on the
  // message record (`msgId`) or in the project copy a worker steer saved (`src`).
  if (image && msgId) {
    // The bytes are on the message's own record: the chip carries the message and
    // the file's index, not a second copy of the base64.
    return `<span class="chat-image" data-msg="${esc(msgId)}" data-file="${Number(index) || 0}" data-alt="${alt}">${inner}</span>`;
  }
  if (image && src) {
    // The bytes are a file in the project — a kept attachment, a steer's picture —
    // and `/api/image` reads it. Same chip, different place to look.
    return `<span class="chat-image" data-src="${esc(src)}" data-alt="${alt}">${inner}</span>`;
  }
  if (text && msgId) {
    return `<span class="chat-image is-file is-text-preview" data-msg="${esc(msgId)}" data-file="${Number(index) || 0}" data-alt="${alt}" data-text-preview="1">${inner}</span>`;
  }
  if (text && src) {
    return `<span class="chat-image is-file is-text-preview" data-src="${esc(src)}" data-alt="${alt}" data-text-preview="1">${inner}</span>`;
  }
  return `<span class="chat-image is-file" title="${tip}">${inner}</span>`;
}

/** "3m ago", "just now": how long ago something happened, in the operator's words.
 *  Shared by the plan pane, the updates card and the status line. */
export function ago(ms) {
  if (!ms) return '';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/**
 * The one-line gist of a reasoning block: its first sentence, whole.
 *
 * A fold that says only "Reasoning" makes the operator open it to learn whether it
 * was worth opening. The first sentence is what the model was about to do, so it is
 * the honest label — flattened to one line because the summary is one line.
 *
 * It used to be cut at 110 characters, which was a guess at the chat's narrowest
 * column: on the operator's screen that left two thirds of the line empty and the
 * sentence ended mid-word (13 Nov). The summary is already `nowrap` with an
 * ellipsis, so the browser cuts it where the pane really ends and the cut moves
 * with the window. Nothing is decided here but the sentence.
 */
export function reasoningGist(text) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (!flat) return 'Reasoning';
  const end = flat.search(/[.!?](?:\s|$)/);
  return `Reasoning • ${end > 0 ? flat.slice(0, end + 1) : flat}`;
}


/** A ten-cell bar, the way a terminal draws one: "#" filled, "-" to come.
 *  Shared by the chat's tool card and a worker's trace, which draw the same step. */
export function stepBar(ratio, cells = 10) {
  const share = Math.max(0, Math.min(1, Number(ratio) || 0));
  const filled = Math.max(0, Math.min(cells, Math.round(share * cells)));
  return `[${'#'.repeat(filled)}${'-'.repeat(cells - filled)}]`;
}
