import test from 'node:test';
import assert from 'node:assert/strict';
import {readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createHarness, loadToolModule, type Scenario} from './helpers/harness.js';
import {FakeDeterministicGh} from './helpers/fake-deterministic-gh.js';
import {addName, argValue, createFakeKecOrbTool, envArg, type FakeKecOrbTool} from './helpers/fake-kec-orb-tool.js';
import {renderEpicBlock, renderFeatureBlock} from '../src/core/epic-render.js';
import {parseIssueBody} from '../src/core/body-codec.js';
import {sha256Text, taggedDigest} from '../src/core/digests.js';
import {labelDefinitions} from '../src/core/label-definitions.js';
import {repoHash} from '../src/core/repo-context.js';
import {acceptStartupPacket, recordTurnStarted} from '../src/handoff/receiver.js';
import type {EpicDocV1, FeatureDocV1, WavePlan} from '../src/core/contracts.js';
import type {OwnerPolicy} from '../src/core/model-bindings.js';
import {populatedDoc, featureDoc, OPERATION_ID} from './helpers/docs.js';

const COMMIT = '2'.repeat(40), DESIGN = '# 基本設計（架空）\n構成と境界\n';
const MODEL = 'example-provider/coder-1';
const policy: OwnerPolicy = {version: 1, repos: {'example/demo': {authMode: 'file-backed', models: [
  {model: MODEL, thinking: 'medium', tier: 'basic', roles: ['coding-manager', 'coder', 'tester']},
]}}};
const profile = {type: 'custom', customType: 'startup-profile-state', data: {version: 1, id: 'developer', label: 'developer', instructions: '開発用（架空）'}};
// The host (no KEC_ORB_BOX). The session is spawned with the stage prompt on stdin.
const environment = {};
const TOOLS = ['gh_capabilities', 'gh_issue_get', 'gh_issue_edit_if_current', 'gh_issue_labels_if_current', 'scaffold_handoff_implementation'];
const ISSUES = [11, 12];
const KEY = (n: number) => `F00${n - 10}`;
const binding = {model: MODEL, thinking: 'medium' as const, reason: '架空'};

