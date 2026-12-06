import test from 'node:test';
import assert from 'node:assert/strict';
import {access, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runOnce, type WatchdogDeps} from '../src/watchdog/run.js';
import {childDonePrompt, IDLE_GRACE_MS, MAX_RELAUNCH, NUDGE_PROMPT, RELAUNCH_GAP_MS} from '../src/watchdog/plan.js';
import {readChildRuns} from '../src/watchdog/children.js';
import {createToolFleet} from '../src/watchdog/fleet.js';
import type {LifeState, NameEntry, StateEntry} from '../src/handoff/kec-orb-tool-client.js';
import type {TailResult} from '../src/watch/session-tail.js';
import {createFakeKecOrbTool, type FakeCall, type FakeKecOrbTool} from './helpers/fake-kec-orb-tool.js';

// 先行テスト（F005-T4）。偽の kec-orb-tool（createFakeKecOrbTool）だけを使い、herdr は呼ばない。
// 期待の呼び方: state は 1 tick で全 fqn を 1 回（送る直前は [fqn] で読み直す）。
//   nudge: msgSend({to: fqn, text: NUDGE_PROMPT, as: 'human.<口座>'})。口座は SCAFFOLD_WATCHDOG_ACCOUNT → agentDir → kuno。
//   host gone: spawn(['--agent', <pi|claude>, '--in', 'host', '--cwd', cwd, '--name', <fqn の最後の語>, '--resume', <sessionId>, '--prompt', 'none', ('--profile', id)?, '--account', 口座])。
//   box gone: spawn しない。notify({title, body, key})。
//   dryRun は何も呼ばない（state の読みは可）。

type Live = Record<string, {state: LifeState; seq: number}>;
const HOST = 'sovereign.alps.host.impl-e7';
const BOX = 'sovereign.alps.s5f1.impl-e7';
const HOST8 = 'sovereign.alps.host.impl-e8';
const BOX12 = 'sovereign.alps.s5f1.design-e12';
const SPEC9 = 'sovereign.alps.host.spec-e9';
const SESSION_ID = 's1';
const placeOf = (fqn: string): 'host' | 'box' => (fqn.split('.')[2] === 'host' ? 'host' : 'box');
const sov = (fqn: string): NameEntry => ({fqn, kind: 'sovereign', leaf: fqn.slice(fqn.lastIndexOf('.') + 1)});

/** A kec-orb-tool state answer from a mutable table. `beforeRead(n)` runs before the n-th read (1-based), for races. */
function stateOf(live: Live, beforeRead?: (n: number) => void) {
  let n = 0;
  return (fqns: readonly string[] | undefined) => {
    n += 1;
    beforeRead?.(n);
    const want = fqns ?? Object.keys(live);
    const entries: StateEntry[] = want.filter(f => f in live).map(f => ({fqn: f, state: live[f]!.state, seq: live[f]!.seq, changedAt: '2026-10-18T00:00:00.000Z', place: placeOf(f)}));
    return {entries, missing: want.filter(f => !(f in live)), errors: []};
  };
}

