import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createHarness, loadToolModule, type Scenario} from './helpers/harness.js';
import {FakeDeterministicGh} from './helpers/fake-deterministic-gh.js';
import {addName, argValue, createFakeKecOrbTool, envArg, type FakeKecOrbTool} from './helpers/fake-kec-orb-tool.js';
import {KecOrbToolError} from '../src/handoff/kec-orb-tool-client.js';
import {renderEpicBlock, composeManagedBlock} from '../src/core/epic-render.js';
import {parseIssueBody} from '../src/core/body-codec.js';
import {sha256Text} from '../src/core/digests.js';
import {labelDefinitions} from '../src/core/label-definitions.js';
import {acceptStartupPacket, recordTurnStarted, promptTag} from '../src/handoff/receiver.js';
import {nonceSha256} from '../src/handoff/packet.js';
import type {EpicDocV1} from '../src/core/contracts.js';
import type {OwnerPolicy} from '../src/core/model-bindings.js';
import {initialDoc, populatedDoc, OPERATION_ID, WORKFLOW_ID} from './helpers/docs.js';

const policy: OwnerPolicy = {version: 1, repos: {'example/demo': {authMode: 'file-backed', models: []}}};
const profile = (id = 'developer', instructions = '開発用（架空）') => ({type: 'custom', customType: 'startup-profile-state', data: {version: 1, id, label: id, instructions}});
// The host (no KEC_ORB_BOX). The box case sets KEC_ORB_BOX and KEC_ORB_IMAGE itself.
const environment = {};
const BOX = {KEC_ORB_BOX: '1', KEC_ORB_IMAGE: 'impl'};
const TOOLS = ['gh_capabilities', 'gh_issue_get', 'gh_issue_edit_if_current', 'gh_issue_labels_if_current', 'scaffold_labels_ensure', 'scaffold_epic_draft_create', 'scaffold_handoff_specification'];

function epicBody(mutate: (d: EpicDocV1) => void = () => {}) { const d = initialDoc(); mutate(d); return renderEpicBlock(d); }
function world(body = epicBody(), labels = ['Type: Scaffold', 'Scope: Epic'], title = '一覧をCSVで保存できるようにする') {
  const gh = new FakeDeterministicGh().seedLabels(labelDefinitions()).enableProposals();
  gh.add({number: 10, title, body, labels, state: 'open'});
  return gh;
}
const params = (gh: FakeDeterministicGh, extra: Record<string, unknown> = {}) => ({
  repo: 'example/demo', epicIssue: 10, operationId: OPERATION_ID, expectedRevision: 1,
  expectedBodySha256: sha256Text(gh.issues.get(10)!.body), expectedStage: 'setup', nextStage: 'specification', ...extra,
});
/** The name the driver gives the new session (`spec-e10`, `-<hex4>` after a 73) as its sovereign FQN. */
const fqnOf = (args: readonly string[]) => `sovereign.test-mac.host.${argValue(args, '--name')}`;
const spawnCalls = (tool: FakeKecOrbTool) => tool.calls.filter(c => c.method === 'spawn') as {method: 'spawn'; args: string[]; stdin?: string}[];
/**
 * The receiving session, simulated with the real receiver code. On spawn it lists the agent as a sovereign name, accepts the
 * packet (receiver-ready) and starts its turn on the stdin prompt (turn-started). `ready: false` keeps it silent;
 * `started: false` accepts but never starts the turn.
 */
function receiver(tool: FakeKecOrbTool, agentDir: () => string, opts: {ready?: boolean; started?: boolean; entries?: unknown[]; tools?: string[]; cwd?: string} = {}) {
  const rx = {packetPath: ''};
  tool.onSpawn = async (args, stdin) => {
    rx.packetPath = envArg(args, 'SCAFFOLD_HANDOFF')!;
    const fqn = fqnOf(args);
    tool.spawnResults.push({fqn});
    addName(tool, {fqn, kind: 'sovereign', leaf: argValue(args, '--name')!});
    if (opts.ready === false) return;
    const r = await acceptStartupPacket({packetPath: rx.packetPath, agentDir: agentDir(), cwd: opts.cwd ?? '/synthetic/repo', sessionId: 'target-session', sessionEntries: opts.entries ?? [profile()], toolNames: opts.tools ?? TOOLS, policy});
    assert.ok(r.ok || opts.cwd || opts.entries || opts.tools, JSON.stringify(r));
    if (opts.started !== false) await recordTurnStarted({packetPath: rx.packetPath, agentDir: agentDir(), sessionId: 'target-session', prompt: stdin ?? ''});
  };
  return {packetPath: () => rx.packetPath};
}
async function harness(t: {after(fn: () => Promise<void>): void}, gh: FakeDeterministicGh, tool: FakeKecOrbTool, scenario: Scenario = {}) {
  const {createTool} = await loadToolModule('extensions/tools/handoff-specification.ts');
  const h = await createHarness(createTool, {scenario: {gh, kecOrbTool: tool, policy, sessionEntries: [profile()], environment, tools: TOOLS, waitMs: 300, pollMs: 10, defaultParams: params(gh), ...scenario}});
  t.after(h.dispose);
  return h;
}
const noLaunch = (tool: FakeKecOrbTool) => { assert.equal(tool.count('spawn'), 0, 'no spawn'); assert.equal(tool.count('msgSend'), 0, 'no message'); };