function feature(epic: EpicDocV1, n: number, mutate: (f: FeatureDocV1) => void = () => {}): FeatureDocV1 {
  const f: FeatureDocV1 = {...featureDoc(), workflowId: epic.workflowId, featureKey: KEY(n), parentEpic: 10, editScope: [`src/f${n}/`],
    designRef: {path: 'docs/design.md', sha256: sha256Text(DESIGN), gitRef: COMMIT},
    criteria: [{id: `AC10${n - 10}`, requirementIds: [n === 11 ? 'REQ001' : 'REQ002'], verification: '単体テスト', expectedResult: '期待どおり'}],
    bindings: {'coding-manager': binding, coder: binding, tester: binding}, createOperationId: `eeeeeeee-eeee-4eee-8eee-${String(n).padStart(12, '0')}`};
  mutate(f);
  return f;
}
function epicDoc(mutate: (d: EpicDocV1) => void = () => {}): EpicDocV1 {
  const d = populatedDoc();
  d.stage = 'basic-design'; d.revision = 9; d.handoff = null;
  d.questions = d.questions.map(q => ({...q, answer: q.answer ?? '回答', sourceRef: q.sourceRef ?? 'hearing-1'}));
  d.research = d.research.map(r => ({...r, state: 'resolved' as const, claim: null, conclusion: r.conclusion ?? '結論', evidenceRefs: r.evidenceRefs.length ? r.evidenceRefs : ['https://example.com/e']}));
  d.design = {path: 'docs/design.md', sha256: sha256Text(DESIGN), gitRef: COMMIT};
  d.dependencyPlan = {version: 1, nodes: ISSUES.map(n => ({featureKey: KEY(n), issue: n, contracts: [], startConditions: [], editScope: [`src/f${n}/`]})), edges: [{from: 11, to: 12, reason: '架空'}]};
  d.wavePlan = {version: 1, assignments: [{issue: 11, wave: 1}, {issue: 12, wave: 2}], dependencyDigest: taggedDigest('dependency-plan', d.dependencyPlan),
    featureSetDigest: taggedDigest('feature-set', ISSUES.map(n => ({issue: n, featureKey: KEY(n)})))} satisfies WavePlan;
  mutate(d);
  return d;
}
function world(opts: {epic?: EpicDocV1; features?: Record<number, FeatureDocV1>; epicLabels?: string[]; waveLabels?: Record<number, string>} = {}) {
  const gh = new FakeDeterministicGh().seedLabels(labelDefinitions()).enableProposals();
  const epic = opts.epic ?? epicDoc();
  gh.add({number: 10, title: 'Epic', body: renderEpicBlock(epic), labels: opts.epicLabels ?? ['Type: Scaffold', 'Scope: Epic', 'Stage: BasicDesign'], state: 'open', subIssues: [...ISSUES]});
  for (const n of ISSUES) gh.add({number: n, title: `F${n}`, body: renderFeatureBlock(opts.features?.[n] ?? feature(epic, n)), labels: ['Type: Scaffold', 'Scope: Feature', 'Stage: BasicDesign', opts.waveLabels?.[n] ?? `Wave: ${n - 10}`], state: 'open'});
  gh.issues.get(12)!.blockedBy = [11];
  return gh;
}
const docOf = (gh: FakeDeterministicGh) => (parseIssueBody(gh.issues.get(10)!.body) as {ok: true; value: {doc: EpicDocV1}}).value.doc;
const params = (gh: FakeDeterministicGh, extra: Record<string, unknown> = {}) => ({
  repo: 'example/demo', epicIssue: 10, operationId: OPERATION_ID, expectedRevision: docOf(gh).revision, expectedBodySha256: sha256Text(gh.issues.get(10)!.body), ...extra,
});
/** The name the driver gives the new session (`impl-e10`, `-<hex4>` after a 73) as its sovereign FQN. */
const fqnOf = (args: readonly string[]) => `sovereign.test-mac.host.${argValue(args, '--name')}`;
const spawnCalls = (tool: FakeKecOrbTool) => tool.calls.filter(c => c.method === 'spawn') as {method: 'spawn'; args: string[]; stdin?: string}[];
/** The receiving session, simulated with the real receiver code: listed as a name and accepted on spawn, turn started on the stdin prompt. */
function receiver(tool: FakeKecOrbTool, agentDir: () => string) {
  const rx = {packetPath: ''};
  tool.onSpawn = async (args, stdin) => {
    rx.packetPath = envArg(args, 'SCAFFOLD_HANDOFF')!;
    const fqn = fqnOf(args);
    tool.spawnResults.push({fqn});
    addName(tool, {fqn, kind: 'sovereign', leaf: argValue(args, '--name')!});
    const r = await acceptStartupPacket({packetPath: rx.packetPath, agentDir: agentDir(), cwd: '/synthetic/repo', sessionId: 'impl-session', sessionEntries: [profile], toolNames: TOOLS, policy});
    assert.ok(r.ok, JSON.stringify(r));
    await recordTurnStarted({packetPath: rx.packetPath, agentDir: agentDir(), sessionId: 'impl-session', prompt: stdin ?? ''});
  };
  return rx;
}
async function harness(t: {after(fn: () => Promise<void>): void}, gh: FakeDeterministicGh, tool = createFakeKecOrbTool(), scenario: Scenario = {}) {
  const {createTool} = await loadToolModule('extensions/tools/handoff-implementation.ts');
  let agentDir = '';
  receiver(tool, () => agentDir);
  const h = await createHarness(createTool, {scenario: {gh, kecOrbTool: tool, policy, sessionEntries: [profile], environment, tools: TOOLS, availableModels: [MODEL], waitMs: 300, pollMs: 10,
    blobs: {[`${COMMIT}:docs/design.md`]: DESIGN}, defaultParams: scenario.defaultParams ?? params(gh), ...scenario}});
  agentDir = h.agentDir;
  t.after(h.dispose);
  return {h, tool};
}
const noLaunch = (tool: FakeKecOrbTool, gh: FakeDeterministicGh) => {
  assert.equal(tool.count('spawn'), 0, 'no spawn');
  assert.equal(gh.conditionalChanges.length, 0, 'no Stage/body change');
};
async function blockedNoLaunch(t: {after(fn: () => Promise<void>): void}, gh: FakeDeterministicGh, code?: string, scenario: Scenario = {}) {
  const {h, tool} = await harness(t, gh, createFakeKecOrbTool(), scenario);
  const out = await h.invoke();
  assert.equal(out.r.status, 'blocked', JSON.stringify(out.r));
  if (code) assert.ok(out.r.problems.some(p => p.code === code), JSON.stringify(out.r.problems));
  assert.equal(out.confirmCalls, 0, 'nothing is asked for a handoff that cannot proceed');
  noLaunch(tool, gh);
}

