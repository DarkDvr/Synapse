// Keep "projects ahead" honest from the arbiter's live snapshot. The unit is a
// project, not a lease: an active local turn and its nested imagegen lease are
// the same project and count once.
//
// Resource events already carry the full public snapshot. The waiting post and
// rail queue numbers are computed from that one snapshot when painted, never
// from a stored count. A request missing from its queue has its post removed.
const normDir = (dir) => String(dir || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

export function projectKey(owner = {}, fallback = '') {
  const dir = normDir(owner?.dir);
  if (dir) return `dir:${dir}`;
  if (owner?.sessionId) return `session:${owner.sessionId}`;
  return `request:${fallback || owner?.kind || owner?.label || 'unknown'}`;
}

/**
 * The rail's queue numbers: one turn per waiting project, in FIFO order.
 * A project with more than one queued request keeps the position of its first
 * request, so the project behind it sees the number it will actually reach.
 * The returned entry carries the resources that made the project wait.
 */
export function queuedProjectPositions(snapshot) {
  const positions = new Map();
  const queue = Array.isArray(snapshot?.queue) ? snapshot.queue : [];
  for (const row of queue) {
    if (!row || typeof row !== 'object') continue;
    const key = projectKey(row.owner, row.id);
    if (!key || positions.has(key)) continue;
    const resources = Array.isArray(row.resources) ? [...row.resources] : [];
    positions.set(key, {
      number: positions.size + 1,
      resources,
      resourcesLabel:
        row.resourcesLabel || resources.map((id) => String(id).toUpperCase()).join(' + ') || 'machine resources',
      waitingId: row.id || '',
    });
  }
  return positions;
}

/** This project's waiting entry, matched by its directory in the same snapshot. */
export function queuedProjectFor(snapshot, dir) {
  const wanted = normDir(dir);
  if (!wanted) return null;
  const queue = Array.isArray(snapshot?.queue) ? snapshot.queue : [];
  const row = queue.find((entry) => normDir(entry?.owner?.dir) === wanted);
  if (!row) return null;
  return queuedProjectPositions(snapshot).get(projectKey(row.owner, row.id)) || null;
}

function positionInSnapshot(snapshot, own) {
  const ids = Array.isArray(own.resources) ? own.resources : [];
  const at = snapshot.queue.indexOf(own);
  const earlier = snapshot.queue
    .slice(0, at)
    .filter((other) => Array.isArray(other?.resources) && other.resources.some((res) => ids.includes(res)));
  const ahead = new Set();
  if (Array.isArray(snapshot.leases)) {
    for (const lease of snapshot.leases) {
      if (!lease || !Array.isArray(lease.resources) || !lease.resources.some((res) => ids.includes(res))) continue;
      ahead.add(projectKey(lease.owner, lease.id));
    }
  } else if (Array.isArray(snapshot.resources)) {
    for (const res of ids) {
      const pool = snapshot.resources.find((row) => row?.id === res);
      if (!pool) return { aheadCount: earlier.length, tasksAhead: null, earlier };
      const held = pool.held;
      if (!held) continue;
      if (!held.id) return { aheadCount: earlier.length, tasksAhead: null, earlier };
      ahead.add(projectKey(held.owner, held.id));
    }
  } else {
    return { aheadCount: 0, tasksAhead: null, earlier };
  }
  for (const other of earlier) ahead.add(projectKey(other.owner, other.id));
  return { aheadCount: earlier.length, tasksAhead: ahead.size, earlier };
}

/**
 * The ONE source for a project's waiting post: look up this chat's request in
 * the arbiter's latest public snapshot and read its queue position from that
 * same object. There is no stored count, no delta to miss and no pending poll
 * in the path. A grant/removal makes the request absent from `queue`, so the
 * post disappears on that very event; joining/moving is counted at render time.
 */
export function projectResourceWait(snapshot, { sessionId = '', dir = '' } = {}) {
  if (!snapshot || !Array.isArray(snapshot.queue) || !snapshot.queue.length) return null;
  const project = normDir(dir);
  const own = snapshot.queue.find((row) => {
    const owner = row?.owner || {};
    return (sessionId && owner.sessionId === sessionId) || (project && normDir(owner.dir) === project);
  });
  if (!own) return null;
  const position = positionInSnapshot(snapshot, own);
  const ids = Array.isArray(own.resources) ? own.resources : [];
  const holders = (Array.isArray(snapshot.leases) ? snapshot.leases : [])
    .filter((lease) => Array.isArray(lease?.resources) && lease.resources.some((res) => ids.includes(res)))
    .map((lease) => lease.owner?.label || lease.owner?.kind || 'another request');
  const holder = [...new Set(holders)].join(' + ') || 'another request';
  return {
    revision: snapshot.revision,
    waiting: {
      id: own.id,
      resources: [...ids],
      resourcesLabel: own.resourcesLabel || '',
      holder,
      holderResources: own.resourcesLabel || '',
      since: own.since || snapshot.at || 0,
    },
    ahead: position.earlier.map((other) => other.owner?.label || 'another request'),
    aheadCount: position.aheadCount,
    tasksAhead: position.tasksAhead,
  };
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
  const { aheadCount, tasksAhead } = positionInSnapshot(snapshot, own);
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