test('a valid setup Epic is handed to a new Specification session and only started counts', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = '';
  const rx = receiver(tool, () => agentDir);
  const h = await harness(t, gh, tool); agentDir = h.agentDir;
  const out = await h.invoke();
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  assert.deepEqual(Object.keys(out.r.data as object).sort(), ['fqn', 'nonceSha256', 'phase', 'targetSessionId']);
  assert.equal((out.r.data as {phase: string}).phase, 'turn-started');
  assert.equal((out.r.data as {fqn: string}).fqn, fqnOf(spawnCalls(tool)[0]!.args));
  assert.equal(tool.count('spawn'), 1, 'one spawn');
  const call = spawnCalls(tool)[0]!;
  // Fixed order (detail design 2 節): place, name, sibling/prompt/stdin, packet env, then the optional values.
  assert.deepEqual(call.args.slice(0, 14), ['--agent', 'pi', '--in', 'host', '--cwd', '/synthetic/repo', '--name', 'spec-e10', '--sibling', '--prompt', 'inline', '--stdin', '--env', `SCAFFOLD_HANDOFF=${rx.packetPath()}`]);
  assert.equal(argValue(call.args, '--profile'), 'developer');
  assert.equal(argValue(call.args, '--account'), 'kuno', 'the browser account follows the session (none set here, so the plain account)');
  assert.equal(argValue(call.args, '--model'), 'example-provider/planner-1');
  assert.equal(argValue(call.args, '--effort'), 'medium');
  assert.equal(envArg(call.args, 'DETERMINISTIC_SCAFFOLD_DIR'), h.runtime.scaffoldDir, 'selected storage directory is explicit');
  assert.equal((await stat(rx.packetPath())).mode & 0o777, 0o600);
  // The stage prompt goes in on stdin and carries the nonce; the nonce itself never reaches the Issue.
  const packet = JSON.parse(await readFile(rx.packetPath(), 'utf8')) as {nonce: string};
  assert.ok((call.stdin ?? '').includes(promptTag(nonceSha256(packet.nonce))), 'stdin is the stage prompt carrying the turn tag');
  const doc = (parseIssueBody(gh.issues.get(10)!.body) as {ok: true; value: {doc: EpicDocV1}}).value.doc;
  assert.equal(doc.stage, 'specification');
  assert.equal(doc.revision, 2);
  assert.equal(doc.handoff?.nonceSha256, (out.r.data as {nonceSha256: string}).nonceSha256);
  assert.ok(!JSON.stringify(doc).includes(packet.nonce), 'the nonce itself never reaches the Issue');
  assert.deepEqual(gh.issues.get(10)!.labels.sort(), ['Scope: Epic', 'Stage: Specification', 'Type: Scaffold']);
  assert.ok(out.ghWrites >= 2);
});

test('a roblox-game session hands off into the same Profile; other Profiles stay refused', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = '';
  receiver(tool, () => agentDir, {entries: [profile('roblox-game')]});
  const h = await harness(t, gh, tool, {sessionEntries: [profile('roblox-game')]}); agentDir = h.agentDir;
  const out = await h.invoke();
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  assert.equal(argValue(spawnCalls(tool)[0]!.args, '--profile'), 'roblox-game');
});

test('a minimal draft with unanswered questions and pending research is accepted', async t => {
  const body = epicBody(d => { d.questions = [{questionId: 'Q001', kind: 'question', question: '対象は？', answer: null, required: true, sourceRef: null}]; d.research = [{researchId: 'R001', question: 'q', requiredEvidence: 'e', doneCondition: 'd', state: 'pending', claim: null, conclusion: null, evidenceRefs: [], limitations: []}]; });
  const gh = world(body), tool = createFakeKecOrbTool();
  let agentDir = ''; receiver(tool, () => agentDir);
  const h = await harness(t, gh, tool); agentDir = h.agentDir;
  assert.equal((await h.invoke()).r.status, 'applied');
});

