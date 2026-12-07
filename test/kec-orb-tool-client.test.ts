import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createKecOrbToolClient, KecOrbToolError} from '../src/handoff/kec-orb-tool-client.js';
import {findSessionFile} from '../src/watch/session-file.js';
import {readFakeCalls, writeFakeBinary} from './helpers/fake-kec-orb-tool.js';

// 一時ディレクトリは担当 worktree の .work/ の下に作る（/tmp には作らない。.work/ はコミットに含めない）。
const workRoot = fileURLToPath(new URL('../../.work/', import.meta.url));

async function tempDir(t: {after(fn: () => Promise<void>): void}): Promise<string> {
  await mkdir(workRoot, {recursive: true});
  const dir = await mkdtemp(join(workRoot, 'kec-orb-tool-client-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return dir;
}

// 子へ渡す環境の出どころ。GITHUB_TOKEN のような値は試験専用の偽物。
const baseEnv = {PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', LANG: 'C.UTF-8'};

async function setup(t: {after(fn: () => Promise<void>): void}, behavior: Parameters<typeof writeFakeBinary>[1] = {}, timeoutMs?: number) {
  const dir = await tempDir(t);
  const fake = await writeFakeBinary(dir, behavior);
  const client = createKecOrbToolClient({bin: fake.bin, env: baseEnv, ...(timeoutMs === undefined ? {} : {timeoutMs})});
  return {dir, ...fake, client};
}

function kindIs(kind: KecOrbToolError['kind'], exitCode?: number) {
  return (e: unknown) => e instanceof KecOrbToolError && e.kind === kind && (exitCode === undefined || e.exitCode === exitCode);
}

// spawn: 引数は ['spawn', ...args] のまま。シェルを通さない。

test('spawn passes the arguments unchanged without a shell, and the stdin text reaches the child', async t => {
  const {callsFile, client} = await setup(t, {
    spawn: {stdout: 'fqn=sovereign.host.e1.spec\nmac=alps\nplace=host\n', exitCode: 0},
  });
  const args = ['--agent', 'pi', '--name', 'spec e1', '--env', 'X=$HOME "q" \'s\'', '--stdin'];
  const result = await client.spawn(args, 'hello $(whoami) `x`\n日本語');
  assert.deepEqual(result, {fqn: 'sovereign.host.e1.spec', mac: 'alps', place: 'host'});
  const calls = await readFakeCalls(callsFile);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.argv, ['spawn', ...args]);
  assert.equal(calls[0]?.stdin, 'hello $(whoami) `x`\n日本語');
});

test('spawn exit 73 (name clash) is a failed error with exitCode 73', async t => {
  const {client} = await setup(t, {spawn: {stdout: '', exitCode: 73}});
  await assert.rejects(client.spawn(['--name', 'spec-e1'], undefined), kindIs('failed', 73));
});

test('spawn other non-zero exit is unknown, because the result cannot be told apart', async t => {
  const {client} = await setup(t, {spawn: {stdout: '', exitCode: 1}});
  await assert.rejects(client.spawn(['--name', 'spec-e1']), kindIs('unknown', 1));
});

test('spawn with a missing binary (ENOENT) is not-started', async t => {
  const dir = await tempDir(t);
  const client = createKecOrbToolClient({bin: join(dir, 'no-such-kec-orb-tool'), env: baseEnv});
  await assert.rejects(client.spawn(['--name', 'spec-e1']), kindIs('not-started'));
});

test('spawn exit 0 without a fqn= line is unknown', async t => {
  const {client} = await setup(t, {spawn: {stdout: 'mac=alps\nplace=host\n', exitCode: 0}});
  await assert.rejects(client.spawn(['--name', 'spec-e1']), kindIs('unknown'));
});

test('spawn that runs past the client timeout is unknown', async t => {
  const {client} = await setup(t, {spawn: {stdout: 'fqn=x\n', exitCode: 0, sleepMs: 10_000}}, 300);
  await assert.rejects(client.spawn(['--name', 'spec-e1']), kindIs('unknown'));
});

// state: ['state','--json', ...fqns]

test('state passes the fqns after --json and returns entries, missing and errors', async t => {
  const answer = {
    entries: [{fqn: 'sovereign.host.e1.spec', state: 'working', seq: 3, changedAt: '2026-12-06T10:00:00Z', place: 'host'}],
    missing: ['sovereign.alps.e1.design'],
    errors: ['pane unreadable'],
  };
  const {callsFile, client} = await setup(t, {state: {stdout: JSON.stringify(answer), exitCode: 0}});
  assert.deepEqual(await client.state(['sovereign.host.e1.spec', 'sovereign.alps.e1.design']), answer);
  const calls = await readFakeCalls(callsFile);
  assert.deepEqual(calls[0]?.argv, ['state', '--json', 'sovereign.host.e1.spec', 'sovereign.alps.e1.design']);
});

test('state without fqns passes only --json', async t => {
  const {callsFile, client} = await setup(t, {state: {stdout: JSON.stringify({entries: [], missing: [], errors: []}), exitCode: 0}});
  assert.deepEqual(await client.state(), {entries: [], missing: [], errors: []});
  const calls = await readFakeCalls(callsFile);
  assert.deepEqual(calls[0]?.argv, ['state', '--json']);
});

test('state failure is a failed error', async t => {
  const {client} = await setup(t, {state: {stdout: 'boom', exitCode: 1}});
  await assert.rejects(client.state(['sovereign.host.e1.spec']), kindIs('failed'));
});

// name list / whoami

test('nameList passes name list --json, and --kind when given, and returns the array', async t => {
  const names = [{fqn: 'sovereign.host.e1.spec', kind: 'sovereign', leaf: 'spec-e1', mac: 'alps'}];
  const {callsFile, client} = await setup(t, {'name list': {stdout: JSON.stringify(names), exitCode: 0}});
  assert.deepEqual(await client.nameList(), names);
  assert.deepEqual(await client.nameList({kind: 'sovereign'}), names);
  const calls = await readFakeCalls(callsFile);
  assert.deepEqual(calls[0]?.argv, ['name', 'list', '--json']);
  assert.deepEqual(calls[1]?.argv, ['name', 'list', '--kind', 'sovereign', '--json']);
});

test('nameList failure is a failed error', async t => {
  const {client} = await setup(t, {'name list': {stdout: '', exitCode: 1}});
  await assert.rejects(client.nameList(), kindIs('failed'));
});

test('nameWhoami returns the first line of the output', async t => {
  const {client} = await setup(t, {'name whoami': {stdout: 'sovereign.host.e1.spec\nsecond line\n', exitCode: 0}});
  assert.equal(await client.nameWhoami(), 'sovereign.host.e1.spec');
});

test('nameWhoami returns null, and does not throw, on a non-zero exit or empty output', async t => {
  const failing = await setup(t, {'name whoami': {stdout: 'not registered', exitCode: 1}});
  assert.equal(await failing.client.nameWhoami(), null);
  const empty = await setup(t, {'name whoami': {stdout: '', exitCode: 0}});
  assert.equal(await empty.client.nameWhoami(), null);
});

// msg send / notify

test('msgSend sends the text on stdin with --kind notice, and --as only when given', async t => {
  const {callsFile, client} = await setup(t, {'msg send': {stdout: '', exitCode: 0}});
  await client.msgSend({to: 'sovereign.host.e1.spec', text: '続けてください\n$HOME'});
  await client.msgSend({to: 'sovereign.host.e1.spec', text: 'hi', as: 'human.kuno'});
  const calls = await readFakeCalls(callsFile);
  assert.deepEqual(calls[0]?.argv, ['msg', 'send', 'sovereign.host.e1.spec', '--kind', 'notice', '--stdin']);
  assert.equal(calls[0]?.stdin, '続けてください\n$HOME');
  assert.deepEqual(calls[1]?.argv, ['msg', 'send', 'sovereign.host.e1.spec', '--kind', 'notice', '--as', 'human.kuno', '--stdin']);
  assert.equal(calls[1]?.stdin, 'hi');
});

test('msgSend non-zero exit is unknown, since the message may have gone through', async t => {
  const {client} = await setup(t, {'msg send': {stdout: '', exitCode: 1}});
  await assert.rejects(client.msgSend({to: 'sovereign.host.e1.spec', text: 'hi'}), kindIs('unknown', 1));
});

test('notify passes title, body and key, and --key only when given', async t => {
  const {callsFile, client} = await setup(t, {notify: {stdout: '', exitCode: 0}});
  await client.notify({title: 'T', body: 'B', key: 'K'});
  await client.notify({title: 'T2', body: 'B2'});
  const calls = await readFakeCalls(callsFile);
  assert.deepEqual(calls[0]?.argv, ['notify', '--title', 'T', '--body', 'B', '--key', 'K']);
  assert.deepEqual(calls[1]?.argv, ['notify', '--title', 'T2', '--body', 'B2']);
});

test('notify failure is a failed error', async t => {
  const {client} = await setup(t, {notify: {stdout: '', exitCode: 1}});
  await assert.rejects(client.notify({title: 'T', body: 'B'}), kindIs('failed'));
});

// 子の環境

test('the child gets only the allowlisted environment: KEC_ORB_ and HERDR_ names pass, a token does not', async t => {
  const dir = await tempDir(t);
  const fake = await writeFakeBinary(dir, {notify: {stdout: '', exitCode: 0}});
  const client = createKecOrbToolClient({
    bin: fake.bin,
    env: {...baseEnv, KEC_ORB_FOO: '1', HERDR_FOO: '1', GITHUB_TOKEN: 'test-token-not-real'},
  });
  await client.notify({title: 'T', body: 'B'});
  const [call] = await readFakeCalls(fake.callsFile);
  assert.equal(call?.env.KEC_ORB_FOO, '1');
  assert.equal(call?.env.HERDR_FOO, '1');
  assert.equal(call?.env.PATH, baseEnv.PATH);
  assert.equal(call?.env.GITHUB_TOKEN, undefined);
});

// findSessionFile: <sessionsDir>/<dir>/<時刻>_<sessionId>.jsonl

test('findSessionFile finds the one-level-down file whose name ends with _<sessionId>.jsonl', async t => {
  const dir = await tempDir(t);
  const sessions = join(dir, 'sessions');
  const sub = join(sessions, '--home-dev-work--');
  await mkdir(sub, {recursive: true});
  const file = join(sub, '2026-12-06T10-00-00-000Z_abc123.jsonl');
  await writeFile(file, '{"type":"session"}\n', 'utf8');
  assert.equal(await findSessionFile(sessions, 'abc123'), file);
});

test('findSessionFile returns undefined when the session dir or the file is missing', async t => {
  const dir = await tempDir(t);
  assert.equal(await findSessionFile(join(dir, 'no-sessions'), 'abc123'), undefined);
  const sessions = join(dir, 'sessions');
  await mkdir(join(sessions, 'd'), {recursive: true});
  await writeFile(join(sessions, 'd', '2026-12-06T10-00-00-000Z_abc123.jsonl'), '', 'utf8');
  assert.equal(await findSessionFile(sessions, 'other-id'), undefined);
  // 前方一致で拾わない（abc1 は abc123 の別の id）。
  assert.equal(await findSessionFile(sessions, 'abc1'), undefined);
});
