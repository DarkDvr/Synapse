// The Settings tabs and the panes they draw: one function per tab, returning
// markup only. They hold no state and call nothing that changes anything — the form
// is collected and saved by app.js — so a pane can be read as a list of fields.
//
// The tab ids here are the keys of the pane map at the bottom, and app.js adds the
// one pane that is not here: Providers, which is a real editor with its own state.
import { state } from './state.js';
import { visibleSkills } from './skill-list.js';
import { esc } from './format.js';
import { readPath } from './settings-data.js';
import { setField, setSlider, setSelect, setCheck, setGroup } from './settings-form.js';
import { DONE_SOUNDS, DONE_SOUND_DEFAULT, doneSoundName } from './notify.js';
import {
  CHAT_TEXT_DEFAULT,
  CHAT_TEXT_MIN,
  CHAT_TEXT_MAX,
  CHAT_TEXT_STEP,
  chatTextPx,
  LANGUAGES,
  GROUNDS,
  PANEL_OPACITY_MIN,
  PANEL_OPACITY_MAX,
  GROUND_STRENGTH_MIN,
  GROUND_STRENGTH_MAX,
  panelOpacity,
  groundStrength,
} from './ui-prefs.js';

// Three things in this module come from app.js: the two halves of the update page,
// and whether an update check is running. They are wired once at boot rather than
// imported, because each one reads state the app owns (the "checking" flag changes
// under it). Wired before any pane is drawn.
const wired = {
  updateSubText: () => '',
  updateBodyHtml: () => '',
  updateChecking: () => false,
};

export function panesWiring(fns) {
  Object.assign(wired, fns);
}