for (const [label, title] of [['empty', ''], ['blank', '   ']] as const) {
  test(`a ${label} GitHub title blocks before any launch or write`, async t => {
    const gh = world(epicBody(), undefined, title), tool = createFakeKecOrbTool();
    const out = await (await harness(t, gh, tool)).invoke();
    assert.equal(out.r.status, 'blocked');
    assert.ok(out.r.problems.some(p => p.path === 'title'));
    noLaunch(tool); assert.equal(out.ghWrites, 0);
  });
}

test('broken records in the managed JSON block with their path', async t => {
  const doc = populatedDoc(); doc.stage = 'setup'; doc.design = null; doc.dependencyPlan = null; doc.wavePlan = null;
  const json = JSON.stringify(doc, null, 2).replace('"description": "顧客一覧をCSVで保存できる"', '"description": ""');
  const body = composeManagedBlock('x', doc).replace(/```json\n[\s\S]*\n```/, '```json\n' + json + '\n```');
  const gh = world(body), tool = createFakeKecOrbTool();
  const out = await (await harness(t, gh, tool)).invoke();
  assert.equal(out.r.status, 'blocked');
  noLaunch(tool); assert.equal(out.ghWrites, 0);
});

test('only setup → specification is accepted', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  const h = await harness(t, gh, tool);
  for (const bad of [{expectedStage: 'specification'}, {nextStage: 'basic-design'}, {expectedStage: 'setup', nextStage: 'setup'}]) {
    const out = await h.invoke(params(gh, bad));
    assert.equal(out.r.status, 'blocked', JSON.stringify(bad));
  }
  noLaunch(tool);
});

for (const [label, labels] of [['Blocked', ['Type: Scaffold', 'Scope: Epic', 'Blocked']], ['an existing Stage', ['Type: Scaffold', 'Scope: Epic', 'Stage: Specification']], ['duplicate Scope', ['Type: Scaffold', 'Scope: Epic', 'Scope: Feature']]] as const) {
  test(`${label} stops the handoff with zero side effects`, async t => {
    const gh = world(epicBody(), [...labels]), tool = createFakeKecOrbTool();
    const out = await (await harness(t, gh, tool)).invoke();
    assert.equal(out.r.status, 'blocked', JSON.stringify(out.r));
    noLaunch(tool); assert.equal(out.ghWrites, 0);
  });
}

test('environment preconditions block before any spawn', async t => {
  for (const [label, scenario, code] of [
    ['box without an image', {environment: {KEC_ORB_BOX: '1'}}, 'SPAWN_UNAVAILABLE'],
    ['child', {environment: {PI_SUBAGENT_CHILD: '1'}}, 'CHILD_SESSION'],
    ['untrusted', {trusted: false}, 'UNTRUSTED_PROJECT'],
    ['other profile', {sessionEntries: [profile('reviewer')]}, 'PROFILE_NOT_DEVELOPMENT'],
    ['no account binding', {policy: undefined}, 'ACCOUNT_UNBOUND'],
    ['missing tool', {tools: TOOLS.filter(n => n !== 'gh_issue_get')}, 'REQUIRED_TOOL_MISSING'],
  ] as [string, Scenario, string][]) {
    const gh = world(), tool = createFakeKecOrbTool();
    const out = await (await harness(t, gh, tool, scenario)).invoke();
    assert.equal(out.r.status, 'blocked', label);
    assert.ok(out.r.problems.some(p => p.code === code), `${label}: ${JSON.stringify(out.r.problems)}`);
    noLaunch(tool);
  }
  const gh = world(); gh.operations = gh.operations.filter(o => o !== 'gh_issue_labels_if_current');
  const capless = createFakeKecOrbTool();
  const missing = await (await harness(t, gh, capless)).invoke();
  assert.ok(missing.r.problems.some(p => p.code === 'CAPABILITY_MISSING'));
  noLaunch(capless);
});

test('a box session spawns with --in box, the image and the repo (AC501-c)', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = ''; receiver(tool, () => agentDir);
  const h = await harness(t, gh, tool, {environment: BOX}); agentDir = h.agentDir;
  const out = await h.invoke();
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  assert.deepEqual(spawnCalls(tool)[0]!.args.slice(0, 10), ['--agent', 'pi', '--in', 'box', '--image', 'impl', '--repo', 'example/demo', '--name', 'spec-e10']);
});

