import test from 'node:test';
import assert from 'node:assert/strict';
import {CHILD_STALE_MS, childDonePrompt, IDLE_GRACE_MS, MAX_NUDGES_PER_STAGE, MAX_NUDGES_PER_STOP, MAX_RELAUNCH, NUDGE_PROMPT, NUDGE_RETRY_MS, RELAUNCH_GAP_MS, planTarget} from '../src/watchdog/plan.js';
import {initialTargetState, type ChildRun, type PaneObservation, type Target, type TargetObservation, type TargetState, type WatchdogAction} from '../src/watchdog/types.js';
import {stageLabelName} from '../src/core/label-policy.js';
import {CONTINUE_PROMPT, RETRY_DELAYS_MS} from '../src/watch/decide.js';
import type {TailResult} from '../src/watch/session-tail.js';

// 先行テスト（F005-T4）。planTarget は純粋関数のまま。観測は {kind:'gone', place} と {kind:'agent', …} の 2 つだけ。
// 期待: nudge は {type:'nudge', fqn, text, revision}。gone の host は {type:'relaunch', fqn, name, agent, cwd, sessionId, profileId?}。
//       gone の box は {type:'notify', key, title, body} と log（起こし直さない）。
// 期待の値は承認済みの仕様（AC503・BD08）に基づく。現在の挙動はそのまま正解とはしない。

const FQN = 'sovereign.alps.host.impl-e7';
const BOX_FQN = 'sovereign.alps.s5f1.impl-e7';
const SESSION_PATH = '/home/u/.pi/agent/sessions/--repo--/2026-10-18T00-00-00-000Z_s1.jsonl';
const target = (o: Partial<Target> = {}): Target => ({key: FQN, fqn: FQN, agent: 'pi', repo: 'example/demo', epicIssue: 7, targetStage: 'implementation', cwd: '/repo', sessionId: 's1', handoffAt: 0, ...o});
const stopped = (at = 100): TailResult => ({kind: 'stopped', reason: 'stop', at});
const agent = (o: Partial<Extract<PaneObservation, {kind: 'agent'}>> = {}): PaneObservation => ({kind: 'agent', status: 'idle', revision: 5, sessionPath: SESSION_PATH, tail: stopped(), ...o});
const gone = (place: 'host' | 'box' = 'host'): PaneObservation => ({kind: 'gone', place});
const obs = (pane: PaneObservation, o: Partial<TargetObservation> = {}): TargetObservation => ({epic: {stageLabel: 'Stage: Implementation', closed: false}, pane, ownerAlive: false, ...o});

/** Runs ticks in order and returns every action with the final state. */
function run(t: Target, steps: {obs: TargetObservation; now: number}[], start: TargetState = initialTargetState()) {
  let s = start; const all: WatchdogAction[] = [];
  for (const step of steps) { const r = planTarget(t, step.obs, s, step.now); all.push(...r.actions); s = r.next; }
  return {actions: all, state: s};
}
const of = <T extends WatchdogAction['type']>(a: WatchdogAction[], type: T) => a.filter(x => x.type === type) as Extract<WatchdogAction, {type: T}>[];
const nudges = (a: WatchdogAction[]) => of(a, 'nudge');
const logs = (a: WatchdogAction[]) => of(a, 'log').map(x => x.event);

test('a stage whose Epic moved on or closed is retired and never nudged', () => {
  for (const [epic, reason] of [[{stageLabel: 'Stage: Verification', closed: false}, 'later'], [{stageLabel: 'Stage: Implementation', closed: true}, 'closed'], [{stageLabel: 'Stage: Completed', closed: false}, 'later'], [{stageLabel: 'Stage: BasicDesign', closed: true}, 'closed']] as const) {
    const r = run(target(), [{obs: obs(agent(), {epic}), now: 0}, {obs: obs(agent(), {epic}), now: IDLE_GRACE_MS * 10}]);
    assert.equal(nudges(r.actions).length, 0);
    assert.equal(r.state.retired, true);
    assert.equal(r.state.retiredReason, reason);
    assert.deepEqual(logs(r.actions), ['retired']);
  }
});

