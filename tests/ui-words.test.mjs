// The UI has no session concept (27 Oct).
//
// The engine still has sessions — that is its word for the thing Synapse shows
// as a project's chat — but the product does not. This is a guard against the
// old vocabulary creeping back into a label, a dialog or a control: the operator
// asked for it to be cleansed, and a rule that is only in a document is a rule
// that comes back. Internal identifiers (`state.sessionId`, `view: 'session'`)
// are deliberately not matched: they are the engine's id and a comment is not UI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileChip, displayName, toolTarget } from '../web/format.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
// The page is several modules now (app.js plus the ones that left it), so "the page
// says" reads them all: a move must not read as a deletion.
const ui = () =>
  [
    'web/app.js',
    'web/format.js',
    'web/settings-panes.js',
    'web/settings-form.js',
    'web/ui-prefs.js',
    'web/traces.js',
    'web/run-view.js',
    'web/chat-scroll.js',
    'web/chat-notes.js',
    'web/rate-view.js',
    'web/providers.js',
    'web/provider-list.js',
    'web/transcript.js',
    'web/composer.js',
    'web/toast.js',
    'web/model-picker.js',
    'web/run-menu.js',
    'web/mode.js',
  ]
    .map(read)
    .join('\n');

// The UI contract is one subject, so it runs as eight groups rather than fifty-two
// separately registered cases. Every case keeps its own name in a failure; the
// assertions are unchanged (16 Nov, test audit).
const contracts = [];
const contract = (name, fn) => { contracts.push({ name, fn }); };

contract('index.html says nothing about sessions or General', () => {
  const html = read('web/index.html');
  assert.doesNotMatch(html, /session/i, 'the page shell must not name sessions');
  assert.doesNotMatch(html, /\bGeneral\b/, 'General is gone');
});

