// The post that says this chat's turn is waiting for a local model server.
//
// A message sent while another project holds PolyStrata is not refused any more: it
// joins the server's queue. It is also not a user post yet — nothing has reached the
// engine, and a post that looks sent but is not in the transcript is the bug that
// erased it on the next switch (20 Nov). So the chat says what is actually true, in
// the harness's own voice: this turn is waiting, that other one has the server, and
// this starts when it ends. It is drawn from the server's queue, which is why it
// survives switching projects and closing the page.
import { esc, fileChip, hhmm } from './format.js';
import { tasksAheadSentence } from './resource-wait.js';

/**
 * The operator's own message while it sits in the local server's queue.
 *
 * It is their words and attachments, marked queued — not a sent message and not
 * a harness report. The server's queued ledger supplies it, so switching chats or
 * reloading does not make it disappear.
 */
function queuedMessageHtml(queued) {
  if (!queued || typeof queued !== 'object') return '';
  const text = typeof queued.text === 'string' ? queued.text : '';
  const files = (Array.isArray(queued.files) ? queued.files : [])
    .map((f) => ({
      name: String(f?.name || 'attachment'),
      mime: String(f?.mime || ''),
      ...(f?.path ? { path: String(f.path) } : {}),
    }))
    .filter((f) => f.name);
  if (!text && !files.length) return '';
  const at = Number(queued.at) || 0;
  const stamp = at ? `<span class="msg-time">${esc(hhmm(at))}</span>` : '';
  const chips = files.length
    ? `<span class="msg-files">${files.map((f) => fileChip(f, { src: f.path || '' })).join('')}</span>`
    : '';
  return `<div class="msg user is-queued" data-msg="user" data-queued-post="1"><div class="msg-body">
      <div class="msg-head"><span class="msg-role">You</span><span class="msg-head-right"><span class="msg-queue-state" title="Saved and queued. It will be sent when this chat's turn can start.">queued</span>${stamp}</span></div>
      ${text ? `<div class="msg-text">${esc(text)}</div>` : ''}${chips}
    </div></div>`;
}

export function waitPostHtml(lease, resourceWait = null, localQueued = null) {
  const wait = lease?.waiting;
  const queuedHtml = queuedMessageHtml(lease?.queued || localQueued);
  let serverHtml = '';
  // A local-model turn now reserves its machine-wide place at send time. Its
  // resource wait already describes this exact request (including the active
  // holder ahead), so do not stack a second "waiting for the local server" node.
  if (wait && !resourceWait?.waiting) {
    const server = String(wait.server || lease?.held?.server || '').trim() || 'The local server';
    const holder = String(wait.holder || lease?.held?.holder || '').trim();
    const ahead = Array.isArray(lease?.ahead) ? lease.ahead.filter(Boolean) : [];
    // "VPA has it" is only the truth when this turn is next. With two more projects in
    // front of it the post has to say so, or it promises a start that is three turns
    // away (21 Nov, their question).
    let sentence;
    if (!ahead.length) {
      sentence = holder
        ? `${holder} has ${server}. This chat's turn starts when that turn ends.`
        : `${server} is busy with another turn. This chat's turn starts when it ends.`;
    } else {
      const names = ahead.slice(0, 3).join(', then ') + (ahead.length > 3 ? `, then ${ahead.length - 3} more` : '');
      sentence =
        `${server} is busy — ${ahead.length} ${ahead.length === 1 ? 'turn is' : 'turns are'} ahead of this one ` +
        `(${names}). This chat's turn starts after them.`;
    }
    serverHtml = waitingHtml('waiting for the local server', sentence);
  }

  const resources = resourceWait?.waiting;
  if (!resources) return `${queuedHtml}${serverHtml}`;
  const label = String(resources.resourcesLabel || (resources.resources || []).join(' + ')).trim() || 'machine resources';
  const ahead = Array.isArray(resourceWait?.ahead) ? resourceWait.ahead.filter(Boolean) : [];
  const names = { ram: 'RAM', vram: 'VRAM', screen: 'screen', input: 'keyboard and mouse' };
  const ids = resources.resources || [];
  const parts = ids.map((id) => names[id]).filter(Boolean);
  const wanted = parts.length > 1
    ? (ids.includes('screen') && ids.includes('input') && ids.length === 2
      ? 'screen, keyboard and mouse'
      : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`)
    : parts[0] || label.replace(/\s*\+\s*/g, ' and ');
  const sentence =
    `Your request needs host PC's ${wanted}, so it was placed in queue until resources become available.` +
    tasksAheadSentence(resourceWait);
  return `${queuedHtml}${serverHtml}${waitingHtml(`waiting for ${label}`, sentence)}`;
}

function waitingHtml(role, sentence) {
  return `<div class="msg harness msg-wait" data-wait-post="1"><div class="msg-body">
        <span class="msg-role">Synapse · ${esc(role)}</span>
        <span class="msg-wait-note">${esc(sentence)}</span>
      </div></div>`;
}