test('an Epic still labelled with an earlier stage has not started this one: watched, logged once, never retired', () => {
  for (const stageLabel of ['Stage: BasicDesign', 'Stage: Specification', undefined]) {
    const epic = stageLabel ? {stageLabel, closed: false} : {closed: false};
    const r = run(target(), [{obs: obs(agent(), {epic}), now: 0}, {obs: obs(agent(), {epic}), now: 1}, {obs: obs(agent(), {epic}), now: IDLE_GRACE_MS}]);
    assert.equal(r.state.retired, undefined);
    assert.equal(logs(r.actions).filter(e => e === 'stage-not-yet').length, 1);
    assert.equal(nudges(r.actions).length, 1, 'the pane is still looked after');
  }
});

test('an unknown stage label never retires the stage', () => {
  const epic = {stageLabel: 'Stage: Something', closed: false};
  const r = run(target(), [{obs: obs(agent(), {epic}), now: 0}, {obs: obs(agent(), {epic}), now: 1}]);
  assert.equal(r.state.retired, undefined);
  assert.equal(logs(r.actions).filter(e => e === 'stage-unknown').length, 1);
});

test('a stage retired by the old rule (no reason) is judged again: back when the label is earlier, kept with a reason when later', () => {
  const old = {...initialTargetState(), retired: true, nudges: 1};
  const back = run(target(), [{obs: obs(agent(), {epic: {stageLabel: 'Stage: BasicDesign', closed: false}}), now: 0}], old);
  assert.equal(back.state.retired, undefined);
  assert.equal(back.state.nudges, 1);
  assert.ok(logs(back.actions).includes('unretired'));
  const kept = run(target(), [{obs: obs(agent(), {epic: {stageLabel: 'Stage: Verification', closed: false}}), now: 0}], old);
  assert.equal(kept.state.retired, true);
  assert.equal(kept.state.retiredReason, 'later');
  const unknown = run(target(), [{obs: obs(agent(), {epic: 'unknown'}), now: 0}], old);
  assert.equal(unknown.state.retired, true);
  assert.equal(unknown.state.retiredReason, undefined, 'judged again on a later tick');
  const fixed = {...initialTargetState(), retired: true, retiredReason: 'later' as const};
  const still = run(target(), [{obs: obs(agent()), now: 0}], fixed);
  assert.equal(still.state.retired, true);
  assert.equal(still.actions.length, 0);
});

test('an unreadable Epic is never acted on', () => {
  const r = run(target(), [{obs: obs(agent(), {epic: 'unknown'}), now: 0}, {obs: obs(agent(), {epic: 'unknown'}), now: IDLE_GRACE_MS * 2}]);
  assert.equal(nudges(r.actions).length, 0);
  assert.equal(r.state.retired, undefined);
});

test('specification waits for the human: idle is never nudged', () => {
  const t = target({targetStage: 'specification'});
  const epic = {stageLabel: stageLabelName('specification'), closed: false};
  const r = run(t, [{obs: obs(agent(), {epic}), now: 0}, {obs: obs(agent(), {epic}), now: IDLE_GRACE_MS * 3}]);
  assert.equal(nudges(r.actions).length, 0);
});

test('an unfinished stage that went idle is nudged once after the grace period, with the fqn and the revision it saw', () => {
  const early = run(target(), [{obs: obs(agent()), now: 0}, {obs: obs(agent()), now: IDLE_GRACE_MS - 1}]);
  assert.equal(nudges(early.actions).length, 0);
  const r = run(target(), [{obs: obs(agent()), now: 0}, {obs: obs(agent()), now: IDLE_GRACE_MS}, {obs: obs(agent()), now: IDLE_GRACE_MS + 1}]);
  assert.deepEqual(nudges(r.actions), [{type: 'nudge', fqn: FQN, text: NUDGE_PROMPT, revision: 5}]);
});

test('the grace period restarts when the seq changes', () => {
  const r = run(target(), [{obs: obs(agent()), now: 0}, {obs: obs(agent({revision: 6})), now: IDLE_GRACE_MS}, {obs: obs(agent({revision: 6})), now: IDLE_GRACE_MS + 10}]);
  assert.equal(nudges(r.actions).length, 0);
});

