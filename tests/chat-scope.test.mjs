// A card, a question and a stop belong to their chat — never to "whatever is open".
//
// The bug this file exists for (20 Nov): with two projects working at once, one
// project's permission card was drawn in the other project's chat, any project's card
// froze any project's composer, a question from another project appeared under this
// chat's report, and a stop in one chat put "Stopping…" on the other. The rule is one
// key — the project's folder — and these are the assertions that keep it one.
//
// Run: bin\node\node.exe --test tests\chat-scope.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPage } from './fake-page.mjs';

installPage();
const { state } = await import('../web/state.js');
const { permissionsHere, formsHere, currentForm, waitingIn, askDir, sameChat, dirKey } = await import('../web/run-view.js');
const { renderPermissionCards } = await import('../web/permission-card.js');
const { permissionFromPending } = await import('../web/pending.js');
const { chatStates, transitions, createAttention, holdFinish, FINISH_GRACE_MS } = await import('../web/attention.js');

const A = 'F:\\dev\\Synapse.Projects\\alpha';
const B = 'F:\\dev\\Synapse.Projects\\beta';

function page({ session = 'ses_a', runs = new Map() } = {}) {
  installPage();
  state.projects = [
    { id: 'a', name: 'Alpha', directory: A, sessions: [{ id: 'ses_a' }] },
    { id: 'b', name: 'Beta', directory: B, sessions: [{ id: 'ses_b' }] },
  ];
  state.sessionId = session;
  state.runs = runs;
  state.busySessions = new Set();
  state.busySince = new Map();
  state.busyInfo = null;
  state.busyInfoSession = null;
  state.permissions = [];
  state.forms = [];
  state.permSeen = new Map();
  state.permWakeOk = new Set();
  state.view = 'session';
  return state;
}

test('a card belongs to the chat whose folder it asks in', () => {
  page();
  state.permissions = [
    { requestId: 'p_alpha', sessionId: 'ses_a_worker', directory: A, scope: 'outside' },
    { requestId: 'p_beta', sessionId: 'ses_b', directory: B, scope: 'outside' },
  ];
  assert.deepEqual(permissionsHere().map((p) => p.requestId), ['p_alpha'], 'another chat’s card was drawn here');
  assert.equal(waitingIn(B), 'decision', 'the rail lost the other chat’s card');
  // Alpha's own card marks Alpha; a chat with nothing waiting is not marked.
  assert.equal(waitingIn(A), 'decision');
  assert.equal(waitingIn('F:\\dev\\Synapse.Projects\\gamma'), null, 'a card in another chat marked this one');
});

test('a question belongs to the chat whose folder it asks in', () => {
  page();
  state.forms = [
    { id: 'f_alpha', sessionId: 'ses_a_worker', directory: A, fields: [] },
    { id: 'f_beta', sessionId: 'ses_b', directory: B, fields: [] },
  ];
  assert.deepEqual(formsHere().map((f) => f.id), ['f_alpha']);
  assert.equal(currentForm()?.id, 'f_alpha', 'the panel picked another chat’s question');
  assert.equal(waitingIn(B), 'answer');
});

test('a hidden worker’s ask finds its chat through the run, not the project list', () => {
  const runs = new Map([[dirKey(A), { dir: A, architect: 'ses_a', workerId: 'ses_w' }]]);
  page({ runs });
  state.forms = [{ id: 'f_worker', sessionId: 'ses_w', fields: [] }];
  // A worker's session is not in the rail, and the server may have no directory for
  // an ask made before the run record arrived: the run is the second source.
  assert.equal(askDir(state.forms[0]), dirKey(A));
  assert.equal(currentForm()?.id, 'f_worker', 'a worker’s question was not in its own chat');
});

test('the composer is blocked by this chat’s card, not another project’s', async () => {
  page();
  const { renderComposer, composerWiring } = await import('../web/composer.js');
  // renderComposer redraws the compact chip and the rail after every state change; a
  // renderer that is missing a wire throws by design, so the test names them.
  composerWiring({
    loadMessages: async () => {},
    refreshPending: async () => {},
    renderCompactChip() {},
    renderTree() {},
  });
  state.permissions = [{ requestId: 'p_beta', sessionId: 'ses_b', directory: B, scope: 'outside' }];
  renderComposer();
  const input = globalThis.document.getElementById('promptInput');
  assert.equal(input.disabled, false, 'another project’s card froze this composer');
  state.permissions = [{ requestId: 'p_alpha', sessionId: 'ses_a', directory: A, scope: 'outside' }];
  renderComposer();
  assert.equal(globalThis.document.getElementById('promptInput').disabled, true, 'this chat’s own card must block it');
});

