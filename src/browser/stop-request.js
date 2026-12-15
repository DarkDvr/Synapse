// The operator's Stop With Reason on a running download.
//
// The page and the browser tool run in two different processes: the request is
// answered by the API in the server, while the download is held open by the
// SynaBrowse MCP server. One small file in data\browser\stop is the hand-off:
// the API writes the operator's sentence for that project; the browser server
// takes it while it waits for the bytes and cancels the download with it. The
// file is deleted by whoever reads it, and an old one is ignored, so a request
// can never stop a later download.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, normDir } from '../paths.js';

const STOP_DIR = path.join(DATA_DIR, 'browser', 'stop');
const STALE_MS = 60_000;

function fileFor(dir) {
  const key = normDir(dir);
  if (!key) return null;
  const digest = crypto.createHash('sha1').update(key).digest('hex');
  return path.join(STOP_DIR, `${digest}.json`);
}

/** Write the request. Empty reasons are refused: a download is never stopped without one. */
export function writeDownloadStop(dir, { reason = '', downloadId = '', callId = '' } = {}) {
  const file = fileFor(dir);
  const why = String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!file || !why) return null;
  const rec = {
    reason: why,
    downloadId: String(downloadId || '').replace(/[\r\n]/g, ' ').trim().slice(0, 120),
    callId: String(callId || '').replace(/[\r\n]/g, ' ').trim().slice(0, 160),
    at: Date.now(),
  };
  fs.mkdirSync(STOP_DIR, { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(rec)}\n`, 'utf8');
  fs.renameSync(temp, file);
  return rec;
}

/** Take the request, if one is waiting. It is consumed once. */
export function takeDownloadStop(dir) {
  const file = fileFor(dir);
  if (!file) return null;
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
    fs.rmSync(file, { force: true });
  } catch {
    // No request file, or another poll took it: the next poll asks again.
    return null;
  }
  try {
    const rec = JSON.parse(raw);
    if (!rec || typeof rec !== 'object') return null;
    const reason = String(rec.reason || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    const at = Number(rec.at) || 0;
    if (!reason || !at || Date.now() - at > STALE_MS) return null;
    return {
      reason,
      downloadId: String(rec.downloadId || ''),
      callId: String(rec.callId || ''),
      at,
    };
  } catch {
    // A half-written file is not a reason: ignore it rather than stop a download.
    return null;
  }
}