test('one stop gets at most MAX_NUDGES_PER_STOP nudges, spaced by NUDGE_RETRY_MS', () => {
  const steps = [0, IDLE_GRACE_MS, IDLE_GRACE_MS + NUDGE_RETRY_MS - 1, IDLE_GRACE_MS + NUDGE_RETRY_MS, IDLE_GRACE_MS + NUDGE_RETRY_MS * 5].map(now => ({obs: obs(agent()), now}));
  const r = run(target(), steps);
  assert.equal(nudges(r.actions).length, MAX_NUDGES_PER_STOP);
  assert.ok(logs(r.actions).includes('nudge-exhausted'));
});

test('a stage gets at most MAX_NUDGES_PER_STAGE nudges in total', () => {
  const steps = [];
  let now = 0;
  for (let i = 0; i < MAX_NUDGES_PER_STAGE + 3; i++) {
    steps.push({obs: obs(agent({revision: i, tail: stopped(i)})), now}); now += IDLE_GRACE_MS;
    steps.push({obs: obs(agent({revision: i, tail: stopped(i)})), now}); now += 1;
  }
  const r = run(target(), steps);
  assert.equal(nudges(r.actions).length, MAX_NUDGES_PER_STAGE);
  assert.ok(logs(r.actions).includes('stage-exhausted'));
});

test('an aborted turn (the human pressed Esc) is left alone', () => {
  const tail: TailResult = {kind: 'stopped', reason: 'aborted', at: 1};
  const r = run(target(), [{obs: obs(agent({tail})), now: 0}, {obs: obs(agent({tail})), now: IDLE_GRACE_MS * 3}]);
  assert.equal(nudges(r.actions).length, 0);
});

test('a transient error with a live owner is left to the in-process watcher', () => {
  const tail: TailResult = {kind: 'error', transient: true, message: 'fetch failed', at: 9};
  const r = run(target({ownerSessionId: 'o'}), [{obs: obs(agent({tail}), {ownerAlive: true}), now: 0}, {obs: obs(agent({tail}), {ownerAlive: true}), now: RETRY_DELAYS_MS[0] * 3}]);
  assert.equal(nudges(r.actions).length, 0);
  assert.ok(logs(r.actions).includes('transient-delegated'));
});

test('a transient error without a live owner reuses the stage watcher schedule (sent as a nudge with the continue text)', () => {
  const tail: TailResult = {kind: 'error', transient: true, message: 'fetch failed', at: 9};
  const r = run(target(), [{obs: obs(agent({tail})), now: 0}, {obs: obs(agent({tail})), now: RETRY_DELAYS_MS[0] - 1}, {obs: obs(agent({tail})), now: RETRY_DELAYS_MS[0]}]);
  assert.deepEqual(nudges(r.actions).map(p => p.text), [CONTINUE_PROMPT]);
  assert.equal(r.state.watch.retryCount, 1);
});

test('a non-transient error is logged once and not nudged', () => {
  const tail: TailResult = {kind: 'error', transient: false, message: 'usage limit', at: 9};
  const r = run(target(), [{obs: obs(agent({tail})), now: 0}, {obs: obs(agent({tail})), now: IDLE_GRACE_MS * 3}]);
  assert.equal(nudges(r.actions).length, 0);
  assert.equal(logs(r.actions).filter(e => e === 'error').length, 1);
});

test('working and blocked panes are not nudged', () => {
  for (const status of ['working', 'blocked']) {
    const r = run(target(), [{obs: obs(agent({status})), now: 0}, {obs: obs(agent({status})), now: IDLE_GRACE_MS * 3}]);
    assert.equal(nudges(r.actions).length, 0, status);
  }
});