test('a render card is an ordinary permission card', () => {
  page();
  state.permissions = [
    {
      requestId: 'p_render',
      sessionId: 'ses_a',
      directory: A,
      scope: 'imagegen',
      action: 'image',
      imagegenAsk: true,
      autoPermissionsAt: Date.now() + 5000,
    },
  ];
  const html = renderPermissionCards();
  assert.match(html, /data-perm="once" data-perm-id="p_render" title="Do it this time only\."/, 'Allow Once is answerable');
  assert.match(html, /data-perm="always" data-perm-id="p_render"/, 'Always Allow is answerable');
  assert.match(html, /data-perm-due=/, 'auto-permission counts down like any card');
  assert.match(html, /data-perm="always"[^>]*title="Do it, and stop asking for image renders in this project\."/);
});

test('only this chat\'s cards are drawn', () => {
  page();
  state.permissions = [
    { requestId: 'p_alpha', sessionId: 'ses_a_worker', directory: A, scope: 'outside', action: 'read', resources: ['F:\\temp\\x'] },
    { requestId: 'p_beta', sessionId: 'ses_b', directory: B, scope: 'outside', action: 'read', resources: ['F:\\temp\\y'] },
  ];
  const html = renderPermissionCards();
  assert.match(html, /p_alpha/);
  assert.doesNotMatch(html, /p_beta/, 'a card from another project was drawn in this chat');
});

test('a stop in another chat is not this chat’s stop', async () => {
  page();
  const { handleRunEvent } = await import('../web/live-runs.js');
  state.stopping = false;
  handleRunEvent({ kind: 'run', type: 'run.stopping', dir: B, task: 't1' });
  assert.equal(state.stopping, false, 'another chat’s stop put “Stopping…” on this one');
  assert.equal(sameChat(A), true);
  assert.equal(sameChat(B), false);
});

test('an ask that names no project is not drawn in the open chat', () => {
  page();
  state.permissions = [{ requestId: 'p_unplaced', scope: 'browser', action: 'browser', resources: [] }];
  assert.deepEqual(permissionsHere(), [], 'an unplaced sign-in was drawn in the open chat');
  assert.equal(waitingIn(A), null, 'an unplaced ask marked a project it does not belong to');
  state.permissions = [{ requestId: 'scr_unplaced', scope: 'desk', action: 'screen', screenAsk: true, resources: [] }];
  assert.deepEqual(permissionsHere(), [], 'an unplaced screen ask was drawn in the open chat');
  state.permissions = [{ requestId: 'p_other', scope: 'outside', resources: [] }];
  assert.deepEqual(permissionsHere(), [], 'an unplaced card was drawn in the open chat');
});

test('a screen request is drawn only in the project that asked', () => {
  page();
  state.permissions = [
    permissionFromPending({
      requestId: 'scr_screen',
      sessionId: '',
      directory: A,
      role: '',
      task: '',
      scope: 'desk',
      action: 'screen',
      resources: ['ATLM FOMOD (1248786)'],
      reason: 'Your mouse and keyboard for about 90 seconds: answer the installer.',
      screenAsk: true,
      at: 1798403034754,
    }),
  ];
  assert.deepEqual(permissionsHere().map((p) => p.requestId), ['scr_screen'], 'the screen ask was not in the project that asked');
  assert.deepEqual(permissionsHere(dirKey(B)), [], 'the screen ask was drawn in another project');
  assert.equal(waitingIn(A), 'decision', 'the asking project was not marked waiting');
  assert.equal(waitingIn(B), null, 'another project was marked waiting for the screen ask');
  const html = renderPermissionCards();
  assert.match(html, /A model wants to use your screen\./);
  assert.match(html, /A model needs your screen/);
  assert.doesNotMatch(html, /The Architect needs your screen/);
  assert.match(html, /Allow Screen/);
  assert.match(html, /data-perm="once" data-perm-id="scr_screen"/);
  assert.match(html, /data-perm="reject" data-perm-id="scr_screen"/);
  assert.doesNotMatch(html, /Always Allow/, 'a screen loan is never a standing grant');
  assert.doesNotMatch(html, /data-perm-stop="scr_screen"/, 'Reject ends a screen request, not the whole run');
});

