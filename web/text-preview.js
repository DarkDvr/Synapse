// The text behind a pasted-text chip, on hover.
//
// Pure helpers: no DOM, no state, no fetch. A pasted text attachment is a .txt file
// (or a text/plain attachment) whose bytes live either on the composer's record or
// in the project's `.project/attachments/` folder after it was sent. A preview is a
// bounded reading pane: it keeps the start of a huge paste and says how much more
// there is, rather than putting megabytes of text into the page at once.

export const TEXT_PREVIEW_MAX_CHARS = 200000;

/** Is this attachment plain text that the operator can read in a hover preview? */
export function isTextAttachment(file) {
  const mime = String(file?.mime || '').toLowerCase().split(';')[0].trim();
  return mime === 'text/plain' || /\.txt$/i.test(String(file?.name || ''));
}

/**
 * Keep at most `limit` characters for the pane, and remember the whole length so the
 * label can say the preview is only the first part. Whitespace is left untouched.
 */
export function clipPreviewText(value, limit = TEXT_PREVIEW_MAX_CHARS) {
  const text = String(value ?? '');
  const cap = Math.max(1, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : TEXT_PREVIEW_MAX_CHARS);
  const chars = text.length;
  return {
    text: chars > cap ? text.slice(0, cap) : text,
    chars,
    truncated: chars > cap,
  };
}

/**
 * Decode the base64 bytes a pasted .txt attachment carries. Returns null when the
 * bytes are not valid base64, so the caller can show a readable failure instead of
 * an empty pane. UTF-8 is decoded as text, with replacement characters for any bad
 * byte sequence rather than throwing.
 */
export function previewTextFromBase64(data, limit = TEXT_PREVIEW_MAX_CHARS) {
  const raw = String(data || '').replace(/\s+/g, '');
  if (!raw) return null;
  try {
    const binary = atob(raw);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return clipPreviewText(new TextDecoder('utf-8', { fatal: false }).decode(bytes), limit);
  } catch {
    return null;
  }
}