// ---- design gate ----------------------------------------------------------------------------------

test('no design reference is blocked', async t => { await blockedNoLaunch(t, world({epic: epicDoc(d => { d.design = null; })}), 'DESIGN_UNSET'); });
test('a design file missing at gitRef is blocked', async t => { await blockedNoLaunch(t, world(), 'DESIGN_NOT_FOUND', {blobs: {}}); });
test('a design sha mismatch is blocked', async t => { await blockedNoLaunch(t, world(), 'DESIGN_HASH_MISMATCH', {blobs: {[`${COMMIT}:docs/design.md`]: DESIGN + '改変'}}); });
test('an Epic requirement no Feature covers is blocked', async t => {
  const epic = epicDoc();
  await blockedNoLaunch(t, world({epic, features: {12: feature(epic, 12, f => { f.criteria = [{id: 'AC102', requirementIds: ['REQ001'], verification: 'v', expectedResult: 'e'}]; })}}), 'REQUIREMENT_UNCOVERED');
});
test('a Feature AC referencing a REQ the Epic does not have is blocked', async t => {
  const epic = epicDoc();
  await blockedNoLaunch(t, world({epic, features: {12: feature(epic, 12, f => { f.criteria = [{id: 'AC102', requirementIds: ['REQ999'], verification: 'v', expectedResult: 'e'}]; })}}), 'UNKNOWN_REFERENCE');
});
test('a Feature binding the owner policy no longer allows is blocked', async t => {
  const epic = epicDoc();
  await blockedNoLaunch(t, world({epic, features: {11: feature(epic, 11, f => { f.bindings.tester = {model: 'example-provider/gone-1', thinking: 'low', reason: 'x'}; })}}), 'POLICY_MODEL');
});
test('no saved Wave plan is blocked', async t => { await blockedNoLaunch(t, world({epic: epicDoc(d => { d.wavePlan = null; })}), 'PLAN_UNSET'); });
test('a Wave check that does not pass (labels out of sync) is blocked', async t => { await blockedNoLaunch(t, world({waveLabels: {12: 'Wave: 1'}}), 'WAVE_LABEL_MISMATCH'); });
test('Blocked, a duplicate Stage or a direct visible edit stop before anything', async t => {
  await blockedNoLaunch(t, world({epicLabels: ['Type: Scaffold', 'Scope: Epic', 'Stage: BasicDesign', 'Blocked']}), 'BLOCKED');
  await blockedNoLaunch(t, world({epicLabels: ['Type: Scaffold', 'Scope: Epic', 'Stage: BasicDesign', 'Stage: Implementation']}), 'DUPLICATE_MANAGED_LABEL');
  const gh = world(); gh.issues.get(10)!.body = gh.issues.get(10)!.body.replace('## 目的', '## 目的（手で編集）');
  const {h, tool} = await harness(t, gh, createFakeKecOrbTool(), {defaultParams: {repo: 'example/demo', epicIssue: 10, operationId: OPERATION_ID, expectedRevision: 9, expectedBodySha256: sha256Text(gh.issues.get(10)!.body)}});
  const out = await h.invoke();
  assert.equal(out.r.status, 'blocked'); assert.ok(out.r.problems.some(p => p.code === 'DOC_PROJECTION_MISMATCH')); noLaunch(tool, gh);
});
test('only basic-design → implementation; startApproved and stage overrides are rejected', async t => {
  await blockedNoLaunch(t, world({epic: epicDoc(d => { d.stage = 'specification'; }), epicLabels: ['Type: Scaffold', 'Scope: Epic', 'Stage: Specification']}), 'STAGE_MISMATCH');
  for (const extra of [{startApproved: true}, {nextStage: 'verification'}]) {
    const gh = world();
    const {h, tool} = await harness(t, gh);
    const out = await h.invoke(params(gh, extra));
    assert.equal(out.inputSchemaValid, false); assert.equal(out.r.status, 'blocked'); noLaunch(tool, gh);
  }
});