async function setup(t: {after(fn: () => Promise<void>): void}, o: {ready?: Record<string, unknown>; packet?: Record<string, unknown>; agentDirName?: string; fqn?: string; noHandoff?: boolean; names?: NameEntry[]} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'watchdog-run-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const agentDir = join(root, '.pi', o.agentDirName ?? 'agent');
  const dir = join(agentDir, 'deterministic-scaffold');
  const fqn = o.fqn ?? HOST;
  if (!o.noHandoff) {
    const op = join(dir, 'state', 'h', 'wf', 'handoff', 'op1');
    await mkdir(op, {recursive: true});
    await writeFile(join(op, 'packet.json'), JSON.stringify({repo: 'example/demo', epicIssue: 7, targetStage: 'implementation', cwd: '/repo', ...o.packet}));
    await writeFile(join(op, 'ready.json'), JSON.stringify({phase: 'receiver-ready', sessionId: SESSION_ID, at: '2026-10-18T00:00:00.000Z', fqn, ...o.ready}));
  }
  // The pi session file the tail is read from: <agentDir>/sessions/<dir>/<time>_<id>.jsonl.
  const sessionFile = join(agentDir, 'sessions', '--repo--', `2026-10-18T00-00-00-000Z_${SESSION_ID}.jsonl`);
  await mkdir(join(agentDir, 'sessions', '--repo--'), {recursive: true});
  await writeFile(sessionFile, '{}\n');

  const port: FakeKecOrbTool = createFakeKecOrbTool();
  port.names = o.names ?? [];
  const live: Live = {[fqn]: {state: 'idle', seq: 5}};
  port.stateResult = stateOf(live);
  const clock = {now: Date.parse('2026-10-18T01:00:00.000Z')};
  const tail: TailResult = {kind: 'stopped', reason: 'stop', at: 1};
  const epicReads = {count: 0};
  const deps: WatchdogDeps = {
    roots: [{dir, agent: 'pi'}], fleet: createToolFleet(port),
    epic: async () => { epicReads.count += 1; return {stageLabel: 'Stage: Implementation', closed: false}; },
    readTail: async () => tail, statePath: join(root, 'state', 'state.json'), logPath: join(root, 'log', 'watchdog.log'),
    now: () => clock.now, env: {},
  };
  const logs = async () => (await readFile(deps.logPath, 'utf8')).trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>);
  const calls = <M extends FakeCall['method']>(method: M) => port.calls.filter((c): c is Extract<FakeCall, {method: M}> => c.method === method);
  return {deps, port, live, clock, logs, calls, root, fqn, sessionFile, epicReads};
}

test('an unfinished idle stage is nudged after the grace period as the human account, and every step is logged', async t => {
  const s = await setup(t);
  assert.equal(await runOnce(s.deps), 'ran');
  assert.equal(s.calls('msgSend').length, 0);
  s.clock.now += IDLE_GRACE_MS;
  await runOnce(s.deps);
  assert.deepEqual(s.calls('msgSend'), [{method: 'msgSend', to: HOST, text: NUDGE_PROMPT, as: 'human.kuno'}]);
  const prompted = (await s.logs()).find(l => l.event === 'prompted')!;
  assert.equal(prompted.fqn, HOST);
  assert.equal(prompted.repo, 'example/demo'); assert.equal(prompted.epic, 7); assert.equal(prompted.stage, 'implementation');
});

test('one state read per tick covers the fqn; the re-read before sending is the only other read', async t => {
  const s = await setup(t);
  await runOnce(s.deps);
  assert.deepEqual(s.calls('state').map(c => c.fqns), [[HOST]]);
  s.clock.now += IDLE_GRACE_MS;
  await runOnce(s.deps);
  assert.equal(s.calls('state').length, 3, 'tick 1 read, tick 2 read, and the pre-send re-read');
  assert.deepEqual(s.calls('state')[2]!.fqns, [HOST]);
});

test('nothing is sent when the seq changed between the observation and the send', async t => {
  const s = await setup(t);
  s.port.stateResult = stateOf(s.live, n => { if (n === 3) s.live[HOST]!.seq = 6; });
  await runOnce(s.deps);
  s.clock.now += IDLE_GRACE_MS;
  await runOnce(s.deps);
  assert.equal(s.calls('msgSend').length, 0);
  assert.ok((await s.logs()).some(l => l.event === 'prompt-skipped'));
});

test('working and blocked stages are never nudged', async t => {
  const s = await setup(t);
  for (const state of ['working', 'blocked'] as const) {
    s.live[HOST] = {state, seq: 5};
    await runOnce(s.deps);
    s.clock.now += IDLE_GRACE_MS * 2;
    await runOnce(s.deps);
  }
  assert.equal(s.calls('msgSend').length, 0);
});

test('a dry run decides and logs but never sends, relaunches or notifies', async t => {
  const s = await setup(t);
  s.deps.dryRun = true;
  await runOnce(s.deps);
  s.clock.now += IDLE_GRACE_MS;
  await runOnce(s.deps);
  delete s.live[HOST];
  s.clock.now += RELAUNCH_GAP_MS * 2;
  await runOnce(s.deps);
  assert.equal(s.calls('msgSend').length + s.calls('spawn').length + s.calls('notify').length, 0);
  assert.ok((await s.logs()).some(l => l.event === 'dry-run' && l.action === 'nudge'));
});