test('ready without a started turn is not applied; the same operation resumes without a second spawn', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = '';
  const rx = receiver(tool, () => agentDir, {started: false});
  const h = await harness(t, gh, tool); agentDir = h.agentDir;
  const first = await h.invoke();
  assert.equal(first.r.status, 'partial');
  assert.equal(first.r.resumeToken, OPERATION_ID);
  const prompt = spawnCalls(tool)[0]!.stdin ?? '';
  await recordTurnStarted({packetPath: rx.packetPath(), agentDir, sessionId: 'target-session', prompt});
  const resumed = await h.invoke();
  assert.equal(resumed.r.status, 'applied', JSON.stringify(resumed.r.problems));
  assert.equal(tool.count('spawn'), 1);
});

test('no receiver-ready yet: nothing is committed, and resume reuses the spawn', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = '';
  const rx = receiver(tool, () => agentDir, {ready: false});
  const h = await harness(t, gh, tool); agentDir = h.agentDir;
  assert.equal((await h.invoke()).r.status, 'partial');
  assert.equal(gh.conditionalChanges.length, 0, 'Stage is not committed before the receiver is ready');
  assert.equal(tool.count('spawn'), 1);
  const ok = await acceptStartupPacket({packetPath: rx.packetPath(), agentDir, cwd: '/synthetic/repo', sessionId: 'target-session', sessionEntries: [profile()], toolNames: TOOLS, policy});
  assert.ok(ok.ok);
  await recordTurnStarted({packetPath: rx.packetPath(), agentDir, sessionId: 'target-session', prompt: spawnCalls(tool)[0]!.stdin ?? ''});
  const resumed = await h.invoke();
  assert.equal(resumed.r.status, 'applied', JSON.stringify(resumed.r.problems));
  assert.equal(tool.count('spawn'), 1);
});

test('a lost spawn reply whose agent did start is reconciled by the name list: applied, spawn not repeated (AC501-d)', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = ''; receiver(tool, () => agentDir);
  const h = await harness(t, gh, tool); agentDir = h.agentDir;
  tool.spawnResults.push(new KecOrbToolError('unknown', 'reply lost after the agent started'));
  const out = await h.invoke();
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  assert.equal(tool.count('spawn'), 1, 'the reply was lost, not the spawn: no second spawn');
  assert.ok(tool.count('nameList') >= 1, 'the name list was read to reconcile');
});

test('a spawn that never started (not-started) is safe to retry: the next call spawns once', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = '';
  const h = await harness(t, gh, tool); agentDir = h.agentDir;
  // Never ran: no session, no name, only the error.
  tool.onSpawn = async () => { tool.spawnResults.push(new KecOrbToolError('not-started', 'kec-orb-tool is not installed')); };
  const first = await h.invoke();
  assert.notEqual(first.r.status, 'applied');
  assert.equal(gh.conditionalChanges.length, 0, 'Stage not committed');
  receiver(tool, () => agentDir);
  const second = await h.invoke();
  assert.equal(second.r.status, 'applied', JSON.stringify(second.r.problems));
  assert.equal(tool.count('spawn'), 2, 'the failed attempt was never a session; one more spawn');
});

test('the name taken (73) is retried once with -<hex4> (AC501-d) and no other name is tried', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = ''; const rx = receiver(tool, () => agentDir);
  const base = tool.onSpawn!;
  tool.onSpawn = async (args, stdin) => {
    if (argValue(args, '--name') === 'spec-e10') { tool.spawnResults.push(new KecOrbToolError('failed', 'name taken', 73)); return; }
    await base(args, stdin);
  };
  const h = await harness(t, gh, tool); agentDir = h.agentDir;
  const out = await h.invoke();
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  const names = spawnCalls(tool).map(c => argValue(c.args, '--name'));
  assert.equal(names.length, 2);
  assert.match(names[1]!, /^spec-e10-[0-9a-f]{4}$/);
  assert.ok(rx.packetPath());
});

test('the applied watch registration carries the FQN and no pane, tab or workspace ids (AC501-e)', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = ''; receiver(tool, () => agentDir);
  const h = await harness(t, gh, tool); agentDir = h.agentDir;
  const added: Record<string, unknown>[] = [];
  h.runtime.watch = {add: async entry => { added.push({...entry} as Record<string, unknown>); }};
  const out = await h.invoke();
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  assert.equal(added.length, 1);
  const e = added[0]!;
  assert.deepEqual({fqn: e.fqn, targetSessionId: e.targetSessionId, cwd: e.cwd, repo: e.repo, epicIssue: e.epicIssue, targetStage: e.targetStage},
    {fqn: fqnOf(spawnCalls(tool)[0]!.args), targetSessionId: 'target-session', cwd: '/synthetic/repo', repo: 'example/demo', epicIssue: 10, targetStage: 'specification'});
  for (const key of ['paneId', 'tabId', 'workspaceId']) assert.equal(key in e, false, key);
  assert.equal(typeof e.ownerSessionId, 'string');
  assert.ok((e.ownerSessionId as string).length > 0);
  assert.equal((out.r.data as Record<string, unknown>).paneId, undefined);
});

