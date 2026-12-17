// One turn at a time per local model server.
//
// Two projects on the same server on this machine do not take turns politely. Each
// turn sends its whole prompt, so two at once means the server re-reads both, and may
// even reload a different model between them: both turns crawl and the operator sees
// "the model got slow". The harness is the only place that knows when a turn starts
// and when it ends, so it holds a lease per server: a turn that needs a busy server
// waits, in arrival order, until the turn holding it ends.
//
// What the lease is not:
//   - not global: two different local servers are two different leases, and a cloud
//     provider is never waited on at all;
//   - not per project: the unit is the turn, because the server is busy for exactly
//     as long as a turn is open, whether it is thinking, blocked on a card, or waiting
//     for the operator to answer a question.
//
// A lease is released by the turn's own `idle` (index.js does that for every turn),
// by a prompt that failed to start, or by `maxHoldMs` — a turn that never ends must
// not own the server for the rest of the evening.
import { isLocalProvider } from './providers.js';
import { HEAVY_RESOURCES } from './resource-arbiter.js';

/** The local server a model ref belongs to, or null for a cloud model. */
export function localServer(config, ref) {
  const text = String(ref || '').trim();
  const slash = text.indexOf('/');
  if (slash <= 0) return null;
  const id = text.slice(0, slash);
  const provider = (config?.engine?.opencode?.providers || []).find((p) => String(p.id) === id);
  if (!provider || !isLocalProvider(provider)) return null;
  const base = String(provider.baseURL || '').trim().replace(/\/+$/, '').toLowerCase();
  return { key: base || id, id, label: provider.name || id };
}

/**
 * @param {{log?: object, notify?: Function, maxHoldMs?: number, resourceArbiter?: object, resourceClaim?: string[], resourceHoldMs?: number, projectScoped?: boolean}} [options]
 */