test('a dry run starts from the live state but never writes it or takes its lock', async t => {
  const s = await setup(t);
  await runOnce(s.deps);
  const live = await readFile(s.deps.statePath, 'utf8');
  await mkdir(`${s.deps.statePath}.lock`);
  s.deps.dryRun = true;
  s.clock.now += IDLE_GRACE_MS;
  assert.equal(await runOnce(s.deps), 'ran');
  assert.equal(await readFile(s.deps.statePath, 'utf8'), live);
  assert.ok((await s.logs()).some(l => l.event === 'dry-run' && l.action === 'nudge'), 'the grace period counted from the live state');
  await access(`${s.deps.statePath}.dry-run`);
});

test('the account for a nudge comes from SCAFFOLD_WATCHDOG_ACCOUNT first', async t => {
  const s = await setup(t);
  s.deps.env = {SCAFFOLD_WATCHDOG_ACCOUNT: 'muu'};
  await runOnce(s.deps);
  s.clock.now += IDLE_GRACE_MS;
  await runOnce(s.deps);
  assert.deepEqual(s.calls('msgSend').map(c => c.as), ['human.muu']);
});

test('a host stage that is gone is respawned with --resume of its session, the name and the cwd', async t => {
  const s = await setup(t);
  s.port.spawnResults.push({fqn: HOST});
  await runOnce(s.deps);
  delete s.live[HOST];
  s.clock.now += 1000;
  await runOnce(s.deps);
  assert.deepEqual(s.calls('spawn'), [{method: 'spawn', args: ['--agent', 'pi', '--in', 'host', '--cwd', '/repo', '--name', 'impl-e7', '--resume', SESSION_ID, '--prompt', 'none', '--account', 'kuno']}]);
  assert.equal(s.calls('notify').length, 0);
  assert.equal(s.calls('msgSend').length, 0);
});

test('a host relaunch carries the stage Profile and the account of its agent directory', async t => {
  const s = await setup(t, {agentDirName: 'agent-rbx', packet: {profileId: 'roblox-game'}});
  s.port.spawnResults.push({fqn: HOST});
  await runOnce(s.deps);
  delete s.live[HOST];
  s.clock.now += 1000;
  await runOnce(s.deps);
  assert.deepEqual(s.calls('spawn').map(c => c.args), [['--agent', 'pi', '--in', 'host', '--cwd', '/repo', '--name', 'impl-e7', '--resume', SESSION_ID, '--prompt', 'none', '--profile', 'roblox-game', '--account', 'rbx']]);
});

test('a host stage is respawned at most 3 times, 5 minutes apart, and the exhaustion is logged', async t => {
  const s = await setup(t);
  s.port.spawnResults.push({fqn: HOST}, {fqn: HOST}, {fqn: HOST});
  delete s.live[HOST];
  for (let i = 0; i <= MAX_RELAUNCH + 1; i++) { await runOnce(s.deps); s.clock.now += RELAUNCH_GAP_MS; }
  assert.equal(s.calls('spawn').length, MAX_RELAUNCH);
  assert.ok((await s.logs()).some(l => l.event === 'relaunch-exhausted'));
});

test('a box stage that is gone is never spawned: a keyed notify is sent with the fqn in the key', async t => {
  const s = await setup(t, {fqn: BOX});
  delete s.live[BOX];
  await runOnce(s.deps);
  s.clock.now += RELAUNCH_GAP_MS;
  await runOnce(s.deps);
  assert.equal(s.calls('spawn').length, 0);
  const notes = s.calls('notify');
  assert.ok(notes.length >= 1);
  for (const n of notes) {
    assert.equal(typeof n.key, 'string');
    assert.ok(String(n.key).length > 0);
    assert.ok(String(n.key).includes(BOX), 'the key is per stage');
  }
});

test('a name-only host stage with no cwd is not respawned; it is logged', async t => {
  const s = await setup(t, {noHandoff: true, names: [sov(HOST)]});
  delete s.live[HOST];
  await runOnce(s.deps);
  assert.equal(s.calls('spawn').length, 0);
  assert.ok((await s.logs()).some(l => l.target === HOST));
});