test('a watch registration that throws still reports the handoff as applied', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = ''; receiver(tool, () => agentDir);
  const h = await harness(t, gh, tool); agentDir = h.agentDir;
  h.runtime.watch = {add: async () => { throw new Error('disk full'); }};
  assert.equal((await h.invoke()).r.status, 'applied');
});

test('a receiver refuses packets that do not match its session', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = ''; const rx = receiver(tool, () => agentDir, {ready: false});
  const h = await harness(t, gh, tool); agentDir = h.agentDir;
  await h.invoke();
  const base = {packetPath: rx.packetPath(), agentDir, cwd: '/synthetic/repo', sessionId: 'target-session', sessionEntries: [profile()], toolNames: TOOLS, policy};
  for (const [label, over, code] of [
    ['cwd', {cwd: '/elsewhere'}, 'RECEIVER_CWD_MISMATCH'],
    ['profile id', {sessionEntries: [profile('other', '開発用（架空）')]}, 'RECEIVER_PROFILE_MISMATCH'],
    ['no profile', {sessionEntries: []}, 'RECEIVER_PROFILE_MISMATCH'],
    ['tools', {toolNames: ['gh_issue_get']}, 'REQUIRED_TOOL_MISSING'],
    ['account', {policy: {version: 1 as const, repos: {}}}, 'RECEIVER_ACCOUNT_MISMATCH'],
    ['outside root', {packetPath: '/tmp/packet.json'}, 'OUTSIDE_ROOT'],
  ] as [string, object, string][]) {
    const r = await acceptStartupPacket({...base, ...over});
    assert.ok(!r.ok && r.problems.some(p => p.code === code), `${label}: ${JSON.stringify(r)}`);
  }
});

test('a packet changed after it was written is detected by the driver before any stage change', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = '';
  receiver(tool, () => agentDir);
  const base = tool.onSpawn!;
  tool.onSpawn = async (args, stdin) => {
    const path = envArg(args, 'SCAFFOLD_HANDOFF')!;
    await writeFile(path, (await readFile(path, 'utf8')).replace('"targetStage": "specification"', '"targetStage": "specification" '), {mode: 0o600});
    await base(args, stdin);
  };
  const h = await harness(t, gh, tool); agentDir = h.agentDir;
  const out = await h.invoke();
  assert.notEqual(out.r.status, 'applied');
  assert.ok(out.r.problems.some(p => p.code === 'RECEIVER_PACKET_MISMATCH'), JSON.stringify(out.r.problems));
  assert.equal(gh.conditionalChanges.length, 0);
});

test('resuming before the stage commit re-checks the Epic against the input (third-party edit, blank title)', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = ''; const rx = receiver(tool, () => agentDir, {ready: false});
  const h = await harness(t, gh, tool); agentDir = h.agentDir;
  assert.equal((await h.invoke()).r.status, 'partial');
  gh.issues.get(10)!.body += '\n第三者の追記'; gh.issues.get(10)!.title = '  ';
  await acceptStartupPacket({packetPath: rx.packetPath(), agentDir, cwd: '/synthetic/repo', sessionId: 'target-session', sessionEntries: [profile()], toolNames: TOOLS, policy});
  const resumed = await h.invoke();
  assert.notEqual(resumed.r.status, 'applied');
  assert.ok(resumed.r.problems.some(p => p.code === 'STALE_BODY'), JSON.stringify(resumed.r.problems));
  assert.equal(gh.conditionalChanges.length, 0);
  assert.equal(tool.count('spawn'), 1, 'not spawned again');
});