export function createLocalLease({
  log = null,
  notify = null,
  maxHoldMs = 6 * 60 * 60 * 1000,
  resourceArbiter = null,
  resourceClaim = HEAVY_RESOURCES,
  resourceHoldMs = maxHoldMs,
  beforeStart = null,
  projectScoped = false,
} = {}) {
  const queue = []; // waiters, in arrival order
  const held = new Map(); // server key -> handle
  const bySession = new Map(); // session id -> handle
  // Multi-mode ownership persists across the pauses between turns and workers.
  // The per-server turn is still exclusive; only its arbiter grant is parked.
  const parked = new Map(); // normalized project dir -> { grant, ... }
  const projectTurns = new Map(); // normalized project dir -> active handle
  let seq = 0;

  const say = (handle) => handle?.holder || 'another turn';

  function resourceOwner(waiter) {
    return {
      kind: 'local-model',
      label: waiter.holder || waiter.label,
      role: waiter.kind,
      ref: waiter.label,
      dir: waiter.dir,
      sessionId: waiter.sessionId,
      reason: 'local model turn',
    };
  }

  /** Take this turn's place in the machine-wide FIFO as soon as it is sent, not
   *  only after its local-server slot opens. Otherwise a cloud imagegen request
   *  arriving later can jump local turns that are already waiting for their model. */
  function reserveResources(waiter) {
    waiter.resourceAbort = new AbortController();
    waiter.resourcePending = resourceArbiter.request({
      resources: resourceClaim,
      owner: resourceOwner(waiter),
      // The local turn's own watchdog starts when the slot opens and releases
      // cleanly. Give the arbiter's last-resort expiry one second more so it does
      // not fire first and leave the local queue thinking the old turn still owns it.
      holdMs: resourceHoldMs + 1000,
      signal: waiter.resourceAbort.signal,
    });
    waiter.resourcePending
      .then((grant) => {
        waiter.resourcePending = null;
        if (!grant?.ok) {
          if (!waiter.givenUp && queue.includes(waiter)) {
            giveUp(waiter, `could not join the resource queue: ${grant?.reason || 'unknown reason'}`);
          }
          return;
        }
        if (waiter.givenUp || !queue.includes(waiter)) {
          resourceArbiter.release(grant.token, 'the local turn was already cancelled');
          return;
        }
        waiter.resourceLease = grant;
        pump();
      })
      .catch((err) => {
        waiter.resourcePending = null;
        if (waiter.givenUp || !queue.includes(waiter)) return;
        log?.warn(`local server ${waiter.label}: resources could not be claimed: ${err.message}`);
        giveUp(waiter, 'could not reserve machine resources');
      });
  }

  function start(waiter) {
    const handle = { ...waiter, at: Date.now() };
    held.set(handle.key, handle);
    if (projectScoped && norm(handle.dir)) projectTurns.set(norm(handle.dir), handle);
    if (handle.sessionId) bySession.set(handle.sessionId, handle);
    handle.holdTimer = setTimeout(() => {
      log?.warn(
        `local server ${handle.label}: ${say(handle)} held it for over ` +
          `${Math.round(maxHoldMs / 60_000)} minutes; letting go`,
      );
      release(handle);
    }, maxHoldMs);
    handle.holdTimer.unref?.();
    const begin = () => {
      if (handle.resourceWaitTimer) clearTimeout(handle.resourceWaitTimer);
      handle.resourceWaitTimer = null;
      if (held.get(handle.key) !== handle) {
        handle.resolve(null);
        return;
      }
      handle.started = true;
      log?.info(`local server ${handle.label}: ${say(handle)} has it`);
      if (!handle.quiet) {
        notify?.({
          kind: 'lease-server',
          type: 'lease.taken',
          server: handle.label,
          holder: say(handle),
          dir: handle.dir || null,
          ts: Date.now(),
        });
      }
      handle.resolve(handle);
    };
    if (!resourceArbiter) {
      begin();
      return;
    }
    // The lease came from this waiter's reservation, made at send time. Now that
    // the local-model slot is ours, release any warm renderer memory before the
    // prompt can start, then hand back the active handle.
    if (handle.waitMs > 0) {
      handle.resourceWaitTimer = setTimeout(() => {
        if (!handle.started && held.get(handle.key) === handle) release(handle);
      }, handle.waitMs);
      handle.resourceWaitTimer.unref?.();
    }
    Promise.resolve()
      .then(async () => {
        if (held.get(handle.key) !== handle || !handle.resourceLease) {
          handle.resolve(null);
          return;
        }
        if (beforeStart) {
          let ready = true;
          try {
            const out = await beforeStart(handle);
            ready = out !== false && out?.ok !== false;
          } catch (err) {
            log?.warn(`local server ${handle.label}: memory handover failed: ${err.message}`);
            ready = false;
          }
          if (held.get(handle.key) !== handle || !handle.resourceLease) return;
          if (!ready) {
            log?.warn(`local server ${handle.label}: RAM/VRAM could not be released for ${say(handle)}; turn not started`);
            release(handle);
            return;
          }
        }
        begin();
      })
      .catch((err) => {
        log?.warn(`local server ${handle.label}: could not start the turn: ${err.message}`);
        if (held.get(handle.key) === handle) release(handle);
        handle.resolve(null);
      });
  }

  function claimParked(project) {
    const rec = parked.get(project);
    if (!rec) return null;
    if (rec.timer) clearTimeout(rec.timer);
    parked.delete(project);
    return rec;
  }

  function park(handle) {
    if (!projectScoped || !resourceArbiter || !handle.resourceLease) return false;
    const project = norm(handle.dir);
    if (!project) return false;
    const grant = handle.resourceLease;
    handle.resourceLease = null;
    const rec = {
      grant,
      dir: handle.dir,
      sessionId: handle.sessionId || null,
      server: handle.label || '',
      holder: say(handle),
    };
    const left = Math.max(1, (Number(grant.expiresAt) ? Number(grant.expiresAt) - Date.now() : resourceHoldMs) - 50);
    rec.timer = setTimeout(() => {
      if (parked.get(project) !== rec) return;
      parked.delete(project);
      resourceArbiter.release(grant.token, 'project ownership expired');
      pump();
    }, left);
    rec.timer.unref?.();
    parked.set(project, rec);
    return true;
  }

  function pump() {
    for (let i = 0; i < queue.length; ) {
      const waiter = queue[i];
      const project = projectScoped ? norm(waiter.dir) : '';
      if (projectScoped && project && waiter.projectGrant && !waiter.resourceLease) {
        const rec = claimParked(project);
        if (rec) waiter.resourceLease = rec.grant;
      }
      if (
        held.has(waiter.key) ||
        (projectScoped && project && projectTurns.has(project)) ||
        (resourceArbiter && !waiter.resourceLease)
      ) {
        i += 1;
        continue;
      }
      queue.splice(i, 1);
      dropTimers(waiter);
      start(waiter);
    }
  }

  function dropTimers(waiter) {
    if (waiter.waitTimer) clearTimeout(waiter.waitTimer);
    waiter.waitTimer = null;
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener?.('abort', waiter.onAbort);
  }

  function giveUp(waiter, why = 'gave up waiting') {
    waiter.givenUp = true;
    const at = queue.indexOf(waiter);
    if (at >= 0) queue.splice(at, 1);
    waiter.resourceAbort?.abort();
    if (waiter.resourceLease) {
      resourceArbiter?.release(waiter.resourceLease.token, 'the local turn gave up waiting');
      waiter.resourceLease = null;
    }
    dropTimers(waiter);
    log?.info(`local server ${waiter.label}: ${say(waiter)} ${why}`);
    waiter.resolve(null);
  }

  /** Wait for this server, then hand back a handle (or null on timeout/abort). */
  function acquire({
    serverKey,
    label = '',
    sessionId = null,
    holder = '',
    dir = null,
    waitMs = 0,
    signal = null,
    quiet = false,
    kind = 'turn',
    // A timer wake is a NEW turn even when it wakes the session that still holds
    // the server: it must wait for that turn to end, not inherit its lease. Without
    // this the wake ran inside the busy turn's lease, queued its prompt, and then
    // reset the turn watcher - which six minutes later stopped a healthy long
    // download as "no response" (15 Dec).
    newTurn = false,
  } = {}) {
    if (!serverKey) return Promise.resolve(null);
    // A session has one turn open at a time, so a second ask from it is the same lease.
    const existing = sessionId && !newTurn ? bySession.get(sessionId) : null;
    if (existing) return Promise.resolve(existing);
    const waiter = { id: ++seq, key: serverKey, label, sessionId, holder, dir, quiet, signal, kind };
    return new Promise((resolve) => {
      waiter.resolve = resolve;
      if (waitMs > 0) {
        waiter.waitTimer = setTimeout(() => giveUp(waiter, 'timed out waiting'), waitMs);
        waiter.waitTimer.unref?.();
      }
      if (signal?.aborted) {
        resolve(null);
        return;
      }
      if (signal?.addEventListener) {
        waiter.onAbort = () => giveUp(waiter, 'was cancelled');
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      queue.push(waiter);
      if (projectScoped && norm(dir) && resourceArbiter) {
        const project = norm(dir);
        const rec = !projectTurns.has(project) ? claimParked(project) : null;
        const queuedAhead = queue.some((other) => other !== waiter && norm(other.dir) === project);
        if (rec) {
          waiter.resourceLease = rec.grant;
          waiter.projectGrant = true;
        } else if (projectTurns.has(project) || queuedAhead) {
          waiter.projectGrant = true;
        } else {
          reserveResources(waiter);
        }
      } else if (resourceArbiter) reserveResources(waiter);
      if (held.has(serverKey)) {
        const owner = held.get(serverKey);
        log?.info(`local server ${label}: ${holder || 'a turn'} waits for ${say(owner)}`);
        if (!quiet) {
          notify?.({
            kind: 'lease-server',
            type: 'lease.waiting',
            server: label,
            holder: say(owner),
            waiter: holder || '',
            dir,
            ts: Date.now(),
          });
        }
      } else {
        pump();
      }
    });
  }

  function release(handle) {
    if (!handle) return false;
    const waitingToStart = Boolean(handle.resourceLease) && !handle.started;
    if (handle.holdTimer) clearTimeout(handle.holdTimer);
    if (handle.resourceWaitTimer) clearTimeout(handle.resourceWaitTimer);
    handle.resourceWaitTimer = null;
    if (handle.resourcePending) {
      handle.resourcePending = null;
      handle.resourceAbort?.abort();
      handle.resolve(null);
    }
    handle.resourceAbort?.abort();
    if (handle.resourceLease) {
      resourceArbiter?.release(handle.resourceLease.token, 'local turn ended');
      handle.resourceLease = null;
    }
    if (waitingToStart) handle.resolve(null);
    dropTimers(handle);
    if (held.get(handle.key) === handle) {
      held.delete(handle.key);
      if (projectScoped && projectTurns.get(norm(handle.dir)) === handle) projectTurns.delete(norm(handle.dir));
      if (handle.started) {
        log?.info(`local server ${handle.label}: ${say(handle)} is done with it`);
        if (!handle.quiet) {
          notify?.({
            kind: 'lease-server',
            type: 'lease.free',
            server: handle.label,
            holder: say(handle),
            dir: handle.dir || null,
            ts: Date.now(),
          });
        }
      }
    }
    if (handle.sessionId && bySession.get(handle.sessionId) === handle) bySession.delete(handle.sessionId);
    pump();
    return true;
  }

  /** The engine turn ended, but a Multi project may still have workers and a
   *  report wake to run. Release the server turn and park its resource grant
   *  under the project until the lifecycle says it is done. */
  function detach(handle) {
    if (!handle || !handle.started || !projectScoped) return release(handle);
    if (handle.holdTimer) clearTimeout(handle.holdTimer);
    if (handle.resourceWaitTimer) clearTimeout(handle.resourceWaitTimer);
    handle.resourceWaitTimer = null;
    handle.resourceAbort?.abort();
    dropTimers(handle);
    const project = norm(handle.dir);
    if (held.get(handle.key) === handle) {
      held.delete(handle.key);
      if (projectTurns.get(project) === handle) projectTurns.delete(project);
      log?.info(`local server ${handle.label}: ${say(handle)} is done with it`);
      if (!handle.quiet) {
        notify?.({
          kind: 'lease-server',
          type: 'lease.free',
          server: handle.label,
          holder: say(handle),
          dir: handle.dir || null,
          ts: Date.now(),
        });
      }
    }
    if (handle.sessionId && bySession.get(handle.sessionId) === handle) bySession.delete(handle.sessionId);
    if (!park(handle) && handle.resourceLease) {
      resourceArbiter?.release(handle.resourceLease.token, 'local turn ended');
      handle.resourceLease = null;
    }
    pump();
    return true;
  }

  /** The turn for this session ended: free the server, or leave the queue. */
  function releaseSession(sessionId) {
    if (!sessionId) return false;
    const handle = bySession.get(sessionId);
    if (handle) return projectScoped ? detach(handle) : release(handle);
    const waiter = queue.find((w) => w.sessionId === sessionId);
    if (waiter) {
      giveUp(waiter, 'was cancelled');
      return true;
    }
    return false;
  }

  /** End project ownership now: error, completed plan, Keep Building off with
   *  the Architect done, operator Stop, or the project leaving. */
  function releaseProject({ sessionId = '', dir = '' } = {}, why = 'project work finished') {
    const byDir = norm(dir);
    let used = false;
    let handle = (byDir && projectTurns.get(byDir)) || (sessionId && bySession.get(sessionId)) || null;
    if (!handle && byDir) handle = [...held.values()].find((h) => norm(h.dir) === byDir) || null;
    if (!handle && sessionId) handle = [...held.values()].find((h) => h.sessionId === sessionId) || null;
    if (handle) used = release(handle) || used;
    let rec = byDir ? parked.get(byDir) : null;
    let key = byDir;
    if (!rec && sessionId) {
      key = [...parked.keys()].find((k) => parked.get(k).sessionId === sessionId) || '';
      rec = key ? parked.get(key) : null;
    }
    if (rec) {
      if (rec.timer) clearTimeout(rec.timer);
      parked.delete(key);
      resourceArbiter?.release(rec.grant.token, why);
      used = true;
    }
    for (const waiter of [...queue]) {
      if ((byDir && norm(waiter.dir) === byDir) || (sessionId && waiter.sessionId === sessionId)) {
        giveUp(waiter, why);
        used = true;
      }
    }
    pump();
    return used;
  }

  const granted = (handle) => Boolean(handle) && (!resourceArbiter || Boolean(handle.resourceLease));
  /** Sessions whose local turn the harness has already accepted: includes the
   *  granted turn freeing renderer memory / handing over before engine.prompt. */
  const owned = () => [
    ...[...held.values()].filter(granted).map((handle) => ({
      sessionId: handle.sessionId || null,
      dir: handle.dir || null,
      server: handle.label || '',
      holder: say(handle),
      started: Boolean(handle.started),
    })),
    ...[...parked.values()].map((rec) => ({
      sessionId: rec.sessionId || null,
      dir: rec.dir || null,
      server: rec.server || '',
      holder: rec.holder || '',
      started: true,
      parked: true,
    })),
  ];
  const holderOf = (serverKey) => {
    const handle = held.get(serverKey);
    return granted(handle) ? handle : null;
  };
  const waiting = (sessionId) => queue.some((w) => w.sessionId === sessionId);
  const norm = (dir) => String(dir || '').replace(/[\\/]+$/, '').toLowerCase();
  /**
   * What is happening on this project's behalf, for the chat's waiting post.
   *
   * `waiting` is this project's turn standing in the queue (the operator's message,
   * usually); `held` is who has the server while it waits. Everything here comes from
   * memory the server owns, which is what lets the post survive switching projects and
   * a page reload.
   */
  function forDir(dir, sessionId = null, { skip = null } = {}) {
    const key = norm(dir);
    const idx = queue.findIndex(
      (w) => (sessionId && w.sessionId === sessionId) || (key && norm(w.dir) === key),
    );
    if (idx < 0) return null;
    const waiter = queue[idx];
    if (skip && skip(waiter.dir)) return null;
    const owner = held.get(waiter.key) || null;
    // Who is ahead of this turn, in order: the answer the post needs to be honest about
    // — "VPA has it" alone is a lie once two more projects are queued in front (21 Nov).
    // `skip` keeps a private project's name out of a remote view's post.
    const ahead = queue
      .slice(0, idx)
      .filter((w) => w.key === waiter.key && !(skip && skip(w.dir)))
      .map((w) => w.holder || 'another turn');
    const heldView = owner
      ? skip && skip(owner.dir)
        ? { server: owner.label, holder: 'another chat', since: owner.at || 0 }
        : { server: owner.label, holder: owner.holder || '', since: owner.at || 0 }
      : null;
    return {
      waiting: { server: waiter.label, holder: waiter.holder || '', since: waiter.at || Date.now(), kind: waiter.kind || 'turn' },
      held: heldView,
      ahead,
      aheadCount: ahead.length,
    };
  }

  /** A project went away: its queued turns go with it. */
  function dropDir(dir) {
    const key = norm(dir);
    if (!key) return 0;
    releaseProject({ dir }, 'project dropped');
    let dropped = 0;
    for (const waiter of [...queue]) {
      if (norm(waiter.dir) === key) {
        giveUp(waiter, 'was dropped with its project');
        dropped += 1;
      }
    }
    return dropped;
  }

  /** A project was renamed: its queued turns follow the folder, and the name the
   *  waiting post shows follows too (a rename used to leave "queue-f - your message"). */
  function renameDir(from, to) {
    const key = norm(from);
    if (!key) return 0;
    const base = String(to || '').split(/[\\/]/).filter(Boolean).pop() || '';
    let renamed = 0;
    if (projectScoped) {
      const rec = parked.get(key);
      if (rec) {
        parked.delete(key);
        rec.dir = to;
        parked.set(norm(to), rec);
      }
      const active = projectTurns.get(key);
      if (active) {
        projectTurns.delete(key);
        active.dir = to;
        projectTurns.set(norm(to), active);
      }
    }
    for (const waiter of queue) {
      if (norm(waiter.dir) !== key) continue;
      const tail = String(waiter.holder || '').split(' - ').slice(1).join(' - ') || 'your message';
      waiter.dir = to;
      waiter.holder = `${base} - ${tail}`;
      renamed += 1;
    }
    return renamed;
  }
  const state = () => ({
    held: [...held.values()].filter(granted).map((h) => ({ server: h.label, holder: say(h), dir: h.dir || null, since: h.at })),
    queue: queue.map((w) => ({ server: w.label, waiter: w.holder || '', dir: w.dir || null, since: w.at || Date.now() })),
  });

  return { acquire, release, releaseSession, releaseProject, holderOf, waiting, forDir, dropDir, renameDir, owned, state };
}
