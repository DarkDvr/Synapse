// Local HTTP server: serves the web UI and the Synapse API, and relays the
// engine's live event stream to browser clients over SSE.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { WEB_DIR, WORKSPACE_DIR } from './paths.js';
import { isLoopback, isPrivateAddress, parseCookies, tokenMatches, loginPage, REMOTE_COOKIE } from './remote.js';
import { createPresence } from './presence.js';
import { isPrivateDir, isPrivateSession, isPrivateText } from './privacy.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  // The panel grounds are photographs. Served as octet-stream they still often
  // paint, but Chrome is within its rights to refuse, and "usually" is not a
  // reason to leave a type out of a table that exists to hold types.
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  // The finished-work chimes. Chrome plays a URL only when the type says it is audio,
  // and a wrong type is a silent failure that looks like a broken sound.
  '.wav': 'audio/wav',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

// A message carries attachments as base64: 48 MB of files is about 64 MB of
// JSON, so the message route gets its own ceiling and every other route keeps
// the 2 MB the rest of the API was written against.
const MESSAGE_BODY_LIMIT = 70 * 1024 * 1024;

/** A download's file name, with a plain ASCII fallback; no path byte may break the header. */
function attachmentDisposition(name) {
  const base = path.basename(String(name || 'image'));
  const ascii = base.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const utf8 = encodeURIComponent(base).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

export function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        req.destroy();
        const err = new Error(`request body too large: ${(size / (1024 * 1024)).toFixed(1)} MB, the limit is ${Math.round(limit / (1024 * 1024))} MB`);
        err.status = 413;
        reject(err);
        return;
      }
      data += chunk;
    });
    req.on('end', () => {
      if (!data) return resolve(null);
    try { resolve(JSON.parse(data)); } catch {
      const err = new Error('invalid JSON body');
      err.status = 400;
      reject(err);
    }
    });
    req.on('error', reject);
  });
}

/**
 * Deliver a resource grant, or give it straight back when the connection died
 * while the long poll was waiting. The browser cannot release a token it never
 * received, so this boundary belongs here. A non-grant answer needs no release.
 */
export async function settleResourceGrant({ api, res, abort, out, send }) {
  const grant = out?.ok === true && typeof out?.token === 'string';
  const cannotSend = () => abort.signal.aborted || res.destroyed || res.writableEnded;
  if (grant && cannotSend()) {
    await api.resourcesRelease({ token: out.token, why: 'the grant was not delivered — the client disconnected' });
    return { delivered: false, released: true };
  }
  if (cannotSend()) return { delivered: false, released: false };
  if (typeof send !== 'function') throw new Error('settleResourceGrant needs a send function');
  send(res, 200, out);
  if (grant && res.destroyed && res.writableFinished !== true) {
    await api.resourcesRelease({ token: out.token, why: 'the grant response was destroyed' });
    return { delivered: false, released: true };
  }
  return { delivered: true, released: false };
}

