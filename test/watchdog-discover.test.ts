import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {discoverTargets} from '../src/watchdog/discover.js';
import {createToolFleet, type Fleet} from '../src/watchdog/fleet.js';
import type {Target} from '../src/watchdog/types.js';
import type {NameEntry} from '../src/handoff/kec-orb-tool-client.js';
import {createFakeKecOrbTool} from './helpers/fake-kec-orb-tool.js';

// 先行テスト（F005-T4）。偽のポート（kec-orb-tool）だけを使う。herdr は呼ばない。
// 期待: discoverTargets(roots, now, fleet) は Target[]。Target.key は fqn。repo は未定なら undefined。

const HOST_FQN = 'sovereign.alps.host.impl-e7';
const NOW = Date.parse('2026-10-18T01:00:00.000Z');

async function scaffoldDir(t: {after(fn: () => Promise<void>): void}) {
  const dir = await mkdtemp(join(tmpdir(), 'watchdog-discover-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return dir;
}
async function handoff(dir: string, op: string, packet: Record<string, unknown>, ready?: Record<string, unknown>) {
  const d = join(dir, 'state', 'abc', 'wf-1', 'handoff', op);
  await mkdir(d, {recursive: true});
  await writeFile(join(d, 'packet.json'), JSON.stringify(packet));
  if (ready) await writeFile(join(d, 'ready.json'), JSON.stringify(ready));
}
const packet = (o: Record<string, unknown> = {}) => ({version: 1, repo: 'example/demo', epicIssue: 7, sourceStage: 'basic-design', targetStage: 'implementation', cwd: '/repo', ...o});
const ready = (sessionId: string, at = '2026-10-18T00:00:00.000Z', extra: Record<string, unknown> = {}) => ({version: 1, phase: 'receiver-ready', sessionId, at, ...extra});
const sov = (fqn: string): NameEntry => ({fqn, kind: 'sovereign', leaf: fqn.slice(fqn.lastIndexOf('.') + 1)});
function fleetWith(names: NameEntry[] | Error = []): Fleet {
  const port = createFakeKecOrbTool();
  port.names = names;
  return createToolFleet(port);
}
const byFqn = (a: Target, b: Target) => a.fqn.localeCompare(b.fqn);

test('discover: a handoff with a ready receiver becomes a target keyed by its fqn, owned by the watch registry', async t => {
  const dir = await scaffoldDir(t);
  await handoff(dir, 'op1', packet(), ready('s1', undefined, {fqn: HOST_FQN}));
  await handoff(dir, 'op2', packet({targetStage: 'verification'})); // no ready.json: nothing to watch
  await mkdir(join(dir, 'state'), {recursive: true});
  await writeFile(join(dir, 'state', 'watches.json'), JSON.stringify({version: 1, watches: [{entry: {targetSessionId: 's1', ownerSessionId: 'o1'}, progress: {}}]}));
  const targets = await discoverTargets([{dir, agent: 'pi'}], NOW, fleetWith());
  assert.deepEqual(targets, [{
    key: HOST_FQN, fqn: HOST_FQN, agent: 'pi', repo: 'example/demo', epicIssue: 7, targetStage: 'implementation', cwd: '/repo',
    sessionId: 's1', handoffAt: Date.parse('2026-10-18T00:00:00.000Z'), ownerSessionId: 'o1',
  } satisfies Target]);
});

test('discover: a ready.json whose fqn is null takes the one sovereign name of its stage and Epic', async t => {
  const dir = await scaffoldDir(t);
  await handoff(dir, 'op1', packet(), ready('s1', undefined, {fqn: null}));
  const targets = await discoverTargets([{dir, agent: 'pi'}], NOW, fleetWith([sov('sovereign.alps.host.impl-e7'), sov('sovereign.alps.host.design-e7')]));
  assert.deepEqual(targets.map(x => [x.fqn, x.key, x.targetStage]), [['sovereign.alps.host.impl-e7', 'sovereign.alps.host.impl-e7', 'implementation']]);
});

test('discover: a ready.json with no fqn and no matching sovereign name is not observed', async t => {
  const dir = await scaffoldDir(t);
  await handoff(dir, 'op1', packet(), ready('s1'));
  assert.deepEqual(await discoverTargets([{dir, agent: 'pi'}], NOW, fleetWith([sov('sovereign.alps.host.design-e7')])), []);
});

test('discover: a ready.json with no fqn and several matching sovereign names is not guessed (decision to confirm)', async t => {
  const dir = await scaffoldDir(t);
  await handoff(dir, 'op1', packet(), ready('s1'));
  const names = [sov('sovereign.alps.host.impl-e7'), sov('sovereign.alps.s5f1.impl-e7-r2-ab12')];
  assert.deepEqual(await discoverTargets([{dir, agent: 'pi'}], NOW, fleetWith(names)), []);
});

test('discover: a sovereign name of a stage with no handoff record becomes a target with no repo; its Epic and stage come from the name', async t => {
  const dir = await scaffoldDir(t);
  const found = await discoverTargets([{dir, agent: 'claude'}], NOW, fleetWith([
    sov('sovereign.alps.host.impl-e7'),
    sov('sovereign.alps.s5f1-impl.design-e12-r2'),
  ]));
  assert.deepEqual(found.sort(byFqn).map(x => [x.fqn, x.key, x.repo, x.epicIssue, x.targetStage]), [
    ['sovereign.alps.host.impl-e7', 'sovereign.alps.host.impl-e7', undefined, 7, 'implementation'],
    ['sovereign.alps.s5f1-impl.design-e12-r2', 'sovereign.alps.s5f1-impl.design-e12-r2', undefined, 12, 'basic-design'],
  ]);
});

test('discover: names are read as sovereign only, and the leaf must match the exact stage pattern', async t => {
  const dir = await scaffoldDir(t);
  const names: NameEntry[] = [
    {fqn: 'oracle.x.impl-e8', kind: 'oracle', leaf: 'impl-e8'},
    {fqn: 'human.kuno', kind: 'human', leaf: 'kuno'},
    sov('sovereign.alps.host.impl-e7-x'),
    sov('sovereign.alps.host.impl-7'),
    sov('sovereign.alps.host.implement-e7'),
    sov('sovereign.alps.host.impl-e7-r'),
    sov('sovereign.alps.host.impl-e7-9a0'),
    sov('sovereign.alps.host.spec-e9-ab12'),
    sov('sovereign.alps.host.verify-e3-r1-9a0b'),
  ];
  const found = await discoverTargets([{dir, agent: 'claude'}], NOW, fleetWith(names));
  assert.deepEqual(found.sort(byFqn).map(x => [x.fqn, x.targetStage, x.epicIssue]), [
    ['sovereign.alps.host.spec-e9-ab12', 'specification', 9],
    ['sovereign.alps.host.verify-e3-r1-9a0b', 'verification', 3],
  ]);
});

test('discover: a name listing that fails keeps the handoff targets', async t => {
  const dir = await scaffoldDir(t);
  await handoff(dir, 'op1', packet(), ready('s1', undefined, {fqn: HOST_FQN}));
  const targets = await discoverTargets([{dir, agent: 'pi'}], NOW, fleetWith(new Error('name list refused')));
  assert.deepEqual(targets.map(x => x.fqn), [HOST_FQN]);
});

test('discover: a stage found both by handoff record and by name is one target, the record wins', async t => {
  const dir = await scaffoldDir(t);
  await handoff(dir, 'op1', packet(), ready('s1', undefined, {fqn: HOST_FQN}));
  const targets = await discoverTargets([{dir, agent: 'pi'}], NOW, fleetWith([sov(HOST_FQN)]));
  assert.equal(targets.length, 1);
  assert.equal(targets[0]?.repo, 'example/demo');
  assert.equal(targets[0]?.sessionId, 's1');
});

test('discover: a pi scaffold dir under ~/.pi/agent* gives its targets that agent directory', async t => {
  const home = await scaffoldDir(t), dir = join(home, '.pi', 'agent-rbx', 'deterministic-scaffold');
  await handoff(dir, 'op1', packet(), ready('s1', undefined, {fqn: HOST_FQN}));
  const [pi] = await discoverTargets([{dir, agent: 'pi'}], NOW, fleetWith());
  assert.equal(pi?.agentDir, join(home, '.pi', 'agent-rbx'));
  const [claude] = await discoverTargets([{dir, agent: 'claude'}], NOW, fleetWith());
  assert.equal(claude?.agentDir, undefined);
});

test('discover: a non-default scaffold Profile is kept; developer and unknown ids are not', async t => {
  const dir = await scaffoldDir(t);
  await handoff(dir, 'op1', packet({profileId: 'roblox-game'}), ready('s1', undefined, {fqn: 'sovereign.alps.host.impl-e7'}));
  await handoff(dir, 'op2', packet({profileId: 'developer', targetStage: 'verification', epicIssue: 8}), ready('s2', undefined, {fqn: 'sovereign.alps.host.verify-e8'}));
  await handoff(dir, 'op3', packet({profileId: 'evil; rm -rf ~', targetStage: 'specification', epicIssue: 9}), ready('s3', undefined, {fqn: 'sovereign.alps.host.spec-e9'}));
  const byKey = new Map((await discoverTargets([{dir, agent: 'pi'}], NOW, fleetWith())).map(x => [x.sessionId, x.profileId]));
  assert.deepEqual([...byKey.entries()].sort(), [['s1', 'roblox-game'], ['s2', undefined], ['s3', undefined]]);
});

test('discover: malformed records, unknown stages and handoffs older than 14 days are skipped; a missing root is empty', async t => {
  const dir = await scaffoldDir(t);
  await handoff(dir, 'op1', packet({targetStage: 'completed'}), ready('s1', undefined, {fqn: HOST_FQN}));
  await handoff(dir, 'op2', packet({epicIssue: 'seven'}), ready('s2', undefined, {fqn: HOST_FQN}));
  await handoff(dir, 'op3', packet(), ready('s3', '2026-09-01T00:00:00.000Z', {fqn: HOST_FQN}));
  await handoff(dir, 'op4', packet(), {phase: 'receiver-ready', fqn: HOST_FQN});
  assert.deepEqual(await discoverTargets([{dir, agent: 'claude'}, {dir: join(dir, 'nope'), agent: 'pi'}], NOW, fleetWith()), []);
});