test('combinations: a nudge is sent only for idle or done, unchanged seq for IDLE_GRACE_MS, and never for specification', () => {
  for (const stage of ['implementation', 'basic-design', 'specification', 'verification'] as const) {
    for (const status of ['working', 'blocked', 'idle', 'done', 'unknown']) {
      for (const elapsed of [IDLE_GRACE_MS - 1, IDLE_GRACE_MS]) {
        for (const changed of [false, true]) {
          const epic = {stageLabel: stageLabelName(stage), closed: false};
          const steps = [{obs: obs(agent({status}), {epic}), now: 0}, {obs: obs(agent({status, revision: changed ? 6 : 5}), {epic}), now: elapsed}];
          const r = run(target({targetStage: stage}), steps);
          const expected = stage !== 'specification' && (status === 'idle' || status === 'done') && !changed && elapsed >= IDLE_GRACE_MS;
          assert.equal(nudges(r.actions).length, expected ? 1 : 0, JSON.stringify({stage, status, elapsed, changed}));
        }
      }
    }
  }
});

test('a pi pane that finished is nudged with a child-done prompt when a subagent run finished after the last stop', () => {
  const at = Date.parse('2026-10-18T07:30:00.000Z');
  const done: ChildRun[] = [
    {id: 'run-a', state: 'complete', sessionId: SESSION_PATH, endedAt: at - 60_000, lastUpdate: at - 60_000},
    {id: 'run-b', state: 'failed', sessionId: SESSION_PATH, endedAt: at, lastUpdate: at},
    {id: 'old', state: 'complete', sessionId: SESSION_PATH, endedAt: 50},
  ];
  const r = run(target(), [{obs: obs(agent({children: done, tail: stopped(100)})), now: at}, {obs: obs(agent({children: done, tail: stopped(100)})), now: at + IDLE_GRACE_MS}]);
  const text = childDonePrompt(['run-a', 'run-b'], at);
  assert.equal(text, 'scaffold-watchdog: 子 run run-a、run-b は 2026-10-18T07:30:00.000Z に完了済みです（完了の知らせが届いていない可能性）。保存された結果を読んで続けてください。');
  assert.deepEqual(nudges(r.actions).map(p => p.text), [text]);
});

test('a parent whose own subagent run is still running is never nudged and the stage budget is kept', () => {
  const live: ChildRun[] = [{id: 'run-a', state: 'running', sessionId: SESSION_PATH, lastUpdate: IDLE_GRACE_MS * 3}];
  const r = run(target(), [0, IDLE_GRACE_MS, IDLE_GRACE_MS * 2, IDLE_GRACE_MS * 3].map(now => ({obs: obs(agent({children: live})), now})));
  assert.equal(nudges(r.actions).length, 0);
  assert.equal(r.state.nudges, 0);
  assert.deepEqual(of(r.actions, 'log').map(a => [a.event, a.detail]), [['waiting-child', 'run-a']]);
});

test('a running child with an old status is still waited for while its runner pid lives', () => {
  const r = run(target(), [0, CHILD_STALE_MS * 2].map(now => ({obs: obs(agent({children: [{id: 'run-a', state: 'queued', sessionId: SESSION_PATH, lastUpdate: 0, pidAlive: true}]})), now})));
  assert.equal(nudges(r.actions).length, 0);
  assert.ok(logs(r.actions).includes('waiting-child'));
});

test('a name-only target (no repo) whose Epic reads as its own stage label is nudged like any other stage', () => {
  const t = target({repo: undefined, key: 'sovereign.alps.host.impl-e8', fqn: 'sovereign.alps.host.impl-e8', epicIssue: 8});
  const epic = {stageLabel: stageLabelName('implementation'), closed: false};
  const r = run(t, [{obs: obs(agent(), {epic}), now: 0}, {obs: obs(agent(), {epic}), now: IDLE_GRACE_MS}]);
  assert.deepEqual(nudges(r.actions).map(p => p.fqn), ['sovereign.alps.host.impl-e8']);
});

// --- gone: relaunch (host) / notify only (box) ---

test('a host stage that is gone is relaunched with its own name, cwd, session and Profile', () => {
  const t = target({profileId: 'roblox-game', sessionId: 's1'});
  const r = run(t, [{obs: obs(gone('host')), now: 0}]);
  assert.deepEqual(of(r.actions, 'relaunch'), [{type: 'relaunch', fqn: FQN, name: 'impl-e7', agent: 'pi', cwd: '/repo', sessionId: 's1', profileId: 'roblox-game'}]);
  assert.equal(of(r.actions, 'notify').length, 0);
});

