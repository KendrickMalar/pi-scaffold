import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {StageWatcher} from '../src/watch/watcher.js';
import {WatchRegistry} from '../src/watch/registry.js';
import {CONTINUE_PROMPT, RETRY_DELAYS_MS, type WatchEntry} from '../src/watch/decide.js';
import type {TailResult} from '../src/watch/session-tail.js';
import {KecOrbToolError, type LifeState, type StateEntry} from '../src/handoff/kec-orb-tool-client.js';
import {createFakeKecOrbTool, type FakeKecOrbTool} from './helpers/fake-kec-orb-tool.js';

// The watch is identified by the child's FQN (kec-orb-tool name), not by a Herdr pane.
const FQN = 'sovereign.alps.host.spec-e10';
const entry = (fqn = FQN, owner = 'parent'): WatchEntry => ({ownerSessionId: owner, fqn, targetSessionId: `s-${fqn}`, cwd: '/synthetic/repo', repo: 'example/demo', epicIssue: 10, targetStage: 'specification', addedAt: '2026-10-11T00:00:00.000Z'});
const fetchFailed: TailResult = {kind: 'error', transient: true, message: 'fetch failed', at: 100};

/** Makes `kec-orb-tool state` report one entry for `fqn` in the given life state. */
function reportState(tool: FakeKecOrbTool, state: LifeState, fqn = FQN, seq = 1): void {
  const e: StateEntry = {fqn, state, seq, changedAt: '2026-10-11T00:00:00.000Z', place: 'host'};
  tool.stateResult = {entries: [e], missing: [], errors: []};
}

async function setup(t: {after(fn: () => Promise<void>): void}, opts: {owner?: string} = {}) {
  const agentDir = await mkdtemp(join(tmpdir(), 'deterministic-scaffold-watcher-'));
  t.after(() => rm(agentDir, {recursive: true, force: true}));
  const tool = createFakeKecOrbTool();
  reportState(tool, 'idle');
  const registry = new WatchRegistry(agentDir);
  const notices: {text: string; level: string}[] = [];
  const timers: {fn: () => void; ms: number}[] = [];
  let cleared = 0;
  const state = {now: 0, tails: [] as TailResult[], lastTail: fetchFailed as TailResult};
  const watcher = new StageWatcher({
    ownerSessionId: opts.owner ?? 'parent', registry, tool, now: () => state.now,
    readTail: async () => { state.lastTail = state.tails.shift() ?? state.lastTail; return state.lastTail; },
    notify: (text, level) => notices.push({text, level}),
    setInterval: (fn, ms) => { timers.push({fn, ms}); return timers.length; },
    clearInterval: () => { cleared += 1; },
  });
  return {tool, registry, notices, timers, state, watcher, cleared: () => cleared};
}

const sends = (tool: FakeKecOrbTool) => tool.calls.filter(c => c.method === 'msgSend');
const observed = (tool: FakeKecOrbTool) => tool.calls.filter(c => c.method === 'state');

test('add registers the watch and starts one 60-second timer', async t => {
  const s = await setup(t);
  await s.watcher.add(entry()); await s.watcher.add(entry());
  assert.equal(s.timers.length, 1);
  assert.equal(s.timers[0]!.ms, 60_000);
  assert.equal(s.watcher.active, true);
  assert.equal((await s.registry.load()).records.length, 1);
});

test('each check asks kec-orb-tool about this one fqn, in one state call', async t => {
  const s = await setup(t);
  await s.watcher.add(entry());
  await s.watcher.tick();
  assert.deepEqual(observed(s.tool), [{method: 'state', fqns: [FQN]}]);
});

test('a transient error: notice first, then exactly one continue msg to the fqn after the delay', async t => {
  const s = await setup(t);
  await s.watcher.add(entry());
  await s.watcher.tick();
  assert.equal(sends(s.tool).length, 0);
  assert.equal(s.notices.length, 1);
  s.state.now = RETRY_DELAYS_MS[0];
  await s.watcher.tick();
  // No `as`: the continue is sent as the owner's own notice, not as a person.
  assert.deepEqual(sends(s.tool), [{method: 'msgSend', to: FQN, text: CONTINUE_PROMPT}]);
  assert.match(s.notices.at(-1)!.text, /自動で再開を送りました（1\/3回目）/);
  assert.equal((await s.registry.load()).records[0]!.progress.retryCount, 1, 'progress survives a restart');
});

test('done is observed like idle: a transient error still gets its continue', async t => {
  const s = await setup(t);
  reportState(s.tool, 'done');
  await s.watcher.add(entry());
  await s.watcher.tick();
  s.state.now = RETRY_DELAYS_MS[0];
  await s.watcher.tick();
  assert.equal(sends(s.tool).length, 1);
});

