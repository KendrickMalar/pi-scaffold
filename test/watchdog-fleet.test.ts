import test from 'node:test';
import assert from 'node:assert/strict';
import {readdir, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createToolFleet} from '../src/watchdog/fleet.js';
import {parseEpic} from '../src/watchdog/epic.js';
import {createFakeKecOrbTool} from './helpers/fake-kec-orb-tool.js';

// 先行テスト（F005-T4）。Fleet は KecOrbToolPort へ委譲するだけ。epic は gh の読み取りと解釈。
// 期待: src/watchdog/fleet.ts は createToolFleet(port: KecOrbToolPort): Fleet。
//       src/watchdog/epic.ts は parseEpic(text) と createGhEpicReader(options?) を export する（herdr-fleet.ts から移す）。

test('fleet: state, names, msgSend, spawn and notify delegate to the kec-orb-tool port with the same arguments', async () => {
  const port = createFakeKecOrbTool();
  const fleet = createToolFleet(port);
  await fleet.state(['sovereign.alps.host.impl-e7']);
  await fleet.names();
  await fleet.msgSend({to: 'sovereign.alps.host.impl-e7', text: 'continue', as: 'human.kuno'});
  port.spawnResults.push({fqn: 'sovereign.alps.host.impl-e7'});
  await fleet.spawn(['--agent', 'pi', '--in', 'host', '--name', 'impl-e7']);
  await fleet.notify({title: 'T', body: 'B', key: 'k'});
  assert.deepEqual(port.calls, [
    {method: 'state', fqns: ['sovereign.alps.host.impl-e7']},
    {method: 'nameList', kind: 'sovereign'},
    {method: 'msgSend', to: 'sovereign.alps.host.impl-e7', text: 'continue', as: 'human.kuno'},
    {method: 'spawn', args: ['--agent', 'pi', '--in', 'host', '--name', 'impl-e7']},
    {method: 'notify', title: 'T', body: 'B', key: 'k'},
  ]);
});

test('fleet: a failing state read rejects (the watchdog treats it as an unreadable tick, not as gone)', async () => {
  const port = createFakeKecOrbTool();
  const fleet = createToolFleet(port);
  port.stateResult = new Error('kec-orb-tool failed');
  await assert.rejects(fleet.state(['a']), /failed/);
});

test('fleet: nothing in src/watchdog names herdr any more (no direct herdr calls, no herdr reads)', async () => {
  const dir = join(process.cwd(), 'src', 'watchdog');
  const files = (await readdir(dir)).filter(f => f.endsWith('.ts'));
  assert.ok(files.includes('fleet.ts') && files.includes('epic.ts'), 'fleet.ts and epic.ts exist');
  for (const f of files) {
    const text = await readFile(join(dir, f), 'utf8');
    assert.doesNotMatch(text, /herdr/i, `${f} must not mention herdr`);
  }
});

test('epic: stage label and closed state', () => {
  assert.deepEqual(parseEpic(JSON.stringify({state: 'OPEN', labels: [{name: 'Type: Scaffold'}, {name: 'Stage: Implementation'}]})), {stageLabel: 'Stage: Implementation', closed: false});
  assert.deepEqual(parseEpic(JSON.stringify({state: 'CLOSED', labels: []})), {closed: true});
  assert.equal(parseEpic('not json'), 'unknown');
  assert.equal(parseEpic(JSON.stringify({state: 'OPEN', labels: [{name: 'Stage: Implementation'}, {name: 'Stage: Verification'}]})), 'unknown', 'two stage labels are never guessed');
});