// ---- the start approval -------------------------------------------------------------------------

test('the parent TUI approves the start, then only the Epic moves to Stage: Implementation in a new session', async t => {
  const gh = world();
  const {h, tool} = await harness(t, gh);
  const out = await h.invoke();
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  assert.equal(out.confirmCalls, 1);
  assert.equal((out.r.data as {phase: string}).phase, 'turn-started');
  assert.equal(tool.count('spawn'), 1);
  assert.equal(docOf(gh).stage, 'implementation');
  assert.deepEqual(gh.issues.get(10)!.labels.sort(), ['Scope: Epic', 'Stage: Implementation', 'Type: Scaffold']);
  for (const n of ISSUES) assert.ok(gh.issues.get(n)!.labels.includes('Stage: BasicDesign'), 'Features are not moved');
  assert.match(spawnCalls(tool)[0]!.stdin ?? '', /詳細設計・実装/);
  assert.ok(!('implemented' in (out.r.data as object)) && !('completed' in (out.r.data as object)), 'starting is not completing');
});

test('declining the start cancels with zero launches; headless cannot create the start approval', async t => {
  const gh = world();
  const {h, tool} = await harness(t, gh, createFakeKecOrbTool(), {confirm: false});
  assert.equal((await h.invoke()).r.status, 'cancelled'); noLaunch(tool, gh);
  const g2 = world();
  const {h: headless, tool: tt} = await harness(t, g2, createFakeKecOrbTool(), {interactive: false});
  const out = await headless.invoke();
  assert.equal(out.r.status, 'blocked'); assert.ok(out.r.problems.some(p => p.code === 'APPROVAL_UI_REQUIRED')); noLaunch(tt, g2);
});

test('a specification approval or D record is never a start approval', async t => {
  const gh = world({epic: epicDoc(d => { d.decisions.push({id: 'D009', topic: '実装開始', decision: '実装開始を承認', reason: '親が承認', sourceRefs: []}); })});
  const {h, tool} = await harness(t, gh, createFakeKecOrbTool(), {interactive: false});
  const out = await h.invoke();
  assert.equal(out.r.status, 'blocked'); assert.ok(out.r.problems.some(p => p.code === 'APPROVAL_UI_REQUIRED')); noLaunch(tool, gh);
});

test('a start approval bound to an older Feature/AC/Wave state is not reused', async t => {
  const gh = world();
  const {h: parent} = await harness(t, gh, createFakeKecOrbTool(), {tools: ['gh_capabilities']});
  const p = await parent.invoke();
  assert.equal(p.confirmCalls, 1); assert.ok(p.r.problems.some(x => x.code === 'REQUIRED_TOOL_MISSING'), JSON.stringify(p.r.problems));
  // A Feature's acceptance criterion changes after the approval.
  const epic = docOf(gh);
  gh.issues.get(11)!.body = renderFeatureBlock(feature(epic, 11, f => { f.criteria = [{...f.criteria[0]!, expectedResult: '変更後の期待'}]; }));
  const {h, tool} = await harness(t, gh, createFakeKecOrbTool(), {agentDir: parent.agentDir, interactive: false});
  const out = await h.invoke();
  assert.equal(out.r.status, 'blocked'); assert.ok(out.r.problems.some(x => x.code === 'APPROVAL_UI_REQUIRED'), JSON.stringify(out.r.problems)); noLaunch(tool, gh);
});

