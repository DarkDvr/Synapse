// The post that says this chat's turn is waiting for a local model server.
//
// A message sent while another project holds PolyStrata is not refused any more: it
// joins the server's queue. It is also not a user post yet — nothing has reached the
// engine, and a post that looks sent but is not in the transcript is the bug that
// erased it on the next switch (20 Nov). So the chat says what is actually true, in
// the harness's own voice: this turn is waiting, that other one has the server, and
// this starts when it ends. It is drawn from the server's queue, which is why it
// survives switching projects and closing the page.
import { esc } from './format.js';

export function waitPostHtml(lease, resourceWait = null) {
  const wait = lease?.waiting;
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
  if (!resources) return serverHtml;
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
  const room = Number(
    resourceWait?.tasksAhead ??
      ((resourceWait?.aheadCount ?? ahead.length) + (String(resources.holder || '').trim() ? 1 : 0)),
  ) || 0;
  const sentence =
    `Your request needs host PC's ${wanted}, so it was placed in queue until resources become available. ` +
    `Tasks ahead of you: ${Math.max(0, room)}.`;
  return `${serverHtml}${waitingHtml(`waiting for ${label}`, sentence)}`;
}

function waitingHtml(role, sentence) {
  return `<div class="msg harness msg-wait" data-wait-post="1"><div class="msg-body">
        <span class="msg-role">Synapse · ${esc(role)}</span>
        <span class="msg-wait-note">${esc(sentence)}</span>
      </div></div>`;
}