test('a screen request blocks its own project, not the chat on screen', () => {
  const projects = [
    { directory: A, sessions: [{ id: 'ses_a' }] },
    { directory: B, sessions: [{ id: 'ses_b' }] },
  ];
  const screenAsk = {
    requestId: 'scr_open',
    sessionId: '',
    directory: A,
    scope: 'desk',
    action: 'screen',
    screenAsk: true,
  };
  const away = chatStates({ projects, permissions: [screenAsk], openDir: B });
  assert.equal(away.get(dirKey(A)).blocked, true, 'the project that asked did not get a needs-you knock');
  assert.equal(away.get(dirKey(B)).blocked, false, 'the open chat was blocked for another project’s screen ask');
  const before = chatStates({ projects, permissions: [], openDir: B });
  assert.deepEqual(transitions(before, away), [{ type: 'blocked', key: dirKey(A) }]);
});

test('browser, imagegen and screen asks are placed by their project directory', () => {
  page();
  state.permissions = [
    { requestId: 'p_browser', scope: 'browser', action: 'browser', directory: B, resources: [] },
    { requestId: 'p_image', scope: 'imagegen', action: 'image', directory: B, imagegenAsk: true },
    { requestId: 'p_screen', scope: 'desk', action: 'screen', directory: B, screenAsk: true },
  ];
  assert.deepEqual(permissionsHere().map((p) => p.requestId), [], 'another project’s asks were drawn here');
  assert.deepEqual(permissionsHere(dirKey(B)).map((p) => p.requestId), ['p_browser', 'p_image', 'p_screen']);
  assert.equal(waitingIn(B), 'decision');
});

test('a screen request carries the Auto-Permissions countdown to its card', () => {
  page();
  state.permissions = [
    permissionFromPending({
      requestId: 'scr_auto',
      directory: A,
      scope: 'desk',
      action: 'screen',
      screenAsk: true,
      autoPermissionsAt: Date.now() + 5000,
    }),
  ];
  assert.equal(state.permissions[0].autoPermissionsAt > Date.now(), true, 'the poll keeps the deadline');
  const html = renderPermissionCards();
  assert.match(html, /data-perm-due=/, 'the card shows the countdown');
  assert.match(html, /Auto-Permission: Allow Once will be picked in/);
  assert.match(html, /Allow Screen/);
});

test('an image request keeps the flags that label it as a model starting the renderer', () => {
  page();
  state.permissions = [
    permissionFromPending({
      requestId: 'p_image',
      directory: A,
      scope: 'imagegen',
      action: 'image',
      role: null,
      task: null,
      imagegenAsk: true,
      imagegenLaunch: true,
    }),
  ];
  assert.deepEqual(permissionsHere().map((p) => p.requestId), ['p_image']);
  const html = renderPermissionCards();
  assert.match(html, /A model needs your permission/);
  assert.match(html, /A model wants to start ComfyUI and make a picture\./);
  assert.doesNotMatch(html, /The Architect needs your permission/);
});

test('the rail marks the project whose worker is waiting', async () => {
  const runs = new Map([[dirKey(B), { dir: B, architect: 'ses_b', workerId: 'ses_wb' }]]);
  page({ runs });
  state.permissions = [{ requestId: 'p_w', sessionId: 'ses_wb', directory: B, scope: 'outside' }];
  const { renderTree } = await import('../web/projects.js');
  renderTree();
  const html = globalThis.document.getElementById('projectTree').innerHTML;
  const row = (id) => html.split(`data-project-row="${id}"`)[1]?.split('tree-project')[0] || '';
  assert.match(row('b'), /tree-wait/, 'a hidden worker’s card did not mark its project');
  assert.doesNotMatch(row('a'), /tree-wait/, 'the mark landed on the wrong project');
});

test('an unchanged rail is not rebuilt, so its animation does not restart', async () => {
  page();
  const { renderTree } = await import('../web/projects.js');
  renderTree();
  const el = globalThis.document.getElementById('projectTree');
  el.innerHTML = 'sentinel';
  renderTree(); // nothing changed in the page's state
  assert.equal(el.innerHTML, 'sentinel', 'the rail was rebuilt for nothing and restarted its animation');
  state.view = 'none'; // a change must paint
  renderTree();
  assert.notEqual(el.innerHTML, 'sentinel', 'a rail that changed was not redrawn');
});

