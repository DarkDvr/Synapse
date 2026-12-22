// One ledger for the machine's scarce memory and operator-device resources.
//
// A caller does not ask "is VRAM free?" and then use it: between the answer and the act
// another view can make the same decision. It asks for a lease on everything it needs.
// The arbiter either grants the whole set now or leaves the request in its FIFO queue;
// the caller acts only after a grant and releases the opaque token when it is done.
//
// RAM and VRAM are the limited pools; CPU time and GPU compute can be shared (it only
// takes longer), so neither is claimed here. A big local model needs both memory pools,
// as does a render that unloads it first. Screen and input are exclusive because there
// is one keyboard, mouse and operator focus.
//
// Resources are exclusive by name. Requests that share a resource keep their arrival order,
// while a request on unrelated resources may go ahead. A request for RAM+VRAM therefore
// cannot be starved by a stream of smaller memory requests. Queueing, expiry and release
// happen here, in the Synapse server; tabs, laptops and MCP processes hold only tokens.
import crypto from 'node:crypto';

export const RESOURCE_CATALOG = Object.freeze({
  ram: { label: 'RAM', plural: 'RAM' },
  vram: { label: 'VRAM', plural: 'VRAM' },
  screen: { label: 'Screen', plural: 'screens' },
  input: { label: 'keyboard and mouse', plural: 'keyboard and mouse' },
});
// Consumers ask for the same named bundles, in one place. A heavy job holds both
// memory pools for its whole act; a screen grant holds the operator's two devices.
export const HEAVY_RESOURCES = Object.freeze(['ram', 'vram']);
export const SCREEN_RESOURCES = Object.freeze(['screen', 'input']);

const MAX_OWNER_TEXT = 240;
const MAX_HOLD_MS = 24 * 60 * 60 * 1000;
const boundedHold = (value, fallback) => {
  const n = Number(value);
  return Math.min(MAX_HOLD_MS, Number.isFinite(n) && n > 0 ? n : fallback);
};
const clean = (value, limit = MAX_OWNER_TEXT) => String(value ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, limit);

/** Turn any resource collection into the one canonical order this ledger stores. */
export function normalizeResources(value) {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  const out = [];
  for (const item of raw) {
    const id = String(item || '').trim().toLowerCase();
    // Own names only: "__proto__" and "constructor" otherwise reach Object.prototype
    // and become invisible leases outside the catalogue.
    if (!Object.hasOwn(RESOURCE_CATALOG, id) || out.includes(id)) continue;
    out.push(id);
  }
  return out;
}

export function resourceLabel(ids) {
  const list = normalizeResources(ids);
  return list.map((id) => RESOURCE_CATALOG[id].label).join(' + ');
}

/**
 * Which project a lease belongs to for "projects ahead". A local-model turn and
 * the imagegen call nested inside it hold separate leases but are one active
 * project: the queued operator counts that project once, not twice. Session is
 * the fallback when an owner has no folder; an anonymous caller gets its own key.
 */
export function projectKey(owner = {}, fallback = '') {
  const dir = String(owner?.dir || '').replace(/[\\/]+$/, '').toLowerCase();
  if (dir) return `dir:${dir}`;
  if (owner?.sessionId) return `session:${owner.sessionId}`;
  return `request:${fallback || owner?.kind || owner?.label || 'unknown'}`;
}

function publicOwner(owner = {}) {
  const out = {};
  for (const key of ['kind', 'label', 'role', 'task', 'ref', 'dir', 'sessionId', 'reason', 'callId', 'project']) {
    const text = clean(owner?.[key]);
    if (text) out[key] = text;
  }
  return out;
}

/**
 * @param {{log?: object, notify?: Function, now?: () => number, defaultHoldMs?: number}} [options]
 */
