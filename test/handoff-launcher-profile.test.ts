import test from 'node:test';
import assert from 'node:assert/strict';
import {LAUNCH_AGENT, buildSpawnArgs, unsafeLaunchValues, type LaunchValues} from '../src/handoff/launcher.js';
import {SCAFFOLD_PROFILE_IDS, isScaffoldProfile} from '../src/handoff/profiles.js';

// Expected `spawn` arguments follow detail design 2 節 (order is fixed; the test compares whole arrays).
const host = (extra: Partial<LaunchValues> = {}): LaunchValues => ({name: 'spec-e10', packetPath: '/p/packet.json', place: {in: 'host', cwd: '/w/repo'}, ...extra});
const box = (extra: Partial<LaunchValues> = {}): LaunchValues => ({name: 'spec-e10', packetPath: '/p/packet.json', place: {in: 'box', image: 'impl', repo: 'example/demo'}, ...extra});
const HOST_BASE = ['--in', 'host', '--cwd', '/w/repo', '--name', 'spec-e10', '--sibling', '--prompt', 'inline', '--stdin', '--env', 'SCAFFOLD_HANDOFF=/p/packet.json'];
const BOX_BASE = ['--in', 'box', '--image', 'impl', '--repo', 'example/demo', '--name', 'spec-e10', '--sibling', '--prompt', 'inline', '--stdin', '--env', 'SCAFFOLD_HANDOFF=/p/packet.json'];

test('the launch agent is pi for now (claude-scaffold may replace the export with the same name)', () => {
  assert.equal(LAUNCH_AGENT, 'pi');
});

test('spawn args: host with nothing optional', () => {
  assert.deepEqual(buildSpawnArgs(host()), ['--agent', LAUNCH_AGENT, ...HOST_BASE]);
});

test('spawn args: box with nothing optional (no --cwd, the image and repo select the place)', () => {
  assert.deepEqual(buildSpawnArgs(box()), ['--agent', LAUNCH_AGENT, ...BOX_BASE]);
});

test('spawn args: scaffoldDir, Profile and browser account are added in the fixed order', () => {
  assert.deepEqual(
    buildSpawnArgs(host({scaffoldDir: '/s/scaffold', profileId: 'roblox-game', browserAccount: 'rbx'})),
    ['--agent', LAUNCH_AGENT, ...HOST_BASE, '--env', 'DETERMINISTIC_SCAFFOLD_DIR=/s/scaffold', '--profile', 'roblox-game', '--account', 'rbx'],
  );
});

test('spawn args: model without thinking adds --model only; model with thinking adds --effort too', () => {
  assert.deepEqual(buildSpawnArgs(box({model: 'example-provider/planner-1'})), ['--agent', LAUNCH_AGENT, ...BOX_BASE, '--model', 'example-provider/planner-1']);
  assert.deepEqual(buildSpawnArgs(box({thinking: 'high'})), ['--agent', LAUNCH_AGENT, ...BOX_BASE]);
  assert.deepEqual(buildSpawnArgs(box({model: 'example-provider/planner-1', thinking: 'high'})), ['--agent', LAUNCH_AGENT, ...BOX_BASE, '--model', 'example-provider/planner-1', '--effort', 'high']);
});

test('spawn args: the whole optional matrix for host, in the fixed order', () => {
  const all = {scaffoldDir: '/s/scaffold', profileId: 'developer', browserAccount: 'kuno', model: 'example-provider/planner-1', thinking: 'xhigh'};
  assert.deepEqual(buildSpawnArgs(host(all)), ['--agent', LAUNCH_AGENT, ...HOST_BASE, '--env', 'DETERMINISTIC_SCAFFOLD_DIR=/s/scaffold', '--profile', 'developer', '--account', 'kuno', '--model', 'example-provider/planner-1', '--effort', 'xhigh']);
});

test('launch: a Profile outside the scaffold allowlist is refused even when it is a plain token', () => {
  assert.deepEqual(unsafeLaunchValues(host({profileId: 'reviewer'})), ['profileId']);
  assert.deepEqual(unsafeLaunchValues(host({profileId: "x' ; rm"})), ['profileId']);
});

test('launch: a name, model, effort or account that is not a safe token is refused', () => {
  assert.deepEqual(unsafeLaunchValues(host({name: 'Spec E10'})), ['name']);
  assert.deepEqual(unsafeLaunchValues(host({model: 'bad model;'})), ['model']);
  assert.deepEqual(unsafeLaunchValues(host({thinking: 'ultra'})), ['thinking']);
  assert.deepEqual(unsafeLaunchValues(host({browserAccount: 'other'})), ['browserAccount']);
});

test('launch: a packet path or scaffold dir that a shell could read as more than one word is refused', () => {
  assert.deepEqual(unsafeLaunchValues(host({packetPath: '/p/a b.json'})), ['packetPath']);
  assert.deepEqual(unsafeLaunchValues(host({scaffoldDir: '/s/$(x)'})), ['scaffoldDir']);
});

test('launch: the box image and repo must be safe tokens and OWNER/REPO', () => {
  assert.deepEqual(unsafeLaunchValues(box({place: {in: 'box', image: 'Bad Image', repo: 'example/demo'}})), ['place.image']);
  assert.deepEqual(unsafeLaunchValues(box({place: {in: 'box', image: 'impl', repo: 'no-slash'}})), ['place.repo']);
  assert.deepEqual(unsafeLaunchValues(box()), []);
});

test('launch: a fully safe set of values has no unsafe fields', () => {
  assert.deepEqual(unsafeLaunchValues(host({scaffoldDir: '/s/scaffold', profileId: 'developer', browserAccount: 'muu', model: 'p/m-1', thinking: 'low'})), []);
});

test('profiles: the allowlist is developer and roblox-game only', () => {
  assert.deepEqual([...SCAFFOLD_PROFILE_IDS], ['developer', 'roblox-game']);
  assert.equal(isScaffoldProfile(null), false);
  assert.equal(isScaffoldProfile('research'), false);
});