test('a second operation cannot start while a handoff is in progress, and an Epic committed by another operation is never overwritten', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = ''; receiver(tool, () => agentDir, {ready: false});
  const h = await harness(t, gh, tool, {confirm: false}); agentDir = h.agentDir;
  assert.equal((await h.invoke()).r.status, 'partial');
  const other = await h.invoke(params(gh, {operationId: '66666666-6666-4666-8666-666666666666'}));
  assert.equal(other.r.status, 'blocked');
  assert.ok(other.r.problems.some(p => p.code === 'HANDOFF_IN_PROGRESS'), JSON.stringify(other.r.problems));
  assert.equal(tool.count('spawn'), 1);
  // Someone else committed the stage meanwhile: resuming the first operation must stop, not overwrite.
  const doc = (parseIssueBody(gh.issues.get(10)!.body) as {ok: true; value: {doc: EpicDocV1}}).value.doc;
  gh.issues.get(10)!.body = renderEpicBlock({...doc, stage: 'specification', revision: 2, handoff: {nonceSha256: 'e'.repeat(64), sourceStage: 'setup', targetStage: 'specification', phase: 'stage-committed', operationId: '66666666-6666-4666-8666-666666666666'}});
  const resumed = await h.invoke();
  assert.notEqual(resumed.r.status, 'applied');
  assert.equal(tool.count('spawn'), 1);
  assert.ok(gh.issues.get(10)!.body.includes('66666666-6666-4666-8666-666666666666'));
});

test('Blocked appearing while waiting stops before the body is changed', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = ''; receiver(tool, () => agentDir);
  const base = tool.onSpawn!;
  tool.onSpawn = async (args, stdin) => { await base(args, stdin); gh.issues.get(10)!.labels.push('Blocked'); };
  const h = await harness(t, gh, tool); agentDir = h.agentDir;
  const out = await h.invoke();
  assert.notEqual(out.r.status, 'applied');
  assert.ok(out.r.problems.some(p => p.code === 'BLOCKED'), JSON.stringify(out.r.problems));
  assert.equal(gh.conditionalChanges.length, 0, 'the stage is not written while Blocked');
});

test('a concurrent Epic edit stops the stage commit (the session was spawned with the prompt on stdin, before the commit)', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = '';
  receiver(tool, () => agentDir);
  const base = tool.onSpawn!;
  tool.onSpawn = async (args, stdin) => { await base(args, stdin); gh.issues.get(10)!.body += '\n手で追記'; };
  const h = await harness(t, gh, tool); agentDir = h.agentDir;
  const out = await h.invoke();
  assert.notEqual(out.r.status, 'applied');
  assert.ok(!gh.issues.get(10)!.labels.includes('Stage: Specification'));
});

test('values that a shell could interpret are refused before any spawn', async t => {
  for (const id of ["prov/x\\';echo INJECTED;#", 'prov/a b', 'prov/$(id)']) {
    const gh = world(), tool = createFakeKecOrbTool();
    const out = await (await harness(t, gh, tool, {model: {provider: id.split('/')[0]!, id: id.split('/')[1]!}})).invoke();
    assert.equal(out.r.status, 'blocked', id);
    assert.ok(out.r.problems.some(p => p.code === 'UNSAFE_LAUNCH_VALUE' && p.message.includes('model')), id);
    noLaunch(tool);
  }
});

test('the call budget pauses after the spawn instead of running minutes in one call', async t => {
  let clock = 0;
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = ''; receiver(tool, () => agentDir);
  const base = tool.onSpawn!;
  tool.onSpawn = async (args, stdin) => { clock += 70_000; await base(args, stdin); };
  const h = await harness(t, gh, tool, {budgetMs: 60_000, now: () => clock}); agentDir = h.agentDir;
  const first = await h.invoke();
  assert.equal(first.r.status, 'partial');
  assert.ok(first.r.problems.some(p => p.code === 'CALL_BUDGET_EXHAUSTED'));
  clock = 0;
  const resumed = await h.invoke();
  assert.equal(resumed.r.status, 'applied', JSON.stringify(resumed.r.problems));
  assert.equal(tool.count('spawn'), 1);
});

test('only the stage prompt turn counts as started', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = ''; const rx = receiver(tool, () => agentDir, {started: false});
  const h = await harness(t, gh, tool); agentDir = h.agentDir;
  assert.equal((await h.invoke()).r.status, 'partial');
  assert.equal(await recordTurnStarted({packetPath: rx.packetPath(), agentDir, sessionId: 'target-session', prompt: 'こんにちは'}), false);
  assert.equal(await recordTurnStarted({packetPath: rx.packetPath(), agentDir, sessionId: 'other-session', prompt: spawnCalls(tool)[0]!.stdin ?? ''}), false);
  assert.equal((await h.invoke()).r.status, 'partial');
});