export function createServer({ api, engine, logger, config, remote, onRemote, workspaceDir = WORKSPACE_DIR }) {
  const app = logger.channel('app');
  const sseClients = new Map(); // res -> view { id, address, name, local, since }
  // A reverse lookup finishes after the join frame has gone out; whenever a name
  // arrives, the pages are told again (see presence.js).
  let presenceChanged = () => {};
  const presence = createPresence({ logger, onChange: () => presenceChanged() });

  // One frame shape for every client: engine events and Synapse's own.
  const broadcast = (ev) => {
    if (sseClients.size === 0) return;
    let frame;
    try { frame = `data: ${JSON.stringify(ev)}\n\n`; } catch { return; }
    // A LAN view hears nothing about a private project (15 Nov): its events carry
    // session ids and folders like any other, so the frame is dropped for remote
    // clients and sent to the host as usual.
    const privateFrame = isPrivateText(frame);
    for (const [res, view] of sseClients) {
      if (privateFrame && !view.local) continue;
      try { res.write(frame); } catch { /* dropped client */ }
    }
  };

  /** The views list and the Settings lock, for every page at once. */
  const broadcastPresence = () => {
    broadcast({ kind: 'presence', views: presence.list(), lock: presence.holder(), ts: Date.now() });
  };
  presenceChanged = broadcastPresence;

  /** Who is asking: the view's name, or the address when the page is unknown. */
  const actorOf = (req) => {
    const id = String(req.headers['x-client-id'] || '') || null;
    const view = id ? presence.byId(id) : null;
    if (view) return { id: view.id, name: view.name, local: view.local };
    const address = addressOf(req);
    return { id: null, name: isLoopback(address) ? presence.hostname : address, local: isLoopback(address) };
  };

  // The engine's compaction of a chat is a turn of its own, and every page would
  // draw it as one: the rail marks the project working, Stop lights up, the composer
  // locks and the waiting line counts a turn the operator never started. A quiet
  // compaction is not work they can see (src/idle-compact.js), so its frames do not
  // go out at all. The page is told when it starts and when it is done, and the
  // compaction card arrives with the next natural transcript load — which is what
  // "you did not feel it" means in a chat.
  engine.on('event', (ev) => {
    if (ev?.sessionId && api.quietlyCompacting?.(ev.sessionId)) return;
    broadcast(ev);
  });

  const sendJson = (res, code, obj) => {
    const body = JSON.stringify(obj);
    // Every answer here is live state, and a browser is allowed to keep a JSON
    // response that carries no cache header — so a refresh after an update still
    // showed the old version (6 Nov: 1.29.0 running, the About page said 1.28.3).
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  };

  const addressOf = (req) => req.socket.remoteAddress || '';

  /** The login page, and the one place a token becomes a cookie. */
  function handleLogin(req, res, query) {
    const supplied = query?.get('token') || '';
    if (supplied && tokenMatches(supplied, remote?.token)) {
      res.writeHead(302, {
        'set-cookie': `${REMOTE_COOKIE}=${encodeURIComponent(remote.token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`,
        location: '/',
      });
      res.end();
      return;
    }
    const html = loginPage({ error: supplied ? 'That token is not valid. Copy the link from the host PC and try again.' : '' });
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
  }

  function denyRemote(res, message) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end(message);
  }

  function serveStatic(res, pathname) {
    let rel = decodeURIComponent(pathname);
    if (rel === '/' || rel === '') rel = '/index.html';
    const filePath = path.join(WEB_DIR, rel);
    if (!filePath.startsWith(WEB_DIR)) {
      res.writeHead(403); res.end('Forbidden'); return;
    }
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('Not found');
        return;
      }
      res.writeHead(200, {
        'content-type': MIME[path.extname(filePath)] || 'application/octet-stream',
        // The UI is served from disk while it is being worked on: a stylesheet
        // the browser kept from an earlier version produces a bug report about
        // code that no longer exists. Cheap here — the files are local.
        'cache-control': 'no-cache',
      });
      res.end(data);
    });
  }

  const IMAGE_MIME = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
  };

  /**
   * A picture a model put in its answer.
   *
   * The transcript holds a chip with a project-relative path; the bytes are read
   * here, read-only, and only from inside the projects root. Nothing is copied:
   * the file is the model's own screenshot, and the hold on it is the message —
   * compact the transcript and the chip goes with it. SVG is deliberately not in
   * the list: it is a document, not a picture, and serving one inline is a script
   * in the operator's page.
   */
  function sendProjectImage(res, query) {
    const root = path.resolve(workspaceDir);
    const base = path.resolve(String(query?.get('dir') || ''));
    const rel = String(query?.get('path') || '').replace(/^[\\/]+/, '');
    const inside = (child, parent) => {
      const c = process.platform === 'win32' ? child.toLowerCase() : child;
      const p = process.platform === 'win32' ? parent.toLowerCase() : parent;
      return c === p || c.startsWith(p + path.sep) || c.startsWith(`${p}/`);
    };
    if (!inside(base, root)) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('outside the projects root');
      return;
    }
    const file = path.resolve(base, rel);
    const type = IMAGE_MIME[path.extname(file).toLowerCase()];
    if (!type || !inside(file, base)) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('not an image in the project');
      return;
    }
    fs.realpath(file, (err, real) => {
      if (err || !inside(real, root)) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('Not found');
        return;
      }
      fs.stat(real, (statErr, st) => {
        if (statErr || !st.isFile() || st.size > 24 * 1024 * 1024) {
          res.writeHead(404, { 'content-type': 'text/plain' });
          res.end('Not found');
          return;
        }
        const headers = {
          'content-type': type,
          'content-length': st.size,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        };
        // A normal preview stays inline. `download=1` is the Get chip: the browser
        // takes the bytes and writes the file on the computer that asked (16 Dec).
        if (String(query?.get('download') || '') === '1') {
          headers['content-disposition'] = attachmentDisposition(real);
        }
        res.writeHead(200, headers);
        fs.createReadStream(real).pipe(res);
      });
    });
  }

  /**
   * A saved pasted-text attachment, read back for its hover preview.
   *
   * Same project fence as a project picture: only a real .txt file inside the open
   * project (and inside the projects root), sent as inert UTF-8 plain text. An 8 MB
   * cap matches the attachment limit; anything larger is simply not served.
   */
  function sendProjectText(res, query) {
    const root = path.resolve(workspaceDir);
    const base = path.resolve(String(query?.get('dir') || ''));
    const rel = String(query?.get('path') || '').replace(/^[\\/]+/, '');
    const inside = (child, parent) => {
      const c = process.platform === 'win32' ? child.toLowerCase() : child;
      const p = process.platform === 'win32' ? parent.toLowerCase() : parent;
      return c === p || c.startsWith(p + path.sep) || c.startsWith(`${p}/`);
    };
    if (!inside(base, root)) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('outside the projects root');
      return;
    }
    const file = path.resolve(base, rel);
    if (path.extname(file).toLowerCase() !== '.txt' || !inside(file, base)) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('not a text file in the project');
      return;
    }
    fs.realpath(file, (err, real) => {
      if (err || !inside(real, root)) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('Not found');
        return;
      }
      fs.stat(real, (statErr, st) => {
        if (statErr || !st.isFile() || st.size > 8 * 1024 * 1024) {
          res.writeHead(404, { 'content-type': 'text/plain' });
          res.end('Not found');
          return;
        }
        res.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'content-length': st.size,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        fs.createReadStream(real).pipe(res);
      });
    });
  }

  async function handleApi(req, res, pathname, query, { fromLan = false } = {}) {
    const { method } = req;
    const seg = pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean);

    // A private project is invisible from the LAN (15 Nov). The lists are filtered
    // where they are built; a route that names one answers as if it did not exist, so a
    // guessed id tells a remote view nothing.
    if (fromLan) {
      const sessionId = seg[0] === 'sessions' && seg[1] ? decodeURIComponent(seg[1]) : '';
      const querySession = ['busy', 'pending', 'permissions'].includes(seg[0])
        ? String(query?.get('session') || '')
        : '';
      for (const id of [sessionId, querySession]) {
        if (!id) continue;
        if (isPrivateSession(id) || isPrivateDir(await api.sessionDirectory(id))) {
          return sendJson(res, 404, { error: 'not found' });
        }
      }
      const projectId =
        seg[0] === 'projects' && seg[1] && !['inspect', 'wipe'].includes(seg[1])
          ? decodeURIComponent(seg[1])
          : '';
      if (projectId && isPrivateDir(await api.projectDirectory(projectId))) {
        return sendJson(res, 404, { error: 'not found' });
      }
      if (seg[0] === 'image' || seg[0] === 'text') {
        const dir = String(query?.get('dir') || '');
        if (dir && isPrivateDir(dir)) return sendJson(res, 404, { error: 'not found' });
      }
    }

    // GET /api/image?dir=…&path=… — a picture a model showed in its answer.
    // Read-only, images only, inside the projects root; the chat holds the chip,
    // not the bytes.
    if (seg[0] === 'image' && seg.length === 1 && method === 'GET') return sendProjectImage(res, query);
    // GET /api/text?dir=…&path=… — a saved pasted-text attachment for its hover preview.
    if (seg[0] === 'text' && seg.length === 1 && method === 'GET') return sendProjectText(res, query);

    // GET /api/stream
    if (seg[0] === 'stream' && method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      // `?app=1` is the shell's own window saying so: a page in a browser (or a second app
      // on the LAN) is a view too, and the finish sound plays in the app window only while
      // it is connected (7 Dec — two views, two chimes).
      const view = presence.join({
        id: crypto.randomUUID(),
        address: addressOf(req),
        app: String(query?.get('app') || '') === '1',
      });
      res.write(': connected\n\n');
      res.write(`data: ${JSON.stringify({
        kind: 'hello',
        clientId: view.id,
        you: { id: view.id, name: view.name, local: view.local },
        presence: { views: presence.list(), lock: presence.holder() },
        ts: Date.now(),
      })}\n\n`);
      sseClients.set(res, view);
      broadcastPresence();
      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 15000);
      ping.unref?.();
      req.on('close', () => {
        clearInterval(ping);
        sseClients.delete(res);
        const left = presence.leave(view.id);
        if (left.released) broadcast({ kind: 'settings-lock', holder: null, ts: Date.now() });
        broadcastPresence();
      });
      return;
    }

    // GET /api/status
    if (seg[0] === 'status' && method === 'GET') return sendJson(res, 200, await api.status());

    // GET /api/work — is anything running? The one answer a restart or a stop
    // consults. Host only: it names the sessions that are working.
    if (seg[0] === 'work' && seg.length === 1 && method === 'GET') {
      if (fromLan) return sendJson(res, 403, { error: 'work is reported on the host only' });
      return sendJson(res, 200, await api.work());
    }

    // GET /api/views — who is connected, and who is editing Settings. The page
    // asks once on load; live changes arrive as `presence` and `settings-lock`.
    if (seg[0] === 'views' && method === 'GET') {
      return sendJson(res, 200, presence.status(String(req.headers['x-client-id'] || '') || null));
    }

    // GET|POST /api/settings/lock — one view edits Settings at a time.
    if (seg[0] === 'settings' && seg[1] === 'lock') {
      const clientId = String(req.headers['x-client-id'] || '') || null;
      if (method === 'GET') return sendJson(res, 200, presence.status(clientId).lock || null);
      if (method === 'POST') {
        const body = await readBody(req);
        const action = body?.action === 'release' ? 'release' : 'acquire';
        if (action === 'release') {
          const released = presence.release(clientId);
          broadcast({ kind: 'settings-lock', holder: null, ts: Date.now() });
          return sendJson(res, 200, { ok: true, released });
        }
        const result = presence.acquire(clientId);
        if (!result.ok) {
          return sendJson(res, 409, {
            error: result.holder
              ? `Settings are open on ${result.holder.name}. Close them there first.`
              : result.error,
            holder: result.holder || null,
          });
        }
        broadcast({ kind: 'settings-lock', holder: presence.holder(), ts: Date.now() });
        return sendJson(res, 200, { ok: true, lock: result.holder });
      }
    }

    // GET /api/busy?session= — is this session's project working, and why.
    if (seg[0] === 'busy' && method === 'GET') {
      return sendJson(res, 200, await api.busy(query?.get('session') || null));
    }
    // GET|POST /api/remote — the STATUS > Remote Access switch. GET includes the
    // one-click link only for the host itself; a LAN client never receives it.
    if (seg[0] === 'remote' && seg.length === 1) {
      if (method === 'GET') return sendJson(res, 200, remote.status(isLoopback(addressOf(req))));
      if (method === 'POST') {
        const body = await readBody(req);
        const status = await onRemote(body?.enabled === true);
        // Before the listener moves and before this response: every other view
        // must learn the switch changed. `byId` is there so the view that clicked
        // does not announce its own click back to itself as someone else's.
        const actor = actorOf(req);
        broadcast({ kind: 'remote', remote: status, by: actor.name, byId: actor.id, ts: Date.now() });
        // Answer first: the listener has to close the sockets before it can move
        // to the other interface, and this response must be on the wire by then.
        sendJson(res, 200, status);
        setTimeout(() => {
          relisten(remote.bindHost()).catch((err) => app.error(`remote access listener could not move: ${err.message}`));
        }, 150);
        return;
      }
    }
    // GET /api/toolchain — what this PC can build (Settings → Windows)
    if (seg[0] === 'toolchain' && method === 'GET') {
      return sendJson(res, 200, await api.toolchain({ force: query?.get('force') === '1' }));
    }
    // GET /api/desk — who has the operator's screen, if anyone.
    // POST /api/desk/release — Take Back: the lease ends now, and the work that
    // asked cannot take the screen again until it is allowed once more.
    if (seg[0] === 'desk') {
      if (seg.length === 1 && method === 'GET') return sendJson(res, 200, await api.deskState());
      if (seg[1] === 'release' && method === 'POST') {
        return sendJson(res, 200, await api.releaseDesk(await readBody(req)));
      }
    }
    // The machine-wide resource ledger. Host tools request and release opaque lease
    // tokens over loopback; every view may read the snapshot, with private owners
    // redacted before it leaves a LAN connection.
    if (seg[0] === 'resources') {
      if (seg.length === 1 && method === 'GET') {
        const snap = await api.resourcesState();
        if (!fromLan) return sendJson(res, 200, snap);
        const redact = (owner) => (owner?.dir && isPrivateDir(owner.dir)
          ? { ...owner, label: 'a private project', dir: null, ref: null, sessionId: null, reason: null }
          : owner);
  return sendJson(res, 200, {
    ...snap,
    resources: (snap.resources || []).map((row) => ({ ...row, held: row.held ? { ...row.held, owner: redact(row.held.owner) } : null })),
    leases: (snap.leases || []).map((row) => ({ ...row, owner: redact(row.owner) })),
    queue: (snap.queue || []).map((row) => ({ ...row, owner: redact(row.owner) })),
    localQueue: (snap.localQueue || []).map((row) => (row.dir && isPrivateDir(row.dir)
      ? { ...row, waiter: 'a private project', dir: null }
      : row)),
  });
      }
      if (fromLan) return sendJson(res, 403, { error: 'resource leases are requested on this machine only' });
      if (seg[1] === 'request' && method === 'POST') {
        const body = await readBody(req);
        const abort = new AbortController();
        const drop = () => abort.abort();
        res.once('close', drop);
        try {
          const out = await api.resourcesRequest(body, { signal: abort.signal });
          await settleResourceGrant({ api, res, abort, out, send: sendJson });
        } finally {
          res.off('close', drop);
        }
        return;
      }
      if (seg[1] === 'release' && method === 'POST') {
        return sendJson(res, 200, await api.resourcesRelease(await readBody(req)));
      }
      if (seg[1] === 'renew' && method === 'POST') {
        return sendJson(res, 200, await api.resourcesRenew(await readBody(req)));
      }
    }

    // POST /api/screen/ask — a tool asks the operator for the screen for a few seconds
    // (the model's call waits on the answer). GET /api/screen/lease — what the tools
    // check before every input: is it still ours, and until when.
    if (seg[0] === 'screen') {
      if (seg[1] === 'ask' && method === 'POST') {
        const body = await readBody(req);
        const abort = new AbortController();
        const drop = () => abort.abort();
        res.once('close', drop);
        try {
          const out = await api.screenAsk(body, { signal: abort.signal });
          if (!res.writableEnded && !res.destroyed) sendJson(res, 200, out);
        } finally {
          res.off('close', drop);
        }
        return;
      }
      if (seg[1] === 'lease' && method === 'GET') return sendJson(res, 200, await api.screenLease());
    }

    // POST /api/browser/signin — Settings > Browser > Sign In…: open the harness's own
    // browser on a site and put it on the second monitor so a person can log in. The
    // session stays in that profile; nothing is copied and no cookie is read here.
    // POST /api/imagegen/use — may this render happen? The card is the question, asked
    // every time; the renderer is started only when it is not already answering.
    if (seg[0] === 'imagegen' && seg[1] === 'use' && method === 'POST') {
      return sendJson(res, 200, await api.imagegenUse(await readBody(req)));
    }
    // GET /api/imagegen/health — is the renderer up, and is it drawing? The rail's
    // ComfyUI row asks (9 Dec). POST /api/imagegen/stop and /start are the row's chip:
    // the operator's own hand, no question, and only the process inside the configured
    // folder. START brings the renderer up and nothing else — no render, no card.
    if (seg[0] === 'imagegen' && seg[1] === 'health' && method === 'GET') {
      return sendJson(res, 200, await api.imagegenHealth());
    }
    if (seg[0] === 'imagegen' && seg[1] === 'start' && method === 'POST') {
      return sendJson(res, 200, await api.imagegenStart());
    }
    if (seg[0] === 'imagegen' && seg[1] === 'stop' && method === 'POST') {
      return sendJson(res, 200, await api.imagegenStop());
    }
    if (seg[0] === 'browser' && seg[1] === 'signin' && method === 'POST') {
      return sendJson(res, 200, await api.browserSignin((await readBody(req))?.url));
    }
    // POST /api/browser/ask — ask the operator for a sign-in window. The card is the
    // question; only an Allow opens a window, and the answer waits for what happens in it.
    if (seg[0] === 'browser' && seg[1] === 'ask' && method === 'POST') {
      return sendJson(res, 200, await api.browserSignInAsk(await readBody(req)));
    }

    // POST /api/browser/signed-in — the watcher saw the page stop asking for a sign-in,
    // closed the window, and the site is now part of the record.
    if (seg[0] === 'browser' && seg[1] === 'signed-in' && method === 'POST') {
      return sendJson(res, 200, await api.browserSignedIn((await readBody(req))?.url));
    }
    // POST /api/browser/forget — drop a site from the list and clear its session from
    // the profile. The row and the cookies go together, or the table would lie.
    if (seg[0] === 'browser' && seg[1] === 'forget' && method === 'POST') {
      return sendJson(res, 200, await api.browserForget((await readBody(req))?.host));
    }
    // POST /api/browser/used — the browser opened a host the profile has a session for.
    // "Last used" is a date the operator reads, so it has to move (11 Nov).
    // POST /api/browser/used — the browser opened a host the profile has a session for.
    if (seg[0] === 'browser' && seg[1] === 'used' && method === 'POST') {
      return sendJson(res, 200, await api.browserUsed((await readBody(req))?.host));
    }
    // POST /api/browser/download — the browser process reporting a download's progress.
    // Only this machine may post one; the bytes are already in the project.
    if (seg[0] === 'browser' && seg[1] === 'download' && method === 'POST') {
      if (fromLan) return sendJson(res, 403, { error: 'download progress is reported on the host only' });
      return sendJson(res, 200, await api.browserDownload(await readBody(req)));
    }
    // GET /api/browser/downloads?dir=… — what a page opened mid-download reopens from.
    if (seg[0] === 'browser' && seg[1] === 'downloads' && method === 'GET') {
      const dir = query?.get('dir') || '';
      if (fromLan && isPrivateDir(dir)) return sendJson(res, 404, { error: 'not found' });
      return sendJson(res, 200, await api.browserDownloads(dir));
    }

    // POST /api/attention — the page saying the work ended, so the window blinks in the
    // taskbar. One line on stdout; the shell reads it (12 Nov).
    if (seg[0] === 'attention' && method === 'POST') {
      return sendJson(res, 200, await api.attention(await readBody(req)));
    }

    // The timers a model set for itself: the rail's glyph, and the two chips on the
    // call that set one (src/timers.js).
    //   GET  /api/timers          what is armed
    //   POST /api/timers/cancel   nothing fires
    //   POST /api/timers/note     the operator's words, delivered with the wake
    if (seg[0] === 'timers' && seg.length === 1 && method === 'GET') {
      const out = await api.timers();
      // A timer carries a folder and a sentence about the work: a LAN view is not
      // told about a private project's. The recent record is a call id and a word, so
      // it can go as it is.
      const timers = fromLan ? (out?.timers || []).filter((t) => !isPrivateDir(t.dir)) : out?.timers || [];
      return sendJson(res, 200, { timers, recent: out?.recent || [] });
    }
    if (seg[0] === 'timers' && seg[1] === 'cancel' && method === 'POST') {
      return sendJson(res, 200, await api.cancelTimer(await readBody(req), { remote: fromLan }));
    }
    if (seg[0] === 'timers' && seg[1] === 'note' && method === 'POST') {
      return sendJson(res, 200, await api.timerNote(await readBody(req), { remote: fromLan }));
    }

    // POST /api/restart — relaunch Synapse (Settings > Save Changes).
    if (seg[0] === 'restart' && method === 'POST') return sendJson(res, 200, await api.restart());
    // POST /api/shutdown — stop the server (tray > Stop Server). The app reads
    // exit code 0 as "stopped on purpose" and leaves the window open.
    if (seg[0] === 'shutdown' && method === 'POST') return sendJson(res, 200, await api.shutdown());
    // POST /api/power-off — the timed shutdown's last second, which turns the PC
    // off. Deliberately *not* `/api/shutdown`: that one stops the server and leaves
    // the machine running, and the two must never be confused.
    if (seg[0] === 'power-off' && seg.length === 1 && method === 'POST') {
      return sendJson(res, 200, await api.powerOff(await readBody(req)));
    }
    // The countdown itself: arm it when the Architect finishes, cancel it while it
    // is waiting or counting. The server owns both clocks, so a window in the tray
    // still turns the machine off on time.
    if (seg[0] === 'power-off' && seg[1] === 'arm' && method === 'POST') {
      return sendJson(res, 200, await api.armPowerOff(await readBody(req)));
    }
    if (seg[0] === 'power-off' && seg[1] === 'cancel' && method === 'POST') {
      return sendJson(res, 200, await api.cancelPowerOff());
    }
    // GET|PUT /api/config
    if (seg[0] === 'config') {
      if (method === 'GET') return sendJson(res, 200, await api.getConfig());
      if (method === 'PUT') return sendJson(res, 200, await api.saveConfig(await readBody(req), actorOf(req)));
    }

    // POST /api/power — the cog's Keep PC Awake toggle (the wake lock is global).
    if (seg[0] === 'power' && seg.length === 1 && method === 'POST') {
      return sendJson(res, 200, await api.setPower(await readBody(req)));
    }

    // POST /api/hold — the page is paused (a selection is held, or the operator stopped the
    // run to read) and the timers behind Auto-Answer and unanswered permission cards must not
    // fire while it is. A deadline, renewed by the page: if the page goes away, the hold ends
    // by itself and the automation is back.
    if (seg[0] === 'hold' && seg.length === 1 && method === 'POST') {
      return sendJson(res, 200, await api.setHold(await readBody(req)));
    }

    // The engine: is there a newer one, and do it.
    //   GET  /api/engine/update        what we already know (no network)
    //   POST /api/engine/update/check  ask npm (the operator's click)
    //   POST /api/engine/update        stop, install, start
    if (seg[0] === 'engine' && seg[1] === 'update') {
      if (seg.length === 2 && method === 'GET') return sendJson(res, 200, await api.engineUpdate());
      if (seg[2] === 'check' && method === 'POST') return sendJson(res, 200, await api.checkEngineUpdate());
      if (seg.length === 2 && method === 'POST') return sendJson(res, 200, await api.updateEngine());
    }

    // Synapse's own release. Same shape as the engine's: a cached status, an
    // on-demand check, and an update that stages the zip and closes the app.
    if (seg[0] === 'synapse' && seg[1] === 'update') {
      if (seg.length === 2 && method === 'GET') return sendJson(res, 200, await api.synapseUpdate());
      if (seg[2] === 'check' && method === 'POST') return sendJson(res, 200, await api.checkSynapseUpdate());
      if (seg.length === 2 && method === 'POST') return sendJson(res, 200, await api.updateSynapse());
    }

    // GET /api/models  /api/agents  /api/skills
    // GET /api/providers/health — which local servers are answering right now
    // (the sidebar's Local LLM row), and no cached claim is given when none is up.
    if (seg[0] === 'providers' && seg[1] === 'health' && method === 'GET') {
      return sendJson(res, 200, await api.providerHealth());
    }
    // POST /api/providers/models — ask a provider what it serves (Settings >
    // Providers > Refresh List); it is the only provider call outside a turn.
    if (seg[0] === 'providers' && seg[1] === 'models' && method === 'POST') {
      return sendJson(res, 200, await api.providerModels(await readBody(req)));
    }
    // GET /api/providers/live?id= — the live counter a local server keeps for the
    // turn it is processing. Not a health check, and never a remote provider.
    if (seg[0] === 'providers' && seg[1] === 'live' && method === 'GET') {
      return sendJson(res, 200, await api.providerLive(query?.get('id') || '', { remote: fromLan }));
    }
    if (seg[0] === 'models' && seg.length === 1 && method === 'GET') return sendJson(res, 200, await api.models());
    if (seg[0] === 'skills' && seg.length === 1 && method === 'GET') return sendJson(res, 200, await api.skills());
    if (seg[0] === 'models' && seg[1] === 'cache' && method === 'GET') return sendJson(res, 200, await api.modelCache());
    if (seg[0] === 'models' && seg[1] === 'issues' && seg[2] === 'clear' && method === 'POST') {
      return sendJson(res, 200, await api.clearModelIssues(await readBody(req)));
    }
    if (seg[0] === 'models' && seg[1] === 'reset-asks' && method === 'POST') return sendJson(res, 200, await api.resetModelAsks());
    if (seg[0] === 'models' && seg[1] === 'inspect' && method === 'POST') {
      return sendJson(res, 200, await api.inspectModel(await readBody(req)));
    }
    if (seg[0] === 'agents' && method === 'GET') return sendJson(res, 200, await api.agents());

    // GET /api/pending — permissions, forms and active sessions in one call.
    // `?session=` asks for that session's own forms as well, so the question
    // panel knows what the open session is waiting on.
    if (seg[0] === 'pending' && method === 'GET') {
      return sendJson(res, 200, await api.pending(query?.get('session') || null, { remote: fromLan }));
    }

    // GET /api/permissions?session= — decisions for the permission chip. A page
    // opened after the fact asks here; live ones arrive on the stream.
    if (seg[0] === 'permissions' && seg.length === 1 && method === 'GET') {
      return sendJson(res, 200, await api.permissionDecisions(query?.get('session') || null));
    }

    // GET /api/runs — delegated work in flight (the live path + role cards)
    if (seg[0] === 'runs' && method === 'GET') return sendJson(res, 200, await api.runs({ remote: fromLan }));
    // POST /api/runs/reason — one finished reasoning step, so the trace survives a
    // reload the way its notes already do.
    if (seg[0] === 'runs' && seg[1] === 'reason' && method === 'POST') {
      return sendJson(res, 200, await api.traceReason(await readBody(req)));
    }
    if (seg[0] === 'runs' && seg[1] === 'cancel' && method === 'POST') {
      const body = await readBody(req);
      // A LAN view cannot stop a private project's run by naming its folder (15 Nov).
      if (fromLan && isPrivateDir(String(body?.dir || ''))) return sendJson(res, 404, { error: 'not found' });
      return sendJson(res, 200, await api.cancelRun(body));
    }
    // POST /api/runs/resume — the operator fixed what was refused; a stopped
    // project may take tasks again. Called after a role's model is changed.
    if (seg[0] === 'runs' && seg[1] === 'resume' && method === 'POST') {
      return sendJson(res, 200, await api.resumeRuns(await readBody(req)));
    }

    // GET /api/tools/stats — the tool-call census · POST /api/tools/reset — clear it
    if (seg[0] === 'tools' && seg[1] === 'stats' && method === 'GET') return sendJson(res, 200, await api.toolStats());
    if (seg[0] === 'tools' && seg[1] === 'reset' && method === 'POST') return sendJson(res, 200, await api.clearToolStats());

    // GET /api/tools/probe — case list + last run · POST /api/tools/probe/run
    if (seg[0] === 'tools' && seg[1] === 'probe' && seg[2] === 'run' && method === 'POST') {
      return sendJson(res, 200, await api.runProbe());
    }
    if (seg[0] === 'tools' && seg[1] === 'probe' && method === 'GET') return sendJson(res, 200, await api.probe());

    // /api/protection — the PROHIBITED list Settings edits. Paths are typed in the
    // table; there is no native picker route.
    if (seg[0] === 'protection' && seg.length === 1 && method === 'GET') {
      return sendJson(res, 200, await api.protection());
    }

    // /api/projects...
    if (seg[0] === 'projects') {
      if (seg.length === 1 && method === 'GET') return sendJson(res, 200, await api.projects({ remote: fromLan }));
      if (seg.length === 1 && method === 'POST') return sendJson(res, 200, await api.createProject(await readBody(req)));
      if (seg.length === 2 && seg[1] === 'inspect' && method === 'POST') {
        const body = await readBody(req);
        if (fromLan && isPrivateDir(String(body?.directory || ''))) return sendJson(res, 404, { error: 'not found' });
        return sendJson(res, 200, await api.inspectProjectDir(body));
      }
      if (seg.length === 2 && seg[1] === 'wipe' && method === 'POST') {
        const body = await readBody(req);
        if (fromLan && isPrivateDir(String(body?.directory || ''))) return sendJson(res, 404, { error: 'not found' });
        return sendJson(res, 200, await api.wipeProjectDir(body));
      }
      const projectId = decodeURIComponent(seg[1] || '');
      // One role's model for one project. The project file is the source of truth;
      // the route answers with the whole set.
      if (seg.length === 3 && seg[2] === 'roles' && method === 'POST') {
        return sendJson(res, 200, await api.setProjectRole(projectId, await readBody(req), actorOf(req)));
      }
      if (seg.length === 2 && method === 'PATCH') return sendJson(res, 200, await api.updateProject(projectId, await readBody(req)));
      // What the delete dialog has to show before it asks: the folder, and whether
      // there are deliverables in `bin\` that need their own consent.
      if (seg[2] === 'delete-info' && method === 'GET') return sendJson(res, 200, await api.projectDeleteInfo(projectId));
      // Up or down the rail. The registry order is what the operator arranged.
      if (seg[2] === 'move' && method === 'POST') {
        return sendJson(res, 200, await api.moveProject(projectId, await readBody(req)));
      }
      // Private: the marker lives in the project's own folder (15 Nov).
      if (seg[2] === 'private' && method === 'POST') {
        return sendJson(res, 200, await api.setProjectPrivate(projectId, await readBody(req)));
      }
      // Archive: a registry preference only. The folder, chat, plan and sessions
      // stay exactly where they are.
      if (seg[2] === 'archive' && method === 'POST') {
        return sendJson(res, 200, await api.archiveProject(projectId, await readBody(req)));
      }
      // A new chat keeps the project's plan, document and files and replaces its
      // conversation. Host only: it deletes the conversation's history.
      if (seg.length === 3 && seg[2] === 'new-chat' && method === 'POST') {
        if (fromLan) return sendJson(res, 403, { error: 'starting a new chat is done on the host only' });
        return sendJson(res, 200, await api.newChat(projectId));
      }
      // The project's Single-mode persona. A private project hides it from a LAN
      // view with the rest of its files; a non-private project serves it to
      // either view. The file is inside `.project`, and the save path never logs
      // its contents.
      if (seg[2] === 'persona' && method === 'GET') {
        return sendJson(res, 200, await api.projectPersona(projectId, { remote: fromLan }));
      }
      if (seg[2] === 'persona' && method === 'PUT') {
        return sendJson(res, 200, await api.setProjectPersona(projectId, await readBody(req), { remote: fromLan }));
      }
      if (seg.length === 2 && method === 'DELETE') {
        return sendJson(res, 200, await api.deleteProject(projectId, await readBody(req)));
      }
      if (seg[2] === 'open' && method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 200, await api.openProject(projectId, body?.what === 'cmd' ? 'cmd' : 'browse'));
      }
      // A path named in the chat: open it, or reveal it in its folder. The host
      // owns Explorer, so a remote view may not make this PC open a window.
      if (seg[2] === 'open-path' && method === 'POST') {
        if (fromLan) return sendJson(res, 403, { error: 'opening a file is done on the host only' });
        return sendJson(res, 200, await api.openProjectPath(projectId, await readBody(req)));
      }
    }

    // /api/sessions... — the engine's word for a chat. The only creation route
    // left is "make this project's chat"; renaming and deleting a chat are gone
    // with the session list (a project's chat is the project).
    if (seg[0] === 'sessions') {
      if (seg.length === 1 && method === 'POST') {
        const body = await readBody(req);
        // No session in a private project is created for a LAN view (15 Nov).
        if (fromLan && isPrivateDir(await api.projectDirectory(String(body?.projectId || '')))) {
          return sendJson(res, 404, { error: 'not found' });
        }
        return sendJson(res, 200, await api.createSession(body));
      }
      const sessionId = decodeURIComponent(seg[1] || '');
      if (seg[2] === 'model' && method === 'POST') return sendJson(res, 200, await api.switchModel(sessionId, await readBody(req)));
      if (seg[2] === 'messages' && method === 'GET') {
        const cursor = new URL(req.url, 'http://localhost').searchParams.get('cursor') || '';
        return sendJson(res, 200, await api.messages(sessionId, { cursor }));
      }
      if (seg[2] === 'plan' && method === 'GET') return sendJson(res, 200, await api.plan(sessionId));
      if (seg[2] === 'auto' && method === 'POST') return sendJson(res, 200, await api.setAuto(sessionId, await readBody(req)));
      // The four automation switches: Keep Building, Auto-Permissions,
      // Auto-Answer and Auto-Shutdown. One body carries a `patch`, so the page
      // sends only what moved and always gets the whole set back.
      if (seg[2] === 'automation' && method === 'POST') {
        const body = await readBody(req);
        // Only the page may turn Auto-Shutdown on. It marks every request with this
        // header; a test or a script does not, so it can only turn the switch off.
        const ui = req.headers['x-synapse-ui'] === '1';
        return sendJson(res, 200, await api.setAutomation(sessionId, body, { ui }));
      }
      // The old single switch, still served: it maps onto the two it became.
      if (seg[2] === 'full-auto' && method === 'POST') {
        return sendJson(res, 200, await api.setFullAuto(sessionId, await readBody(req)));
      }
      // A message can carry attachments, which travel as base64 — 8 MB of file is
      // 11 MB of JSON. Measured 25 Oct: an ordinary screenshot was refused with
      // "request body too large" and the operator saw a toast that vanished.
      if (seg[2] === 'messages' && method === 'POST') {
        return sendJson(res, 200, await api.sendMessage(sessionId, await readBody(req, MESSAGE_BODY_LIMIT), actorOf(req), { remote: fromLan }));
      }
      // Delete the last exchange. This changes only the conversation: the files,
      // plan and worker sessions stay. A remote view may read the chat but not
      // rewrite its history.
      if (seg[2] === 'remove-last' && method === 'POST') {
        if (fromLan) return sendJson(res, 403, { error: 'removing a message is done on the host only' });
        return sendJson(res, 200, await api.removeLastExchange(sessionId));
      }
      // POST /api/sessions/{id}/steer — guidance into work already running. The
      // engine reads it at the next step boundary; Stop is still the hard stop.
      if (seg[2] === 'steer' && method === 'POST') {
        return sendJson(res, 200, await api.steer(sessionId, await readBody(req, MESSAGE_BODY_LIMIT), actorOf(req)));
      }
      // DELETE /api/sessions/{id}/steer/{inboxID} — withdraw a steer the model has not read.
      // The engine's inbox delete is a no-op once delivered, so a 200 means "asked", not
      // "guaranteed": the page keeps the line if the echo arrives afterwards.
      if (seg[2] === 'steer' && seg[3] && method === 'DELETE') {
        return sendJson(res, 200, await api.cancelSteer(sessionId, decodeURIComponent(seg[3])));
      }
      if (seg[2] === 'interrupt' && method === 'POST') return sendJson(res, 200, await api.interrupt(sessionId));
      // POST /api/sessions/{id}/stop — the first Stop: finish the step, then end.
      // The second Stop is still /interrupt.
      if (seg[2] === 'stop' && method === 'POST') return sendJson(res, 200, await api.stop(sessionId));
      // POST /api/sessions/{id}/download/stop - stop one running download with the
      // operator's reason. The reason is required; the model is told what it was.
      if (seg[2] === 'download' && seg[3] === 'stop' && method === 'POST') {
        return sendJson(res, 200, await api.stopDownload(sessionId, await readBody(req), actorOf(req)));
      }
      // POST /api/sessions/{id}/compact — discard the conversation, leave a
      // handover, start a fresh one. Slow by nature (the engine summarises), so
      // the client shows "Compacting…" and this answer arrives when it is done.
      if (seg[2] === 'compact' && method === 'POST') {
        return sendJson(res, 200, await api.compactSession(sessionId));
      }
      if (seg[2] === 'permission' && method === 'POST') {
        return sendJson(res, 200, await api.permission(sessionId, await readBody(req), actorOf(req)));
      }
      if (seg[2] === 'forms' && seg[4] === 'reply' && method === 'POST') {
        return sendJson(res, 200, await api.replyForm(sessionId, decodeURIComponent(seg[3] || ''), await readBody(req), actorOf(req)));
      }
    }

    sendJson(res, 404, { error: `No route for ${method} ${pathname}` });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const address = addressOf(req);
    try {
      // The login page is the only thing a remote browser may see before it has
      // the token. Everything else — API and static UI alike — needs the cookie.
      if (pathname === '/login') return handleLogin(req, res, url.searchParams);
      if (!isLoopback(address)) {
        if (!remote?.enabled()) return denyRemote(res, 'Remote access is off on this PC.');
        if (!isPrivateAddress(address)) return denyRemote(res, 'Remote access is limited to the local network.');
        const cookies = parseCookies(req.headers.cookie);
        if (!tokenMatches(cookies[REMOTE_COOKIE], remote.token)) {
          if (pathname.startsWith('/api/')) return sendJson(res, 401, { error: 'remote access requires the link from the host PC' });
          res.writeHead(302, { location: '/login' });
          return res.end();
        }
      }
      if (pathname.startsWith('/api/')) {
        return await handleApi(req, res, pathname, url.searchParams, { fromLan: !isLoopback(address) });
      }
      return serveStatic(res, pathname);
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) app.error(`${req.method} ${pathname}: ${err.message}`);
      if (!res.headersSent) sendJson(res, status, { error: err.message, ...(err.busy ? { busy: err.busy } : {}) });
      else res.end();
    }
  });
  // A sign-in ask waits for the operator, and they may take an hour: no request timeout.
  // The default is five minutes, which would cut the answer off mid-wait.
  server.requestTimeout = 0;


  const listen = (host) => new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('error', onError);
      reject(err);
    };
    server.once('error', onError);
    server.listen(config.server.port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });

  /**
   * Move the listener between loopback and the LAN. Closing the old server would
   * otherwise wait for the SSE connections, which never end on their own, so the
   * sockets are closed first; browsers reconnect. The API answers before this is
   * called, so the switch's own response is already delivered.
   */
  const relisten = async (host) => {
    if (!server.listening) return listen(host);
    await new Promise((resolve) => {
      server.close(() => resolve());
      try { server.closeAllConnections?.(); } catch { /* Node without it: close still runs */ }
    });
    return listen(host);
  };

  return {
    server,
    broadcast,
    listen,
    relisten,
    close: () => new Promise((resolve) => {
      for (const res of sseClients.keys()) { try { res.end(); } catch { /* ignore */ } }
      sseClients.clear();
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
      server.close(() => resolve());
    }),
  };
}