/** One line for the Settings panel, kept short enough to read at a glance. */
function skillsSummary() {
  const info = state.skillsInfo;
  if (!info) return 'Skills have not been read yet.';
  const total = visibleSkills(info.skills).length;
  const missing = (info.missing || []).map((m) => `${m.name} (${m.roles.join(', ')})`);
  const gone = (info.paths || []).filter((p) => !p.exists).map((p) => p.path);
  const dupeNames = [...new Set((info.paths || []).flatMap((p) => p.duplicates || []))];
  const bits = [`${total} skill(s) load, ${info.bundled ? `including Synapse's own in ${info.bundled}` : 'from the skills folder'}`];
  if (missing.length) bits.push(`not installed: ${missing.join(', ')}`);
  if (gone.length) bits.push(`extra folder missing: ${gone.join(', ')}`);
  if (dupeNames.length) bits.push(`also in your folder, so either copy may load: ${dupeNames.join(', ')}`);
  return bits.join(' · ');
}


// ── settings: six tabs over one config file ─────────────────────
// It used to be one long column of fourteen sections, which read as a wall: the
// port you need and the log level you never change had the same weight. The tabs
// are the app's own vocabulary - server, engine, providers, workers, tools,
// logging - and they buy the room to make Providers a real editor instead of two
// JSON blobs in a text field.
//
// Every pane renders from a *draft* (state.setDraft), not from the saved file.
// Leaving a tab collects its fields into the draft first, so a half-typed port
// survives a look at Providers, and Revert is then exactly "throw the draft away".
// Nothing reaches disk until Save Changes.

export const SETTINGS_TABS = [
  { id: 'general', label: 'General', icon: 'general' },
  { id: 'server', label: 'Server', icon: 'sliders' },
  { id: 'engine', label: 'Engine', icon: 'engine' },
  { id: 'browser', label: 'Browser', icon: 'globe' },
  { id: 'providers', label: 'Providers', icon: 'plug' },
  { id: 'workers', label: 'Workers', icon: 'nodes' },
  { id: 'tools', label: 'Tools', icon: 'tools' },
  { id: 'automation', label: 'Automation', icon: 'automation' },
  { id: 'prohibited', label: 'Prohibited', icon: 'shield' },
  { id: 'logging', label: 'Logging', icon: 'lines' },
  { id: 'updates', label: 'Check for Updates', icon: 'refresh' },
  { id: 'about', label: 'About', icon: 'info' },
];

// The four form primitives (setField, setSelect, setCheck, setGroup) come from
// ./settings-form.js: every pane below is a list of them and nothing else.

// ── panes ───────────────────────────────────────────────────────

function settingsServer(c) {
  return [
    setGroup(
      'Server',
      setField(c, 'Host', 'server.host', {
        restart: true,
        hint: 'The address the Synapse window is served on. 127.0.0.1 means only this machine can open it.',
      }) +
        setField(c, 'Port', 'server.port', {
          type: 'number',
          restart: true,
          hint: 'The port the Synapse window uses. Change it only if another program already uses this one.',
        }) +
        setCheck(
          c,
          'Open browser on start',
          'server.openBrowser',
          'Open a browser tab on Synapse when it starts. Off means you open it yourself.',
        ),
    ),
  ].join('');
}

function settingsEngine(c) {
  // Show what the engine actually resolved when the config is blank: these two
  // fields mean "auto" when empty, and an empty box hides the path in use.
  const detected = state.status?.engine || {};
  const binaryValue = readPath(c, 'engine.opencode.binary') || detected.binary || '';
  const homeValue = readPath(c, 'engine.opencode.home') || detected.home || '';
  return [
    setGroup(
      'Engine',
      setSelect(
        c,
        'Engine type',
        'engine.type',
        [{ v: 'opencode', l: 'OpenCode' }],
        { hint: 'Which agent engine Synapse drives. Only OpenCode is implemented.', restart: true },
      ) +
        setField(c, 'Engine port', 'engine.opencode.port', {
          type: 'number',
          restart: true,
          hint: 'The port Synapse asks the engine to listen on. It must differ from the Synapse port.',
        }) +
        setField(c, 'opencode.exe path (blank = auto-detect)', 'engine.opencode.binary', {
          wide: true,
          restart: true,
          value: binaryValue,
          hint: 'The engine program. Leave it blank and Synapse finds it by itself.',
        }) +
        setField(c, 'Password (blank = keep existing)', 'engine.opencode.password', {
          type: 'password',
          restart: true,
          attr: 'placeholder="unchanged"',
          hint: "Password for the engine's local API. Leave it blank to keep the password already saved.",
        }) +
        setField(c, 'Start timeout (seconds)', 'engine.opencode.startTimeoutMs', {
          type: 'number',
          scale: 1000,
          restart: true,
          hint: 'How long Synapse waits for the engine to report ready when it starts. Seconds.',
        }) +
        setField(c, 'Engine home (blank = data\\engine\\opencode)', 'engine.opencode.home', {
          wide: true,
          restart: true,
          value: homeValue,
          hint: 'Where the engine keeps its own settings, logs and data. Blank uses the copy inside Synapse; the machine-wide OpenCode install is never touched.',
        }) +
        `<p class="set-note">Running <strong>${esc(detected.version || 'not started')}</strong> from ` +
        `<code>${esc(detected.binary || 'auto-detected')}</code>.</p>` +
        `<div class="set-field wide" title="The model catalog ships inside the engine binary, so a stale model list means a stale copy. A copy inside bin\\opencode wins over a global install; Check for Updates fetches the newest from npm."><span>Engine version</span>` +
        `<button type="button" class="btn btn-secondary btn-sm" data-check-update>Check for Updates</button></div>`,
    ),
    setGroup(
      'Model Checks',
      setField(c, 'Max asks per model (1–20)', 'modelChecks.maxAsks', {
        type: 'number',
        hint: 'How many times Synapse may ask one model which tools it has before it stops asking. Between 1 and 20, counted across chats and restarts.',
      }) +
        `<div class="set-field" title="Set every model's ask count back to zero. Answers already learned are kept."><span>Ask counters</span>` +
        `<button type="button" class="btn btn-warn btn-sm" data-reset-asks>Reset Ask Counters</button></div>`,
    ),
    setGroup(
      'Compaction',
      setCheck(
        c,
        'Write summaries in the background',
        'engine.opencode.compactionBackground',
        'The engine writes the summary while the session keeps working, then applies it instantly at the threshold. ' +
          'That is free on a cloud model and a real generation on your own card for a local one, which is why it is ' +
          'off by default: with it off you wait at the threshold and the compaction events and the card tell the ' +
          'truth. The engine has one switch for every model it serves, so Multi\'s mixed roles share this answer. ' +
          'Applies when the engine starts.',
      ) +
      setField(c, 'Keep after compacting (tokens, 0 = engine default)', 'engine.opencode.compactionKeepTokens', {
        type: 'number',
        restart: true,
        hint: 'When the engine compacts, it writes a summary and carries the last N tokens of the conversation over word for word. 15,000 by default. The summary itself is the engine\'s and cannot be shortened; this can, and it is most of the prompt afterwards. 0 leaves the engine alone.',
      }) +
      setCheck(
        c,
        'Compact while you read the answer',
        'engine.opencode.compactionIdle',
        'When a turn ends and the next one is likely to cross the engine\'s own compaction point, the summary is written ' +
          'then — while you are reading the answer — instead of at the start of your next message. The chat stays ' +
          'exactly as it is: no new post, no working mark, and a message you send meanwhile starts as soon as the ' +
          'summary is done. Off: the engine compacts when it always did, and the wait lands on the next turn. ' +
          'Not used while background summaries are on: the engine has already written that one.',
      ),
      undefined,
      'The engine compacts at its own ceiling and keeps the last N tokens word for word; a smaller number means less to re-read after each compaction.',
    ),
  ].join('');
}

function settingsWorkers(c) {
  return [
    setGroup(
      'Looping',
      `<label class="set-check" title="Beta, experimental. Watches for a repeat — the same tool call four times in a window of twelve, or the same read-only answer three times — in a delegated run (interrupt and nudge) and in the operator's own turn (a steer, never an interrupt). It has produced false strikes on real work; off by default until it earns trust.">` +
        `<input data-path="worker.loopGuard" type="checkbox" ${c.worker?.loopGuard === true ? 'checked' : ''} />` +
        `<span>Detect looping (beta, experimental)</span></label>` +
      setCheck(
        c,
        'Stop a step that repeats itself',
        'worker.reasoningGuard',
        'On by default. A model can go round in circles without repeating a tool call: on 10 Dec one streamed 79,568 ' +
          'characters of thinking in 152 seconds, said "Let me start by updating System_recovery.md." 35 times and ' +
          'never called a tool, until Stop was pressed by hand. This watches the thinking as it streams and stops a ' +
          'step that copies one whole sentence eight times. A short phrase is never enough, so a model persuading ' +
          'itself ("let me do it") is left alone. It stops the step, then tells the model once to carry on.',
      ) +
      setCheck(
        c,
        'Detect looping by its pace',
        'worker.loopRate',
        'A model that falls into repetition decodes faster, because the next token is obvious. Measured here: ' +
          'Qwen4 starts at 60-70 tokens a second, climbs to 120-140 as its experts settle, and passes 300 when it ' +
          'loops. This watches the engine\'s own per-step timing and nudges the turn past the line below. Off by ' +
          'default: a model that is merely fast is not a loop.',
      ) +
      setField(c, 'Pace that is certainly a loop (tokens/s)', 'worker.loopRateMax', {
        type: 'number',
        value: c.worker?.loopRateMax ?? 200,
        attr: 'min="20" max="2000" step="10"',
        hint:
          'No model on this machine sustains over 200 tokens a second, and a loop goes well past 300. A step must ' +
          'also have run for two seconds and produced 150 tokens, so a short burst is not a strike. 20 to 2000.',
      }) +
        setField(c, 'Loops before the model is set aside', 'worker.loopLimit', {
          type: 'number',
          // A config saved before this existed has no key; the box shows the
          // default it would get rather than an empty field.
          value: c.worker?.loopLimit ?? 3,
          attr: 'min="1" max="20" step="1"',
          hint: 'How many loops one task may show before the model is marked ISSUES and the next coder takes over. 1 to 20.',
        }),
      undefined,
      'A loop is one phrase or one command repeated. Each rescue is one amber line; the third sends the task to the next coder.',
    ),
    setGroup(
      'Size and time',
      setField(c, 'Most steps per task (0 = no limit)', 'worker.maxTurns', {
        type: 'number',
        value: c.worker?.maxTurns ?? 80,
        attr: 'min="0" max="1000" step="1"',
        hint: 'A task that needs more steps than this is too big for one delegation: the run stops and the Architect is told to split it. Every step re-sends the whole conversation, so this is also the cost of one task. 0 turns the limit off.',
      }) +
        setField(c, 'Lease grace after a worker’s time is up (seconds)', 'worker.leaseGraceSec', {
          type: 'number',
          value: c.worker?.leaseGraceSec ?? 300,
          attr: 'min="5" max="3600" step="5"',
          hint: 'A worker can call lease before a long command. When the lease ends Synapse asks whether it needs more; this is how long it waits for that answer before treating the silence as a stall. One extension is allowed.',
        }),
      undefined,
      'A step is one model turn; a lease is a worker’s own warning that a command will be long.',
    ),
    setGroup(
      'Timers',
      setField(c, 'Restart after silence (minutes)', 'worker.stallSec', {
        type: 'number',
        scale: 60,
        hint: 'If a worker writes, reads and says nothing at all for this long, Synapse interrupts it and tells it to carry on from where it stopped. Any activity resets the clock, so a slow turn is never cut short however long it takes. Minutes.',
      }) +
        setField(c, 'Restarts allowed per task', 'worker.resumeMax', {
          type: 'number',
          hint: 'How many times one task may be interrupted for silence and told to continue before it is reported as stuck. 0 turns restarts off.',
        }) +
        setField(c, 'First retry wait (seconds)', 'worker.retryBaseSec', {
          type: 'number',
          hint: 'After a rate limit or a dropped connection, how long Synapse waits before asking the same worker to continue. It doubles with each retry. Seconds.',
        }) +
        setField(c, 'Longest retry wait (minutes)', 'worker.retryCapSec', {
          type: 'number',
          scale: 60,
          hint: 'The ceiling for that wait. Recoverable failures are retried indefinitely at this interval; there is no attempt limit, so only Stop ends one. Minutes.',
        }),
      undefined,
      'Rate limits and dropped connections are retried without spending an attempt. A retired model or a bad key is final, and reported.',
    ),
    setGroup(
      'Escalation',
      setField(c, 'Coder ladder (role ids, in order)', 'worker.ladder', {
        wide: true,
        value: (readPath(c, 'worker.ladder') || []).join(', '),
        hint: 'Roles that can stand in for one another, in escalation order. When a coder cannot do the job, the same task moves down this list.',
      }),
      undefined,
      'When a coder cannot do the job, the same task moves down this list — never to a role that is not on it.',
    ),
  ].join('');
}

/**
 * Settings → Tools → Image Gen: a written prompt becomes a picture, drawn on this machine.
 *
 * The marker is the whole capability check, and it is a word rather than a list on
 * purpose: nothing can ask a model "will you fit beside a renderer", so the operator
 * marks the ones that do by a word in a name Synapse already has. Every model without it
 * is told, by name, that it cannot render — which is a truer answer than a tool that
 * fails at the call.
 */
function settingsImagegen(c) {
  return setGroup(
    'Image Gen',
    setCheck(
      c,
      'Let models make pictures',
      'imagegen.enabled',
      'Offer the marked models a tool that turns a written prompt into a picture on your own ComfyUI, ' +
        'saved into the project so the model can open it and look. Every render asks you first. ' +
        'Takes effect after Synapse restarts, because the engine is told which tools exist when it starts.',
    ) +
      setField(c, 'Model name must contain', 'imagegen.marker', {
        value: String(readPath(c, 'imagegen.marker') || 'imagegen'),
        hint:
          'The word a model\'s name has to contain before Synapse offers it the tool. Not a model name: any ' +
          'model small enough to sit beside the renderer can carry it, and nothing here is hardcoded. A model ' +
          'without it is told by name that it cannot render, and is never told the tool exists.',
      }) +
      setField(c, 'ComfyUI address', 'imagegen.url', {
        hint:
          'Where ComfyUI answers — its API, not its page. http:// is added for you if you leave it off. ' +
          'Whether it is running is asked of ComfyUI itself, never guessed from a port being open.',
      }) +
      setField(c, 'ComfyUI folder (blank = never start it)', 'imagegen.home', {
        wide: true,
        hint:
          'The ComfyUI install — the folder holding "python_embeded" and "ComfyUI". Synapse writes its own ' +
          'launcher from this, inside its own data folder, so nothing of yours has to carry Synapse\'s flags. ' +
          'Blank means Synapse never starts ComfyUI: a render with it down is refused instead.',
      }) +
      setField(c, 'Launch arguments', 'imagegen.args', {
        wide: true,
        hint:
          'What Synapse\'s launcher passes to ComfyUI. Plain by default; the flags that make a render fit ' +
          'beside a large model are this machine\'s business, so they go here — --reserve-vram for the room ' +
          'to leave another model, --force-fp16 for precision. --disable-auto-launch is added by the shipped ' +
          'template and is not optional: the portable build opens a browser without it.',
      }) +
      setField(c, 'Launcher script (blank = use Synapse\'s own)', 'imagegen.launch', {
        wide: true,
        hint:
          'A script of your own, used instead of the generated one. Blank is the normal case and means the app ' +
          'writes and runs its own copy. Point this at a script only when the install needs something the ' +
          'template cannot express — and never at a launcher you start by hand: a different script is a ' +
          'different ComfyUI, with different memory flags.',
      }) +
      setField(c, 'ComfyUI output folder', 'imagegen.output', {
        wide: true,
        hint:
          'Where ComfyUI writes its pictures. Synapse finds the finished file here and copies it into the ' +
          'project; the save node\'s filename prefix decides the subfolder inside this folder.',
      }) +
      setCheck(
        c,
        'Allow non-local models to use ImageGen',
        'imagegen.remote',
        'Let a model that does not run on this machine ask for a picture too — a cloud model costs your card ' +
          'nothing but the render itself, so the name check above is waived for it. It is told the tool exists ' +
          'in the same short brief a local marked model gets. A local model without the word in its name is ' +
          'still refused, by name.',
      ) +
      setCheck(
        c,
        'Keep the image model loaded between renders',
        'imagegen.keepWarm',
        'Leave the renderer in memory after each picture. Faster for a run of edits; slower for the chat, ' +
          'because the text model and the renderer are then sharing the card. Off hands the whole card back ' +
          'after every render, which is better when the model beside it is large.',
        readPath(c, 'imagegen.keepWarm') !== false,
      ) +
      setField(c, 'Free VRAM a render needs (GB)', 'imagegen.minFreeGb', {
        type: 'number',
        attr: 'min="0" max="48" step="0.5"',
        hint:
          'While the card has less than this free, a render card cannot be allowed: Allow and Always Allow are ' +
          'disabled, Auto-Permissions does not arm it, and the card counts five minutes down to a denial that ' +
          'tells the model to use placeholders. The card is re-read every 5 seconds, so freeing memory unlocks ' +
          'it. About 7 GB is the renderer itself plus its buffers. 0 turns the check off. Read from the graphics ' +
          'driver; where it cannot be read, the card is assumed to have room.',
      }) +
      `<p class="set-note">The tool appears in a session after Synapse restarts. Right now the word is ` +
      `<strong>${esc(String(readPath(c, 'imagegen.marker') || 'imagegen'))}</strong>: a model whose name ` +
      `contains it may render, and every other model is told why it cannot. Available to the Architect and ` +
      `Designer roles only — a coder is never told the tool exists.</p>`,
    undefined,
    'A model writes a prompt, your ComfyUI draws it, and the picture lands in the project where the model ' +
      'can open it. Nothing leaves this machine, and nothing is drawn without you allowing it first.',
  );
}

function settingsTools(c) {
  return [
    settingsImagegen(c),
    setGroup(
      'Tool Census',
      setCheck(
        c,
        'Clear the tool census on every start',
        'tools.resetOnBoot',
        'Start the tool-call counts from zero each time Synapse starts, so they describe this session rather than every test run ever.',
      ) +
        `<div class="set-field wide" title="Delete the tool-call counts now."><span>Counts</span>` +
        `<button type="button" class="btn btn-warn btn-sm" data-clear-tools>Clear Tool Census</button></div>`,
    ),
    setGroup(
      'Skills',
      setField(c, 'Extra skill folders (separate with ;)', 'engine.opencode.skillPaths', {
        wide: true,
        restart: true,
        value: (c.engine?.opencode?.skillPaths || []).join(';'),
        hint: "Extra folders of agent skills, separated by semicolons. Synapse's own skills and your ~/.agents/skills always load; add a folder here only for skills in neither.",
      }) +
        `<p class="set-note">${esc(skillsSummary())}</p>`,
      undefined,
      "Synapse's own skills ship beside the app and always load; a name in both places loads the shipped copy.",
    ),
  ].join('');
}


/**
 * Settings → General: the interface's own choices, and the first tab because it is
 * where a person goes when they want Synapse to behave differently rather than the
 * engine to work differently. Everything here is read the moment it is saved: none
 * of it needs a restart.
 *
 * Two settings today. The chat's text size is one number, and the transcript is
 * drawn from it (web/synapse.css multiplies every size in the chat by `--chat-fs`);
 * the bounds are enforced here and again in the config, because a number typed into
 * a box is not a promise. The language list holds English alone until a
 * translation exists.
 */
function settingsGeneral(c) {
  const px = chatTextPx(readPath(c, 'ui.chatTextPx'));
  return [
    setGroup(
      'Interface',
      setSlider(c, 'Chat Text Size', 'ui.chatTextPx', {
        min: CHAT_TEXT_MIN,
        max: CHAT_TEXT_MAX,
        step: CHAT_TEXT_STEP,
        unit: 'px',
        value: px,
        hint:
          'The size of the conversation — nothing else, not the rail, the cards or the composer. ' +
          `${CHAT_TEXT_MIN} to ${CHAT_TEXT_MAX} px in whole points. Ctrl + wheel, Ctrl + plus and Ctrl + minus ` +
          `move the same setting, and Ctrl + 0 puts it back to ${CHAT_TEXT_DEFAULT}px.`,
      }) +
        setSelect(
          c,
          'Language',
          'ui.language',
          LANGUAGES,
          {
            value: String(readPath(c, 'ui.language') || 'en'),
            hint: 'English for now; Russian is planned. Model output is never translated — it answers in the language you write to it.',
          },
        ) +
        setCheck(
          c,
          'Worker messages',
          'ui.workerCards',
          "Draw a worker's tool calls as the Architect's one-line cards, and its prose as a paragraph, instead of grey sentences that vanish. Off restores the silent trace; the switch takes effect on the next render.",
          readPath(c, 'ui.workerCards') !== false,
        ),
      undefined,
      'Scales the whole conversation, headings and code included. The smallest that still reads is ' +
        `${CHAT_TEXT_MIN}px; the largest that keeps an answer above the composer is ${CHAT_TEXT_MAX}px.`,
    ),
    // Notices lived in their own tab until 2 Nov. One setting does not need a
    // tab, and a tab that holds one setting is a place the operator forgets to
    // look. Same fields, same words.
    setGroup(
      'Looks',
      setSelect(c, 'Background', 'ui.background', GROUNDS, {
        value: String(readPath(c, 'ui.background') || GROUNDS[0].v),
        hint:
          'The picture behind the working area, from the assets shipped with the app. Nebula is the ' +
          'blue-and-teal one; Neural is the field with orange and green nodes; None keeps the dark ' +
          'blue-grey the app had before.',
      }) +
        setSlider(c, 'Panel Opacity', 'ui.panelOpacity', {
          min: PANEL_OPACITY_MIN,
          max: PANEL_OPACITY_MAX,
          step: 1,
          unit: '%',
          value: panelOpacity(readPath(c, 'ui.panelOpacity')),
          hint:
            'How opaque the conversation, the role cards and the plan are over the picture — one surface ' +
            'for all three. Lower lets more of the picture through, and asks more of the text.',
        }) +
        setSlider(c, 'Background Strength', 'ui.backgroundStrength', {
          min: GROUND_STRENGTH_MIN,
          max: GROUND_STRENGTH_MAX,
          step: 2,
          unit: '%',
          value: groundStrength(readPath(c, 'ui.backgroundStrength')),
          hint:
            'How strong the picture is on the stage behind the panels. The panels keep their own share of ' +
            'it, so this darkens them with it.',
        }),
      undefined,
      'One picture behind everything, one translucent surface over it. Both sliders apply as you drag; Save is ' +
        'still the write.',
    ),
    setGroup(
      'Finished Work',
      setSelect(c, 'Sound', 'notify.doneSound', DONE_SOUNDS, {
        value: doneSoundName(String(readPath(c, 'notify.doneSound') ?? DONE_SOUND_DEFAULT)),
        hint: 'Played when the chat you are looking at goes quiet after the Architect worked — its last words already on screen and nothing else running. Not on Stop, and not when the turn failed.',
      }) +
        `<div class="set-field" title="Hear the sound before you save it."><span>Preview</span>` +
        `<button type="button" class="btn btn-secondary btn-sm" data-test-sound>Play It</button></div>` +
        setCheck(
          c,
          'AI screen usage alerts',
          'notify.screenSounds',
          'A rising chime when the AI takes your mouse and keyboard, a falling one when it gives them back. Off leaves the badge and the toast, which say the same thing in words.',
        ) +
        setCheck(
          c,
          'SynaBrowse is waiting',
          'notify.browserSounds',
          'One chime when SynaBrowse puts its window on the second monitor for you — a sign-in, or a check only you can pass. Off leaves the toast and the blinking taskbar button.',
        ),
      undefined,
      'Seven short sounds, built into the app — four for finished work, two for the screen lease and one for SynaBrowse. Only the chat you are looking at chimes; a run elsewhere shows its dot in the rail.',
    ),
  ].join('');
}

/**
 * Settings → Automation: how patient the harness is.
 *
 * Four waits, one per switch, global — they describe the harness's patience, not
 * a project, so changing one applies to every project past and future. Which
 * switches are ON is per project: the cog in the chat, and the note here says so.
 * A new project starts with Keep Building on and the other three off.
 */
function settingsAutomation(c) {
  const num = (key, fallback) => {
    const n = Number(readPath(c, `automation.${key}`));
    return Number.isFinite(n) ? n : fallback;
  };
  return [
    setGroup(
      'Delays',
      setField(c, 'Keep Building — Wait Before the Next Task (seconds)', 'automation.keepBuildingSec', {
        type: 'number',
        value: num('keepBuildingSec', 5),
        attr: 'min="0" max="600" step="1"',
        hint: 'The pause between a worker’s report and the Architect starting the next task. Seconds, 0 to 600. Long enough to read the report if you are watching.',
      }) +
        setField(c, 'Auto-Permissions — Wait Before Allowing (seconds)', 'automation.permissionsSec', {
          type: 'number',
          value: num('permissionsSec', 10),
          attr: 'min="0" max="3600" step="1"',
          hint: 'How long a permission card waits before Auto-Permissions allows it once. Seconds, 0 to 3600. 0 allows at once, without drawing a card.',
        }) +
        setField(c, 'Auto-Answer — Wait Before Answering (seconds)', 'automation.answerSec', {
          type: 'number',
          value: num('answerSec', 30),
          attr: 'min="0" max="3600" step="1"',
          hint: 'How long a question waits before Auto-Answer takes the Recommended option (or the top one). Seconds, 0 to 3600.',
        }) +
        setField(c, 'Auto-Shutdown — Idle Time Before Turning Off (minutes)', 'automation.shutdownMin', {
          type: 'number',
          value: num('shutdownMin', 5),
          attr: 'min="1" max="180" step="1"',
          hint: 'How long Synapse waits with nothing running and nothing left to start before it shows the 20-second shutdown countdown. Minutes, 1 to 180.',
        }),
      undefined,
      'The waits all four switches obey. Which switches are on belongs to each project — the cog between Stop and Send.',
    ),
    setGroup(
      'Power',
      setCheck(
        c,
        'Keep PC Awake',
        'automation.keepAwake',
        'Hold a Windows wake lock so this PC does not sleep or hibernate while Synapse is running. Global: it applies to the machine, and the cog in the chat toggles the same switch.',
      ) +
        setCheck(
          c,
          'Also Keep The Monitor On',
          'automation.keepDisplay',
          'The amplified half: while Keep PC Awake is on, the screen is kept on too, instead of following Windows’ own turn-off time. Has no effect on its own.',
        ),
      undefined,
      'Keep PC Awake holds the system awake; Also Keep The Monitor On adds the display to the same request.',
    ),
  ].join('');
}

// ── Prohibited ──────────────────────────────────────────────────
// The PROHIBITED tier: paths Synapse may read and must never change. The list
// belongs to the server (src/protection.js); this pane edits only each entry's
// tick, so a built-in can be switched off but never deleted out of the file.
// The four handlers (load, tick, remove, add) stay in app.js: they edit the draft
// and re-render the window, which is the app's own state machine, not a pane's job.

function settingsProhibited(c) {
  const entries = state.protection?.entries || [];
  const builtins = entries.filter((entry) => entry.builtin);
  // Both lists store the refusals: an id in builtinsOff means its Write is cleared,
  // an id in builtinsSealed means its Read is cleared. The boxes are the permissions.
  const writeOff = new Set((c.protection?.builtinsOff || []).map(String));
  const readOff = new Set((c.protection?.builtinsSealed || []).map(String));
  const added = Array.isArray(c.protection?.paths) ? c.protection.paths : [];
  const boxes = (kind, key, write, read, mandatory = false) => `
      <input type="checkbox" class="prot-check" data-prot-write="${esc(key)}" data-prot-kind="${kind}"${write ? ' checked' : ''}${mandatory ? ' disabled' : ''}
             title="${mandatory ? 'Mandatory: a project may not change another project' : write ? 'Changes allowed: untick to refuse every change to this path' : 'Changes refused before any permission card'}"
             aria-label="Allow changes to ${esc(key)}" />
      <input type="checkbox" class="prot-check" data-prot-read="${esc(key)}" data-prot-kind="${kind}"${read ? ' checked' : ''}${mandatory ? ' disabled' : ''}
             title="${mandatory ? 'Mandatory: a project may not read another project' : read ? 'Reads allowed: untick to refuse reads as well' : 'Reads refused: tick to allow reading this path'}"
             aria-label="Allow reads of ${esc(key)}" />`;
  const row = ({ kind, key, target, builtin, write, read, mandatory = false }) => `
    <div class="prot-row">
      <span class="prot-path" title="${esc(target)}"><span class="prot-name">${esc(target)}</span>${builtin ? '<span class="prot-tag is-builtin">Built-in</span>' : ''}${mandatory ? '<span class="prot-tag">Mandatory</span>' : ''}</span>
      ${boxes(kind, key, write, read, mandatory)}
      ${builtin
        ? '<button type="button" class="prot-x" disabled title="Built-in paths can be switched off but not removed" aria-label="Built-in path, cannot be removed">✕</button>'
        : `<button type="button" class="prot-x" data-prot-del="${esc(target)}" title="Remove this path from the list" aria-label="Remove ${esc(target)}">✕</button>`}
    </div>`;
  const rows = [
    ...builtins.map((entry) =>
      row({
        kind: 'builtin',
        key: entry.id,
        target: entry.path,
        builtin: true,
        // The server refuses both boxes for a mandatory entry; showing them ticked
        // would be a promise it does not keep (15 Nov).
        write: entry.mandatory ? false : writeOff.has(entry.id),
        read: entry.mandatory ? false : !readOff.has(entry.id),
        mandatory: entry.mandatory === true,
      }),
    ),
    ...added.map((entry) =>
      row({
        kind: 'added',
        key: entry.path,
        target: entry.path,
        builtin: false,
        write: entry.write === true,
        read: entry.read === true,
      }),
    ),
  ].join('');
  return `
    <section class="set-group prot-pane">
      <h4 title="Built-in entries can be switched off but not removed; paths you add can be deleted. Each box is a permission: a cleared Write refuses every change to that path; a cleared Read refuses reading it too. The most specific entry wins, so a subfolder can be allowed inside a protected folder.">Prohibited</h4>
      <p class="set-note">Tick the checkboxes to allow that action.</p>
      <div class="prot-table">
        <div class="prot-row is-head" aria-hidden="true">
          <span class="prot-path">Path</span>
          <span class="prot-head">Write</span>
          <span class="prot-head">Read</span>
          <span class="prot-head"></span>
        </div>
        ${rows || '<div class="prot-empty">Loading the list…</div>'}
        <div class="prot-row is-add">
          <input id="protAddPath" class="site-add-input" type="text" spellcheck="false" autocomplete="off"
                 placeholder="type a path, then Add" aria-label="Path to protect"
                 title="Type the full path. A new path starts protected for writes and readable, like the built-ins." />
          <span class="prot-head"></span>
          <span class="prot-head"></span>
          <button type="button" class="btn btn-secondary btn-sm site-add-btn" id="protAdd"
                  title="Add this path to the prohibited list">Add</button>
        </div>
      </div>
    </section>`;
}

function settingsLogging(c) {
  const debugOn = readPath(c, 'logging.debug.enabled');
  return [
    setGroup(
      'Logging',
      `<p class="set-sub">App, engine, session &amp; tool logs:</p>` +
        setField(c, 'Retention (days)', 'logging.retentionDays', {
          type: 'number',
          hint: 'How many days the app, engine, session and tool logs are kept. Days.',
        }) +
        setField(c, 'Max file size (MB)', 'logging.maxFileMb', {
          type: 'number',
          hint: 'When a log file reaches this size it is rotated to a .1 file and a fresh one is started. Megabytes.',
        }) +
        setCheck(
          c,
          'Also enable Debug log (verbose):',
          'logging.debug.enabled',
          'Write everything, from every channel, into logs\debug.log. It is what to turn on to catch a tricky bug; it is bounded by the two numbers below.',
        ) +
        setField(c, 'Retention (days)', 'logging.debug.retentionDays', {
          type: 'number',
          hint: 'How many days debug.log is kept. Two is the default: the detail matters while the bug is fresh.',
        }) +
        setField(c, 'Max file size (MB)', 'logging.debug.maxFileMb', {
          type: 'number',
          hint: 'When debug.log reaches this size it is rotated to debug.1.log. Twenty megabytes is the default, because the chatter is enormous.',
        }),
      undefined,
      `One file per channel in logs\\. ${debugOn ? '' : 'The debug file is off, so only the channel files are written. '}The console mirrors warnings and errors from every channel; the provider diary keeps its own 30 days.`,
    ),
  ].join('');
}

// ── about ───────────────────────────────────────────────────────

/** A short, standard about page: mark, name, version, two empty lines, credits. */
function settingsAbout() {
  const version = String(state.status?.version || '').trim() || 'unknown';
  return `
    <div class="about">
      <img class="about-mark" src="/icon-64.png" alt="" width="56" height="56" />
      <h2>Synapse</h2>
      <p class="about-version">Version ${esc(version)}</p>
      <div class="about-gap" aria-hidden="true"></div>
      <dl class="about-facts">
        <dt>Created by</dt><dd>DarkDvr</dd>
        <dt>Contact</dt><dd><a href="mailto:darkdvr1@yandex.ru">darkdvr1@yandex.ru</a></dd>
        <dt>Source</dt><dd><a href="https://github.com/DarkDvr/Synapse" target="_blank" rel="noreferrer">github.com/DarkDvr/Synapse</a></dd>
        <dt>Licence</dt><dd>AGPL-3.0-only</dd>
      </dl>
      <p class="about-free">Free software: use it, share it, change it. Keep the copyright notices; a modified version must say so. No account, no subscription, no telemetry.</p>
      <div class="about-actions">
        <button class="btn btn-secondary btn-sm" type="button" data-close-about>Close</button>
      </div>
    </div>`;
}

/** Updates as a Settings page: the chip's two cards and console, with a Check
 *  Again button because the Settings footer has nothing to save here. */
function settingsUpdates() {
  const busy = state.updateBusy;
  return `
    <section class="set-group upd-pane">
      <h4>Updates</h4>
      <p class="set-note">${esc(wired.updateSubText())}</p>
      <div class="upd-pane-bar">
        <button class="btn btn-secondary btn-sm" type="button" data-check-updates ${busy || wired.updateChecking() ? 'disabled' : ''}>${wired.updateChecking() ? 'Checking…' : 'Check Again'}</button>
        ${busy ? '<span class="upd-note">An update is running. Settings stays open until it finishes.</span>' : ''}
      </div>
      ${wired.updateBodyHtml()}
    </section>`;
}

// SynaBrowse: the browser the harness owns. It ships with Synapse, so there is no
// enable switch and no second browser to choose — only how long it stays open and
// which sites have a session. The sign-in row is the one control here that does
// something immediately instead of at Save: it puts that browser on the second
// monitor so a person can log in, which is the only part a person must do.
// "2 days ago" for the Sites table: an age, because how long a session lasts is the
// site's decision and a countdown would be a number the harness invented.
function ago(at) {
  const ms = Date.now() - Number(at || 0);
  if (!at || ms < 0) return '';
  const min = Math.floor(ms / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

function settingsBrowser(c) {
  const sites = Array.isArray(c.browser?.sites) ? c.browser.sites : [];
  // One row per session, and a last row that is the form: type an address in the site
  // column, press Sign In in the "last used" column. The table is the whole control — no
  // separate Sign In section to find (the operator asked for exactly this shape).
  const rows = sites.map((site) => `
    <div class="prot-row is-sites">
      <span class="prot-path" title="${esc(site.url || site.host)}"><span class="prot-name">${esc(site.host)}</span></span>
      <span class="site-when">${esc(ago(site.signedInAt) || '—')}</span>
      <span class="site-when">${esc(site.lastUsedAt ? ago(site.lastUsedAt) : 'never')}</span>
      <button type="button" class="prot-x" data-site-forget="${esc(site.host)}"
              title="Forget ${esc(site.host)}: remove the row and clear its cookies from the profile"
              aria-label="Forget ${esc(site.host)}">✕</button>
    </div>`).join('');

  return [
    setGroup(
      'SynaBrowse',
      `<p class="set-note">SynaBrowse ships with Synapse and is always available to models. There is no switch and no second browser to choose; when a site needs a sign-in, the model asks and you approve it here.</p>` +
        setField(c, 'Close the browser after (minutes with no browsing)', 'browser.idleMinutes', {
          type: 'number',
          value: c.browser?.idleMinutes ?? 5,
          attr: 'min="1" max="60" step="1"',
          hint: 'The browser is about 300 MB of RAM. After this long with no tool call it is closed; the profile keeps every sign-in, so the next call starts it again. 1 to 60 minutes.',
        }),
      undefined,
      'A browser the harness owns, on its own profile. One browser, one profile, one session per site — no host list to maintain.',
    ),
    setGroup(
      'Signed In',
      `<div class="prot-table">
        <div class="prot-row is-sites is-head" aria-hidden="true">
          <span class="prot-path">Site</span>
          <span class="prot-head">Signed in</span>
          <span class="prot-head">Last used</span>
          <span></span>
        </div>
        ${rows}
        <div class="prot-row is-sites is-add">
          <input id="browserSigninUrl" class="site-add-input" type="text" spellcheck="false"
                 placeholder="type an address, then Sign In" aria-label="Address to sign in to" />
          <span class="site-when"></span>
          <button class="btn btn-secondary btn-sm site-add-btn" type="button" id="browserSignin">Sign In…</button>
          <span></span>
        </div>
      </div>
      <p class="set-note site-signin-note" id="browserSigninNote" role="status" aria-live="polite"></p>`,
      undefined,
      'A session lives in the browser’s own profile until the site expires it — that is the site’s decision, so the table shows an age rather than a countdown. Type an address in the last row and press Sign In; the row becomes a real entry once the sign-in is confirmed.',
    ),
  ].join('');
}

// The pane map: the tab id is the key, so a tab with no pane is impossible and a
// pane with no tab is unused. app.js adds `providers` to this object.
export const PANES = {
  general: settingsGeneral,
  server: settingsServer,
  engine: settingsEngine,
  browser: settingsBrowser,
  workers: settingsWorkers,
  tools: settingsTools,
  automation: settingsAutomation,
  prohibited: settingsProhibited,
  logging: settingsLogging,
  updates: settingsUpdates,
  about: settingsAbout,
};
