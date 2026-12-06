import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, stat, writeFile, mkdir, readdir, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {WatchRegistry} from '../src/watch/registry.js';
import {INITIAL_PROGRESS, type WatchEntry} from '../src/watch/decide.js';

// A watch is identified by the child's FQN (and its target session), not by a Herdr pane.
const FQN = (leaf: string) => `sovereign.alps.host.${leaf}`;
const entry = (fqn = FQN('spec-e10'), owner = 'parent'): WatchEntry => ({ownerSessionId: owner, fqn, targetSessionId: `target-${fqn}`, cwd: '/synthetic/repo', repo: 'example/demo', epicIssue: 10, targetStage: 'specification', addedAt: '2026-10-11T00:00:00.000Z'});
async function registry(t: {after(fn: () => Promise<void>): void}) {
  const agentDir = await mkdtemp(join(tmpdir(), 'deterministic-scaffold-watch-'));
  t.after(() => rm(agentDir, {recursive: true, force: true}));
  return new WatchRegistry(agentDir);
}

test('a missing registry is empty and not corrupt', async t => {
  assert.deepEqual(await (await registry(t)).load(), {records: [], corrupt: false});
});

test('upsert adds once per fqn+session, keeps the progress of an existing watch, and writes an owner-only file', async t => {
  const r = await registry(t);
  await r.upsert(entry());
  await r.update({entry: entry(), progress: {...INITIAL_PROGRESS, retryCount: 2}});
  await r.upsert(entry(FQN('spec-e11')));
  assert.equal((await r.load()).records.find(x => x.entry.fqn === FQN('spec-e10'))?.progress.retryCount, 2);
  await r.upsert(entry());
  const {records} = await r.load();
  assert.deepEqual(records.map(x => x.entry.fqn).sort(), [FQN('spec-e10'), FQN('spec-e11')]);
  assert.equal(records.find(x => x.entry.fqn === FQN('spec-e10'))?.progress.retryCount, 2, 'a replayed handoff must not reset the count');
  assert.equal(records.find(x => x.entry.fqn === FQN('spec-e11'))?.progress.retryCount, 0);
  assert.equal((await stat(r.path)).mode & 0o777, 0o600);
});

test('the same fqn with another target session is another watch', async t => {
  const r = await registry(t);
  await r.upsert(entry());
  await r.upsert({...entry(), targetSessionId: 'another-session'});
  assert.equal((await r.load()).records.length, 2);
});

test('the owner fqn, when known, is kept with the watch', async t => {
  const r = await registry(t);
  await r.upsert({...entry(), ownerFqn: 'sovereign.alps.host.parent-e10'});
  assert.equal((await r.load()).records[0]!.entry.ownerFqn, 'sovereign.alps.host.parent-e10');
});

test('remove drops only that watch', async t => {
  const r = await registry(t);
  await r.upsert(entry()); await r.upsert(entry(FQN('spec-e11')));
  await r.remove(entry());
  assert.deepEqual((await r.load()).records.map(x => x.entry.fqn), [FQN('spec-e11')]);
});

test('an unreadable file or a malformed record is reported as corrupt and skipped', async t => {
  const r = await registry(t);
  await mkdir(dirname(r.path), {recursive: true, mode: 0o700});
  await writeFile(r.path, '{not json', {mode: 0o600});
  assert.deepEqual(await r.load(), {records: [], corrupt: true});
  await writeFile(r.path, JSON.stringify({version: 1, watches: [{entry: entry(), progress: INITIAL_PROGRESS}, {entry: {fqn: 3}}]}), {mode: 0o600});
  const loaded = await r.load();
  assert.equal(loaded.corrupt, true);
  assert.deepEqual(loaded.records.map(x => x.entry.fqn), [FQN('spec-e10')]);
});

test('a write over an unparseable file moves the original aside instead of overwriting it', async t => {
  const r = await registry(t);
  await mkdir(dirname(r.path), {recursive: true, mode: 0o700});
  await writeFile(r.path, '{not json', {mode: 0o600});
  await r.upsert(entry());
  const aside = (await readdir(dirname(r.path))).filter(n => n.startsWith('watches.json.corrupt-'));
  assert.equal(aside.length, 1);
  assert.equal(await readFile(join(dirname(r.path), aside[0]!), 'utf8'), '{not json');
  assert.deepEqual((await r.load()).records.map(x => x.entry.fqn), [FQN('spec-e10')]);
});