test('an existing start approval of the same state is referenced headless', async t => {
  const gh = world();
  const {h: parent} = await harness(t, gh, createFakeKecOrbTool(), {tools: ['gh_capabilities']});
  await parent.invoke();
  const {h, tool} = await harness(t, gh, createFakeKecOrbTool(), {agentDir: parent.agentDir, interactive: false});
  const out = await h.invoke();
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  assert.equal(out.confirmCalls, 0); assert.equal(tool.count('spawn'), 1);
});

test('the start approval is re-checked at the stage commit (approval gone while launching)', async t => {
  const gh = world();
  const tool = createFakeKecOrbTool();
  const {h} = await harness(t, gh, tool);
  const base = tool.onSpawn!;
  tool.onSpawn = async (a, s) => { await base(a, s); await rm(join(h.agentDir, 'deterministic-scaffold', 'state', repoHash('example/demo'), epicDoc().workflowId, 'approvals'), {recursive: true, force: true}); };
  const out = await h.invoke();
  assert.notEqual(out.r.status, 'applied');
  assert.ok(out.r.problems.some(p => p.code === 'APPROVAL_MISSING'), JSON.stringify(out.r.problems));
  assert.equal(docOf(gh).stage, 'basic-design');
});

test('a Feature added after the approval stops the stage commit', async t => {
  const gh = world();
  const tool = createFakeKecOrbTool();
  const {h} = await harness(t, gh, tool);
  const base = tool.onSpawn!;
  tool.onSpawn = async (a, s) => {
    await base(a, s);
    const epic = docOf(gh);
    gh.add({number: 13, title: 'F13', body: renderFeatureBlock({...feature(epic, 11), featureKey: 'F003', createOperationId: 'eeeeeeee-eeee-4eee-8eee-000000000013'}), labels: ['Type: Scaffold', 'Scope: Feature', 'Stage: BasicDesign', 'Wave: 1'], state: 'open'});
    gh.issues.get(10)!.subIssues!.push(13);
  };
  const out = await h.invoke();
  assert.notEqual(out.r.status, 'applied');
  assert.ok(out.r.problems.some(p => ['WAVE_LABEL_MISSING', 'UNASSIGNED_FEATURE', 'FEATURE_SET_CHANGED', 'APPROVAL_MISSING'].includes(p.code)), JSON.stringify(out.r.problems));
  assert.equal(docOf(gh).stage, 'basic-design');
});

test('a stale Epic body or revision is refused before the start approval is asked', async t => {
  for (const extra of [{expectedBodySha256: 'f'.repeat(64)}, {expectedRevision: 2}]) {
    const gh = world();
    const {h, tool} = await harness(t, gh);
    const out = await h.invoke(params(gh, extra));
    assert.equal(out.r.status, 'blocked');
    assert.ok(out.r.problems.some(p => p.code === ('expectedRevision' in extra ? 'STALE_REVISION' : 'STALE_BODY')), JSON.stringify(out.r.problems));
    assert.equal(out.confirmCalls, 0);
    noLaunch(tool, gh);
  }
});

// ---- review follow-ups --------------------------------------------------------------------------

