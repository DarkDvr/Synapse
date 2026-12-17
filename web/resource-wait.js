// Keep one project's "tasks ahead" honest from the arbiter's live snapshot.
//
// Resource events already carry the full public snapshot. Waiting for the next
// pending poll to translate it left the old number on screen for seconds. If
// this request can be found in the snapshot, its count is computed here at once;
// if it has just left the queue, the count is marked unknown so the post omits
// the sentence until the authoritative pending answer arrives.
export function resourceWaitFromSnapshot(resourceWait, snapshot) {
  const waiting = resourceWait?.waiting;
  if (!waiting || !snapshot || !Array.isArray(snapshot.queue)) return resourceWait;
  const id = waiting.id;
  if (!id) return { ...resourceWait, tasksAhead: null };
  const at = snapshot.queue.findIndex((row) => row && row.id === id);
  if (at < 0) {
    // It was granted, cancelled or expired between the poll and this event.
    // Do not guess: the next pending refresh removes or replaces the post.
    return resourceWait.tasksAhead === null ? resourceWait : { ...resourceWait, tasksAhead: null };
  }
  const own = snapshot.queue[at];
  const ids = Array.isArray(own.resources) ? own.resources : [];
  const earlier = snapshot.queue
    .slice(0, at)
    .filter((other) => Array.isArray(other?.resources) && other.resources.some((res) => ids.includes(res)));
  const holders = new Set();
  let readable = true;
  for (const res of ids) {
    const pool = Array.isArray(snapshot.resources)
      ? snapshot.resources.find((row) => row?.id === res)
      : null;
    if (!pool) {
      readable = false;
      break;
    }
    const held = pool.held;
    if (!held) continue;
    if (!held.id) {
      readable = false;
      break;
    }
    holders.add(String(held.id));
  }
  if (!readable) {
    return resourceWait.tasksAhead === null ? resourceWait : { ...resourceWait, tasksAhead: null };
  }
  const aheadCount = earlier.length;
  const tasksAhead = aheadCount + holders.size;
  if (resourceWait.aheadCount === aheadCount && resourceWait.tasksAhead === tasksAhead) return resourceWait;
  return { ...resourceWait, aheadCount, tasksAhead };
}

/** The display may state a count only when the current source supplied one. */
export function tasksAheadSentence(resourceWait) {
  const raw = resourceWait?.tasksAhead;
  if (raw === null) return '';
  if (raw !== undefined) {
    const count = Number(raw);
    if (Number.isFinite(count)) return ` Tasks ahead of you: ${Math.max(0, count)}.`;
  }
  // Older servers did not send tasksAhead. Their holder-inclusive fallback is
  // still a known answer, unlike the explicit null used while re-syncing.
  const ahead = Array.isArray(resourceWait?.ahead) ? resourceWait.ahead.filter(Boolean) : [];
  const fallback = (Number(resourceWait?.aheadCount ?? ahead.length) || 0) +
    (String(resourceWait?.waiting?.holder || '').trim() ? 1 : 0);
  return ` Tasks ahead of you: ${Math.max(0, fallback)}.`;
}