test('remove on a file with a malformed record keeps the good record and moves the original aside', async t => {
  const r = await registry(t);
  await mkdir(dirname(r.path), {recursive: true, mode: 0o700});
  const original = JSON.stringify({version: 1, watches: [{entry: entry(), progress: INITIAL_PROGRESS}, {entry: {fqn: 3}}]});
  await writeFile(r.path, original, {mode: 0o600});
  await r.remove(entry(FQN('spec-e19')));
  const aside = (await readdir(dirname(r.path))).filter(n => n.startsWith('watches.json.corrupt-'));
  assert.equal(aside.length, 1);
  assert.equal(await readFile(join(dirname(r.path), aside[0]!), 'utf8'), original);
  const loaded = await r.load();
  assert.equal(loaded.corrupt, false);
  assert.deepEqual(loaded.records.map(x => x.entry.fqn), [FQN('spec-e10')]);
});

test('a re-upsert keeps the cap state and refreshes the entry', async t => {
  const r = await registry(t);
  await r.upsert(entry());
  await r.update({entry: entry(), progress: {...INITIAL_PROGRESS, retryCount: 3, exhaustedErrorAt: 42, lastNoticeKey: 'exhausted:42'}});
  await r.upsert({...entry(), addedAt: '2026-10-12T00:00:00.000Z'});
  const [rec] = (await r.load()).records;
  assert.equal(rec!.entry.addedAt, '2026-10-12T00:00:00.000Z');
  assert.deepEqual(rec!.progress, {...INITIAL_PROGRESS, retryCount: 3, exhaustedErrorAt: 42, lastNoticeKey: 'exhausted:42'});
});

test('concurrent update and upsert on the same instance both persist; a failed write does not break later ones', async t => {
  const r = await registry(t);
  await r.upsert(entry());
  await Promise.all([
    r.update({entry: entry(), progress: {...INITIAL_PROGRESS, retryCount: 1}}),
    r.upsert(entry(FQN('spec-e11'))),
    r.update({entry: entry(), progress: {...INITIAL_PROGRESS, retryCount: 2}}),
    r.upsert(entry(FQN('spec-e12'))),
  ]);
  const {records} = await r.load();
  assert.deepEqual(records.map(x => x.entry.fqn).sort(), [FQN('spec-e10'), FQN('spec-e11'), FQN('spec-e12')]);
  assert.equal(records.find(x => x.entry.fqn === FQN('spec-e10'))?.progress.retryCount, 2);
  const internals = r as unknown as {save(records: unknown[]): Promise<void>};
  const save = internals.save;
  let fails = 1;
  internals.save = async function (this: unknown, records) { if (fails-- > 0) throw new Error('disk full'); return save.call(this, records); };
  const outcomes = await Promise.allSettled([r.update({entry: entry(), progress: {...INITIAL_PROGRESS, retryCount: 9}}), r.remove(entry(FQN('spec-e12')))]);
  assert.deepEqual(outcomes.map(o => o.status), ['rejected', 'fulfilled']);
  assert.equal((await r.load()).records.find(x => x.entry.fqn === FQN('spec-e10'))?.progress.retryCount, 2);
  assert.deepEqual((await r.load()).records.map(x => x.entry.fqn).sort(), [FQN('spec-e10'), FQN('spec-e11')]);
});

test('progress fields with the wrong type make the record malformed', async t => {
  const r = await registry(t);
  await mkdir(dirname(r.path), {recursive: true, mode: 0o700});
  const bad = [{pendingRetryAt: 'soon'}, {pendingErrorAt: null}, {exhaustedErrorAt: 'x'}, {endedAt: 'x'}, {lastNoticeKey: 7}];
  const watches = [{entry: entry(), progress: {...INITIAL_PROGRESS, pendingRetryAt: 1, pendingErrorAt: 2, exhaustedErrorAt: 3, endedAt: 4, lastNoticeKey: 'k'}},
    ...bad.map((p, i) => ({entry: entry(FQN(`spec-e${i + 20}`)), progress: {...INITIAL_PROGRESS, ...p}}))];
  await writeFile(r.path, JSON.stringify({version: 1, watches}), {mode: 0o600});
  const loaded = await r.load();
  assert.equal(loaded.corrupt, true);
  assert.deepEqual(loaded.records.map(x => x.entry.fqn), [FQN('spec-e10')]);
});