contract('the old session controls and wording are gone from app.js', () => {
  const js = read('web/app.js');
  for (const needle of [
    'New Session',
    'Sessions Still Inside',
    'TBD_TITLE',
    'Could not create a session',
    'Where new sessions run',
    'delete the session',
  ]) {
    assert.equal(js.includes(needle), false, `app.js still contains: ${needle}`);
  }
  // A General tab is allowed again as of 2 Nov — the operator asked for one to hold
  // the interface's own settings — but it must be a *pane with a job*, not the old
  // placeholder that was retired. A tab that names itself and shows nothing is the
  // thing this file used to guard against.
  assert.match(ui(), /function settingsGeneral\(c\)\s*\{/);
  assert.match(ui(), /setSlider\(c, 'Chat Text Size', 'ui\.chatTextPx'/);
});

contract('the dead session-row styles are gone from the stylesheet', () => {
  const css = read('web/synapse.css');
  for (const needle of ['.tree-row.session', '.tree-caret', '.tree-project-body', '.tree-sessions', '.tree-add-row', '.tree-rename']) {
    assert.equal(css.includes(needle), false, `synapse.css still contains: ${needle}`);
  }
});

// Phase 5 removed the function but left the project menu calling it, so Delete…
// threw instead of asking. The menu is only as good as the handler behind it.
contract('the project menu’s Delete is wired to a client path that exists', () => {
  // 7 Nov: the menu is its own module.
  const js = read('web/project-menu.js');
  assert.match(js, /data-menu-action="delete"/);
  assert.match(js, /async function removeProject\(id\)/);
  assert.match(js, /function recycleReason\(/);
  assert.match(js, /api\('DELETE', `\/api\/projects\//);
});

contract('a refused delete says why and does not cost the chat', () => {
  const js = read('web/project-menu.js');
  const start = js.indexOf('export async function removeProject');
  const end = js.indexOf('export function recycleReason', start);
  const fn = js.slice(start, end);
  const close = fn.indexOf('wired.showNothing();');
  const del = fn.indexOf("await api('DELETE'");
  assert.ok(close > -1 && close < del, 'the chat is closed before the delete is requested, not after');
  assert.match(fn, /openError\('Could Not Delete The Project', recycleReason\(err\.message\)\)/, 'a refused delete is shown');
});

contract('a permission chip is keyed by the tool call, never the request', () => {
  const js = read('web/app.js');
  assert.match(js, /permissionDecisions\?\.set\(decided\.toolCallId/);
  assert.doesNotMatch(js, /permissionDecisions\?\.set\(decided\.requestId/);
});

// 30 Oct: a card "disappeared before I could answer". The one click that can
// answer a card by accident is the one that also wakes the window — but only a
// card that appeared under the pointer. A card that has been waiting has been
// read, and a click on it answers at once; the guard is the fresh card, not every
// click after focus.
contract('the click that wakes the window cannot answer a fresh permission card', () => {
  const js = read('web/app.js');
  assert.match(js, /function wakeClick\(e, requestId\)/);
  // Allow/Reject, Stop Run, and Reject With Reason all guard.
  assert.equal((js.match(/if \(wakeClick\(e, /g) || []).length, 3, 'all three card actions guard');
  assert.match(js, /state\.permSeen/, 'the card birth time is remembered');
  assert.match(js, /Date\.now\(\) - seen >= 2000/, 'an older card is answered at once');
  assert.doesNotMatch(js, /That click only brought the window forward/, 'the toast is gone');
  assert.match(js, /addEventListener\('focus', \(\) => \{ state\.focusAt = Date\.now\(\); \}\)/);
});

contract('a file chip is one function, and its source says where the picture is', () => {
  // A message's own bytes, a file in the project (a kept attachment, a steer's
  // picture), or no picture at all — one chip, three sources (7 Nov).
  const attached = fileChip({ name: 'shot.png', mime: 'image/png' }, { msgId: 'msg_1', index: 2 });
  assert.match(attached, /class="chat-image" data-msg="msg_1" data-file="2"/);
  assert.doesNotMatch(attached, /\btitle=/, 'a picture with a preview has no native tooltip');
  const saved = fileChip({ name: 'shot.png', mime: 'image/png' }, { src: '.project/attachments/shot.png' });
  assert.match(saved, /class="chat-image" data-src="\.project\/attachments\/shot\.png"/);
  assert.doesNotMatch(saved, /\btitle=/, 'a picture with a preview has no native tooltip');
  const plain = fileChip({ name: 'notes.txt', mime: 'text/plain' });
  assert.match(plain, /class="chat-image is-file"/);
  assert.match(plain, />TXT</, 'the tag is the extension');
  assert.match(plain, /title="notes\.txt"/, 'a file without a preview keeps its title');
  // 2 Dec: an attachment's name carries the second it was sent, so two days' pic1.png
  // cannot be confused on disk. The chip shows the name the operator typed; the title
  // carries the name on disk, which is the one an agent will quote back.
  const stamped = fileChip({ name: 'pic1_2026-12-02-15-56-27.png', mime: 'image/png' });
  assert.match(stamped, /<span class="chat-image-name">pic1<\/span>/, 'the chip shows the name alone, without the type the tag carries');
  assert.match(stamped, /title="pic1_2026-12-02-15-56-27\.png"/, 'the title carries the name on disk');
  assert.match(
    fileChip({ name: 'pic1_2026-12-02-15-56-27_2.png', mime: 'image/png' }),
    /<span class="chat-image-name">pic1_2<\/span>/,
    'a second file of the same name keeps its number',
  );
});

contract('both image tools show their prompt as the row target', () => {
  for (const name of ['imagegen', 'imagegen_create', 'imagegen_edit']) {
    assert.equal(
      toolTarget({ name, input: { images: ['.project/art/base.png', '.project/art/ref.png'], prompt: 'keep <image1> as it is' } }),
      'keep <image1> as it is',
      `${name} did not show its prompt`,
    );
  }
});

contract('the stamp is stripped for the eye, and only when it is a stamp', () => {
  assert.equal(displayName('pic1_2026-12-02-15-56-27.png'), 'pic1.png');
  assert.equal(displayName('mock-settings_2026-12-02-15-41-22.html'), 'mock-settings.html');
  assert.equal(displayName('pic1_2026-12-02-15-56-27_2.png'), 'pic1_2.png');
  // A date that is not a stamp is part of the operator's name, and stays.
  assert.equal(displayName('report-2026-12.pdf'), 'report-2026-12.pdf');
  assert.equal(displayName('pic1.png'), 'pic1.png');
});

contract('an attached picture uses the same chip as a picture the model shows', () => {
  const js = ui();
  // One chip function, three places it is drawn: a message, a model's answer and a
  // steer's picture (7 Nov). The steer's bytes are a file in the project, so its
  // chip names the path and `/api/image` reads it — the same chip, not a second one.
  assert.match(js, /export function fileChip\(/);
  assert.match(js, /class="chat-image" data-msg=/);
  assert.match(js, /class="chat-image" data-src=/);
  assert.match(js, /fileChip\(f, \{ src: f\.path \}\)/, 'a steer shows its picture');
  assert.match(js, /function attachmentImage\(/);
  assert.match(js, /attachmentImage\(message, Number\(chip\.dataset\.file/);
});

contract('a sent message can be put back in the composer', () => {
  const js = ui();
  assert.match(js, /data-reuse-msg/);
  assert.match(js, /function reuseMessage\(messageId\)/);
  assert.match(js, /function messageAttachments\(message\)/);
  assert.match(read('web/synapse.css'), /\.msg-reuse\s*\{/);
});

contract('a You message gives the speaker its own line', () => {
  const js = ui();
  const css = read('web/synapse.css');
  assert.match(js, /class="msg-head"/, 'the post has no header row');
  assert.match(css, /\.msg\.user \.msg-body\s*\{[^}]*display: block/, 'the post is not a block');
  assert.match(css, /\.msg\.user \.msg-head\s*\{[^}]*display: flex/, 'the header is not its own row');
  assert.match(css, /\.msg\.user \.msg-head-right\s*\{[^}]*margin-left: auto/, 'the time and Reuse are not at the right');
  assert.match(css, /\.msg\.user \.msg-text\s*\{[^}]*display: block/, 'the sentence does not start below');
  // The old row is gone: the point is to stop solving baseline alignment at every
  // chat size (26 Nov).
  assert.doesNotMatch(css, /\.msg\.user \.msg-body\s*\{[^}]*display: flex/);
});

contract('the attachment budget is total size, with a count sanity cap', () => {
  const js = ui();
  assert.match(js, /ATTACH_TOTAL_BYTES = 48 \* 1024 \* 1024/);
  assert.match(js, /ATTACH_MAX_COUNT = 24/);
  assert.match(js, /\.attach-total|attach-total/);
});

// 4 Nov: a steer only appeared once the engine had delivered it, which can be
// minutes. The page paints the operator's own sentence at once, and keeps it
// until the transcript carries it.
contract('a steer is on screen before the engine echoes it', () => {
  const js = ui();
  assert.match(js, /local-steer-/);
  // 9 Dec: the painted copy lives in its own overlay list, not in the message merge, so
  // it can only ever be drawn at the end.
  assert.match(js, /steer\.pending\.push\(post\)/);
  // A file-only steer is the marker with no trailing sentence, which is the form
  // the engine echoes back; a spoken one keeps its words.
  // The marker carries the page's own clock; the server stamps its own when it sends, and
  // the echo is matched on the sentence, not on the stamp (12 Dec).
  assert.match(js, /\[steer \$\{new Date\(\)/);
  assert.match(js, /pending: true/, 'the post starts pending so it can breathe until read');
});

// 4 Nov: the answer box behind "Something Else" is prose. Enter is a newline and
// Ctrl+Enter sends, the same as the chat composer; every other ask field keeps
// Enter-to-move-on.
contract('Something Else answers like the chat: Enter newline, Ctrl+Enter sends', () => {
  // 6 Nov: the field is drawn by ./ask-panel.js; its key and click handlers are wired
  // in app.js, so the rule is read across both.
  const js = read('web/ask-panel.js') + read('web/app.js');
  assert.match(js, /<textarea class="ask-input ask-other-text"/);
  assert.match(js, /closest\?\.\('\.ask-other-text'\)/);
  assert.match(js, /e\.ctrlKey \|\| e\.metaKey/);
  const css = read('web/synapse.css');
  assert.match(css, /\.ask-opt \.ask-other-text/);
  assert.match(css, /field-sizing: content/);
});

// 4 Nov: the wake lock. Settings owns both halves; the cog has only the master.
contract('Keep PC Awake is in Settings and the cog, with the monitor as the second half', () => {
  const js = ui();
  assert.match(js, /'Keep PC Awake'/);
  assert.match(js, /'Also Keep The Monitor On'/);
  assert.match(js, /async function togglePower/);
  assert.match(js, /\/api\/power/);
  const html = read('web/index.html');
  assert.match(html, /id="run_keepAwake"/);
  assert.match(html, /data-power="keepAwake"/);
});

// 4 Nov: a provider that reports `reasoning: 0` while writing reasoning must not be
// described as "0% was reasoning" — the header uses the same truth as the body.
contract('the run header does not claim 0% reasoning when it was not split', () => {
  const src = read('src/runs.js');
  assert.match(src, /tokens \(\$\{thinkNote\(context\)\}\)/);
  assert.doesNotMatch(src, /% was reasoning/);
});

// 4 Nov: a role card shows Blocked only while the harness is actually stuck on the
// task — not for an old blocker the role has worked past, and not during the
// Architect's own turn.
contract('a role is only Blocked while the plan is genuinely stuck', () => {
  // 7 Nov: the cards' activity moved to ./live-runs.js.
  const js = read('web/live-runs.js');
  assert.match(js, /const blocked = blockedTasks\.length > 0 && !archBusy && !run && !anyReady;/);
  assert.match(js, /const stuck = blockedTasks\[0\];/);
});

// 4 Nov: the PROHIBITED list is a table — the path, a Write box, a Read box, and
// a delete button that is disabled for the ones Synapse ships.
contract('Prohibited is a table with a Write and a Read box per row', () => {
  const js = ui();
  assert.match(js, /id: 'prohibited', label: 'Prohibited'/);
  assert.match(js, /function settingsProhibited/);
  assert.match(js, /data-prot-write=/);
  assert.match(js, /data-prot-read=/);
  assert.match(js, /data-prot-del=/);
  assert.match(js, /class="prot-head">Write</);
  assert.match(js, /class="prot-head">Read</);
  assert.match(js, /Built-in paths can be switched off but not removed/);
  const css = read('web/synapse.css');
  assert.match(css, /\.prot-row \{/);
  assert.match(css, /\.prot-x:disabled/);
  assert.match(css, /\.msg\.harness\.is-prohibited/);
});

contract('Prohibited adds a typed path in the table’s last row, not a picker', () => {
  const panes = read('web/settings-panes.js');
  const win = read('web/settings-window.js');
  const css = read('web/synapse.css');
  assert.match(panes, /id="protAddPath"/);
  assert.match(panes, /id="protAdd"/);
  assert.match(panes, /placeholder="type a path, then Add"/);
  assert.doesNotMatch(panes, /data-prot-add|data-prot-new|protAddMenu|Add Folder|Add File/);
  assert.match(win, /e\.target\?\.id === 'protAddPath'/);
  assert.match(win, /paths\.push\(\{ path: chosen, label: '', write: false, read: true \}\)/);
  assert.doesNotMatch(win, /protection\/pick/);
  assert.match(css, /\.prot-row\.is-add \{ grid-template-columns: minmax\(0, 1fr\) 44px 44px 64px; \}/);
});

// 4 Nov: the guard no longer rewrites the effort; it counts loops and sets the
// model aside at the limit. The setting is a number beside the switch.
contract('the loop setting is a count, and the card says what happened', () => {
  const js = ui();
  assert.match(read('web/settings-panes.js'), /setGroup\(\s*'Looping \(local models only\)',/, 'the section header says the loop guard applies to local models only');
  assert.match(js, /worker\.loopLimit/);
  assert.match(js, /asking it to carry on/);
  assert.match(js, /marked ISSUES, next coder/);
  assert.doesNotMatch(js, /lowering reasoning to/);
});

// 4 Nov: settings had a wall of grey notes in a coder's voice. What is left is
// short and only where it has to be seen; the rest is a tooltip.
contract('the settings panes keep only a few short notes', () => {
  const js = read('web/app.js');
  const notes = js.match(/class="set-note"/g) || [];
  assert.ok(notes.length <= 6, `set-note blocks: ${notes.length}`);
  assert.match(read('web/settings-form.js'), /export const setGroup = \(title, body, cols, hint = ''\)/, 'a group can carry its own tooltip');
});

// 4 Nov: the operator arranged providers in Settings and the model menu sorted
// by label instead; the rail's project order was likewise fixed. Both orders are
// now the operator's, saved with the config / the registry.
contract('the rail and the model menu follow the order the operator arranged', () => {
  // 7 Nov: the project menu is its own module; the rail's rows are in projects.js.
  const menu = read('web/project-menu.js');
  // The order itself moved to ./provider-list.js (6 Nov) — it is one answer three
  // parts of the page need — so the rule is read where it lives now.
  assert.match(read('web/provider-list.js'), /function providerOrderOf\(/);
  // 7 Nov: the menu itself is its own module now.
  assert.match(read('web/model-picker.js'), /rankOf\(a\.provider\) - rankOf\(b\.provider\)/);
  assert.match(read('web/providers.js'), /data-prov-up=|data-prov-down=/);
  assert.match(read('web/providers.js'), /function moveProvider\(/);
  assert.match(menu, /data-menu-action="up"|data-menu-action="down"/);
  assert.match(menu, /\/api\/projects\/\$\{encodeURIComponent\(id\)\}\/move/);
});

// 4 Nov: a moved project row should read as one motion, and the model picker
// needed about six more characters for the names it holds.
contract('a moved project slides, and the model picker is six characters wider', () => {
  // 7 Nov: the move lives in the project menu's module.
  const js = read('web/project-menu.js');
  assert.match(js, /row\.animate\(\[\{ transform: `translateY\(\$\{dy\}px\)` \}/);
  assert.doesNotMatch(js, /prefers-reduced-motion/, 'the OS motion setting must not skip the row slide');
  const css = read('web/synapse.css');
  assert.match(css, /\.model-search \{[^}]*width: 30ch/);
});

// "Views: 2" counted the window you were looking at as well as the laptop, and
// sat in the rail whether or not Remote Access was on. The LAN clients are what
// the address is for; they are named under it, and they hide with it.
contract('the rail names LAN clients under the address, not a Views row', () => {
  const html = read('web/index.html');
  assert.doesNotMatch(html, /Views:/);
  assert.doesNotMatch(html, /id="viewsRow"/);
  assert.match(html, /id="remoteClients"/);
  // 7 Nov: the LAN rail is its own module.
  const js = read('web/remote-access.js');
  assert.match(js, /function renderClients\(/);
  assert.match(js, /clients: \$\{names\.length\}/);
  // 4 Nov: the second line "or http://192.168.1.38:8700/" went, and the names of
  // the machines moved from the rail into the tooltip - the line is a count.
  assert.doesNotMatch(js, /remoteIp|status-remote-ip/);
  assert.doesNotMatch(html, /id="remoteIp"/);
  assert.match(js, /Connected clients: \$\{names\.join\(', '\)\}/);
  assert.doesNotMatch(js, /network has not given/, 'an unnamed client shows its address, not a note');
  assert.doesNotMatch(js, /function renderViews\(/);
});

// A manual compact now matches the automatic one: the chat stays, so its folds
// and alarms stay too. Only a legacy replacement clears them.
contract('a compact keeps the chat, and a legacy replacement still cleans up', () => {
  const js = read('web/app.js');
  const at = js.indexOf("ev.type === 'project.compacted'");
  assert.notEqual(at, -1, 'the compacted event is still handled');
  const branch = js.slice(at, at + 1600);
  assert.match(branch, /const inPlace = ev\.inPlace === true \|\| ev\.sessionId === ev\.oldSessionId/, 'the in-place case is recognised');
  assert.match(branch, /if \(ev\.sessionId === state\.sessionId\) loadMessages\(\)/, 'the same chat reloads its transcript');
  assert.match(branch, /forgetConversation\(/, 'the legacy replacement still clears the old folds');
  // 6 Nov: the fold store went to ./traces.js with the trace it belongs to.
  const traces = read('web/traces.js');
  assert.match(traces, /function forgetConversation\(dir, oldSessionId\)/);
  assert.match(traces, /state\.traces\.delete\(k\)/, 'the folds go');
  assert.match(traces, /state\.alarms = state\.alarms\.filter/, 'the alarm lines go');
});

// 1 Nov: the engine announces every instruction file it loads and posts the whole text,
// so android\AGENTS.md (a hundred lines) landed in the chat the moment it was compacted.
// It stays in the model's context; the chat shows one line.
contract('a file the engine loads is one collapsed line, not its whole text', () => {
  const js = ui();
  assert.match(js, /\^loaded\\s\/i\.test/, 'the loaded-instructions message is recognised');
  assert.match(js, /Instructions from \$\{esc\(short\)\}/, 'the line names the file, not the whole path');
  assert.match(js, /data-k="\$\{esc\(key\)\}"/, 'each one keeps its own open state');
  const css = read('web/synapse.css');
  assert.match(css, /\.chat-post-note \{[^}]*text-overflow: ellipsis/, 'and it stays one line');
});

// The answer, not the work: the last text of a tool-free assistant message gets
// the green rule; narration in a step that also calls a tool stays plain.
contract('the final answer has its own gap, and the rule is never painted out for it', () => {
  const css = read('web/synapse.css');
  assert.match(css, /\.msg\.assistant \.msg-answer\.is-answer\s*\{[^}]*margin-top: 20px/);
  // A break in the speaker's rule reads as a new post, and one turn is one post (2 Dec).
  assert.doesNotMatch(
    css,
    /\.msg\.assistant \.msg-answer\.is-answer::before\s*\{[^}]*background: var\(--chat-ink\)/,
    'the rule is painted out above the answer again',
  );
  assert.match(css, /\.chat-dock\s*\{[^}]*--chat-ink: #0a0d12/, 'the dock still owns the ink');
  assert.match(
    css,
    /body\[data-ground="none"\] \.chat-dock \{ --chat-ink: var\(--surface\); \}/,
    'a flat ground paints its own panel colour into the gap',
  );
  const js = ui();
  assert.match(js, /is-answer/);
  assert.match(js, /workBefore/);
  assert.match(js, /toolAfter/);
});

// 31 Oct: the break is on both sides of the prose, not just above a turn's last text.
// A single-mode turn is one rule with cards and speech alternating inside it, so the
// prose ran into the cards above and below it and read as one more line of the run.
contract('prose and cards are separated wherever they meet, either way round', () => {
  const css = read('web/synapse.css');
  const region = (sel) => {
    const at = css.indexOf(sel);
    assert.notEqual(at, -1, `${sel} is gone from the stylesheet`);
    return css.slice(at, at + 340);
  };
  assert.match(
    region('.msg.assistant .msg-body > :is(.reasoning, .tool-card) + .msg-answer'),
    /margin-top: 20px/,
    'prose after a card gets the gap above it',
  );
  assert.match(
    region('.msg.assistant .msg-body > .msg-answer + :is(.reasoning, .tool-card)'),
    /margin-top: 20px/,
    'a card after prose gets the gap above it, which is the gap under that prose',
  );
  // The gap separates the two kinds of thing; the rule does not break for it, in either
  // direction (2 Dec — a break in the rule is a post boundary, and only turns have those).
  const speechToWork = css.slice(
    css.indexOf('.msg.assistant .msg-body > :is(.reasoning, .tool-card) + .msg-answer'),
  );
  assert.doesNotMatch(
    speechToWork.slice(0, 900),
    /::before\s*\{[^}]*background: var\(--chat-ink\)/,
    'the rule is painted out where prose meets a card again',
  );
});

// 30 Oct UI pass: the operator moved the update check into the Settings rail,
// stopped the About page selling itself, and made notices easier to notice.
contract('Updates is a Settings page above About, and About is just the facts', () => {
  const js = ui();
  assert.match(js, /\{ id: 'updates', label: 'Check for Updates', icon: 'refresh' \}/);
  assert.ok(
    js.indexOf("{ id: 'updates'") < js.indexOf("{ id: 'about', label: 'About'"),
    'the Updates tab sits above About',
  );
  assert.match(js, /function settingsUpdates\(/);
  assert.match(js, /updates: settingsUpdates/);
  assert.match(js, /class="about-gap"/);
  assert.doesNotMatch(js, /about-lede|A self-contained harness for building software/);
  assert.match(read('web/synapse.css'), /\.about-gap\s*\{\s*height: 39px/);
});

contract('every textual Close is the grey secondary button', () => {
  const html = read('web/index.html');
  const classes = [...html.matchAll(/<button class="([^"]+)"[^>]*>Close<\/button>/g)].map((m) => m[1]);
  // 6 Dec: the disconnected card that covered the page is gone, and its Close with it.
  assert.ok(classes.length >= 5, `expected the five Close buttons, found ${classes.length}`);
  for (const cls of classes) assert.match(cls, /\bbtn-secondary\b/, `Close is not secondary: ${cls}`);
  const js = read('web/settings-panes.js');
  assert.match(js, /data-close-about>Close<\/button>/);
  assert.match(js, /btn btn-secondary btn-sm[^>]*data-close-about/);
});

// Save Changes retired: the footer is Cancel and Revert on the left, Apply and
// one primary on the right. The primary's label is the thing it will do, and the
// X is gone — Cancel is the way out.
contract('the settings footer has one honest primary, not a Save Changes', () => {
  const html = read('web/index.html');
  assert.match(html, /id="cancelSettings"[^>]*>Cancel<\/button>/);
  assert.match(html, /id="revertSettings"[^>]*>Revert<\/button>/);
  assert.match(html, /id="applySettings"[^>]*disabled>Apply<\/button>/);
  assert.match(html, /id="settingsPrimary"/);
  assert.doesNotMatch(html, /id="closeSettings"/);
  assert.doesNotMatch(html, /id="saveSettings"/);
  // 7 Nov: the Settings window's controller is its own module.
  const js = read('web/settings-window.js');
  assert.match(js, /'Save & Restart'/);
  assert.match(js, /'Save & Close'/);
  assert.match(js, /primary\.dataset\.action =/);
  // 6 Nov: the Updates page was the one tab without the footer, which read as a
  // different window rather than a Settings page. Only About keeps its own Close
  // inside the card; every other tab wears the same four buttons.
  assert.match(js, /foot\.hidden = state\.settingsTab === 'about';/);
  assert.doesNotMatch(js, /state\.settingsTab !== 'updates'/);
});

contract('notices carry the yellow border and yellow text, and the working tape runs at a brisk beat', () => {
  const css = read('web/synapse.css');
  assert.match(css, /\.toast\s*\{[^}]*border: 1px solid var\(--yellow\)/);
  assert.match(css, /\.toast\s*\{[^}]*color: var\(--yellow\)/);
  // 2 Dec: the working mark is construction tape along the bottom edge, moved by
  // transform (a painted background hitched a pixel at every wrap).
  assert.match(css, /--work-speed: 1\.13s/);
  assert.match(css, /animation: work-tape var\(--work-speed\) linear infinite/);
  assert.match(css, /@keyframes work-tape\s*\{[\s\S]*?translate3d\(var\(--work-period\), 0, 0\)/);
  assert.doesNotMatch(css, /work-spin|work-wash/, 'the wash and the turning ring are gone');
});

contract('the provider Name control starts on the Type control’s line', () => {
  assert.match(read('web/synapse.css'), /\.prov-edit \.set-grid\s*\{[^}]*align-items: start/);
});

contract('the Updates page is content-sized, and its footer button cannot stretch', () => {
  const css = read('web/synapse.css');
  assert.match(css, /\.upd-card\s*\{[^}]*align-content: start/);
  assert.match(css, /\.upd-card-foot\s*\{[^}]*align-items: center/);
  // 6 Nov: the footer came back to this page, which cost it 46px, and the changelog
  // is open by default whenever a release has notes — so its cap is what decides
  // whether the page fits. Measured at 42vh: 520px cards, 70px of overflow. The cap
  // is now a quarter of the window and the pane fits without scrolling.
  assert.match(css, /\.upd-md\s*\{[^}]*max-height: min\(26vh, 250px\)/);
  assert.doesNotMatch(css, /#settingsModal \.modal\.is-updates/);
  assert.doesNotMatch(read('web/app.js'), /classList\.toggle\('is-updates'/);
});

contract('the Settings subtitle is an empty line, not the config sentence', () => {
  const html = read('web/index.html');
  assert.doesNotMatch(html, /Writes config\/synapse\.config\.json/);
  assert.match(html, /<p class="modal-sub" aria-hidden="true">&nbsp;<\/p>/);
});


// ── the question is a chat post (2 Nov) ────────────────────────────────
// It was an overlay that covered the reply the question was about. The operator could
// not see what had been said, so answering meant guessing. It is now the last thing in
// the transcript — and the two things that make that safe are that the node is
// *moved* rather than rebuilt (or a poll would eat the answers) and that it is sized
// to the chat (or Submit lands below the fold).
contract('the question is a moved post in the transcript, not an overlay', () => {
  const css = read('web/synapse.css');
  const host = /\.ask-host\s*\{([^}]*)\}/.exec(css);
  assert.ok(host, 'the host has a rule');
  assert.doesNotMatch(host[1], /position:\s*absolute/, 'an overlay hides the answer it is about');
  const js = read('web/ask-panel.js');
  assert.match(js, /function mountAskPost\(\)/, 'the panel has one place that places it');
  assert.match(js, /el\.appendChild\(host\)/, 'it is appended to the transcript');
  assert.match(js, /el\.lastElementChild !== host/, 'and kept as the last post');
  // The question posts in its entirety: no cap and no inner scroll. A box you have
  // to scroll *inside* a chat is a question with two scrollbars.
  const panel = /\.ask-panel\s*\{([^}]*)\}/.exec(css);
  assert.doesNotMatch(panel[1], /max-height\s*:/, 'the panel is not capped');
  const fields = /\.ask-fields\s*\{([^}]*)\}/.exec(css);
  assert.doesNotMatch(fields[1], /overflow:\s*auto/, 'and nothing scrolls inside it');
  // Dense answers: a list, not a stack of boxes.
  const opt = /\.ask-opt\s*\{([^}]*)\}/.exec(css);
  assert.match(opt[1], /border:\s*0/, 'an answer is not a bordered box any more');
  assert.match(panel[1], /border:\s*1px solid var\(--orange\)/, 'the edge stays orange: it is what makes the post a question');
  assert.doesNotMatch(panel[1], /background:\s*#241a12/, 'the fill is neutral — the orange is the border, not a wash');
  assert.doesNotMatch(js, /fitAskPanel/, 'no height fitting is left behind');
});

contract('the composer reads the send button before it uses it', () => {
  // A line-edit put `sendBtn.disabled = …` above its own `const` and the whole page
  // died at boot with "Cannot access 'sendBtn' before initialization" — the rail
  // empty, no explanation on screen (3 Nov). Cheap guard, expensive bug.
  // 6 Nov: the composer is its own module now.
  const js = read('web/composer.js');
  const start = js.indexOf('function renderComposer');
  const body = js.slice(start, js.indexOf('\nfunction ', start + 10));
  const decl = body.indexOf("const sendBtn = $('sendBtn')");
  const use = body.indexOf('sendBtn.disabled');
  assert.ok(decl > 0 && use > 0, 'both lines exist');
  assert.ok(decl < use, 'the declaration comes first');
});

contract('a pending question takes the composer, and leaves Stop as the way out', () => {
  const js = ui();
  const block = /for \(const id of \['attachBtn', 'modeToggle', 'runBtn'\]\) \{([\s\S]*?)\}/.exec(js);
  assert.ok(block, 'the composer controls are switched off together');
  // `blocked` is a question *or* a pending permission: both mean the turn cannot
  // read a message until the operator answers (3 Nov). `offline` joins it: a page
  // that cannot reach its server cannot send either (web/connection.js, 6 Dec).
  assert.match(block[1], /disabled = offline \|\| blocked/);
  assert.match(js, /const blocked = asking \|\| awaitingPermission;/);
  assert.doesNotMatch(block[1], /stopBtn/, 'Stop stays live: it is the way out of a question nobody can answer');
});

// ── the Architect's own step streams like a worker's (2 Nov) ──────────
contract('the open session has a trace, so its reasoning streams instead of dumping', () => {
  const js = read('web/app.js');
  // 6 Nov: the streaming panel and the follow rule moved to ./chat-scroll.js, so the
  // half of this rule that lives there is read there.
  const scroll = read('web/chat-scroll.js');
  assert.match(scroll, /function liveTrace\(\)/, 'one place answers whose writing this is');
  assert.match(scroll, /const trace = liveTrace\(\);/, 'the stream pump uses it');
  // It used to be `traceOf(currentRun())`, which is null for the Architect: every
  // delta it produced was dropped and the wall arrived at the step boundary.
  assert.doesNotMatch(scroll, /function appendStream\(kind, delta\) \{\s*const trace = traceOf\(currentRun\(\)\);/, 'appendStream no longer ignores the session');
  // The store moved to web/state.js when app.js began to come apart; the trace is
  // still a field of it, so the assertion follows the field.
  const store = read('web/state.js');
  assert.match(store, /sessionTrace: \{ key: '', stream: null \}/, 'the session has a trace of its own');
  assert.match(read('web/traces.js'), /function renderSessionStream\(\)/, 'and a panel to draw it in');
  assert.match(js, /state\.sessionTrace\.stream = null;/, 'the stream is cleared when the turn ends');
});
// The panel used to vanish for a whole turn: the transcript's innerHTML replaced its
// children (the panel among them), and the code that re-appends it looked it up with
// getElementById — which cannot find a node that is no longer in the document. The
// composer said "Answer the question to continue" and there was no question on
// screen until a reload rebuilt the page (reported and reproduced 2 Nov).
contract('the question panel survives a transcript rebuild because the node is held', () => {
  const js = read('web/ask-panel.js');
  assert.match(js, /let askHostEl = null;/, 'the node is kept in a variable');
  assert.match(js, /function askHost\(\) \{/, 'and looked up through one accessor');
  for (const fn of ['renderAskPanel', 'mountAskPost']) {
    const block = new RegExp(`function ${fn}\\(\\) \\{([\\s\\S]*?)\\n\\}`).exec(js);
    assert.ok(block, `${fn} exists`);
    assert.match(block[1], /const host = askHost\(\)/, `${fn} uses the held node, not getElementById`);
    assert.doesNotMatch(block[1], /\$\('askHost'\)/, `${fn} must not look the node up by id again`);
  }
});
// The live step is part of the Architect's post, not a second block after it.
// Reported 2 Nov: a grey panel with its own "Architect · Thinking" head and its own
// gap, reading as somebody else's message under a green one.
contract('the Architect’s live reasoning is drawn inside its own post', () => {
  // 6 Nov: the renderer moved to ./transcript.js, the panel to ./traces.js.
  const js = read('web/transcript.js');
  // 6 Nov: the panel itself moved to ./traces.js with the trace it draws.
  const traces = read('web/traces.js');
  // renderMessage takes the tail and puts it inside .msg-body, which carries the
  // speaker's 2px rule.
  assert.match(js, /function renderMessage\(m, tail = '', remove = false, runs = null, notes = \[\], beforeTail = ''\) \{/);
  assert.match(
    js,
    /<div class="msg-body">\$\{body\.join\(''\)\}\$\{beforeTail\}\$\{tail\}<\/div>/,
    'the tail lands inside the post, after any steer that must sit above the pane',
  );
  // A download has no card of its own any more: the browser call that fetched the file
  // stays open until it is saved, so the call says Downloading, then Done (30 Nov; 21 Dec).
  assert.doesNotMatch(js, /downloadCard|downloadsInWindow|data-download-card/, 'a download card is back');
  assert.match(js, /const downloading = \/\(\^\|\[_:\]\)download\$\/i\.test/, 'the download call is recognised');
  assert.match(js, /\? 'Downloading' : \/complet\|ok\|success\/i\.test\(status\) \? 'Done' : ''/, 'the call does not say Done');
  const downloadCss = read('web/synapse.css');
  assert.match(downloadCss, /\.tool-live\.download-summary \{ color: #fff; font-weight: 400; \}/, 'the finished totals are not plain white');
  assert.match(
    downloadCss,
    /\.tool-head \.tool-state\.tool-download-done \{ font-weight: 700; text-transform: none; \}/,
    'the Done chip is not green, bold and title case',
  );
  assert.match(downloadCss, /\.tool-head \.tool-stop \{ align-self: center; margin: 0; \}/, 'the Stop chip is not sized with the others');
  assert.doesNotMatch(downloadCss, /\.tool-head \.tool-stop \{[^}]*align-self: stretch/, 'the Stop chip is stretched taller than a state pill');
  assert.match(js, /const liveTail = renderSessionStream\(\);/, 'the live step is computed once');
  // 16 Dec: waiting and just-echoed steers go immediately before the pane tail inside the
  // live post, never below the pane - and kept apart from `tail` so a prefill status shows.
  assert.match(
    js,
    /const tailHere = i === paneAt \? paneTail : ''/,
    'and only the newest assistant message carries the live step',
  );
  assert.match(
    js,
    /const steerHere = i === paneAt \? beforePane : ''/,
    'the waiting and echoed steers are placed before the pane tail',
  );
  assert.match(
    js,
    /renderMessage\(m, tailHere, removeFrom >= 0 && i >= removeFrom, runs\.get\(m\) \|\| null, here, steerHere\)/,
    'the pane post carries the steer above its pane',
  );
  assert.doesNotMatch(
    js,
    /if \(i === paneAt \|\| \(paneAt === -1 && i === showable\.length - 1\)\) html \+= beforePane/,
    'a steer is drawn below the thinking pane again',
  );
  assert.doesNotMatch(js, /html \+ downloadCardsHtml\(\)/, 'the old end-of-chat strip is gone');
  assert.match(js, /panePostIndex\(showable\)/, 'the newest assistant, not "the last message" — a compaction line can follow it');
  assert.doesNotMatch(js, /el\.innerHTML = html \+ pending \+ renderSessionStream\(\)/, 'it is not appended after the conversation any more');
  // No head line: the post already says who is speaking.
  const fn = /function renderSessionStream\(\) \{([\s\S]*?)\n\}/.exec(traces);
  assert.doesNotMatch(fn[1], /trace-head/, 'no second speaker label');
  assert.match(fn[1], /is-live is-own/);
  const css = read('web/synapse.css');
  const own = /\.trace\.is-own \{([^}]*)\}/.exec(css);
  assert.ok(own, 'the embedded panel has its own rule');
  assert.match(own[1], /border:\s*0/, 'no rule of its own: the post provides it');
  assert.match(own[1], /margin:\s*3px 0 0/, 'and no gap above');
  // Reported 2 Nov: the panel also lost its *box*, so a long reasoning turn was a
  // wall of italic text with no edge to it. It is the same bordered, clipped window
  // the workers get — only the head line and the left rule are dropped.
  assert.match(css, /\.trace-flow \{[^}]*border:\s*2px solid/, 'the scrolling panel keeps its hairline box');
  assert.doesNotMatch(css, /\.trace\.is-own \.trace-flow \{[^}]*border:\s*0/, 'the embedded panel does not strip it again');
});

contract('jumping to the question puts it at the top of the chat', () => {
  // 6 Nov: the jump itself moved to ./chat-scroll.js with the rest of the scrolling.
  const js = read('web/chat-scroll.js');
  // The 46px landing was a workaround for the floating buttons covering the header.
  assert.match(js, /const top = Math\.max\(0, tops\[next\] - 10\);/);
  const css = read('web/synapse.css');
  // The note is flush with the panel's right edge. It used to stop 104px short for
  // the floating jump buttons; the operator's answer to that was "ignore them, they
  // are right above it and I can scroll" (3 Nov), so there is no reserve at all.
  assert.match(css, /\.ask-head \{[^}]*padding-right:\s*0/);
  assert.doesNotMatch(css, /padding-right:\s*104px/, 'no nav reserve is left behind');
});

// A folder that was a project before is re-used, not wiped: the safe answer is the
// primary button, and deleting the folder is the deliberate alternative (12 Nov).
contract('the re-use dialog offers re-use first', () => {
  const src = fs.readFileSync(path.join(ROOT, 'web', 'project-menu.js'), 'utf8');
  const block = /openDialog\(\{[\s\S]*?This folder was a project before[\s\S]*?\}\);/.exec(src);
  assert.ok(block, 'the clash dialog exists');
  assert.match(block[0], /confirmLabel: 'Re-Use It'/, 're-use is the primary action');
  assert.match(block[0], /okResult: 'reuse'/, 'and its result is reuse');
  assert.match(block[0], /danger: false/, 'it is not the dangerous one');
  assert.match(block[0], /extra: \{ label: 'Delete Folder And Start Fresh'/, 'deleting is the alternative');
});

// A refused change is one line in the chat, not the model's whole instruction.
// Measured 12 Nov: a refused shell command printed three red lines and the sentence.
contract('the refusal is one line and the sentence is folded', async () => {
  const { renderMessage } = await import('../web/transcript.js');
  const html = renderMessage({
    id: 'msg_refused',
    type: 'synthetic',
    description: 'PROHIBITED',
    text: 'PROHIBITED: this path is on the operator\u2019s protected list and cannot be changed by any tool. Do not try another tool.',
  });
  assert.match(html, /is-prohibited/, 'it is still the red line');
  assert.match(html, /<details class="chat-post is-refusal"/, 'the sentence is folded');
  assert.doesNotMatch(html, /<div class="msg-answer">\s*PROHIBITED:/, 'the sentence is not printed inline');
  // The whole sentence is one hover or one click away, never lost.
  assert.match(html, /title="PROHIBITED: this path/, 'the sentence is in the summary title');
  assert.match(html, /chat-post-body/, 'and in the folded body');
});

// The alarm above it names the tool and its target on one line. It used to be cut
// at 90 characters — a third of the pane left empty and the command ending
// mid-word (13 Nov). The line is whole now: the summary's own ellipsis ends it at
// the chat's edge, and the full text is still one hover away.
contract('the alarm names a refused command in full, and the chat edge cuts it', async () => {
  const { renderAlarm } = await import('../web/chat-notes.js');
  const command = 'powershell [Security.Principal.WindowsIdentity]::GetCurrent() | New-Object Security.Principal.WindowsPrincipal($id) | $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)';
  const html = renderAlarm({ prohibited: true, action: 'shell', paths: [command], note: '', at: 1700000000000 });
  const text = /<span class="chat-alarm-text">([\s\S]*?)<\/span>/.exec(html)[1];
  assert.ok(text.includes(command.replace(/&/g, '&amp;')), 'the whole command is on the line');
  assert.doesNotMatch(text, /…/, 'nothing is cut by a character count');
  assert.match(html, /data-k="alarm:1700000000000:shell"/, 'the fold carries a stable key');
  assert.ok(html.includes(command.replace(/&/g, '&amp;')), 'the whole command is still in the hover');
});

// The report behind that fold cannot be re-opened by a re-render: the thinking pane
// appending, or a poll, used to snap it shut a second after the operator opened it.
contract('a refusal the operator opened stays open when the chat renders again', async () => {
  const { renderAlarm } = await import('../web/chat-notes.js');
  const { state } = await import('../web/state.js');
  const alarm = { prohibited: true, action: 'shell', paths: ['node engine.test.js'], note: 'by coder 1 (t3)', at: 42 };
  assert.doesNotMatch(renderAlarm(alarm), /<details[^>]* open/, 'shut until the operator asks');
  state.open.add('alarm:42:shell');
  try {
    const open = renderAlarm(alarm);
    assert.match(open, /<details class="chat-alarm is-prohibited" data-k="alarm:42:shell" open>/, 'the next render puts it back open');
  } finally {
    state.open.delete('alarm:42:shell');
  }
});

// A compaction is part of the conversation: the context dropped, and the chat has to
// say why. A cancelled one is the exception — the chip and the toast already said so.
contract('a compaction is another tool card in the conversation', async () => {
  const { renderMessage } = await import('../web/transcript.js');
  const { state } = await import('../web/state.js');
  state.messages = [{ id: 'a1', type: 'assistant', created: 1000, raw: { tokens: { input: 160000, cache: { read: 7193 } } } }];
  const done = renderMessage({
    id: 'c1',
    type: 'compaction',
    created: 2000,
    completed: false,
    raw: { status: 'completed', tokens: { input: 167193, output: 2338 } },
  });
  assert.match(done, /class="tool-card is-compact-card"/, 'the ordinary tool card, not a harness block');
  assert.match(done, /<span class="tool-name">Compacted<\/span>/, 'the word, with no number numbering it');
  assert.doesNotMatch(done, /×/, 'the compaction count is back');
  assert.match(done, /context at 167K/, 'and the size when it can be true');
  assert.match(done, /data-line="msg:c1"/, 'the post kept its slide name');
  assert.match(done, /data-tool-card="compact:c1"/, 'the card has a fold');
  const running = renderMessage({ id: 'c2', type: 'compaction', created: 3000, completed: false, raw: { status: 'running', tokens: {} } });
  assert.match(running, /<span class="tool-name">Compacting<\/span>/, 'in the present tense');
});

// The operator's UI rulings, held as source assertions because they are browser
// behaviours a unit test cannot press. Right-click was refused on 13 Nov (the menu it
// opened everywhere was the project list) and restored on 18 Nov as the page's own text
// menu — Copy, Select All, and Cut/Paste in a field. The host's default menu stays off,
// so ours is the only one; and no field offers prefill, either day's ruling.
contract('right-click is the page’s own menu, and no field offers prefill', () => {
  const js = fs.readFileSync(path.join(ROOT, 'web', 'app.js'), 'utf8');
  assert.match(js, /installContextMenu\(\)/, 'the page installs its own menu');
  assert.match(js, /from '\.\/context-menu\.js'/, 'and the menu is its own module');
  assert.doesNotMatch(js, /document\.addEventListener\('contextmenu', \(e\) => e\.preventDefault\(\)\)/, 'the blanket refusal is gone');
  assert.match(js, /setAttribute\('autocomplete', 'off'\)/, 'fields say no to autofill');
  assert.match(js, /fillSweep\(document\)/, 'and the sweep runs at boot');
  const shell = fs.readFileSync(path.join(ROOT, 'shell', 'MainWindow.xaml.cs'), 'utf8');
  assert.match(shell, /IsGeneralAutofillEnabled = false/, 'the host stops saving form data');
  assert.match(shell, /AreDefaultContextMenusEnabled = false/, 'and its own right-click menu stays off: the page draws that');
});

contract('the steer label no longer shares the sentence\'s baseline', () => {
  const css = fs.readFileSync(path.join(ROOT, 'web', 'synapse.css'), 'utf8');
  assert.match(css, /\.msg\.user \.msg-head \{[^}]*display: flex/, 'the header is not its own line');
  assert.match(css, /\.msg\.user \.msg-text \{[^}]*display: block/, 'the sentence is not below it');
  assert.doesNotMatch(css, /\.msg\.user\.is-steer \.msg-role \{[^}]*height:/, 'the steer role is still a made-to-measure box');
  assert.doesNotMatch(css, /\.msg\.user\.is-steer \.msg-role \{[^}]*top: [0-9]/, 'a pixel nudge is back');
});

// A post with attachments rendered one character per line (20 Nov): six chips held 711px
// of a 374px row because the chips were `flex: 0 0 auto`, and the text — `min-width: 0` —
// collapsed to zero width and broke every character. The header is now its own block and
// the chips take a row under the sentence, so no number of attachments can squeeze it.
contract('attachments sit under the text, never beside it', () => {
  const css = fs.readFileSync(path.join(ROOT, 'web', 'synapse.css'), 'utf8');
  assert.match(css, /\.msg\.user \.msg-text \{[^}]*display: block/, 'the text is not its own row');
  assert.match(css, /\.msg\.user \.msg-files \{[^}]*display: flex/, 'the chips are not a row');
  assert.match(css, /\.msg\.user \.msg-files \{[^}]*margin: 6px 0 0/, 'the chips do not land under the text');
});

// A failed delete told the operator to close the project's chat — which is not what holds
// a folder (a browser showing a file from it, Explorer, a scanner is) and cannot be done
// from the rail anyway. The .NET "being used" wording now maps to something true (13 Nov).
contract('a locked folder says what is really holding it', async () => {
  const { recycleReason } = await import('../web/project-menu.js');
  const raw =
    'could not move F:\\dev\\Synapse.Projects\\old to the Recycle Bin: Exception calling "DeleteDirectory" ' +
    'with "3" argument(s): The process cannot access the file because it is being used';
  const text = recycleReason(raw);
  assert.match(text, /Something else on the machine/, 'it names the real class of holder');
  assert.match(text, /Nothing was deleted/, 'and says the project is safe');
  assert.doesNotMatch(text, /close this project's chat/i, 'the old dead-end advice is gone');
  const legacy = recycleReason('Exception calling "DeleteDirectory" with "3" argument(s): "This function is not supported on this system"');
  assert.match(legacy, /something may still be holding it open/, 'the misleading legacy message is explained');
  assert.match(legacy, /Nothing was deleted/, 'and the project is still safe');
});

contract('a reconnecting page re-reads the remote switch', () => {
  // The server starts with Remote Access off; a page that stayed open kept its
  // switch on and said the LAN was shared when the listener was on loopback.
  const js = read('web/app.js');
  const hello = js.slice(js.indexOf("if (ev.kind === 'hello')"));
  const block = hello.slice(0, hello.indexOf("if (ev.kind === 'presence')"));
  assert.match(block, /refreshRemote\(\)/, 'the reconnect asks for the settled state');
});

contract('the project menu is placed before it is shown', () => {
  // `position: fixed` with no offsets sits at the page's top-left. Un-hiding it
  // before the offsets are set let one frame paint there (operator, 16 Nov).
  const js = read('web/project-menu.js');
  const hidden = js.indexOf("el.style.visibility = 'hidden'");
  const shown = js.indexOf('el.hidden = false');
  const visible = js.indexOf("el.style.visibility = ''");
  assert.ok(hidden > 0 && shown > 0 && visible > 0, 'the three steps are present');
  assert.ok(hidden < shown, 'hidden before un-hiding');
  assert.ok(visible > shown, 'visible only after the offsets are set');
});

contract('Keep Building is read-only in Single and resets when Multi is chosen', () => {
  const menu = read('web/run-menu.js');
  assert.match(menu, /automationDisabled\(state\.mode, row\.key\)/, 'the row consults the mode');
  assert.match(menu, /el\.disabled = disabled/, 'and is really disabled');
  const app = read('web/app.js');
  assert.match(app, /was === 'single' && mode === 'multi'/, 'the switch is detected');
  assert.match(app, /AUTOMATION_DEFAULTS\.keepBuilding/, 'Multi starts at the default');
});

contract('the cog has three tones, and shutdown is the strongest', () => {
  const css = read('web/synapse.css');
  assert.match(css, /\.run-btn \{[^}]*color: #d2d4d9/, 'default is light grey');
  assert.match(css, /\.run-btn\.is-on \{[^}]*var\(--green\)/, 'a standing decision is green');
  assert.match(css, /\.run-btn\.is-shutdown \{[^}]*var\(--yellow\)/, 'shutdown is yellow');
  assert.match(css, /\.run-btn\.is-shutdown:hover/, 'and stays yellow under the pointer');
});

contract('the plan foot is a clock, not a speed', () => {
  const pane = read('web/plan-pane.js');
  assert.match(pane, /id="planClock"/);
  assert.doesNotMatch(pane, /planRate|plan-rate/);
  assert.doesNotMatch(read('web/rate-view.js'), /planRate|plan-rate/);
  assert.doesNotMatch(read('web/synapse.css'), /\.plan-rate/);
});

contract('the chat settles its top only when the mode changes', () => {
  const mode = read('web/mode.js');
  assert.match(mode, /const changed = document\.body\.dataset\.mode !== state\.mode/);
  assert.match(mode, /if \(changed\) settleChatBox\(\)/);
  assert.match(read('web/chat-geometry.js'), /Math\.abs\(cur - lift\) < 0\.05/);
});

// Eight groups, not fifty-two registrations: the same assertions, one subject. A
// failure names the original case, and every case in the group still runs so one
// broken selector does not hide the next.
const groups = [
  ['the page, the project menu and its placement', [0, 1, 2, 3, 49]],
  ['chips, attachments and the message you can re-use', [4, 5, 6, 7, 8, 10]],
  ['the composer, steer and the wake lock', [9, 11, 12, 13, 14, 34, 35]],
  ['settings, the plan and the rail', [15, 16, 17, 18, 19, 20, 21, 52, 53]],
  ["the chat's text and its answers", [22, 23, 24, 25, 32]],
  ['settings pages, footers and fields', [26, 27, 28, 29, 30, 31]],
  ['questions and the live step', [33, 36, 37, 38, 39, 40]],
  ['refusals, compactions, the mode and the cog', [41, 42, 43, 44, 45, 46, 47, 48, 50, 51]],
];

for (const [label, indexes] of groups) {
  test(`UI contract: ${label}`, async () => {
    const failures = [];
    for (const index of indexes) {
      const entry = contracts[index];
      try {
        await entry.fn();
      } catch (err) {
        failures.push(`${entry.name}: ${err.message}`);
      }
    }
    assert.deepEqual(failures, [], failures.join('\n'));
  });
}

test('a harness steer wears the harness post, not You', () => {
  const js = read('web/transcript.js');
  assert.match(js, /\[harness\]/i, 'the harness prefix is recognised');
  assert.match(js, /Synapse · harness/, 'the standard Harness header is reused');
  assert.match(js, /data-msg="synapse"/, 'and it belongs to Synapse');
});

test('a tool left streaming after the run stops says Stopped', () => {
  const js = read('web/transcript.js');
  assert.match(js, /running && !state\.busy/, 'the renderer checks the chat is still busy');
  assert.match(js, /'Stopped'/, 'and does not keep a streaming dot alive');
});
