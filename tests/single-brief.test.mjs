// Single mode is a chat, not this harness — and the brief has to say so even when
// the project is full of the harness's own paperwork.
//
// The failure this earns: a Multi session was switched to Single to ask for one
// small thing (copy the exe to a folder). The brief quoted the stored requirement
// — the whole Multi-mode campaign, "Continue work", an old issue list — and the
// model then opened .project/plan.json and decided from t21 whether the build was
// current, reporting on t18 and t20. Nothing was wrong with the answer; the model
// was still standing in a plan that was not this conversation's.
//
// So three things have to hold: the stored request is not quoted, a plan on disk
// is named only to be refused, and nothing in the Single brief calls it an
// Architect, a role, or a report. Multi must be untouched by all of it.
import fs from 'node:fs';
import path from 'node:path';

import { briefSession } from '../src/plans.js';
import { describeSkills } from '../src/skills.js';
import { createApi } from '../src/api.js';
import { tmpdir } from './tmpdir.mjs';

const ROOT = tmpdir('synapse-single-brief-');
const DIR = path.join(ROOT, 'project');
const quiet = { info() {}, debug() {}, warn() {}, error() {} };

const checks = [];
const expect = (label, ok, detail) =>
  checks.push(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  <- ${detail}` : ''}`);

const REQUIREMENT =
  'Build a Windows app with a graph.\n\n---\n\nYour work got interrupted, continue\n\n---\n\nContinue work';

const writePlan = () => {
  fs.mkdirSync(path.join(DIR, '.project'), { recursive: true });
  fs.writeFileSync(
    path.join(DIR, '.project', 'plan.json'),
    JSON.stringify({
      version: 1,
      goal: 'The old campaign goal',
      tasks: [{ id: 't21', title: 'Republish', role: 'coder-1', status: 'doing', detail: 'd' }],
    }),
    'utf8',
  );
};

