// Drafts: the words and files the operator has typed but not sent.
//
// One per project, kept in memory. Switching away from a project must not throw an
// unsent message away — and it used to, so a half-written question was lost by a
// glance at another project (3 Dec). Coming back puts the sentence and its
// screenshots in the box again, in the project they were typed in: they never
// travel to another chat, which was the reason the box was cleared in the first
// place (one project's words went out as another's Steer, 21 Nov).
//
// Memory only, on purpose. The alternative is a file, and a file means writing every
// pasted screenshot twice — once in the message, once on disk — on each switch. The
// operator's own reading of that trade was "nice, not required", so a reload forgets
// them and a project switch does not.
//
// The store is a Map of project id -> { text, files }. `files` are the composer's own
// attachment records ({ id, name, mime, size, data }), copied shallowly: the file
// objects are never mutated, and a shallow copy stops a later `push` on the live
// strip from reaching into a draft that is not on screen.

/** Keep a project's unsent message. An empty one removes the entry. */
export function stashDraft(drafts, projectId, { text = '', files = [] } = {}) {
  if (!drafts || !projectId) return false;
  const words = String(text ?? '');
  const list = Array.isArray(files) ? files.filter(Boolean) : [];
  if (!words.trim() && !list.length) {
    drafts.delete(String(projectId));
    return false;
  }
  drafts.set(String(projectId), { text: words, files: [...list] });
  return true;
}

/** What to put back in the box for a project: its own draft, or nothing. */
export function readDraft(drafts, projectId) {
  const draft = drafts && projectId ? drafts.get(String(projectId)) : null;
  return {
    text: String(draft?.text ?? ''),
    files: Array.isArray(draft?.files) ? [...draft.files] : [],
  };
}

/** Does this project have anything waiting? For a test and for a hover one day. */
export function hasDraft(drafts, projectId) {
  const draft = drafts && projectId ? drafts.get(String(projectId)) : null;
  return Boolean(draft && (String(draft.text || '').trim() || (draft.files || []).length));
}
