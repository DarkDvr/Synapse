// What the browser needs from one transcript page.
//
// An engine message carries `raw`, the complete original record, beside the
// normalized fields the transcript draws. Sending both duplicated every tool
// output, reasoning block and inline picture: on 18 Dec the newest 200 messages
// of one chat came to 6.2 MB, and 60 image-heavy messages came to 22 MB. Trimming
// `raw` to the few fields the page actually reads cut those pages by 61-99%
// without changing one visible message.
//
// The rest of Synapse still receives the full normalized message: this is only
// the copy crossing HTTP into the browser.

/**
 * The newest page a chat opens on. The engine's own default is 200; the browser
 * shows recent turns at once and asks for an older page on Load Earlier. Keeping
 * the first page at 80 also keeps one poll and one render bounded.
 */
export const MESSAGE_PAGE_SIZE = 80;

/**
 * Keep the raw fields the page reads:
 * - status, tokens, time, error: compaction state, context/rate badges, step timing;
 * - files: preview/reuse of the operator's own attachments;
 * - metadata: shell-note fields used by the transcript.
 *
 * Everything else (the original content parts, ids, model metadata and duplicate
 * text) stays on the server.
 */
export function trimMessageForBrowser(message) {
  const raw = message?.raw;
  if (!raw || typeof raw !== 'object') return message;
  const slim = {};
  if (raw.status !== undefined) slim.status = raw.status;
  if (raw.tokens !== undefined) slim.tokens = raw.tokens;
  if (raw.time && typeof raw.time === 'object') {
    slim.time = {};
    if (raw.time.created !== undefined) slim.time.created = raw.time.created;
    if (raw.time.completed !== undefined) slim.time.completed = raw.time.completed;
    // The page measures a cloud step's speed from firstToken to streamed. Keeping
    // only created/completed made every such step unmeasurable (28 Dec).
    if (raw.time.firstToken !== undefined) slim.time.firstToken = raw.time.firstToken;
    if (raw.time.streamed !== undefined) slim.time.streamed = raw.time.streamed;
  }
  if (raw.error !== undefined) {
    slim.error = raw.error && typeof raw.error === 'object'
      ? {
          ...(raw.error.type !== undefined ? { type: raw.error.type } : {}),
          ...(raw.error.message !== undefined ? { message: raw.error.message } : {}),
        }
      : raw.error;
  }
  if (raw.files !== undefined) slim.files = raw.files;
  if (raw.metadata !== undefined) slim.metadata = raw.metadata;
  return { ...message, raw: slim };
}

/** One page for the chat; absent raw stays absent, and the server's object is not mutated. */
export function trimMessagesForBrowser(messages) {
  return (Array.isArray(messages) ? messages : []).map(trimMessageForBrowser);
}
