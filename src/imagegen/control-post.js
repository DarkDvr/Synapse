// Long-lived local POSTs for tool → harness operations: the operator's permission
// card and a place in the RAM/VRAM queue. Built-in fetch applies undici's
// five-minute headers timeout even when given a longer AbortSignal, cutting a
// legitimately queued request off with "fetch failed". Node's http request has
// no response timeout when it is left at zero, while still honouring the
// caller's explicit deadline or cancellation.
import http from 'node:http';

export function postLongJson(url, body, { signal } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (err) {
      reject(err);
      return;
    }
    const raw = JSON.stringify(body ?? {});
    const req = http.request(
      target,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) },
        signal,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (text.length < 2 * 1024 * 1024) text += chunk;
        });
        res.on('end', () => resolve({ ok: Boolean(res.statusCode >= 200 && res.statusCode < 300), status: res.statusCode, text }));
        res.on('error', reject);
      },
    );
    // Several queued projects can keep the response open for hours. Only the
    // caller's signal ends the wait; socket inactivity itself is not a timeout.
    req.setTimeout(0);
    req.on('error', reject);
    req.end(raw);
  });
}

/** A socket/fetch error with its system code kept for the operator's logs. */
export function postError(err) {
  const cause = err?.cause || err;
  const detail = cause?.code && !String(err?.message || '').includes(cause.code) ? ` (${cause.code})` : '';
  return `${err?.message || String(err)}${detail}`;
}