test('(c) stages known only by their sovereign names are watched with no herdr: one read, nudged, the Epic never read', async t => {
  const s = await setup(t, {noHandoff: true, names: [sov(HOST8), sov(BOX12), sov(SPEC9), {fqn: 'oracle.x.impl-e9', kind: 'oracle', leaf: 'impl-e9'}]});
  s.live[HOST8] = {state: 'idle', seq: 5};
  s.live[BOX12] = {state: 'idle', seq: 5};
  s.live[SPEC9] = {state: 'idle', seq: 5};
  await runOnce(s.deps);
  assert.equal(s.calls('state').length, 1, 'one kec-orb-tool state read for every stage');
  assert.deepEqual([...s.calls('state')[0]!.fqns!].sort(), [BOX12, HOST8, SPEC9].sort());
  s.clock.now += IDLE_GRACE_MS;
  await runOnce(s.deps);
  assert.deepEqual(s.calls('msgSend').map(c => c.to).sort(), [BOX12, HOST8].sort(), 'specification is never nudged; oracle names are not stages');
  assert.equal(s.epicReads.count, 0, 'a name-only stage has no repo, so its Epic is not read');
});

test('a state entry the kec-orb-tool could not read (errors, not missing) is neither nudged nor respawned', async t => {
  const s = await setup(t);
  s.port.stateResult = () => ({entries: [], missing: [], errors: ['rate-limited']});
  await runOnce(s.deps);
  s.clock.now += IDLE_GRACE_MS * 2;
  await runOnce(s.deps);
  assert.equal(s.calls('msgSend').length, 0);
  assert.equal(s.calls('spawn').length, 0);
  assert.equal(s.calls('notify').length, 0);
});

test('a failing state read sends nothing and is logged', async t => {
  const s = await setup(t);
  s.port.stateResult = new Error('kec-orb-tool failed');
  await runOnce(s.deps);
  s.clock.now += IDLE_GRACE_MS;
  await runOnce(s.deps);
  assert.equal(s.calls('msgSend').length, 0);
  assert.equal(s.calls('spawn').length, 0);
  assert.ok((await s.logs()).length >= 1);
});

test('a second watchdog run while one holds the lock does nothing', async t => {
  const s = await setup(t);
  await mkdir(`${s.deps.statePath}.lock`, {recursive: true});
  assert.equal(await runOnce(s.deps), 'locked');
  assert.equal(s.port.calls.length, 0);
});

test('the pi-subagents reconcile hook runs every tick and its output is logged', async t => {
  const s = await setup(t);
  s.deps.reconcile = async () => '{"checked":2,"repaired":[]}';
  await runOnce(s.deps);
  assert.deepEqual((await s.logs()).find(l => l.event === 'subagents-reconcile')?.output, {checked: 2, repaired: []});
});

async function runsDir(root: string, runs: Record<string, unknown>[]): Promise<string> {
  const dir = join(root, 'async-subagent-runs');
  for (const r of runs) { await mkdir(join(dir, String(r.runId)), {recursive: true}); await writeFile(join(dir, String(r.runId), 'status.json'), JSON.stringify(r)); }
  await mkdir(join(dir, 'broken'), {recursive: true}); await writeFile(join(dir, 'broken', 'status.json'), '{');
  return dir;
}

test('a parent whose subagent run is running is not nudged; waiting-child is logged once', async t => {
  const s = await setup(t);
  const dir = await runsDir(s.root, [{runId: 'run-live', state: 'running', sessionId: s.sessionFile, lastUpdate: s.clock.now + IDLE_GRACE_MS * 2, pid: 999_999_99}, {runId: 'other', state: 'complete', sessionId: '/x.jsonl', endedAt: s.clock.now + 5}]);
  s.deps.childRuns = () => readChildRuns(dir);
  await runOnce(s.deps);
  s.clock.now += IDLE_GRACE_MS; await runOnce(s.deps);
  s.clock.now += IDLE_GRACE_MS; await runOnce(s.deps);
  assert.equal(s.calls('msgSend').length, 0);
  const waits = (await s.logs()).filter(l => l.event === 'waiting-child');
  assert.equal(waits.length, 1);
  assert.equal(waits[0]!.detail, 'run-live');
});

test('a parent whose subagent run finished but never heard of it is nudged with the run named', async t => {
  const s = await setup(t);
  const ended = s.clock.now - 60_000;
  const dir = await runsDir(s.root, [{runId: 'run-done', state: 'complete', sessionId: s.sessionFile, lastUpdate: ended, endedAt: ended}]);
  s.deps.childRuns = () => readChildRuns(dir);
  await runOnce(s.deps);
  s.clock.now += IDLE_GRACE_MS; await runOnce(s.deps);
  assert.deepEqual(s.calls('msgSend'), [{method: 'msgSend', to: HOST, text: childDonePrompt(['run-done'], ended), as: 'human.kuno'}]);
});