test('a host stage is relaunched at most MAX_RELAUNCH times, RELAUNCH_GAP_MS apart, then logged as exhausted', () => {
  const steps = [];
  for (let i = 0; i <= MAX_RELAUNCH + 1; i++) steps.push({obs: obs(gone('host')), now: i * RELAUNCH_GAP_MS});
  const r = run(target(), steps);
  assert.equal(of(r.actions, 'relaunch').length, MAX_RELAUNCH);
  assert.ok(logs(r.actions).includes('relaunch-exhausted'));
});

test('a host relaunch is not repeated before RELAUNCH_GAP_MS has passed', () => {
  const r = run(target(), [{obs: obs(gone('host')), now: 0}, {obs: obs(gone('host')), now: RELAUNCH_GAP_MS - 1}]);
  assert.equal(of(r.actions, 'relaunch').length, 1);
  const again = run(target(), [{obs: obs(gone('host')), now: 0}, {obs: obs(gone('host')), now: RELAUNCH_GAP_MS}]);
  assert.equal(of(again.actions, 'relaunch').length, 2);
});

test('a box stage that is gone is never relaunched: it is logged and a keyed notify is sent', () => {
  const t = target({key: BOX_FQN, fqn: BOX_FQN});
  const r = run(t, [{obs: obs(gone('box')), now: 0}, {obs: obs(gone('box')), now: RELAUNCH_GAP_MS * 2}]);
  assert.equal(of(r.actions, 'relaunch').length, 0);
  const notes = of(r.actions, 'notify');
  assert.ok(notes.length >= 1);
  for (const n of notes) {
    assert.equal(typeof n.key, 'string');
    assert.ok(n.key.length > 0, 'the notify carries a key so the tool can rate-limit it');
    assert.ok(n.title.length > 0 && n.body.length > 0);
  }
  assert.ok(r.actions.some(a => a.type === 'log'), 'the box case is also logged');
});

test('combinations: gone host relaunches only when the count and the gap allow; gone box never relaunches', () => {
  for (const place of ['host', 'box'] as const) {
    for (const priorRelaunches of [0, 1, MAX_RELAUNCH]) {
      for (const gap of [RELAUNCH_GAP_MS - 1, RELAUNCH_GAP_MS]) {
        const start = {...initialTargetState(), relaunches: priorRelaunches, lastRelaunchAt: priorRelaunches ? 0 : undefined};
        const r = run(target({key: place === 'host' ? FQN : BOX_FQN, fqn: place === 'host' ? FQN : BOX_FQN}), [{obs: obs(gone(place)), now: gap}], start);
        const expected = place === 'host' && priorRelaunches < MAX_RELAUNCH && (priorRelaunches === 0 || gap >= RELAUNCH_GAP_MS) ? 1 : 0;
        assert.equal(of(r.actions, 'relaunch').length, expected, JSON.stringify({place, priorRelaunches, gap}));
        if (place === 'box') assert.equal(of(r.actions, 'notify').length >= 1, true);
      }
    }
  }
});

test('a name-only host stage (no cwd) that is gone is not relaunched: the spawn needs a cwd', () => {
  const r = run(target({repo: undefined, cwd: '', sessionId: FQN}), [{obs: obs(gone('host')), now: 0}]);
  assert.equal(of(r.actions, 'relaunch').length, 0);
  assert.ok(logs(r.actions).length >= 1);
});

test('a pane gone while the Epic is closed is retired, not relaunched', () => {
  const r = run(target(), [{obs: obs(gone('host'), {epic: {closed: true}}), now: 0}]);
  assert.equal(of(r.actions, 'relaunch').length, 0);
  assert.equal(r.state.retiredReason, 'closed');
});

test('an unreadable Epic is never acted on, even when the box stage is gone', () => {
  const r = run(target(), [{obs: obs(gone('box'), {epic: 'unknown'}), now: 0}]);
  assert.equal(of(r.actions, 'notify').length, 0);
  assert.equal(of(r.actions, 'relaunch').length, 0);
});