export function createResourceArbiter({
  log = null,
  notify = null,
  now = () => Date.now(),
  defaultHoldMs = 6 * 60 * 60 * 1000,
  maxQueue = 256,
} = {}) {
  const queue = []; // waiters in arrival order
  const held = new Map(); // resource id -> lease
  const byToken = new Map(); // opaque token -> lease
  let seq = 0;
  let revision = 0;
  const queueLimit = Math.max(1, Number.isFinite(Number(maxQueue)) ? Math.floor(Number(maxQueue)) : 256);

  const announce = (type, extra = {}) => {
    try {
      revision += 1;
      notify?.({ kind: 'resources', type, ...extra, snapshot: snapshot(), ts: now() });
    } catch (err) {
      log?.warn?.(`resource arbiter: a change notice failed: ${err.message}`);
    }
  };

  const queueView = () => queue.map((wait) => ({
    id: wait.id,
    resources: [...wait.resources],
    resourcesLabel: resourceLabel(wait.resources),
    owner: { ...wait.owner },
    since: wait.at,
    waitMs: wait.waitMs || 0,
  }));

  /** A read-only view. Opaque lease tokens are never included. */
  const snapshot = () => {
    const leases = [...byToken.values()].map((lease) => ({
      id: lease.id,
      resources: [...lease.resources],
      resourcesLabel: resourceLabel(lease.resources),
      owner: { ...lease.owner },
      at: lease.at,
      expiresAt: lease.expiresAt,
    }));
    return {
      at: now(),
      revision,
      catalog: Object.entries(RESOURCE_CATALOG).map(([id, meta]) => ({ id, label: meta.label })),
      resources: Object.keys(RESOURCE_CATALOG).map((id) => ({
        id,
        label: RESOURCE_CATALOG[id].label,
        held: held.has(id)
          ? { id: held.get(id).id, owner: { ...held.get(id).owner }, resources: [...held.get(id).resources], since: held.get(id).at }
          : null,
      })),
      queueLimit,
      leases,
      queue: queueView(),
    };
  };

  const clearWaiter = (wait) => {
    if (wait.waitTimer) clearTimeout(wait.waitTimer);
    wait.waitTimer = null;
    if (wait.signal && wait.onAbort) wait.signal.removeEventListener?.('abort', wait.onAbort);
  };

  function removeWaiter(wait) {
    const at = queue.indexOf(wait);
    if (at >= 0) queue.splice(at, 1);
    clearWaiter(wait);
    return at >= 0;
  }

  /** The first waiter for each resource is the only one allowed to take it. */
  function isNext(wait) {
    for (const id of wait.resources) {
      if (queue.find((other) => other.resources.includes(id)) !== wait) return false;
    }
    return true;
  }

  /** A local model calling imagegen is paused on that tool call, not competing with
   *  it. Let that same project's imagegen borrow both memory pools, then restore the
   *  local turn's ownership when the batch releases. Other projects keep waiting. */
  function nestedParentFor(ids, owner) {
    if (owner?.kind !== 'imagegen' || !owner.dir) return null;
    const dir = String(owner.dir).replace(/[\\/]+$/, '').toLowerCase();
    const parent = held.get(ids[0]);
    if (!parent || parent.owner?.kind !== 'local-model' || parent.suspendedBy) return null;
    if (String(parent.owner.dir || '').replace(/[\\/]+$/, '').toLowerCase() !== dir) return null;
    return ids.every((id) => held.get(id) === parent) && byToken.get(parent.token) === parent ? parent : null;
  }

  function grant(wait, { queued = true, nestedParent = null } = {}) {
    const at = now();
    let token = '';
    // Random collisions are vanishingly unlikely, but a faulty/repeating random
    // source must never overwrite an existing token and strand its lease forever.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = crypto.randomBytes(24).toString('hex');
      if (!byToken.has(candidate)) { token = candidate; break; }
    }
    for (let fallback = 1; !token && fallback < 1000; fallback += 1) {
      const candidate = crypto.createHash('sha256')
        .update(`${crypto.randomBytes(24).toString('hex')}:${seq}:${fallback}:${at}`)
        .digest('hex');
      if (!byToken.has(candidate)) token = candidate;
    }
    if (!token) throw new Error('the resource arbiter could not allocate a unique lease token');
    const lease = {
      id: `res_${(seq += 1).toString(36)}`,
      token,
      resources: [...wait.resources],
      owner: { ...wait.owner },
      at,
      expiresAt: at + wait.holdMs,
      holdMs: wait.holdMs,
    };
    byToken.set(token, lease);
    if (nestedParent) {
      lease.nested = true;
      lease.parent = nestedParent;
      if (nestedParent.holdTimer) clearTimeout(nestedParent.holdTimer);
      nestedParent.holdTimer = null;
      nestedParent.suspendedBy = lease;
      for (const id of lease.resources) if (held.get(id) === nestedParent) held.delete(id);
      log?.info?.(`resources: ${lease.owner.label || 'imagegen'} borrows ${resourceLabel(lease.resources)} from the active local turn in the same project`);
    }
    for (const id of lease.resources) held.set(id, lease);
    lease.holdTimer = setTimeout(() => {
      if (byToken.get(token) === lease) release(token, 'the lease expired');
    }, Math.max(1, wait.holdMs));
    lease.holdTimer.unref?.();
    log?.info?.(`resources: ${lease.owner.label || lease.owner.kind || 'a caller'} received ${resourceLabel(lease.resources)} (${lease.id})`);
    if (queued) {
      // Broadcasts reach every view; only the waiting caller receives the token.
      const { token: _private, ...visible } = publicLease(lease);
      announce('resources.granted', { lease: visible });
    }
    return lease;
  }

  const publicLease = (lease) => ({
    ok: true,
    token: lease.token,
    id: lease.id,
    resources: [...lease.resources],
    resourcesLabel: resourceLabel(lease.resources),
    owner: { ...lease.owner },
    at: lease.at,
    expiresAt: lease.expiresAt,
    ...(lease.nested ? { nested: true } : {}),
  });

  function pump() {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const wait of [...queue]) {
        if (!isNext(wait)) continue;
        if (wait.resources.some((id) => held.has(id))) continue;
        removeWaiter(wait);
        wait.resolve(publicLease(grant(wait)));
        progressed = true;
        break; // grants may free nothing, but re-check from the front after removing one
      }
    }
  }

  /**
   * Ask for all of `resources` at once. Resolves when granted, or with `{ok:false, reason}`.
   * An omitted/zero waitMs waits until granted or the caller aborts; HTTP callers always
   * pass a finite one.
   */
  function request({
    resources,
    owner = {},
    holdMs = defaultHoldMs,
    waitMs = 0,
    signal = null,
  } = {}) {
    const ids = normalizeResources(resources);
    if (!ids.length) return Promise.resolve({ ok: false, code: 'invalid', reason: 'no known resources were requested' });
    if (signal?.aborted) return Promise.resolve({ ok: false, code: 'cancelled', reason: 'the request was cancelled' });
    if (queue.length >= queueLimit) {
      return Promise.resolve({
        ok: false,
        code: 'busy',
        reason: `the resource queue is full (${queueLimit} waiting); try again when a request ends`,
      });
    }
    const cleanOwner = publicOwner(owner);
    const nestedParent = nestedParentFor(ids, cleanOwner);
    if (nestedParent) {
      const hold = boundedHold(holdMs, defaultHoldMs);
      const lease = grant({ resources: ids, owner: cleanOwner, holdMs: hold }, { nestedParent });
      return Promise.resolve(publicLease(lease));
    }
    const id = `rq_${(seq += 1).toString(36)}`;
    const at = now();
    return new Promise((resolve) => {
      const wait = {
        id,
        resources: ids,
        owner: cleanOwner,
        at,
        holdMs: boundedHold(holdMs, defaultHoldMs),
        waitMs: Number.isFinite(Number(waitMs)) && Number(waitMs) > 0 ? Number(waitMs) : 0,
        signal,
        resolve,
        waitTimer: null,
        onAbort: null,
      };
      if (wait.waitMs) {
        wait.waitTimer = setTimeout(() => {
          if (!removeWaiter(wait)) return;
          log?.info?.(`resources: ${cleanOwner.label || cleanOwner.kind || 'a caller'} stopped waiting for ${resourceLabel(ids)}`);
          announce('resources.left', { requestId: id, why: 'timed out' });
          wait.resolve({ ok: false, code: 'timeout', reason: `waited ${Math.round(wait.waitMs / 1000)}s without a lease` });
          pump();
        }, wait.waitMs);
        wait.waitTimer.unref?.();
      }
      if (signal?.addEventListener) {
        wait.onAbort = () => {
          if (!removeWaiter(wait)) return;
          log?.info?.(`resources: ${cleanOwner.label || cleanOwner.kind || 'a caller'} cancelled its wait for ${resourceLabel(ids)}`);
          announce('resources.left', { requestId: id, why: 'cancelled' });
          wait.resolve({ ok: false, code: 'cancelled', reason: 'the request was cancelled' });
          pump();
        };
        signal.addEventListener('abort', wait.onAbort, { once: true });
      }
      queue.push(wait);
      const aheadOf = queue.slice(0, -1).filter((other) => other.resources.some((rid) => ids.includes(rid)));
      log?.info?.(
        `resources: ${cleanOwner.label || cleanOwner.kind || 'a caller'} asks for ${resourceLabel(ids)}` +
          (aheadOf.length ? ` — ${aheadOf.length} ahead` : ''),
      );
      announce('resources.queued', {
        request: { id, resources: [...ids], resourcesLabel: resourceLabel(ids), owner: { ...cleanOwner }, since: at },
        ahead: aheadOf.map((other) => ({ id: other.id, resources: other.resources, owner: { ...other.owner } })),
      });
      pump();
    });
  }

  function release(token, why = 'finished') {
    const lease = byToken.get(String(token || ''));
    if (!lease) return { ok: false, released: false };
    byToken.delete(lease.token);
    if (lease.holdTimer) clearTimeout(lease.holdTimer);
    for (const id of lease.resources) if (held.get(id) === lease) held.delete(id);
    log?.info?.(`resources: ${lease.owner.label || lease.owner.kind || 'a caller'} released ${resourceLabel(lease.resources)} (${why})`);
    announce('resources.released', { leaseId: lease.id, resources: [...lease.resources], owner: { ...lease.owner }, why });
    const parent = lease.parent;
    if (parent && parent.suspendedBy === lease && byToken.get(parent.token) === parent) {
      parent.suspendedBy = null;
      if (parent.expiresAt <= now()) {
        release(parent.token, 'the lease expired while its project tool ran');
      } else {
        for (const id of parent.resources) if (!held.has(id)) held.set(id, parent);
        parent.holdTimer = setTimeout(() => {
          if (byToken.get(parent.token) === parent && !parent.suspendedBy) release(parent.token, 'the lease expired');
        }, Math.max(1, parent.expiresAt - now()));
        parent.holdTimer.unref?.();
        const { token: _parentToken, ...visible } = publicLease(parent);
        announce('resources.resumed', { lease: visible });
      }
    }
    pump();
    return { ok: true, released: true, resources: [...lease.resources] };
  }

  /** Keep an external owner's lease alive. Expiry restarts from now, never past
   *  the bounded hold policy; an unknown or already-expired token is refused. */
  function renew(token, { holdMs = null } = {}) {
    const lease = byToken.get(String(token || ''));
    if (!lease) return { ok: false, renewed: false, reason: 'that resource lease is not active' };
    const ms = boundedHold(holdMs == null ? lease.holdMs : holdMs, lease.holdMs);
    if (lease.holdTimer) clearTimeout(lease.holdTimer);
    const at = now();
    lease.holdMs = ms;
    lease.expiresAt = at + ms;
    if (!lease.suspendedBy) {
      lease.holdTimer = setTimeout(() => {
        if (byToken.get(lease.token) === lease && !lease.suspendedBy) release(lease.token, 'the lease expired');
      }, Math.max(1, ms));
      lease.holdTimer.unref?.();
    }
    log?.info?.(`resources: ${lease.owner.label || lease.owner.kind || 'a caller'} renewed ${resourceLabel(lease.resources)} for ${Math.round(ms / 60_000)}m (${lease.id})`);
    const { token: _private, ...visible } = publicLease(lease);
    announce('resources.renewed', { lease: visible });
    return { ok: true, renewed: true, id: lease.id, resources: [...lease.resources], expiresAt: lease.expiresAt, holdMs: ms };
  }

  /** End every live lease of one owner kind, now. The operator stopping the
   *  renderer ends that batch's claim even if its MCP process is still unwinding;
   *  nested parent leases resume and queued work is pumped in the same call. */
  function revokeOwner(kind, why = 'revoked') {
    const wanted = String(kind || '').trim();
    const leases = wanted
      ? [...byToken.values()].filter((lease) => String(lease.owner?.kind || '') === wanted)
      : [];
    for (const lease of leases) release(lease.token, why);
    return { ok: true, released: leases.length, ids: leases.map((lease) => lease.id) };
  }

  /** Desk already serializes screen grants synchronously; this records its grant without queueing. */
  function claim({ resources, owner = {}, holdMs = defaultHoldMs } = {}) {
    const ids = normalizeResources(resources);
    if (!ids.length) return { ok: false, reason: 'no known resources were requested' };
    if (ids.some((id) => held.has(id))) {
      const conflict = ids.find((id) => held.has(id));
      return { ok: false, reason: `${resourceLabel([conflict])} is in use`, holder: { ...held.get(conflict).owner }, resources: [conflict] };
    }
    const bounded = boundedHold(holdMs, defaultHoldMs);
    return publicLease(grant({ resources: ids, owner: publicOwner(owner), holdMs: bounded }, { queued: true }));
  }

  /** What this project/session is waiting for, for the chat's own waiting post. */
  function forOwner({ dir = '', sessionId = '' } = {}, { skip = null } = {}) {
    const wantDir = String(dir || '').replace(/[\\/]+$/, '').toLowerCase();
    const wantSession = String(sessionId || '');
    const matches = (owner) =>
      (wantSession && owner.sessionId === wantSession) ||
      (wantDir && String(owner.dir || '').replace(/[\\/]+$/, '').toLowerCase() === wantDir);
    const at = queue.findIndex((wait) => matches(wait.owner));
    if (at < 0) return null;
    const waiting = queue[at];
    const summary = (owner) => (skip && skip(owner.dir) ? 'another request' : owner.label || owner.kind || 'another request');
    const earlier = queue.slice(0, at).filter((other) => other.resources.some((id) => waiting.resources.includes(id)));
    // Every live lease using a requested pool can put a project ahead. During
    // nested imagegen the child and its suspended parent are two leases of the
    // SAME active project, so count their distinct project identities once.
    const holderLeases = [...byToken.values()]
      .filter((lease) => lease.resources.some((id) => waiting.resources.includes(id)))
      .filter((lease, idx, list) => list.indexOf(lease) === idx);
    const holders = holderLeases
      .map((lease) => ({ owner: { ...lease.owner }, resources: [...lease.resources] }));
    const holderProjects = holderLeases.map((lease) => projectKey(lease.owner, lease.id));
    const queuedProjects = earlier.map((other) => projectKey(other.owner, other.id));
    const aheadProjects = new Set([...holderProjects, ...queuedProjects]);
    return {
      revision,
      waiting: {
        id: waiting.id,
        resources: [...waiting.resources],
        resourcesLabel: resourceLabel(waiting.resources),
        holder: holders.map((x) => summary(x.owner)).join(' + ') || 'another request',
        holderResources: resourceLabel(holders.flatMap((x) => x.resources)),
        since: waiting.at,
      },
      ahead: earlier.map((other) => summary(other.owner)),
      aheadCount: earlier.length,
      // What the operator sees: every active project using a requested pool is
      // ahead, plus each earlier waiting project. One active project counts once
      // even when it holds two nested leases or owns both RAM and VRAM.
      tasksAhead: aheadProjects.size,
    };
  }

  return { request, claim, release, renew, revokeOwner, snapshot, forOwner, resourceLabel };
}