test('a stuck handoff can be abandoned only through the parent TUI confirmation; the earlier session is never stopped', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = ''; receiver(tool, () => agentDir, {ready: false});
  let answer = false;
  const h = await harness(t, gh, tool, {confirm: () => answer}); agentDir = h.agentDir;
  assert.equal((await h.invoke()).r.status, 'partial');
  const next = params(gh, {operationId: '66666666-6666-4666-8666-666666666666'});
  const declined = await h.invoke(next);
  assert.equal(declined.r.status, 'blocked');
  assert.ok(declined.r.problems.some(p => p.code === 'HANDOFF_IN_PROGRESS'));
  assert.equal(declined.confirmCalls, 1, 'the human is asked in the parent TUI');
  assert.equal(tool.count('spawn'), 1);
  receiver(tool, () => agentDir);
  answer = true;
  const fresh = await h.invoke(next);
  assert.equal(fresh.r.status, 'applied', JSON.stringify(fresh.r.problems));
  assert.equal(tool.count('spawn'), 2, 'a new session; the old one is not stopped by this tool');
  assert.equal(tool.count('msgSend'), 0, 'no message to the old session');
  const old = await h.invoke();
  assert.notEqual(old.r.status, 'applied', 'the abandoned operation cannot be resumed');
});

test('headless or child sessions cannot abandon a stuck handoff', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = ''; receiver(tool, () => agentDir, {ready: false});
  const h = await harness(t, gh, tool, {interactive: false}); agentDir = h.agentDir;
  assert.equal((await h.invoke()).r.status, 'partial');
  const next = await h.invoke(params(gh, {operationId: '66666666-6666-4666-8666-666666666666'}));
  assert.equal(next.r.status, 'blocked');
  assert.equal(next.confirmCalls, 0);
  assert.equal(tool.count('spawn'), 1);
});

test('in an implementation/verification session listed in agentDecisionStages the parent abandons a stuck handoff itself', async t => {
  for (const stage of ['implementation', 'verification'] as const) {
    const gh = world(), tool = createFakeKecOrbTool();
    let agentDir = ''; receiver(tool, () => agentDir, {ready: false});
    const agentPolicy: OwnerPolicy = {version: 1, repos: {'example/demo': {authMode: 'file-backed', models: [], agentDecisionStages: [stage]}}};
    const h = await harness(t, gh, tool, {interactive: false, confirm: false, policy: agentPolicy, handoff: {sessionId: 'session-harness', repo: 'example/demo', workflowId: WORKFLOW_ID, targetStage: stage}}); agentDir = h.agentDir;
    assert.equal((await h.invoke()).r.status, 'partial');
    receiver(tool, () => agentDir);
    const fresh = await h.invoke(params(gh, {operationId: '66666666-6666-4666-8666-666666666666'}));
    assert.equal(fresh.r.status, 'applied', JSON.stringify(fresh.r.problems));
    assert.equal(fresh.confirmCalls, 0, 'no dialog');
    assert.deepEqual((fresh.r.data as {agentAbandoned?: string[]}).agentAbandoned, [OPERATION_ID]);
    assert.equal(tool.count('spawn'), 2, 'a new session; the old one is not stopped by this tool');
    assert.notEqual((await h.invoke()).r.status, 'applied', 'the abandoned operation cannot be resumed');
  }
});

test('an unlisted stage or a basic-design session still needs the human to abandon a stuck handoff', async t => {
  for (const [stages, stage] of [[['verification'], 'implementation'], [['implementation', 'verification'], 'basic-design']] as const) {
    const gh = world(), tool = createFakeKecOrbTool();
    let agentDir = ''; receiver(tool, () => agentDir, {ready: false});
    const agentPolicy: OwnerPolicy = {version: 1, repos: {'example/demo': {authMode: 'file-backed', models: [], agentDecisionStages: [...stages]}}};
    const h = await harness(t, gh, tool, {interactive: false, policy: agentPolicy, handoff: {sessionId: 'session-harness', repo: 'example/demo', workflowId: WORKFLOW_ID, targetStage: stage}}); agentDir = h.agentDir;
    assert.equal((await h.invoke()).r.status, 'partial');
    const next = await h.invoke(params(gh, {operationId: '66666666-6666-4666-8666-666666666666'}));
    assert.equal(next.r.status, 'blocked');
    assert.ok(next.r.problems.some(p => p.code === 'HANDOFF_IN_PROGRESS'));
    assert.equal(next.confirmCalls, 0);
    assert.equal(tool.count('spawn'), 1);
  }
});

test('a spawn reply lost before the agent existed is reconciled as not applied and spawned once after (AC501-d)', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = '';
  const h = await harness(t, gh, tool); agentDir = h.agentDir;
  tool.onSpawn = async () => { tool.spawnResults.push(new KecOrbToolError('unknown', 'reply lost before the agent existed')); };
  assert.equal((await h.invoke()).r.status, 'unknown');
  assert.ok(tool.count('nameList') >= 1, 'the name list was read');
  receiver(tool, () => agentDir);
  const resumed = await h.invoke();
  assert.equal(resumed.r.status, 'applied', JSON.stringify(resumed.r.problems));
  assert.equal(tool.count('spawn'), 2);
});

