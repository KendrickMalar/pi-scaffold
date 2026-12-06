import test from 'node:test';
import {readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {createHarness, loadToolModule, type Scenario} from './helpers/harness.js';
import {FakeDeterministicGh} from './helpers/fake-deterministic-gh.js';
import {addName, argValue, createFakeKecOrbTool, envArg, type FakeKecOrbTool} from './helpers/fake-kec-orb-tool.js';
import {KecOrbToolError} from '../src/handoff/kec-orb-tool-client.js';
import {renderEpicBlock} from '../src/core/epic-render.js';
import {parseIssueBody} from '../src/core/body-codec.js';
import {sha256Text, specificationDigest} from '../src/core/digests.js';
import {labelDefinitions} from '../src/core/label-definitions.js';
import {acceptStartupPacket, recordTurnStarted} from '../src/handoff/receiver.js';
import {checkSpecificationReady} from '../src/core/specification-gate.js';
import {repoHash} from '../src/core/repo-context.js';
import type {EpicDocV1} from '../src/core/contracts.js';
import type {OwnerPolicy} from '../src/core/model-bindings.js';
import {populatedDoc, OPERATION_ID} from './helpers/docs.js';

const policy: OwnerPolicy = {version: 1, repos: {'example/demo': {authMode: 'file-backed', models: []}}};
const profile = (id = 'developer', instructions = '開発用（架空）') => ({type: 'custom', customType: 'startup-profile-state', data: {version: 1, id, label: id, instructions}});
// The host: no KEC_ORB_BOX. Box cases set KEC_ORB_BOX and KEC_ORB_IMAGE themselves.
const environment = {};
const BOX = {KEC_ORB_BOX: '1', KEC_ORB_IMAGE: 'impl'};
const TOOLS = ['gh_capabilities', 'gh_issue_get', 'gh_issue_edit_if_current', 'gh_issue_labels_if_current', 'scaffold_handoff_basic_design'];
const LABELS = ['Type: Scaffold', 'Scope: Epic', 'Stage: Specification'];

/** A complete specification: every REQ has an AC, questions answered, research resolved, [] = confirmed none. */
function readyDoc(mutate: (d: EpicDocV1) => void = () => {}): EpicDocV1 {
  const d = populatedDoc();
  d.stage = 'specification'; d.revision = 5; d.design = null; d.dependencyPlan = null; d.wavePlan = null; d.handoff = null;
  d.questions = d.questions.map(q => ({...q, answer: q.answer ?? '回答済み（架空）', sourceRef: q.sourceRef ?? 'hearing-1'}));
  d.research = d.research.map(r => ({...r, state: 'resolved' as const, claim: null, conclusion: r.conclusion ?? '結論（架空）', evidenceRefs: r.evidenceRefs.length ? r.evidenceRefs : ['https://example.com/evidence'], limitations: r.limitations}));
  d.constraints = d.constraints ?? []; d.outOfScope = [];
  mutate(d);
  return d;
}
function world(doc = readyDoc(), labels = LABELS, outside = '') {
  const gh = new FakeDeterministicGh().seedLabels(labelDefinitions()).enableProposals();
  gh.add({number: 10, title: '一覧をCSVで保存できるようにする', body: outside + renderEpicBlock(doc), labels: [...labels], state: 'open'});
  return gh;
}
const docOf = (gh: FakeDeterministicGh) => (parseIssueBody(gh.issues.get(10)!.body) as {ok: true; value: {doc: EpicDocV1}}).value.doc;
const params = (gh: FakeDeterministicGh, extra: Record<string, unknown> = {}) => ({
  repo: 'example/demo', epicIssue: 10, operationId: OPERATION_ID, expectedRevision: docOf(gh).revision, expectedBodySha256: sha256Text(gh.issues.get(10)!.body), ...extra,
});
/** The name the driver gives the new session (`design-e10`, `-<hex4>` added after a 73) as its sovereign FQN. */
const fqnOf = (args: readonly string[]) => `sovereign.test-mac.host.${argValue(args, '--name')}`;
/**
 * A fake receiver for the spawned session. On spawn it lists the agent as a sovereign name, accepts the packet
 * (receiver-ready) and starts its turn on the stdin prompt (turn-started). `accept: false` keeps it silent;
 * `started: false` accepts but never starts the turn.
 */
function receiver(tool: FakeKecOrbTool, agentDir: () => string, opts: {accept?: boolean; started?: boolean; cwd?: string; entries?: unknown[]} = {}) {
  const rx = {packetPath: ''};
  tool.onSpawn = async (args, stdin) => {
    rx.packetPath = envArg(args, 'SCAFFOLD_HANDOFF')!;
    const fqn = fqnOf(args);
    tool.spawnResults.push({fqn});
    addName(tool, {fqn, kind: 'sovereign', leaf: argValue(args, '--name')!});
    if (opts.accept === false) return;
    const r = await acceptStartupPacket({packetPath: rx.packetPath, agentDir: agentDir(), cwd: opts.cwd ?? '/synthetic/repo', sessionId: 'design-session', sessionEntries: opts.entries ?? [profile()], toolNames: TOOLS, policy});
    assert.ok(r.ok, JSON.stringify(r));
    if (opts.started !== false) await recordTurnStarted({packetPath: rx.packetPath, agentDir: agentDir(), sessionId: 'design-session', prompt: stdin ?? ''});
  };
  return rx;
}
async function harness(t: {after(fn: () => Promise<void>): void}, gh: FakeDeterministicGh, tool = createFakeKecOrbTool(), scenario: Scenario = {}, receiverCwd?: string) {
  const {createTool} = await loadToolModule('extensions/tools/handoff-basic-design.ts');
  let agentDir = '';
  receiver(tool, () => agentDir, receiverCwd ? {cwd: receiverCwd} : {});
  const h = await createHarness(createTool, {scenario: {gh, kecOrbTool: tool, policy, sessionEntries: [profile()], environment, tools: TOOLS, waitMs: 300, pollMs: 10, defaultParams: scenario.defaultParams ?? params(gh), ...scenario}});
  agentDir = h.agentDir;
  t.after(h.dispose);
  return {h, tool};
}
const noLaunch = (tool: FakeKecOrbTool, gh: FakeDeterministicGh) => {
  assert.equal(tool.count('spawn'), 0, 'no spawn');
  assert.equal(tool.count('msgSend'), 0, 'no message');
  assert.equal(gh.conditionalChanges.length, 0, 'no Stage/body change');
};
const spawnCalls = (tool: FakeKecOrbTool) => tool.calls.filter(c => c.method === 'spawn') as {method: 'spawn'; args: string[]; stdin?: string}[];

// ---- the specification gate (pure) ----------------------------------------------------------------

const gateCases: [string, (d: EpicDocV1) => void, string][] = [
  ['requirements=[]', d => { d.requirements = []; d.criteria = []; }, 'requirements'],
  ['criteria=[]', d => { d.criteria = []; }, 'criteria'],
  ['a REQ without AC', d => { d.requirements.push({id: 'REQ003', description: '件数を表示する'}); }, 'criteria.REQ003'],
  ['constraints=null', d => { d.constraints = null; }, 'constraints'],
  ['outOfScope=null', d => { d.outOfScope = null; }, 'outOfScope'],
  ['a required question unanswered', d => { d.questions[0] = {...d.questions[0]!, required: true, answer: null, sourceRef: null}; }, `questions.${populatedDoc().questions[0]!.questionId}.answer`],
  ['an unanswered conflict', d => { d.questions.push({questionId: 'Q009', kind: 'conflict', question: 'AとBが食い違う', answer: null, required: false, sourceRef: null}); }, 'questions.Q009.answer'],
  ['pending research', d => { d.research[1] = {...d.research[1]!, state: 'pending', claim: null}; }, `research.${populatedDoc().research[1]!.researchId}`],
];
for (const [label, mutate, path] of gateCases) {
  test(`gate: ${label} is blocked at ${path}`, () => {
    const g = checkSpecificationReady(readyDoc(mutate));
    assert.equal(g.status, 'blocked');
    assert.ok(g.problems.some(p => p.path === path), JSON.stringify(g.problems));
  });
}
test('gate: [] for constraints/outOfScope is confirmed none, an optional unanswered question and a null wavePlan are fine', () => {
  const g = checkSpecificationReady(readyDoc(d => { d.constraints = []; d.outOfScope = []; d.wavePlan = null; d.background = null; d.questions.push({questionId: 'Q010', kind: 'question', question: '任意の確認', answer: null, required: false, sourceRef: null}); }));
  assert.equal(g.status, 'validated', JSON.stringify(g.problems));
  assert.equal(g.artifactDigests.specificationDigest, specificationDigest(readyDoc(d => { d.constraints = []; d.outOfScope = []; d.background = null; d.questions.push({questionId: 'Q010', kind: 'question', question: '任意の確認', answer: null, required: false, sourceRef: null}); })));
});

// ---- the tool -----------------------------------------------------------------------------------------

test('an incomplete specification is blocked before any approval prompt, launch or Stage change', async t => {
  const gh = world(readyDoc(d => { d.research[1] = {...d.research[1]!, state: 'pending', claim: null}; }));
  const {h, tool} = await harness(t, gh);
  const out = await h.invoke();
  assert.equal(out.r.status, 'blocked');
  assert.equal(out.confirmCalls, 0, 'no approval is asked for an incomplete specification');
  noLaunch(tool, gh);
});

test('the parent TUI approves the exact specification, then the Epic is handed to a new BasicDesign session', async t => {
  const gh = world();
  const {h, tool} = await harness(t, gh);
  const out = await h.invoke();
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  assert.equal(out.confirmCalls, 1);
  assert.equal((out.r.data as {phase: string}).phase, 'turn-started');
  assert.equal(tool.count('spawn'), 1);
  assert.equal(docOf(gh).stage, 'basic-design');
  assert.deepEqual(gh.issues.get(10)!.labels.sort(), ['Scope: Epic', 'Stage: BasicDesign', 'Type: Scaffold']);
  assert.match(spawnCalls(tool)[0]!.stdin ?? '', /基本設計（BasicDesign）/);
});

test('spawn is called once with the fixed argument order for the host (AC501-c), stdin is the stage prompt', async t => {
  const gh = world();
  const {h, tool} = await harness(t, gh);
  const out = await h.invoke();
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  const calls = spawnCalls(tool);
  assert.equal(calls.length, 1);
  const packetPath = envArg(calls[0]!.args, 'SCAFFOLD_HANDOFF')!;
  // Fixed order (detail design 2 節): place, name, sibling/prompt/stdin, packet env; then the optional values (here the sender Profile).
  assert.deepEqual(calls[0]!.args.slice(0, 14), ['--agent', 'pi', '--in', 'host', '--cwd', '/synthetic/repo', '--name', 'design-e10', '--sibling', '--prompt', 'inline', '--stdin', '--env', `SCAFFOLD_HANDOFF=${packetPath}`]);
  assert.equal(argValue(calls[0]!.args, '--profile'), 'developer');
  assert.match(calls[0]!.stdin ?? '', /基本設計（BasicDesign）/);
});

test('spawn in a box: --in box with the image and repo, no --cwd (AC501-c)', async t => {
  const gh = world();
  const {h, tool} = await harness(t, gh, createFakeKecOrbTool(), {environment: BOX});
  const out = await h.invoke();
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  const args = spawnCalls(tool)[0]!.args;
  assert.deepEqual(args.slice(0, 10), ['--agent', 'pi', '--in', 'box', '--image', 'impl', '--repo', 'example/demo', '--name', 'design-e10']);
  assert.equal(args.includes('--cwd'), false);
});

test('opens the stage session in the Epic worktree when exactly one exists', async t => {
  const gh = world();
  const wt = '/synthetic/wt/epic-10';
  const tool = createFakeKecOrbTool();
  const {h} = await harness(t, gh, tool, {worktrees: [{path: '/synthetic/repo', branch: 'main'}, {path: wt, branch: 'epic/10-csv'}]}, wt);
  const added: {cwd: string}[] = [];
  h.runtime.watch = {add: async entry => { added.push(entry); }};
  const out = await h.invoke();
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  assert.equal(argValue(spawnCalls(tool)[0]!.args, '--cwd'), wt);
  const packet = JSON.parse(await readFile(envArg(spawnCalls(tool)[0]!.args, 'SCAFFOLD_HANDOFF')!, 'utf8')) as {cwd: string};
  assert.equal(packet.cwd, wt);
  assert.equal(added[0]!.cwd, wt);
});

test('a resumed operation keeps the cwd decided on the first call even if the Epic worktrees changed', async t => {
  const gh = world();
  const wtA = '/synthetic/wt/epic-10', wtB = '/synthetic/wt/epic-10-again';
  const worktrees = [{path: '/synthetic/repo', branch: 'main'}, {path: wtA, branch: 'epic/10-csv'}];
  const scenario: Scenario = {worktrees, waitMs: 60};
  const tool = createFakeKecOrbTool();
  const {h} = await harness(t, gh, tool, scenario, wtA);
  const added: {cwd: string}[] = [];
  h.runtime.watch = {add: async entry => { added.push(entry); }};
  // The receiver stays silent on the first call: paused after the spawn.
  const rx = receiver(tool, () => h.agentDir, {accept: false});
  const first = await h.invoke();
  assert.equal(first.r.status, 'partial', JSON.stringify(first.r.problems));
  // The harness shares this array with the fake git, so the Epic worktree moves between the two calls.
  worktrees.splice(0, worktrees.length, {path: '/synthetic/repo', branch: 'main'}, {path: wtB, branch: 'epic/10-csv'});
  const r = await acceptStartupPacket({packetPath: rx.packetPath, agentDir: h.agentDir, cwd: wtA, sessionId: 'design-session', sessionEntries: [profile()], toolNames: TOOLS, policy});
  assert.ok(r.ok, JSON.stringify(r));
  await recordTurnStarted({packetPath: rx.packetPath, agentDir: h.agentDir, sessionId: 'design-session', prompt: spawnCalls(tool)[0]!.stdin ?? ''});
  const second = await h.invoke();
  assert.equal(second.r.status, 'applied', JSON.stringify(second.r.problems));
  assert.deepEqual(spawnCalls(tool).map(c => argValue(c.args, '--cwd')), [wtA]);
  const packet = JSON.parse(await readFile(rx.packetPath, 'utf8')) as {cwd: string};
  assert.equal(packet.cwd, wtA);
  assert.deepEqual(added.map(e => e.cwd), [wtA]);
});

test('declining the approval cancels with zero launches', async t => {
  const gh = world();
  const {h, tool} = await harness(t, gh, createFakeKecOrbTool(), {confirm: false});
  const out = await h.invoke();
  assert.equal(out.r.status, 'cancelled');
  noLaunch(tool, gh);
});

test('a headless session cannot create the approval; an existing approval of the same digest is referenced', async t => {
  const gh = world();
  const {h: headless, tool} = await harness(t, gh, createFakeKecOrbTool(), {interactive: false});
  const out = await headless.invoke();
  assert.equal(out.r.status, 'blocked');
  assert.ok(out.r.problems.some(p => p.code === 'APPROVAL_UI_REQUIRED'), JSON.stringify(out.r.problems));
  assert.equal(out.confirmCalls, 0);
  noLaunch(tool, gh);
  // Approve in a parent TUI sharing the same agent directory whose launch then stops (required tools missing), then run headless.
  const {h: parent} = await harness(t, gh, createFakeKecOrbTool(), {agentDir: headless.agentDir, tools: ['gh_capabilities']});
  const p = await parent.invoke();
  assert.equal(p.r.status, 'blocked'); assert.ok(p.r.problems.some(x => x.code === 'REQUIRED_TOOL_MISSING'), JSON.stringify(p.r.problems));
  assert.equal(p.confirmCalls, 1, 'approval recorded even though the launch could not start');
  const {h: again, tool: t2} = await harness(t, gh, createFakeKecOrbTool(), {agentDir: headless.agentDir, interactive: false});
  const r = await again.invoke();
  assert.equal(r.r.status, 'applied', JSON.stringify(r.r.problems));
  assert.equal(r.confirmCalls, 0); assert.equal(t2.count('spawn'), 1);
});

test('an approval for an older specification is not reused after the specification changed', async t => {
  const gh = world();
  const {h: parent} = await harness(t, gh, createFakeKecOrbTool(), {tools: ['gh_capabilities']});
  await parent.invoke();
  const changed = readyDoc(d => { d.decisions.push({id: 'D009', topic: '追加', decision: '変更', reason: '架空', sourceRefs: []}); });
  gh.issues.get(10)!.body = renderEpicBlock(changed);
  const {h, tool} = await harness(t, gh, createFakeKecOrbTool(), {agentDir: parent.agentDir, interactive: false});
  const out = await h.invoke(params(gh));
  assert.equal(out.r.status, 'blocked');
  assert.ok(out.r.problems.some(p => p.code === 'APPROVAL_UI_REQUIRED'), JSON.stringify(out.r.problems));
  noLaunch(tool, gh);
});

test('public "approved" text or a D record is never an approval', async t => {
  const gh = world(readyDoc(d => { d.decisions.push({id: 'D009', topic: '承認', decision: 'approved: true（仕様承認済み）', reason: '親が承認した', sourceRefs: []}); }), LABELS, 'approved: true\n\n');
  const {h, tool} = await harness(t, gh, createFakeKecOrbTool(), {interactive: false});
  const out = await h.invoke();
  assert.equal(out.r.status, 'blocked');
  assert.ok(out.r.problems.some(p => p.code === 'APPROVAL_UI_REQUIRED'));
  noLaunch(tool, gh);
});

test('editing only the outside notes keeps the specification digest, but a stale body hash is still refused', async t => {
  const gh = world();
  const {h: parent} = await harness(t, gh, createFakeKecOrbTool(), {tools: ['gh_capabilities']});
  const stale = params(gh);
  await parent.invoke();
  const before = specificationDigest(docOf(gh));
  gh.issues.get(10)!.body = 'メモを追記\n\n' + gh.issues.get(10)!.body;
  assert.equal(specificationDigest(docOf(gh)), before);
  const {h, tool} = await harness(t, gh, createFakeKecOrbTool(), {agentDir: parent.agentDir, interactive: false});
  const out = await h.invoke(stale);
  assert.equal(out.r.status, 'blocked');
  assert.ok(out.r.problems.some(p => p.code === 'STALE_BODY'), JSON.stringify(out.r.problems));
  noLaunch(tool, gh);
  const fresh = await h.invoke(params(gh));
  assert.equal(fresh.r.status, 'applied', 'the existing approval of the same specification is still valid: ' + JSON.stringify(fresh.r.problems));
});

for (const [label, labels] of [['Blocked', [...LABELS, 'Blocked']], ['a duplicate Stage', [...LABELS, 'Stage: BasicDesign']]] as const) {
  test(`${label} stops with zero launches`, async t => {
    const gh = world(readyDoc(), [...labels]);
    const {h, tool} = await harness(t, gh);
    const out = await h.invoke();
    assert.equal(out.r.status, 'blocked');
    assert.equal(out.confirmCalls, 0, 'no approval is asked for a handoff that cannot proceed');
    noLaunch(tool, gh);
  });
}

test('only specification → basic-design', async t => {
  const gh = world(readyDoc(d => { d.stage = 'setup'; }), ['Type: Scaffold', 'Scope: Epic']);
  const {h, tool} = await harness(t, gh);
  const out = await h.invoke();
  assert.equal(out.r.status, 'blocked');
  noLaunch(tool, gh);
});

test('input with stage overrides or approval flags is rejected', async t => {
  for (const extra of [{expectedStage: 'setup'}, {nextStage: 'implementation'}, {approved: true}]) {
    const gh = world();
    const {h, tool} = await harness(t, gh);
    const out = await h.invoke(params(gh, extra));
    assert.equal(out.inputSchemaValid, false);
    assert.equal(out.r.status, 'blocked');
    noLaunch(tool, gh);
  }
});

test('the Epic changing after approval but before the stage commit stops the commit (stale body)', async t => {
  const gh = world();
  const tool = createFakeKecOrbTool();
  const {h} = await harness(t, gh, tool);
  const base = tool.onSpawn!;
  tool.onSpawn = async (a, s) => { await base(a, s); const d = docOf(gh); d.research[0] = {...d.research[0]!, conclusion: '書き換えた結論'}; gh.issues.get(10)!.body = renderEpicBlock(d); };
  const out = await h.invoke();
  assert.notEqual(out.r.status, 'applied');
  assert.ok(out.r.problems.some(p => p.code === 'STALE_BODY'), JSON.stringify(out.r.problems));
  assert.equal(docOf(gh).stage, 'specification', 'Stage not committed');
  assert.equal(tool.count('msgSend'), 0, 'no follow-up message after a stale commit');
});

test('the approval is re-checked at the stage commit itself (body unchanged, approval gone)', async t => {
  const gh = world();
  const tool = createFakeKecOrbTool();
  const {h} = await harness(t, gh, tool);
  const base = tool.onSpawn!;
  tool.onSpawn = async (a, s) => { await base(a, s); await rm(join(h.agentDir, 'deterministic-scaffold', 'state', repoHash('example/demo'), readyDoc().workflowId, 'approvals'), {recursive: true, force: true}); };
  const before = gh.issues.get(10)!.body;
  const out = await h.invoke();
  assert.notEqual(out.r.status, 'applied');
  assert.ok(out.r.problems.some(p => p.code === 'APPROVAL_MISSING'), JSON.stringify(out.r.problems));
  assert.equal(gh.issues.get(10)!.body, before, 'Stage not committed');
});

// ---- review follow-ups --------------------------------------------------------------------------

test('cheap preconditions are checked before the approval prompt (stale body, stale revision, box without image, child session)', async t => {
  for (const [label, scenario, extra, code] of [
    ['stale body', {}, {expectedBodySha256: 'f'.repeat(64)}, 'STALE_BODY'],
    ['stale revision', {}, {expectedRevision: 1}, 'STALE_REVISION'],
    ['box without an image', {environment: {KEC_ORB_BOX: '1'}}, {}, 'SPAWN_UNAVAILABLE'],
    ['child session', {environment: {PI_SUBAGENT_CHILD: '1'}}, {}, 'CHILD_SESSION'],
  ] as const) {
    const gh = world();
    const {h, tool} = await harness(t, gh, createFakeKecOrbTool(), scenario as Scenario);
    const out = await h.invoke(params(gh, extra));
    assert.equal(out.r.status, 'blocked', label);
    assert.ok(out.r.problems.some(p => p.code === code), `${label}: ${JSON.stringify(out.r.problems)}`);
    assert.equal(out.confirmCalls, 0, label);
    noLaunch(tool, gh);
  }
});

test('an Epic that merely claims this operation committed basic-design (no journal of ours) launches nothing', async t => {
  const gh = world(readyDoc(d => { d.stage = 'basic-design'; d.handoff = {nonceSha256: 'a'.repeat(64), sourceStage: 'specification', targetStage: 'basic-design', phase: 'stage-committed', operationId: OPERATION_ID}; }), ['Type: Scaffold', 'Scope: Epic', 'Stage: BasicDesign']);
  const {h, tool} = await harness(t, gh);
  const out = await h.invoke();
  assert.equal(out.r.status, 'blocked', JSON.stringify(out.r));
  assert.equal(out.confirmCalls, 0);
  assert.equal(tool.count('spawn'), 0);
});

test('tool-level gate cases ask nothing and launch nothing (in-progress research, AC referencing a missing REQ)', async t => {
  for (const mutate of [
    (d: EpicDocV1) => { d.research[0] = {...d.research[0]!, state: 'in_progress', claim: {researchId: d.research[0]!.researchId, operationId: '66666666-6666-4666-8666-666666666666', sessionId: 's', specBaseDigest: 'a'.repeat(64)}, conclusion: null, evidenceRefs: [], limitations: []}; },
  ]) {
    const gh = world(readyDoc(mutate));
    const {h, tool} = await harness(t, gh);
    const out = await h.invoke();
    assert.equal(out.r.status, 'blocked'); assert.equal(out.confirmCalls, 0); noLaunch(tool, gh);
  }
  const g = checkSpecificationReady(readyDoc(d => { d.criteria[0] = {...d.criteria[0]!, requirementIds: ['REQ999']}; }));
  assert.equal(g.status, 'blocked');
  assert.ok(g.problems.some(p => p.code === 'UNKNOWN_REFERENCE'), JSON.stringify(g.problems));
});

test('a missing write capability the handoff needs later stops before the approval is asked', async t => {
  for (const op of ['gh_issue_edit_if_current', 'gh_issue_labels_if_current']) {
    const gh = world(); gh.operations = gh.operations.filter(o => o !== op);
    const {h, tool} = await harness(t, gh);
    const out = await h.invoke();
    assert.equal(out.r.status, 'blocked'); assert.ok(out.r.problems.some(p => p.code === 'CAPABILITY_MISSING'), op);
    assert.equal(out.confirmCalls, 0, `${op}: nothing is asked`); noLaunch(tool, gh);
  }
});

const approvalFiles = async (agentDir: string) => ((await readdir(join(agentDir, 'deterministic-scaffold'), {recursive: true})) as string[]).filter(f => /approvals[\\/].+\.json$/.test(f)).map(f => join(agentDir, 'deterministic-scaffold', f));
const otherProfile = profile('developer', '別の指示文（架空）');

test('an approval of the same specification recorded under another profile is asked again; Yes overwrites it, No keeps it', async t => {
  const gh = world();
  const {h: parent} = await harness(t, gh, createFakeKecOrbTool(), {tools: ['gh_capabilities']});
  assert.equal((await parent.invoke()).confirmCalls, 1);
  const [file] = await approvalFiles(parent.agentDir); assert.ok(file);
  const before = await readFile(file, 'utf8');
  const {h: no, tool: tn} = await harness(t, gh, createFakeKecOrbTool(), {agentDir: parent.agentDir, sessionEntries: [otherProfile], confirm: false});
  const declined = await no.invoke();
  assert.equal(declined.r.status, 'cancelled'); assert.ok(declined.r.problems.some(p => p.code === 'DECLINED'));
  assert.equal(declined.confirmCalls, 1); assert.equal(await readFile(file, 'utf8'), before); noLaunch(tn, gh);
  const {h: yes} = await harness(t, gh, createFakeKecOrbTool(), {agentDir: parent.agentDir, sessionEntries: [otherProfile], tools: ['gh_capabilities']});
  const out = await yes.invoke();
  // The approval step passed; the launch then stops only because the fixture lacks the stage tools.
  assert.ok(out.r.problems.some(p => p.code === 'REQUIRED_TOOL_MISSING'), JSON.stringify(out.r.problems)); assert.equal(out.confirmCalls, 1);
  assert.notEqual(JSON.parse(await readFile(file, 'utf8')).profileInstructionsDigest, JSON.parse(before).profileInstructionsDigest);
});

test('a corrupt specification approval record stays blocked without asking', async t => {
  const gh = world();
  const {h: parent} = await harness(t, gh, createFakeKecOrbTool(), {tools: ['gh_capabilities']});
  await parent.invoke();
  const [file] = await approvalFiles(parent.agentDir); assert.ok(file);
  await writeFile(file, '{not json');
  const {h, tool} = await harness(t, gh, createFakeKecOrbTool(), {agentDir: parent.agentDir, sessionEntries: [otherProfile]});
  const out = await h.invoke();
  assert.equal(out.r.status, 'blocked'); assert.ok(out.r.problems.some(p => p.code === 'INVALID_JSON'), JSON.stringify(out.r.problems));
  assert.equal(out.confirmCalls, 0); noLaunch(tool, gh);
});

test('with agentApprovals specification the parent records the specification approval itself (no dialog, headless ok)', async t => {
  for (const interactive of [true, false]) {
    const gh = world();
    const aiPolicy: OwnerPolicy = {version: 1, repos: {'example/demo': {authMode: 'file-backed', models: [], agentApprovals: ['specification']}}};
    const {h, tool} = await harness(t, gh, createFakeKecOrbTool(), {interactive, policy: aiPolicy});
    const out = await h.invoke();
    assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
    assert.equal(out.confirmCalls, 0);
    assert.deepEqual((out.r.data as {agentApproval?: unknown}).agentApproval && {kind: (out.r.data as {agentApproval: {kind: string}}).agentApproval.kind, basis: (out.r.data as {agentApproval: {basis: string}}).agentApproval.basis}, {kind: 'specification', basis: 'policy'});
    assert.equal(tool.count('spawn'), 1);
  }
});

test('a subagent child cannot use the policy approval for the specification', async t => {
  const gh = world();
  const aiPolicy: OwnerPolicy = {version: 1, repos: {'example/demo': {authMode: 'file-backed', models: [], agentApprovals: ['specification']}}};
  const {h, tool} = await harness(t, gh, createFakeKecOrbTool(), {policy: aiPolicy, environment: {PI_SUBAGENT_CHILD: '1'}});
  const out = await h.invoke();
  assert.equal(out.r.status, 'blocked');
  noLaunch(tool, gh);
});

// ---- spawn: the name, the lost reply and the resume (AC501-d, AC501-e) ---------------------------

test('name taken (73): the name gets -<hex4> once and spawn is called again; nothing else is retried (AC501-d)', async t => {
  const gh = world();
  const tool = createFakeKecOrbTool();
  const {h} = await harness(t, gh, tool);
  const base = tool.onSpawn!;
  // The first name is taken: the agent does not start. Only the suffixed name starts a session.
  tool.onSpawn = async (args, stdin) => {
    if (argValue(args, '--name') === 'design-e10') { tool.spawnResults.push(new KecOrbToolError('failed', 'name taken', 73)); return; }
    await base(args, stdin);
  };
  const out = await h.invoke();
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  const names = spawnCalls(tool).map(c => argValue(c.args, '--name'));
  assert.equal(names.length, 2, 'one refused call and one retry, no more');
  assert.equal(names[0], 'design-e10');
  assert.match(names[1]!, /^design-e10-[0-9a-f]{4}$/);
});

test('a lost spawn reply whose agent did start is reconciled by the name list: applied, spawn not repeated (AC501-d)', async t => {
  const gh = world();
  const tool = createFakeKecOrbTool();
  const {h} = await harness(t, gh, tool);
  tool.spawnResults.push(new KecOrbToolError('unknown', 'reply lost after the agent started'));
  const out = await h.invoke();
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  assert.equal(tool.count('spawn'), 1, 'the reply was lost, not the spawn: no second spawn');
  assert.ok(tool.count('nameList') >= 1, 'the name list was read to reconcile');
});

test('a lost spawn reply with no agent in the name list is not-applied; the operation can spawn once after it (AC501-d)', async t => {
  const gh = world();
  const tool = createFakeKecOrbTool();
  const {h} = await harness(t, gh, tool, {waitMs: 60});
  // Not started: no receiver, no name.
  tool.onSpawn = async () => { tool.spawnResults.push(new KecOrbToolError('unknown', 'reply lost before the agent existed')); };
  const first = await h.invoke();
  assert.notEqual(first.r.status, 'applied', JSON.stringify(first.r.problems));
  assert.ok(tool.count('nameList') >= 1);
  assert.equal(docOf(gh).stage, 'specification', 'Stage not committed');
  // The next call (same operation) starts the session once.
  receiver(tool, () => h.agentDir);
  const second = await h.invoke();
  assert.equal(second.r.status, 'applied', JSON.stringify(second.r.problems));
  assert.equal(tool.count('spawn'), 2);
});

test('a resume after a silent first call reuses the spawn: no second spawn of the same operation (AC501-d)', async t => {
  const gh = world();
  const tool = createFakeKecOrbTool();
  const {h} = await harness(t, gh, tool, {waitMs: 60});
  const rx = receiver(tool, () => h.agentDir, {accept: false});
  const first = await h.invoke();
  assert.equal(first.r.status, 'partial', JSON.stringify(first.r.problems));
  assert.equal(tool.count('spawn'), 1);
  await acceptStartupPacket({packetPath: rx.packetPath, agentDir: h.agentDir, cwd: '/synthetic/repo', sessionId: 'design-session', sessionEntries: [profile()], toolNames: TOOLS, policy});
  await recordTurnStarted({packetPath: rx.packetPath, agentDir: h.agentDir, sessionId: 'design-session', prompt: spawnCalls(tool)[0]!.stdin ?? ''});
  const second = await h.invoke();
  assert.equal(second.r.status, 'applied', JSON.stringify(second.r.problems));
  assert.equal(tool.count('spawn'), 1, 'resumed from the journal, not spawned again');
});

test('the applied result carries the agent FQN and no tab or pane ids (AC501-e); herdr variables are not needed', async t => {
  const gh = world();
  const tool = createFakeKecOrbTool();
  const {h} = await harness(t, gh, tool, {environment: {}});
  const out = await h.invoke();
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  const data = out.r.data as Record<string, unknown>;
  assert.equal(data.fqn, fqnOf(spawnCalls(tool)[0]!.args));
  assert.equal(data.phase, 'turn-started');
  assert.equal('tabId' in data, false);
  assert.equal('paneId' in data, false);
});

test('the watch registration carries the FQN and no pane, tab or workspace ids (AC501-e)', async t => {
  const gh = world();
  const tool = createFakeKecOrbTool();
  const {h} = await harness(t, gh, tool);
  const added: Record<string, unknown>[] = [];
  h.runtime.watch = {add: async entry => { added.push({...entry} as Record<string, unknown>); }};
  const out = await h.invoke();
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  assert.equal(added.length, 1);
  assert.equal(added[0]!.fqn, fqnOf(spawnCalls(tool)[0]!.args));
  for (const key of ['paneId', 'tabId', 'workspaceId']) assert.equal(key in added[0]!, false, key);
});

test('no receiver-ready yet: nothing is committed or prompted, and resume reuses the spawn', async t => {
  const gh = world();
  const tool = createFakeKecOrbTool();
  const {h} = await harness(t, gh, tool, {waitMs: 60});
  const rx = receiver(tool, () => h.agentDir, {accept: false});
  const first = await h.invoke();
  assert.equal(first.r.status, 'partial', JSON.stringify(first.r.problems));
  assert.equal(docOf(gh).stage, 'specification', 'nothing committed before receiver-ready');
  assert.equal(tool.count('spawn'), 1);
  await acceptStartupPacket({packetPath: rx.packetPath, agentDir: h.agentDir, cwd: '/synthetic/repo', sessionId: 'design-session', sessionEntries: [profile()], toolNames: TOOLS, policy});
  await recordTurnStarted({packetPath: rx.packetPath, agentDir: h.agentDir, sessionId: 'design-session', prompt: spawnCalls(tool)[0]!.stdin ?? ''});
  const second = await h.invoke();
  assert.equal(second.r.status, 'applied', JSON.stringify(second.r.problems));
  assert.equal(tool.count('spawn'), 1);
});

test('values that a shell could interpret are refused before any spawn', async t => {
  for (const id of ['provider/model;rm', 'provider/$(x)']) {
    const gh = world(), tool = createFakeKecOrbTool();
    const out = await (await harness(t, gh, tool, {model: {provider: id.split('/')[0]!, id: id.split('/')[1]!}})).h.invoke();
    assert.equal(out.r.status, 'blocked', id);
    assert.ok(out.r.problems.some(p => p.code === 'UNSAFE_LAUNCH_VALUE' && p.message.includes('model')), JSON.stringify(out.r.problems));
    noLaunch(tool, gh);
  }
});

for (const op of ['gh_issue_edit_if_current', 'gh_issue_labels_if_current'] as const) test(`a stage commit (${op}) that landed but returned unknown is reconciled on resume and not resent`, async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = '';
  receiver(tool, () => agentDir);
  const real = gh.execute;
  gh.overrides.set(op, async args => { gh.overrides.delete(op); await real(op, args); return {result: {content: [], structuredContent: {status: 'unknown'}}, isError: true}; });
  const {h} = await harness(t, gh, tool); agentDir = h.agentDir;
  const input = params(gh);
  assert.equal((await h.invoke(input)).r.status, 'unknown');
  const before = gh.count(op);
  const resumed = await h.invoke(input);
  assert.equal(resumed.r.status, 'applied', JSON.stringify(resumed.r.problems));
  assert.equal(gh.count(op), before, `${op} is not sent again`);
  assert.equal(tool.count('spawn'), 1, 'the session is spawned once');
  assert.deepEqual(gh.issues.get(10)!.labels.sort(), ['Scope: Epic', 'Stage: BasicDesign', 'Type: Scaffold']);
});