test('the waiting post names the server and who has it', async () => {
  const { waitPostHtml } = await import('../web/wait-post.js');
  assert.equal(waitPostHtml(null), '', 'no lease, no post');
  assert.equal(waitPostHtml({ waiting: null }), '');
  const html = waitPostHtml({
    waiting: { server: 'PolyStrata', holder: 'VPA - coder-1 b1', kind: 'send' },
    held: { server: 'PolyStrata', holder: 'VPA - coder-1 b1' },
  });
  assert.match(html, /waiting for the local server/);
  assert.match(html, /PolyStrata/);
  assert.match(html, /VPA - coder-1 b1/);
  assert.match(html, /starts when that turn ends/, 'the post must say what happens next');
});

test('a resource wait explains what the request needs and how many tasks are ahead', async () => {
  const { waitPostHtml } = await import('../web/wait-post.js');
  const html = waitPostHtml(null, {
    waiting: {
      resources: ['ram', 'vram'],
      resourcesLabel: 'RAM + VRAM',
      holder: 'Yuliya NY Quest image tool',
      holderResources: 'RAM + VRAM',
      since: 1,
    },
    ahead: ['Alpha - Architect'],
    aheadCount: 1,
    tasksAhead: 2,
  });
  assert.match(html, /waiting for RAM \+ VRAM/);
  assert.match(html, /Your request needs host PC&#39;s RAM and VRAM, so it was placed in queue until resources become available\. Tasks ahead of you: 2\./);
  assert.doesNotMatch(html, /Yuliya NY Quest image tool|Alpha - Architect/, 'the card talks about this request, not who holds it');
  const first = waitPostHtml(null, {
    waiting: { resourcesLabel: 'RAM + VRAM', holder: 'image tool', holderResources: 'RAM + VRAM', since: 2 },
    ahead: [],
    aheadCount: 0,
    tasksAhead: 1,
  });
  assert.match(first, /Your request needs host PC&#39;s RAM and VRAM.*Tasks ahead of you: 1\./);
  const both = waitPostHtml(
    { waiting: { server: 'PolyStrata', holder: 'someone' }, ahead: [], held: { server: 'PolyStrata' } },
    { waiting: { resourcesLabel: 'RAM', holder: 'image tool', holderResources: 'RAM', since: 2 }, ahead: [] },
  );
  assert.doesNotMatch(both, /waiting for the local server/, 'one queued request is not drawn twice');
  assert.match(both, /waiting for RAM/);
  assert.equal((both.match(/data-wait-post="1"/g) || []).length, 1);
  const screen = waitPostHtml(null, { waiting: { resources: ['screen', 'input'], resourcesLabel: 'Screen + keyboard and mouse' }, ahead: [], aheadCount: 0, tasksAhead: 1 });
  assert.match(screen, /Your request needs host PC&#39;s screen, keyboard and mouse.*Tasks ahead of you: 1\./);
});

test('the queued message itself is drawn as You, before the waiting notice', async () => {
  const { waitPostHtml } = await import('../web/wait-post.js');
  const at = new Date(2026, 11, 18, 20, 53, 23).getTime();
  const lease = {
    waiting: { server: 'Glia', holder: 'imagegen-ns - your message', kind: 'send', since: at },
    queued: {
      text: 'Some issues I found:\n1. Save button -> <floppy icon>\n2. TAB inserts a tab',
      files: [{ name: 'screen.png', mime: 'image/png' }],
      at,
    },
  };
  const html = waitPostHtml(lease);
  assert.match(html, /class="msg user is-queued" data-msg="user" data-queued-post="1"/);
  assert.match(html, /<span class="msg-role">You<\/span>/);
  assert.match(html, /<span class="msg-queue-state"[^>]*>queued<\/span>/);
  assert.match(html, /Some issues I found:\n1\. Save button -&gt; &lt;floppy icon&gt;\n2\. TAB inserts a tab/);
  assert.match(html, /screen\.png/, 'the attachment name is part of the message');
  assert.doesNotMatch(html, /data:image/, 'no file bytes are needed to name the attachment');
  assert.ok(html.indexOf('is-queued') < html.indexOf('data-wait-post="1"'), 'the message comes before its harness notice');

  // A resource wait replaces the server sentence but not the message the operator sent.
  const both = waitPostHtml(
    null,
    { waiting: { resources: ['ram', 'vram'], resourcesLabel: 'RAM + VRAM', since: at }, ahead: [] },
    lease.queued,
  );
  assert.match(both, /is-queued/);
  assert.match(both, /waiting for RAM \+ VRAM/);
  assert.ok(both.indexOf('is-queued') < both.indexOf('data-wait-post="1"'));

  // No queue entry: no invented post, and empty wording alone never paints.
  assert.equal(waitPostHtml({ waiting: lease.waiting }), waitPostHtml({ waiting: lease.waiting }, null, null));
  assert.doesNotMatch(waitPostHtml({ waiting: lease.waiting }, null, { text: '', files: [] }), /is-queued/);
});

test('states are per chat, and a finished chat is reported once', () => {
  const projects = [
    { directory: A, sessions: [{ id: 'ses_a' }] },
    { directory: B, sessions: [{ id: 'ses_b' }] },
  ];
  const before = chatStates({ projects, runs: new Map([[dirKey(B), { dir: B }]]), permissions: [], forms: [] });
  assert.deepEqual(before.get(dirKey(A)), { working: false, blocked: false, sessions: ['ses_a'] });
  assert.deepEqual(before.get(dirKey(B)), { working: true, blocked: false, sessions: ['ses_b'] });

  // Beta's worker reported; Alpha's Architect turn is live.
  const during = chatStates({
    projects,
    runs: new Map(),
    busySessions: new Set(['ses_a']),
    permissions: [],
    forms: [],
  });
  assert.deepEqual(transitions(before, during), [{ type: 'finished', key: dirKey(B) }]);
  // The very next look is not the same news again.
  assert.deepEqual(transitions(during, during), []);
});

test('a card that appears and is answered before the grace does not knock', () => {
  const timers = [];
  const events = [];
  const attention = createAttention({
    onBlocked: (key) => events.push(`blocked:${key}`),
    onFinished: (key) => events.push(`finished:${key}`),
    setTimer: (fn) => {
      const t = { fn, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      if (t) t.cleared = true;
    },
    finishDelayMs: 4000,
    blockDelayMs: 1200,
  });
  const key = dirKey(B);
  const state = (blocked, working = false) => new Map([[key, { working, blocked }]]);
  attention.note(state(false)); // baseline
  attention.note(state(true)); // a card arrives
  attention.note(state(false)); // the gate answered it
  for (const t of timers) if (!t.cleared) t.fn();
  assert.deepEqual(events, [], 'a card that came and went knocked');
});

test('a chat that finishes away from the screen chimes once, after the gap', () => {
  const timers = [];
  const events = [];
  const attention = createAttention({
    onFinished: (key) => events.push(key),
    setTimer: (fn) => {
      const t = { fn, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      if (t) t.cleared = true;
    },
  });
  const key = dirKey(B);
  const idle = new Map([[key, { working: false, blocked: false }]]);
  const working = new Map([[key, { working: true, blocked: false }]]);
  attention.note(working);
  attention.note(idle); // the gap the Architect uses to read the report
  attention.note(working); // the next task started
  attention.note(idle); // and finished
  for (const t of timers) if (!t.cleared) t.fn();
  assert.deepEqual(events, [key], 'the gap between two tasks chimed, or it chimed twice');
});

// The open chat used to chime the moment its work stopped, with the plan as its only guard.
// With Keep Building off the plan is right that no task is left, and the Architect still owes
// its turn — judging the report it was just handed. On 21 Nov the chime played into that gap
// while the workflow went on.
test('the open chat waits out the gap before it says the work is done', () => {
  const timers = [];
  const setTimer = (fn) => {
    const t = { fn, cleared: false };
    timers.push(t);
    return t;
  };
  const clearTimer = (t) => { if (t) t.cleared = true; };
  let working = false;
  let sounds = 0;
  const run = () => { sounds += 1; };

  // The report landed: hold the finish rather than play it.
  holdFinish(() => working, run, { setTimer, clearTimer });
  assert.equal(timers.length, 1, 'the finished-work chime was not held back');
  assert.equal(sounds, 0, 'it chimed the moment the worker stopped');

  // The Architect took the report within the grace: the hold is dropped, not sounded.
  working = true;
  timers[0].fn();
  assert.equal(sounds, 0, 'the chime played over the Architect reading its report');

  // Nothing followed the stop, so the same hold is the finish.
  working = false;
  holdFinish(() => working, run, { setTimer, clearTimer });
  const last = timers[timers.length - 1];
  assert.equal(last.cleared, false, 'a fresh gap reused a cancelled hold');
  last.fn();
  assert.equal(sounds, 1, 'a chat that really finished made no sound');

  // And work resuming before the grace is up cancels it outright.
  working = false;
  const held = holdFinish(() => working, run, { setTimer, clearTimer });
  held.cancel();
  assert.equal(timers[timers.length - 1].cleared, true, 'the hold was not cancelled');
});

test('a stopped chat does not chime, and the open chat is left to noteWorking', () => {
  const events = [];
  const attention = createAttention({
    onFinished: (key) => events.push(key),
    setTimer: (fn) => {
      fn();
      return 0;
    },
    clearTimer: () => {},
  });
  const b = dirKey(B);
  const a = dirKey(A);
  const map = (bWorking, aWorking) =>
    new Map([
      [a, { working: aWorking, blocked: false, sessions: ['ses_a'] }],
      [b, { working: bWorking, blocked: false, sessions: ['ses_b'] }],
    ]);
  attention.note(map(true, true));
  attention.quietUntil(B);
  attention.note(map(false, false), { openDir: A });
  assert.deepEqual(events, [], 'a stopped chat, or the open chat, chimed');
});

test('the open chat is recognised by its session when the page cannot name its folder', () => {
  // Reported 7 Dec: two finished-work chimes at once. The open chat's directory was empty
  // for a moment (the project list reloads on every event), so the watcher stopped treating
  // it as the open chat and chimed it too — while noteWorking chimed it as well.
  const events = [];
  const attention = createAttention({
    onFinished: (key) => events.push(key),
    setTimer: (fn) => {
      fn();
      return 0;
    },
    clearTimer: () => {},
  });
  const a = dirKey(A);
  const map = (working) => new Map([[a, { working, blocked: false, sessions: ['ses_a'] }]]);
  attention.note(map(true));
  attention.note(map(false), { openDir: '', openSession: 'ses_a' });
  assert.deepEqual(events, [], 'the open chat chimed through the watcher as well');
});

test('a report waiting for the Architect is work, and the grace is short', () => {
  const key = dirKey(B);
  const states = chatStates({
    projects: [{ directory: B, sessions: [{ id: 'ses_arch' }] }],
    awaiting: new Set([key]),
  });
  assert.equal(states.get(key)?.working, true, 'the report gap looked like a finish');
  // The old ten-second timer is gone: the pending judgment is tracked directly.
  assert.ok(FINISH_GRACE_MS <= 2000, `the grace is ${FINISH_GRACE_MS}ms; it must not delay a real finish`);

  const workerStillBusy = chatStates({
    projects: [{ directory: B, sessions: [{ id: 'ses_worker', internal: true }] }],
    busySessions: new Set(['ses_worker']),
  });
  assert.equal(workerStillBusy.get(key)?.working, false, 'a lingering worker session is not the Architect');
});

test('the waiting post says how many turns are ahead', async () => {
  const { waitPostHtml } = await import('../web/wait-post.js');
  const html = waitPostHtml({
    waiting: { server: 'PolyStrata', holder: 'gamma - your message', kind: 'send' },
    held: { server: 'PolyStrata', holder: 'VPA - coder-1 b1' },
    ahead: ['test - your message', 'beta - your message'],
    aheadCount: 2,
  });
  assert.match(html, /2 turns are ahead of this one/, 'the post promised a start three turns away');
  assert.match(html, /test - your message, then beta - your message/);
  assert.doesNotMatch(html, /starts when that turn ends/, 'only the next in line may say that');
});

// A render card carries no memory figure: the image model and chat model are never
// resident together, so there is nothing to check before asking.
test('a render card carries no memory refusal', () => {
  page();
  state.permissions = [
    {
      requestId: 'p_render2',
      sessionId: 'ses_a',
      directory: A,
      scope: 'imagegen',
      action: 'image',
      imagegenAsk: true,
    },
  ];
  const html = renderPermissionCards();
  assert.equal(/Free VRAM/.test(html), false);
  assert.equal(/disabled/.test(html), false);
});