test('readChildRuns reports a live runner pid and skips unreadable runs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'watchdog-children-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const dir = await runsDir(root, [{runId: 'mine', state: 'running', sessionId: '/s.jsonl', lastUpdate: 1, pid: process.pid}, {runId: 'gone', state: 'running', sessionId: '/s.jsonl', pid: 2_147_483_000}]);
  const runs = (await readChildRuns(dir)).sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(runs.map(r => [r.id, r.pidAlive]), [['gone', false], ['mine', true]]);
  assert.deepEqual(await readChildRuns(join(root, 'nope')), []);
});

test('roots: explicit list, or every Pi agent dir and the Claude scaffold dir that exist', async t => {
  const {resolveRoots} = await import('../src/watchdog/main.js');
  assert.deepEqual(resolveRoots({SCAFFOLD_WATCHDOG_ROOTS: 'pi=/a/deterministic-scaffold, claude=/b/deterministic-scaffold'}, '/home'), [{agent: 'pi', dir: '/a/deterministic-scaffold'}, {agent: 'claude', dir: '/b/deterministic-scaffold'}]);
  assert.throws(() => resolveRoots({SCAFFOLD_WATCHDOG_ROOTS: 'codex=/a'}, '/home'), /pi=\/abs\/path/);
  const home = await mkdtemp(join(tmpdir(), 'watchdog-home-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  for (const d of ['.pi/agent/deterministic-scaffold', '.pi/agent-muu/deterministic-scaffold', '.pi/agent-rbx', '.claude/scaffold/deterministic-scaffold']) await mkdir(join(home, d), {recursive: true});
  assert.deepEqual(resolveRoots({}, home), [{agent: 'pi', dir: join(home, '.pi/agent/deterministic-scaffold')}, {agent: 'pi', dir: join(home, '.pi/agent-muu/deterministic-scaffold')}, {agent: 'claude', dir: join(home, '.claude/scaffold/deterministic-scaffold')}]);
});

test('reconcile runs with the user temp dir, where Pi keeps pi-subagents runs, even when launchd sets no TMPDIR', async () => {
  const {reconcileEnv} = await import('../src/watchdog/main.js');
  assert.equal(reconcileEnv({PATH: '/bin'}, () => '/var/folders/x/T/').TMPDIR, '/var/folders/x/T/');
  assert.equal(reconcileEnv({TMPDIR: '/keep/'}, () => '/var/folders/x/T/').TMPDIR, '/keep/');
  assert.equal(reconcileEnv({PATH: '/bin'}, () => undefined).TMPDIR, undefined);
});

test('a stage the old rule retired while the Epic still had the earlier label is watched again', async t => {
  const s = await setup(t);
  await mkdir(join(s.root, 'state'), {recursive: true});
  await writeFile(s.deps.statePath, JSON.stringify({version: 1, targets: {[HOST]: {nudges: 0, stopNudges: 0, relaunches: 0, watch: {retryCount: 0}, retired: true}}}));
  s.deps.epic = async () => ({stageLabel: 'Stage: BasicDesign', closed: false});
  await runOnce(s.deps);
  const events = (await s.logs()).map(l => l.event);
  assert.ok(events.includes('unretired'));
  assert.ok(events.includes('stage-not-yet'));
  const saved = JSON.parse(await readFile(s.deps.statePath, 'utf8')) as {targets: Record<string, {retired?: boolean}>};
  assert.equal(saved.targets[HOST]!.retired, undefined);
});

test('a stage retired with a reason is not read again', async t => {
  const s = await setup(t);
  await mkdir(join(s.root, 'state'), {recursive: true});
  await writeFile(s.deps.statePath, JSON.stringify({version: 1, targets: {[HOST]: {nudges: 0, stopNudges: 0, relaunches: 0, watch: {retryCount: 0}, retired: true, retiredReason: 'closed'}}}));
  await runOnce(s.deps);
  assert.equal(s.epicReads.count, 0);
});