for (const [label, change] of [
  ['outOfScope', (f: FeatureDocV1) => { f.outOfScope = []; }],
  ['the rest of the purpose', (f: FeatureDocV1) => { f.purpose = f.purpose + '\n追加の目的'; }],
] as const) {
  test(`a start approval does not survive a change to a Feature's ${label}`, async t => {
    const gh = world({features: {11: feature(epicDoc(), 11, f => { f.outOfScope = ['PDF出力']; })}});
    const {h: parent} = await harness(t, gh, createFakeKecOrbTool(), {tools: ['gh_capabilities']});
    assert.equal((await parent.invoke()).confirmCalls, 1);
    gh.issues.get(11)!.body = renderFeatureBlock(feature(docOf(gh), 11, f => { f.outOfScope = ['PDF出力']; change(f); }));
    const {h, tool} = await harness(t, gh, createFakeKecOrbTool(), {agentDir: parent.agentDir, interactive: false});
    const out = await h.invoke();
    assert.equal(out.r.status, 'blocked'); assert.ok(out.r.problems.some(x => x.code === 'APPROVAL_UI_REQUIRED'), JSON.stringify(out.r.problems)); noLaunch(tool, gh);
  });
}

test('a design file that cannot be read is reported as unreadable, not as missing', async t => {
  await blockedNoLaunch(t, world(), 'DESIGN_UNREADABLE', {blobs: {[`${COMMIT}:docs/design.md`]: '__THROW__'}});
});

test('one call reads the Feature set a bounded number of times', async t => {
  const gh = world();
  const {h} = await harness(t, gh);
  assert.equal((await h.invoke()).r.status, 'applied');
  // pre-approval readiness (verify reads twice) + pre-commit readiness (twice); the driver's own pre-op gate reuses the first.
  assert.ok(gh.count('gh_subissues_list') <= 4, `subissue lists: ${gh.count('gh_subissues_list')}`);
});

test('a missing write capability the handoff needs later stops before the start approval is asked', async t => {
  for (const op of ['gh_issue_edit_if_current', 'gh_issue_labels_if_current']) {
    const gh = world(); gh.operations = gh.operations.filter(o => o !== op);
    const {h, tool} = await harness(t, gh);
    const out = await h.invoke();
    assert.equal(out.r.status, 'blocked'); assert.ok(out.r.problems.some(p => p.code === 'CAPABILITY_MISSING'), op);
    assert.equal(out.confirmCalls, 0, op); noLaunch(tool, gh);
  }
});

test('time spent on the preconditions does not use up the handoff step budget', async t => {
  let clock = 0, slowed = false;
  const gh = world(), tool = createFakeKecOrbTool();
  gh.onCall = () => { if (!slowed) { slowed = true; clock += 70_000; } }; // slow readiness: runs past budgetMs before any step starts
  const {h} = await harness(t, gh, tool, {budgetMs: 60_000, now: () => clock});
  const out = await h.invoke();
  assert.ok(slowed);
  assert.ok(!out.r.problems.some(p => p.code === 'CALL_BUDGET_EXHAUSTED'), JSON.stringify(out.r));
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  assert.equal(tool.count('spawn'), 1);
});

test('a step that runs past the handoff budget still pauses and resumes with the same operationId', async t => {
  let clock = 0;
  const gh = world(), tool = createFakeKecOrbTool();
  const {h} = await harness(t, gh, tool, {budgetMs: 60_000, now: () => clock}); // harness() installs the receiver as tool.onSpawn
  const base = tool.onSpawn!;
  tool.onSpawn = async (a, s) => { clock += 70_000; await base(a, s); };
  const first = await h.invoke();
  assert.equal(first.r.status, 'partial');
  assert.ok(first.r.problems.some(p => p.code === 'CALL_BUDGET_EXHAUSTED'));
  clock = 0;
  const resumed = await h.invoke();
  assert.equal(resumed.r.status, 'applied', JSON.stringify(resumed.r.problems));
  assert.equal(tool.count('spawn'), 1, 'the spawn is not repeated');
});

const approvalFiles = async (agentDir: string) => ((await readdir(join(agentDir, 'deterministic-scaffold'), {recursive: true})) as string[]).filter(f => /approvals[\\/].+\.json$/.test(f)).map(f => join(agentDir, 'deterministic-scaffold', f));
const otherProfile = {type: 'custom', customType: 'startup-profile-state', data: {version: 1, id: 'developer', label: 'developer', instructions: '別の指示文（架空）'}};

