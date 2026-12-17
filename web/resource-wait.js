// Keep "projects ahead" honest from the arbiter's live snapshot. The unit is a
// project, not a lease: an active local turn and its nested imagegen lease are
// the same project and count once.
//
// Resource events already carry the full public snapshot. Waiting for the next
// pending poll to translate it left the old number on screen for seconds. If
// this request can be found in the snapshot, its count is computed here at once;
// if it has just left the queue, the count is marked unknown so the post omits
// the sentence until the authoritative pending answer arrives.
export function projectKey(owner = {}, fallback = '') {
  const dir = String(owner?.dir || '').replace(/[\\/]+$/, '').toLowerCase();
  if (dir) return `dir:${dir}`;
  if (owner?.sessionId) return `session:${owner.sessionId}`;
  return `request:${fallback || owner?.kind || owner?.label || 'unknown'}`;
}

export function resourceWaitFromSnapshot(resourceWait, snapshot) {
  const waiting = resourceWait?.waiting;
  if (!waiting || !snapshot || !Array.isArray(snapshot.queue)) return resourceWait;
  const rev = Number.isFinite(Number(snapshot.revision)) ? Number(snapshot.revision) : null;
  const stamp = (value) => (rev !== null && value.revision !== rev ? { ...value, revision: rev } : value);
  const id = waiting.id;
  if (!id) return stamp({ ...resourceWait, tasksAhead: null });
  const at = snapshot.queue.findIndex((row) => row && row.id === id);
  if (at < 0) {
    // It was granted, cancelled or expired between the poll and this event.
    // Do not guess: the next pending refresh removes or replaces the post.
    return resourceWait.tasksAhead === null ? stamp(resourceWait) : stamp({ ...resourceWait, tasksAhead: null });
  }
  const own = snapshot.queue[at];
  const ids = Array.isArray(own.resources) ? own.resources : [];
  const earlier = snapshot.queue
    .slice(0, at)
    .filter((other) => Array.isArray(other?.resources) && other.resources.some((res) => ids.includes(res)));
  const projects = new Set();
  let readable = true;
  if (Array.isArray(snapshot.leases)) {
    // Include the suspended local-model lease beside its active imagegen child,
    // but deduplicate by project: both are one project ahead for this waiter.
    for (const lease of snapshot.leases) {
      if (!lease?.id || !Array.isArray(lease.resources) || !lease.resources.some((res) => ids.includes(res))) continue;
      projects.add(projectKey(lease.owner, lease.id));
    }
  } else {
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
      projects.add(projectKey(held.owner, held.id));
    }
  }
  if (!readable) {
    return resourceWait.tasksAhead === null ? stamp(resourceWait) : stamp({ ...resourceWait, tasksAhead: null });
  }
  const aheadCount = earlier.length;
  for (const other of earlier) projects.add(projectKey(other.owner, other.id));
  const tasksAhead = projects.size;
  if (resourceWait.aheadCount === aheadCount && resourceWait.tasksAhead === tasksAhead) return stamp(resourceWait);
  return stamp({ ...resourceWait, aheadCount, tasksAhead });
}

/** Sessions whose local-model turn has been granted by the arbiter. They are
 *  already working while renderer memory is handed over and before the engine
 *  emits its first execution.started. */
export function localTurnSessions(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.leases)) return [];
  return [...new Set(snapshot.leases
    .filter((lease) => lease?.owner?.kind === 'local-model' && lease.owner.sessionId)
    .map((lease) => String(lease.owner.sessionId)))];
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