test('an Epic that merely claims this operation committed the stage (no journal of ours) launches nothing', async t => {
  const body = epicBody(d => { d.stage = 'specification'; d.handoff = {nonceSha256: 'a'.repeat(64), sourceStage: 'setup', targetStage: 'specification', phase: 'stage-committed', operationId: OPERATION_ID}; });
  const gh = world(body, ['Type: Scaffold', 'Scope: Epic', 'Stage: Specification']), tool = createFakeKecOrbTool();
  const h = await harness(t, gh, tool);
  const out = await h.invoke();
  assert.equal(out.r.status, 'blocked', JSON.stringify(out.r));
  noLaunch(tool);
});

test('with agentApprovals handoff-abandon the parent abandons a stuck handoff itself in any session', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = ''; receiver(tool, () => agentDir, {ready: false});
  const aiPolicy: OwnerPolicy = {version: 1, repos: {'example/demo': {authMode: 'file-backed', models: [], agentApprovals: ['handoff-abandon']}}};
  const h = await harness(t, gh, tool, {interactive: false, confirm: false, policy: aiPolicy}); agentDir = h.agentDir;
  assert.equal((await h.invoke()).r.status, 'partial');
  receiver(tool, () => agentDir);
  const fresh = await h.invoke(params(gh, {operationId: '66666666-6666-4666-8666-666666666666'}));
  assert.equal(fresh.r.status, 'applied', JSON.stringify(fresh.r.problems));
  assert.equal(fresh.confirmCalls, 0);
  assert.deepEqual((fresh.r.data as {agentAbandoned?: string[]}).agentAbandoned, [OPERATION_ID]);
});

test('a receiver whose Profile instructions changed since the sender started accepts and records both digests; the driver reports profileChanged', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = '';
  receiver(tool, () => agentDir, {entries: [profile('developer', '直した指示（架空）')]});
  const h = await harness(t, gh, tool); agentDir = h.agentDir;
  const out = await h.invoke();
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  const d = out.r.data as {profileChanged?: {senderInstructionsDigest: string; receiverInstructionsDigest: string}};
  assert.ok(d.profileChanged, 'profileChanged is reported');
  assert.notEqual(d.profileChanged!.senderInstructionsDigest, d.profileChanged!.receiverInstructionsDigest);
  const {readdir} = await import('node:fs/promises');
  const files = (await readdir(join(agentDir, 'deterministic-scaffold'), {recursive: true}) as string[]).filter(f => f.endsWith('ready.json'));
  assert.equal(files.length, 1);
  const ready = JSON.parse(await readFile(join(agentDir, 'deterministic-scaffold', files[0]!), 'utf8')) as {senderInstructionsDigest?: string; receiverInstructionsDigest?: string};
  assert.deepEqual([ready.senderInstructionsDigest, ready.receiverInstructionsDigest], [d.profileChanged!.senderInstructionsDigest, d.profileChanged!.receiverInstructionsDigest]);
});

test('the same Profile instructions on both sides report no profileChanged', async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = '';
  receiver(tool, () => agentDir);
  const h = await harness(t, gh, tool); agentDir = h.agentDir;
  const out = await h.invoke();
  assert.equal(out.r.status, 'applied', JSON.stringify(out.r.problems));
  assert.equal((out.r.data as {profileChanged?: unknown}).profileChanged, undefined);
});

for (const op of ['gh_issue_edit_if_current', 'gh_issue_labels_if_current'] as const) test(`a stage commit (${op}) that landed but returned unknown is reconciled on resume and not resent`, async t => {
  const gh = world(), tool = createFakeKecOrbTool();
  let agentDir = '';
  receiver(tool, () => agentDir);
  const real = gh.execute;
  gh.overrides.set(op, async args => { gh.overrides.delete(op); await real(op, args); return {result: {content: [], structuredContent: {status: 'unknown'}}, isError: true}; });
  const h = await harness(t, gh, tool); agentDir = h.agentDir;
  const input = params(gh);
  assert.equal((await h.invoke(input)).r.status, 'unknown');
  const before = gh.count(op);
  const resumed = await h.invoke(input);
  assert.equal(resumed.r.status, 'applied', JSON.stringify(resumed.r.problems));
  assert.equal(gh.count(op), before, `${op} is not sent again`);
  assert.equal(tool.count('spawn'), 1, 'the session is spawned once');
  assert.deepEqual(gh.issues.get(10)!.labels.sort(), ['Scope: Epic', 'Stage: Specification', 'Type: Scaffold']);
});