test('precheck mismatch: if the child moved on before sending, nothing is sent and no stale schedule is kept', async t => {
  const s = await setup(t);
  await s.watcher.add(entry());
  await s.watcher.tick();
  s.state.now = RETRY_DELAYS_MS[0];
  s.state.tails = [fetchFailed, {kind: 'stopped', reason: 'stop', at: 200}];
  await s.watcher.tick();
  assert.equal(sends(s.tool).length, 0);
  const {progress} = (await s.registry.load()).records[0]!;
  assert.equal(progress.retryCount, 0);
  assert.equal(progress.pendingRetryAt, undefined, 'no stale schedule is left behind');
  assert.equal(progress.pendingErrorAt, undefined);
  // A later transient error is announced with its own wait, never sent on first sight.
  s.state.tails = [{...fetchFailed, at: 300}];
  s.state.now = RETRY_DELAYS_MS[0] * 5;
  await s.watcher.tick();
  assert.equal(sends(s.tool).length, 0);
  assert.match(s.notices.at(-1)!.text, /1分後に自動で再開します/);
});

test('a watch reported gone is noticed once and removed; with nothing left the timer stops', async t => {
  const s = await setup(t);
  await s.watcher.add(entry());
  reportState(s.tool, 'gone');
  await s.watcher.tick();
  assert.equal(s.notices[0]!.level, 'error');
  assert.match(s.notices[0]!.text, /消えました/);
  assert.deepEqual((await s.registry.load()).records, []);
  await s.watcher.tick();
  assert.equal(s.watcher.active, false);
});

test('an fqn missing from the state reply counts as gone', async t => {
  const s = await setup(t);
  await s.watcher.add(entry());
  s.tool.stateResult = {entries: [], missing: [FQN], errors: []};
  await s.watcher.tick();
  assert.equal(s.notices[0]!.level, 'error');
  assert.match(s.notices[0]!.text, /消えました/);
});

test('unknown is unclear: three checks in a row warn once, and nothing is sent', async t => {
  const s = await setup(t);
  await s.watcher.add(entry());
  reportState(s.tool, 'unknown');
  await s.watcher.tick(); await s.watcher.tick(); await s.watcher.tick();
  assert.equal(s.notices.length, 1);
  assert.equal(s.notices[0]!.level, 'warning');
  assert.match(s.notices[0]!.text, /3 回続けて読めませんでした/);
  assert.equal(sends(s.tool).length, 0);
});

test('a failed state call is unclear too, and the next check asks again', async t => {
  const s = await setup(t);
  await s.watcher.add(entry());
  s.tool.stateResult = new KecOrbToolError('failed', 'state: exit 1', 1);
  await s.watcher.tick(); await s.watcher.tick(); await s.watcher.tick();
  assert.match(s.notices.at(-1)!.text, /3 回続けて読めませんでした/);
  assert.equal(observed(s.tool).length, 3);
  assert.equal(s.watcher.active, true);
});

test('working never sends; blocked is noticed once', async t => {
  const s = await setup(t);
  await s.watcher.add(entry());
  reportState(s.tool, 'working');
  await s.watcher.tick();
  reportState(s.tool, 'blocked');
  await s.watcher.tick(); await s.watcher.tick();
  assert.equal(sends(s.tool).length, 0);
  assert.equal(s.notices.filter(n => /確認・入力を待っています/.test(n.text)).length, 1);
});

test('a non-transient error is noticed as an error and never continued', async t => {
  const s = await setup(t);
  await s.watcher.add(entry());
  s.state.tails = [{kind: 'error', transient: false, message: 'authentication failed', at: 7}];
  await s.watcher.tick();
  s.state.now = RETRY_DELAYS_MS[2] * 2;
  await s.watcher.tick();
  assert.equal(sends(s.tool).length, 0);
  assert.equal(s.notices.length, 1);
  assert.equal(s.notices[0]!.level, 'error');
});

test('the retry count is saved before sending; if that save fails nothing is sent', async t => {
  const s = await setup(t);
  await s.watcher.add(entry());
  await s.watcher.tick();
  s.state.now = RETRY_DELAYS_MS[0];
  let updates = 0;
  s.registry.update = async () => { updates += 1; throw new Error('disk full'); };
  await s.watcher.tick();
  assert.equal(updates, 1);
  assert.equal(sends(s.tool).length, 0);
  assert.match(s.notices.at(-1)!.text, /監視台帳を更新できませんでした/);
});