test('an approval of the same content recorded under another profile is asked again; Yes overwrites it, No keeps it', async t => {
  const gh = world();
  const {h: parent} = await harness(t, gh, createFakeKecOrbTool(), {tools: ['gh_capabilities']});
  assert.equal((await parent.invoke()).confirmCalls, 1);
  const [file] = await approvalFiles(parent.agentDir); assert.ok(file);
  const before = await readFile(file, 'utf8');
  // No: nothing changes.
  const {h: no, tool: tn} = await harness(t, gh, createFakeKecOrbTool(), {agentDir: parent.agentDir, sessionEntries: [otherProfile], confirm: false});
  const declined = await no.invoke();
  assert.equal(declined.r.status, 'cancelled'); assert.ok(declined.r.problems.some(p => p.code === 'DECLINED'), JSON.stringify(declined.r.problems));
  assert.equal(declined.confirmCalls, 1); assert.equal(await readFile(file, 'utf8'), before); noLaunch(tn, gh);
  // Yes: re-recorded under the new profile, and the handoff proceeds.
  const {h: yes} = await harness(t, gh, createFakeKecOrbTool(), {agentDir: parent.agentDir, sessionEntries: [otherProfile], tools: ['gh_capabilities']});
  const out = await yes.invoke();
  // The approval step passed; the launch then stops only because the fixture lacks the stage tools.
  assert.ok(out.r.problems.some(p => p.code === 'REQUIRED_TOOL_MISSING'), JSON.stringify(out.r.problems)); assert.equal(out.confirmCalls, 1);
  assert.notEqual(JSON.parse(await readFile(file, 'utf8')).profileInstructionsDigest, JSON.parse(before).profileInstructionsDigest);
});

test('a corrupt approval record stays blocked without asking', async t => {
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

test('with agentApprovals implementation-start the parent records the start itself (no dialog, headless ok)', async t => {
  const aiPolicy: OwnerPolicy = {version: 1, repos: {'example/demo': {...policy.repos['example/demo']!, agentApprovals: ['implementation-start']}}};
  for (const interactive of [true, false]) {
    const gh = world();
    const {h, tool} = await harness(t, gh, createFakeKecOrbTool(), {interactive, policy: aiPolicy});
    const out = await h.invoke();
    assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
    assert.equal(out.confirmCalls, 0);
    const note = (out.r.data as {agentApproval?: {kind: string; basis?: string}}).agentApproval;
    assert.deepEqual([note?.kind, note?.basis], ['implementation-start', 'policy']);
    assert.equal(tool.count('spawn'), 1);
  }
});

test('agentApprovals for another kind does not approve the start', async t => {
  const aiPolicy: OwnerPolicy = {version: 1, repos: {'example/demo': {...policy.repos['example/demo']!, agentApprovals: ['specification', 'epic-completion']}}};
  const gh = world();
  const {h, tool} = await harness(t, gh, createFakeKecOrbTool(), {interactive: false, policy: aiPolicy});
  const out = await h.invoke();
  assert.equal(out.r.status, 'blocked');
  assert.ok(out.r.problems.some(p => p.code === 'APPROVAL_UI_REQUIRED'));
  noLaunch(tool, gh);
});

test('the start spawns with the implementation name and the Profile, on the host (AC501-c)', async t => {
  const gh = world();
  const {h, tool} = await harness(t, gh);
  const out = await h.invoke();
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  const call = spawnCalls(tool)[0]!;
  assert.deepEqual(call.args.slice(0, 13), ['--agent', 'pi', '--in', 'host', '--cwd', '/synthetic/repo', '--name', 'impl-e10', '--sibling', '--prompt', 'inline', '--stdin', '--env']);
  assert.equal(argValue(call.args, '--profile'), 'developer');
  assert.equal(argValue(call.args, '--name'), 'impl-e10');
  assert.equal((out.r.data as Record<string, unknown>).fqn, fqnOf(call.args));
  assert.equal('tabId' in (out.r.data as object), false);
  void h;
});