try {
  fs.mkdirSync(path.join(DIR, '.project'), { recursive: true });
  fs.writeFileSync(path.join(DIR, '.project', 'requirement.md'), `# The operator's request\n\n${REQUIREMENT}\n`, 'utf8');

  // ── Single, in a project that carries the earlier task's paperwork ──
  writePlan();
  const single = briefSession({ dir: DIR, role: 'architect', single: true });
  expect('Single does not quote the stored request', !single.includes('Continue work'), single.slice(0, 200));
  expect('Single does not re-tell the operator its old request', !single.includes('Where this project stands'));
  expect('Single names the plan only to refuse it', single.includes('plan.json') && single.includes('ignore it'));
  expect('and says the plan is not this conversation', single.includes('not for this conversation'));
  expect('Single says there is nothing to hand work to', single.includes('do not delegate'));
  expect('Single never calls it an Architect', !/architect/i.test(single));
  expect('Single does not describe a work list or a team', !/task list you own|worker|Delegate the/i.test(single));
  expect('Single keeps the question tool convention', single.includes('(Recommended)'));
  expect(
    'Single names a scratch folder and refuses the machine temp',
    /Scratch folder: .*\.project[\\/]scratch/.test(single) && /never the machine's temp folder/.test(single),
    single.slice(0, 260),
  );
  expect(
    'the brief keeps app data beside the exe',
    /App data lives with the app/.test(single) && /Never %APPDATA%/.test(single),
  );
  // ── Single in a project nobody has planned in: the plan is not mentioned ──
  const bare = path.join(ROOT, 'bare-project');
  fs.mkdirSync(bare, { recursive: true });
  const singleBare = briefSession({ dir: bare, role: 'architect', single: true });
  expect('no plan file, no plan line', !singleBare.includes('plan.json'), singleBare);
  expect('no plan file, still a single conversation', singleBare.includes('do not delegate'));

  // ── Single in a project whose folder Synapse made and left an empty plan in ──
  // Measured 8 Dec: the test project was one request old, `.project/plan.json` held
  // `{goal: '', tasks: []}`, and the brief still said it carried earlier work to ignore.
  const emptyPlan = path.join(ROOT, 'empty-plan');
  fs.mkdirSync(path.join(emptyPlan, '.project'), { recursive: true });
  fs.writeFileSync(
    path.join(emptyPlan, '.project', 'plan.json'),
    JSON.stringify({ version: 1, goal: '', tasks: [] }),
    'utf8',
  );
  // Synapse writes the document on the first message; without it the line is simply absent.
  fs.writeFileSync(
    path.join(emptyPlan, '.project', 'project.md'),
    '# empty-plan — project document\n\n<!-- synapse:current -->\n## Current\n\nRequest: draw a banner\n<!-- /synapse:current -->\n\n<!-- synapse:handover -->\n## Handover\n<!-- /synapse:handover -->\n\n<!-- synapse:notes -->\n## Notes\n<!-- /synapse:notes -->\n\n<!-- synapse:log -->\n## Log\n\n### chat · 8 Dec 2026, 18:36\ndraw a banner\n<!-- /synapse:log -->\n',
    'utf8',
  );
  const singleEmpty = briefSession({ dir: emptyPlan, role: 'architect', single: true });
  expect('an empty plan is not named as earlier work', !singleEmpty.includes('plan.json'), singleEmpty);
  // The document line says what the file holds, not how old it is: on a first message
  // the Current section is this conversation's own request.
  expect('the project document says what it keeps', singleEmpty.includes('decisions in force'), singleEmpty);
  expect('and does not claim decisions from earlier', !singleEmpty.includes('earlier decisions'));

  // ── Multi quotes the project's *latest* request, not its first ──
  const multi = briefSession({ dir: DIR, role: 'architect', single: false });
  expect('Multi quotes the latest request', multi.includes('Continue work'));
  expect('Multi does not quote the original one', !multi.includes('Build a Windows app with a graph'));
  expect('Multi still points at the plan it owns', multi.includes('you own this file'));
  expect('Multi still has the judge, not build rule', multi.includes('You judge; you do not build'));
  expect('Multi does not carry the Single refusal', !multi.includes('do not delegate'));

  // ── the skills line stops speaking about roles and reports in a chat ──
  const cfg = { roles: { architect: { skills: ['visual-review'], mustLoad: ['visual-review'] } } };
  const roleSkills = describeSkills(cfg, 'architect');
  const chatSkills = describeSkills(cfg, 'architect', {
    chat: true,
    available: ['aesthetic-foundations', 'frontend-design', 'visual-review'],
  });
  expect('the Architect skills line says judge and report', /judge the next piece of work/.test(roleSkills) && /your report/.test(roleSkills));
  expect('the Single skills line says neither', !/judge/.test(chatSkills) && !/your report/.test(chatSkills), chatSkills);
  expect(
    'the Single skills line names what the machine has, not the Architect’s list',
    chatSkills.includes('frontend-design') && chatSkills.includes('visual-review'),
    chatSkills,
  );
  expect('a chat refuses nothing', !/Any other skill is refused/.test(chatSkills), chatSkills);
  const noCatalogue = describeSkills(cfg, 'architect', { chat: true });
  expect(
    'without the catalogue it still says every skill is open',
    /every one is open to you/.test(noCatalogue) && !/visual-review/.test(noCatalogue),
    noCatalogue,
  );

  // ── a Single turn is recorded as a chat, never as the project's request ──
  const makeApi = (singleMode) => {
    const engine = {
      status: () => ({ ready: true, kind: 'stub' }),
      getSession: async (id) => ({ id, directory: DIR, single: singleMode }),
      setInstruction: async () => true,
      prompt: async () => ({}),
      getMessages: async () => [],
      listForms: async () => [],
      listPendingPermissions: async () => [],
      listActiveSessions: async () => [],
    };
    return createApi({
      getConfig: () => ({}),
      applyConfig: async () => {},
      engine,
      logger: { channel: () => quiet },
      getBootError: () => null,
      projects: {},
      toolStats: null,
      probe: null,
      modelCache: null,
      inspectModel: null,
      probeDir: null,
      runs: null,
      engineUpdate: null,
      restart: null,
      notify: null,
      guard: null,
    });
  };
  const docPath = path.join(DIR, '.project', 'project.md');
  const legacyPath = path.join(DIR, '.project', 'requirement.md');
  await makeApi(true).sendMessage('ses_chat', { text: 'Copy the exe to E:/Portable Software/Fever Tracker' });
  const afterSingle = fs.existsSync(docPath) ? fs.readFileSync(docPath, 'utf8') : '';
  expect('a Single message creates the project document', Boolean(afterSingle), afterSingle.slice(0, 120));
  expect('the Single message is in the log', afterSingle.includes('Copy the exe to E:/Portable Software/Fever Tracker'));
  expect('it does not become the project request', /Request: Continue work/.test(afterSingle), afterSingle.slice(0, 240));
  expect('the old requirement file is archived rather than read beside it', !fs.existsSync(legacyPath));

  await makeApi(false).sendMessage('ses_multi', { text: 'Now build the settings screen' });
  const after = fs.readFileSync(docPath, 'utf8');
  expect('a Multi message becomes the project request', /Request: Now build the settings screen/.test(after), after.slice(0, 260));
  expect('the Single message still keeps its place in the log', after.includes('Copy the exe to E:/Portable Software/Fever Tracker'));
} finally {
  fs.rmSync(ROOT, { recursive: true, force: true });
}

console.log(checks.join('\n'));
const failed = checks.filter((c) => c.startsWith('FAIL')).length;
console.log(`\n${checks.length - failed}/${checks.length} passed`);
process.exit(failed ? 1 : 0);