test('a failed send is counted before sending, warned about, and not resent for the same error', async t => {
  const s = await setup(t);
  await s.watcher.add(entry());
  await s.watcher.tick();
  s.state.now = RETRY_DELAYS_MS[0];
  s.tool.msgSendError = new KecOrbToolError('unknown', 'msg send: timeout');
  await s.watcher.tick();
  assert.equal(sends(s.tool).length, 1);
  assert.equal((await s.registry.load()).records[0]!.progress.retryCount, 1, 'counted although the send failed');
  assert.equal(s.notices.at(-1)!.level, 'warning');
  assert.match(s.notices.at(-1)!.text, /再開の送信を確認できませんでした/);
  delete s.tool.msgSendError;
  s.state.now = RETRY_DELAYS_MS[0] + 60_000;
  await s.watcher.tick();
  assert.equal(sends(s.tool).length, 1, 'no resend on the next check for the same error');
  assert.match(s.notices.at(-1)!.text, /5分後に自動で再開します/);
});

test('an unchanged progress is not written again', async t => {
  const s = await setup(t);
  reportState(s.tool, 'working');
  await s.watcher.add(entry());
  let updates = 0;
  const update = s.registry.update.bind(s.registry);
  s.registry.update = async r => { updates += 1; return update(r); };
  await s.watcher.tick(); await s.watcher.tick();
  assert.equal(updates, 0);
  reportState(s.tool, 'blocked');
  await s.watcher.tick(); await s.watcher.tick();
  assert.equal(updates, 1);
});

test('a terminal notice is shown once even when removing the watch keeps failing', async t => {
  const s = await setup(t);
  await s.watcher.add(entry());
  reportState(s.tool, 'gone');
  s.registry.remove = async () => { throw new Error('disk full'); };
  await s.watcher.tick(); await s.watcher.tick(); await s.watcher.tick();
  assert.equal(s.notices.filter(n => /消えました/.test(n.text)).length, 1);
  assert.equal(s.notices.filter(n => /監視台帳を更新できませんでした/.test(n.text)).length, 1);
});

test('other owner: watches of another session are neither checked nor resumed', async t => {
  const s = await setup(t);
  await s.registry.upsert(entry('sovereign.alps.host.spec-e11', 'someone-else'));
  await s.watcher.resume();
  assert.equal(s.timers.length, 0);
  await s.watcher.add(entry());
  await s.watcher.tick();
  assert.deepEqual(observed(s.tool), [{method: 'state', fqns: [FQN]}]);
});

test('resume restarts the timer when this session still owns watches', async t => {
  const s = await setup(t);
  await s.registry.upsert(entry());
  await s.watcher.resume();
  assert.equal(s.timers.length, 1);
});

test('a check still running makes the next one a no-op', async t => {
  const s = await setup(t);
  reportState(s.tool, 'working');
  await s.watcher.add(entry());
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const original = s.tool.state.bind(s.tool);
  s.tool.state = async fqns => { await gate; return original(fqns); };
  const first = s.watcher.tick();
  await s.watcher.tick();
  release(); await first;
  assert.equal(s.tool.count('state'), 1);
});

test('an unknown tail (session log missing) is noticed once and never continued', async t => {
  const s = await setup(t);
  await s.watcher.add(entry());
  s.state.tails = [{kind: 'unknown', reason: 'log-missing'}];
  await s.watcher.tick();
  s.state.now = RETRY_DELAYS_MS[2] * 2;
  await s.watcher.tick();
  assert.equal(sends(s.tool).length, 0);
  assert.equal(s.notices.length, 1, 'one notice, not one per check');
  assert.match(s.notices[0]!.text, /理由を判定できません（log-missing）/);
});

test('a watch whose removal failed is never acted on again, even after its state comes back or the parent restarts', async t => {
  const s = await setup(t);
  await s.watcher.add(entry());
  await s.watcher.tick(); // a transient error: a continue is scheduled
  reportState(s.tool, 'gone');
  const remove = s.registry.remove.bind(s.registry);
  s.registry.remove = async () => { throw new Error('disk full'); };
  await s.watcher.tick(); // gone: the watch ends but stays in the registry
  const [left] = (await s.registry.load()).records;
  assert.equal(left!.progress.pendingRetryAt, undefined, 'the schedule is not left behind');
  assert.equal(typeof left!.progress.endedAt, 'number');
  // The child comes back (idle with the transient error) long after the scheduled time.
  reportState(s.tool, 'idle');
  s.state.now = RETRY_DELAYS_MS[2] * 2;
  await s.watcher.tick();
  assert.equal(sends(s.tool).length, 0);
  // A restarted parent (fresh watcher, same registry) does not act on it either; it only finishes the removal.
  const notices: string[] = [];
  const restarted = new StageWatcher({ownerSessionId: 'parent', registry: s.registry, tool: s.tool, now: () => s.state.now,
    readTail: async () => fetchFailed, notify: text => notices.push(text), setInterval: () => 1, clearInterval: () => undefined});
  s.registry.remove = remove;
  await restarted.tick();
  assert.equal(sends(s.tool).length, 0);
  assert.deepEqual(notices, []);
  assert.deepEqual((await s.registry.load()).records, []);
});
