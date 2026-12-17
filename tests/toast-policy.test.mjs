// The operator's notice list (18 Dec): warnings and errors that change what they
// can safely do, plus news that has no other visible home. Ordinary confirmations,
// progress reports and echoes of on-screen state stay quiet. Ask the operator
// before adding a new notification type; this allow-list is the gate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function firstArguments() {
  const dir = path.join(ROOT, 'web');
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.js') && name !== 'toast.js')
    .sort();
  const out = new Set();
  for (const name of files) {
    const src = fs.readFileSync(path.join(dir, name), 'utf8');
    for (const hit of src.matchAll(/\btoast\(/g)) {
      let i = hit.index + 6;
      let depth = 1;
      let quote = null;
      let escaped = false;
      const start = i;
      for (; i < src.length && depth; i += 1) {
        const ch = src[i];
        if (quote) {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === quote) quote = null;
        } else if (ch === "'" || ch === '`' || ch === '"') quote = ch;
        else if (ch === '(') depth += 1;
        else if (ch === ')') depth -= 1;
        else if (ch === ',' && depth === 1) break;
      }
      out.add(src.slice(start, i).trim().replace(/\s+/g, ' '));
    }
  }
  return [...out].sort();
}

test('toasts are only the retained warnings, errors and startup model-list news', () => {
  assert.deepEqual(firstArguments(), [
    "'A folder is required'",
    "'Attachments Too Large'",
    "'Changes Discarded'",
    "'Chat Is Not Taking Files'",
    "'Chat Not Loaded'",
    "'Config Unavailable'",
    "'Copy failed'",
    "'Could Not Add The Note'",
    "'Could Not Archive The Project'",
    "'Could Not Cancel The Timer'",
    "'Could Not Check for Updates'",
    "'Could Not Clear Issues'",
    "'Could Not Clear The Folder'",
    "'Could Not Clear the Tool Census'",
    "'Could Not Compact'",
    "'Could Not Copy'",
    "'Could Not Forget Site'",
    "'Could Not Keep The PC Awake'",
    "'Could Not Load Earlier Messages'",
    "'Could Not Look At The Project'",
    "'Could Not Move The Project'",
    "'Could Not Open SynaBrowse'",
    "'Could Not Paste'",
    "'Could Not Read That File'",
    "'Could Not Read The Pasted Image'",
    "'Could Not Read the Skills'",
    "'Could Not Remove'",
    "'Could Not Rename the Project'",
    "'Could Not Reset Ask Counters'",
    "'Could Not Revert'",
    "'Could Not Save the Persona'",
    "'Could Not Save the Role'",
    "'Could Not Send The Answer'",
    "'Could Not Start ComfyUI'",
    "'Could Not Start The Probe'",
    "'Could Not Stop ComfyUI'",
    "'Could Not Stop The Download'",
    "'Could Not Take the Screen Back'",
    "'Could Not Withdraw'",
    "'Could not add the project'",
    "'Could not answer the request'",
    "'Could not interrupt'",
    "'Could not save settings'",
    "'Could not save the role model'",
    "'Could not save the thinking effort'",
    "'Could not stop'",
    "'File Is Gone'",
    "'File Too Large'",
    "'Files Did Not Follow'",
    "'Folder Missing'",
    "'No Chat To Paste Into'",
    "'No Project Open'",
    "'No Skills Available'",
    "'No project open'",
    "'Not wired yet'",
    "'Page Error'",
    "'Paste Too Large'",
    "'Private Failed'",
    "'Probe Not Started'",
    "'Project Busy'",
    "'Remote Access Failed'",
    "'Restart Refused'",
    "'Send failed'",
    "'Settings Are Open Elsewhere'",
    "'Some Skills Are Missing'",
    "'Steer Not Delivered'",
    "'Steer Not Sent'",
    "'Stop failed'",
    "'That Question Is Gone'",
    "'That Question Was Already Answered'",
    "'That Timer Is Gone'",
    "'Too Many Files'",
    "'Two Providers Share A Prefix'",
    "'Update Failed'",
    "'Wake Lock Released'",
    '`Could Not Change ${row.label}`',
    'ev.title',
    'note.title',
    "reveal ? 'Could Not Open The Folder' : 'Could Not Open The File'",
    "stopping ? 'Could Not Stop ComfyUI' : 'Could Not Start ComfyUI'",
    "what === 'cmd' ? 'Could Not Open a Command Prompt' : 'Could Not Open the Folder'",
  ]);
});

test('server notes reach the page only when they are on the keep list', () => {
  const src = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8');
  const block = src.match(/const NOTE_NOTICES = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(block, 'the note whitelist is missing');
  const titles = [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(titles, [
    'Run Stopped By The Harness',
    'QC Loop Capped',
    'The Model Stopped Without A Word',
    'No Response',
    'This Looks Like A Loop',
    'Stopped A Reasoning Loop',
    'A Reasoning Loop Would Not Stop',
  ]);
});

test('the startup provider model-list news still reaches the page', () => {
  const src = fs.readFileSync(path.join(ROOT, 'web/status-line.js'), 'utf8');
  assert.match(src, /const note = providerSyncNote\(sync\);[\s\S]*?toast\(note\.title, note\.body\)/);
});

test('the unmentioned tray balloon is gone', () => {
  const shell = fs.readFileSync(path.join(ROOT, 'shell/App.xaml.cs'), 'utf8');
  assert.doesNotMatch(shell, /ShowHintOnce|ShowBalloonTip|tray-hint-shown/);
});
