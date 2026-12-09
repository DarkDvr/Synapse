//
// ComfyUI's own socket, for the one thing the transcript cannot show: how far the render
// has got. The renderer pushes `progress` {value, max, node} to the client that queued the
// prompt, and our renders queue with `client_id: "synapse-imagegen"` — so a socket with that
// same id hears the sampler's own counter (measured on ComfyUI 0.37.4, 9 Dec).
//
// No dependency, so this is the handshake and the frames an RFC 6455 client needs and
// nothing else: text frames, ping/pong, close, no extensions, no fragmentation reassembly
// beyond concatenating continuation frames.
import crypto from 'node:crypto';
import http from 'node:http';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** One client frame: every frame from a client is masked. */
export function encodeFrame(text, opcode = 0x1) {
  const payload = Buffer.from(String(text ?? ''), 'utf8');
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | opcode, 0x80 | len]) : null;
  let start;
  if (head) {
    start = Buffer.concat([head, Buffer.alloc(4)]);
  } else if (len < 65536) {
    const b = Buffer.alloc(4);
    b[0] = 0x80 | opcode;
    b[1] = 0x80 | 126;
    b.writeUInt16BE(len, 2);
    start = Buffer.concat([b, Buffer.alloc(4)]);
  } else {
    const b = Buffer.alloc(10);
    b[0] = 0x80 | opcode;
    b[1] = 0x80 | 127;
    b.writeBigUInt64BE(BigInt(len), 2);
    start = Buffer.concat([b, Buffer.alloc(4)]);
  }
  // The mask key sits right after the length; the payload is xored with it.
  const maskAt = start.length - 4;
  const mask = crypto.randomBytes(4);
  mask.copy(start, maskAt);
  const body = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) body[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([start, body]);
}

/**
 * Read what is complete in `buffer`.
 *
 * Returns the messages that arrived whole and the bytes of a frame still in flight, so the
 * caller can keep a partial frame across TCP reads. Server frames are never masked.
 */
export function decodeFrames(buffer, { maxPayload = 4 * 1024 * 1024 } = {}) {
  const messages = [];
  let at = 0;
  let text = '';
  let textOpcode = 0;
  while (at + 2 <= buffer.length) {
    const b0 = buffer[at];
    const b1 = buffer[at + 1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let cursor = at + 2;
    if (len === 126) {
      if (cursor + 2 > buffer.length) break;
      len = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (len === 127) {
      if (cursor + 8 > buffer.length) break;
      const big = buffer.readBigUInt64BE(cursor);
      len = Number(big);
      cursor += 8;
    }
    if (len > maxPayload) {
      // A frame this page will never want is a reason to drop the buffer, not to grow it.
      return { messages: [{ type: 'close', code: 1009, reason: 'too large' }], rest: Buffer.alloc(0) };
    }
    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + len > buffer.length) break;
    const mask = masked ? buffer.subarray(cursor, cursor + 4) : null;
    cursor += maskLen;
    const payload = Buffer.from(buffer.subarray(cursor, cursor + len));
    if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
    cursor += len;
    at = cursor;
    if (opcode === 0x8) {
      messages.push({ type: 'close', code: payload.length >= 2 ? payload.readUInt16BE(0) : 1000, reason: payload.subarray(2).toString('utf8') });
      text = '';
      textOpcode = 0;
      continue;
    }
    if (opcode === 0x9) {
      messages.push({ type: 'ping', payload });
      continue;
    }
    if (opcode === 0xa) continue;
    // Text and continuation: one message, however many frames carried it.
    if (opcode === 0x1 || opcode === 0x2) {
      text = payload.toString('utf8');
      textOpcode = opcode;
    } else if (opcode === 0x0) {
      text += payload.toString('utf8');
    }
    if (fin && textOpcode) {
      messages.push({ type: textOpcode === 0x1 ? 'text' : 'binary', text, payload: Buffer.from(text) });
      text = '';
      textOpcode = 0;
    }
  }
  return { messages, rest: Buffer.from(buffer.subarray(at)) };
}

/**
 * One socket to the renderer, reconnecting while the caller wants it.
 *
 * `onEvent` gets ComfyUI's own JSON frames, decoded; a frame that is not JSON is passed as
 * `{type: 'unparsed', text}` so a caller can log it rather than crash. Nothing is sent to
 * the renderer except pongs and the close.
 */
export function openComfySocket({ baseURL, clientId = 'synapse-imagegen', onEvent = () => {}, log = null, retryMs = 3000 } = {}) {
  let stopped = false;
  let socket = null;
  let retry = 0;
  let buffer = Buffer.alloc(0);

  const url = String(baseURL || '').replace(/\/+$/, '');
  if (!url || !/^https?:\/\//i.test(url)) return { stop() {} };
  const target = new URL(url);
  target.protocol = target.protocol === 'https:' ? 'wss:' : 'ws:';
  target.pathname = `${target.pathname.replace(/\/+$/, '')}/ws`;
  target.search = `?clientId=${encodeURIComponent(clientId)}`;

  const schedule = () => {
    if (stopped) return;
    retry = Math.min(retryMs * 2, 30_000);
    setTimeout(connect, retry);
  };

  function connect() {
    if (stopped) return;
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      hostname: target.hostname,
      port: target.port || 80,
      path: `${target.pathname}${target.search}`,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
      },
    });
    req.on('upgrade', (res, net, head) => {
      const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
      if (res.headers['sec-websocket-accept'] !== accept) {
        net.destroy();
        schedule();
        return;
      }
      retry = 0;
      socket = net;
      buffer = head?.length ? Buffer.from(head) : Buffer.alloc(0);
      log?.info?.(`image tool: listening to the renderer's progress`);
      net.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        const { messages, rest } = decodeFrames(buffer);
        buffer = rest;
        for (const message of messages) {
          if (message.type === 'ping') {
            try {
              net.write(encodeFrame('', 0xa));
            } catch { /* the socket is going; the close handler reconnects */ }
            continue;
          }
          if (message.type === 'close') {
            try {
              net.end();
            } catch { /* already gone */ }
            return;
          }
          let event = null;
          try {
            event = JSON.parse(message.text);
          } catch {
            // A frame that is not JSON is still a fact: it is passed on as text rather
            // than dropped, and the caller decides what to do with it.
            event = { type: 'unparsed', text: String(message.text || '').slice(0, 200) };
          }
          try {
            onEvent(event);
          } catch (err) {
            log?.warn?.(`image tool: a progress event was dropped: ${err.message}`);
          }
        }
      });
      net.on('error', () => {});
      net.on('close', () => {
        socket = null;
        schedule();
      });
    });
    req.on('error', () => schedule());
    req.end();
  }

  connect();
  return {
    stop() {
      stopped = true;
      try {
        socket?.end();
      } catch { /* nothing to close */ }
      socket = null;
    },
  };
}
