// Shared handoff transport (#5, reused by #9/#14/#15): one `kec-orb-tool spawn` starts the new session with the fixed stage
// prompt on stdin → receiver-ready → conditional Epic stage/label commit → started receipt. Every step is journaled; unknown
// outcomes are reconciled (name list / receipts / Issue state) and never retried blindly. No session is stopped.
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {
  LIMITS, problem, type EpicDocV1, type GateResult, type IssueSnapshot, type MutationInput, type Problem, type ScaffoldResult, type Stage,
} from '../core/contracts.js';
import {patchDoc} from '../core/body-codec.js';
import {sha256Text, taggedDigest} from '../core/digests.js';
import {writeOwnedFile} from '../core/files.js';
import {withOperation, type OperationRun} from '../core/lifecycle.js';
import {prepareLabelEdit} from '../core/label-policy.js';
import type {ToolCall} from '../core/runtime.js';
import {resolveBrowserAccount} from '../core/browser-account.js';
import {readIssue, type GhOutcome} from '../ports/deterministic-gh.js';
import {KecOrbToolError, type KecOrbToolPort} from './kec-orb-tool-client.js';
import {buildSpawnArgs, unsafeLaunchValues, type LaunchPlace, type LaunchValues} from './launcher.js';
import {SCAFFOLD_PROFILE_IDS, isScaffoldProfile} from './profiles.js';
import {promptTag} from './receiver.js';
import {pickEpicWorktree} from '../core/epic-worktree.js';
import {pinnedDocRefs} from '../core/pinned-docs.js';
import {handoffDir, nonceSha256, readReceipt, writePacket, type HandoffPacketV1, type ReceiptPhase} from './packet.js';

export interface HandoffInput extends MutationInput { expectedStage: Stage; nextStage: Stage }
/** `agentAbandoned`: stuck handoffs the parent agent abandoned itself in an agent-decision stage (no dialog). */
/** `profileChanged`: the receiving session runs newer Profile instructions than this one (recorded, not refused). */
/** `fqn`: the new session's name in the kec-orb name list (sovereign.<Mac>.<crew or host>.<name>). */
export interface HandoffData { nonceSha256: string; fqn: string; targetSessionId: string; phase: string; agentAbandoned?: string[]; profileChanged?: {senderInstructionsDigest: string; receiverInstructionsDigest: string} }
export type StageGate = (snapshot: IssueSnapshot) => Promise<GateResult>;
/** deterministic-gh tools every Scaffold stage session needs, besides this package's own registered tools. */
export const BASE_REQUIRED_TOOLS = ['gh_capabilities', 'gh_issue_get', 'gh_issue_edit_if_current', 'gh_issue_labels_if_current'];
const STAGE_NAMES: Partial<Record<Stage, string>> = {specification: '仕様策定（Specification）', 'basic-design': '基本設計（BasicDesign）', implementation: '詳細設計・実装（Implementation）', verification: '検証（Verification）'};
/** The session name prefix per target stage: `<prefix>-e<N>` (for example `spec-e10`). */
const SESSION_PREFIX: Partial<Record<Stage, string>> = {specification: 'spec', 'basic-design': 'design', implementation: 'impl', verification: 'verify'};

export function stagePrompt(stage: Stage, repo: string, epic: number, nonceSha: string): string {
  return `deterministic-scaffold: このセッションは Epic #${epic}（${repo}）の${STAGE_NAMES[stage] ?? stage}工程です。Epic を読み込み、この工程の作業を始めてください。前の会話の内容は引き継いでいません。［${promptTag(nonceSha)}］`;
}

/**
 * A box session needs its image name (KEC_ORB_IMAGE) to be spawned at all. Checked before any approval is asked, so a call
 * that cannot start nothing. A host session needs nothing more here.
 */
export function spawnPreflight(env: Record<string, string | undefined>): Problem[] {
  if (env.KEC_ORB_BOX === '1' && !env.KEC_ORB_IMAGE) return [problem('SPAWN_UNAVAILABLE', 'KEC_ORB_IMAGE', 'This box has no image name (KEC_ORB_IMAGE), so a stage session cannot be started from it.')];
  return [];
}

/** Input-bound checks that must hold until this operation itself commits the stage (re-run right before the body write). */
async function readyForCommit(snapshot: IssueSnapshot, input: HandoffInput, gate: StageGate): Promise<Problem[]> {
  const doc = snapshot.doc;
  if (doc.kind !== 'epic') return [problem('NOT_AN_EPIC', 'epicIssue', `#${input.epicIssue} is not a Scaffold Epic.`)];
  if (snapshot.bodySha256 !== input.expectedBodySha256) return [problem('STALE_BODY', 'expectedBodySha256', 'Epic body changed; read it again.')];
  if (doc.revision !== input.expectedRevision) return [problem('STALE_REVISION', 'expectedRevision', `Epic revision is ${doc.revision}.`)];
  if (doc.stage !== input.expectedStage) return [problem('STAGE_MISMATCH', 'expectedStage', `Epic is in ${doc.stage}, not ${input.expectedStage}.`)];
  const labelPlan = prepareLabelEdit(snapshot, {type: 'Scaffold', scope: 'Epic', stage: input.nextStage});
  if (!labelPlan.ok) return labelPlan.problems;
  const gated = await gate(snapshot);
  return gated.status === 'validated' ? [] : gated.problems;
}
/** This operation has already committed the stage (its own handoff state is in the Epic). */
const committedBy = (s: IssueSnapshot, input: HandoffInput) => s.doc.kind === 'epic' && s.doc.stage === input.nextStage && s.doc.handoff?.operationId === input.operationId;
/** committedBy, and this journal really holds that operation (not abandoned). */
export async function committedByUs(s: IssueSnapshot, input: HandoffInput, journal: {list(): Promise<{operationId: string; abandonedAt?: string}[]>}): Promise<boolean> {
  return committedBy(s, input) && (await journal.list()).some(r => r.operationId === input.operationId && !r.abandonedAt);
}

/** A failed kec-orb-tool call: unknown when it may have taken effect (time-out, lost reply), otherwise blocked. */
function spawnFailure(e: unknown): GhOutcome<never> {
  const unknown = !(e instanceof KecOrbToolError) || e.kind === 'unknown';
  return {status: unknown ? 'unknown' : 'blocked', problems: [problem(unknown ? 'KEC_ORB_TOOL_OUTCOME_UNKNOWN' : 'KEC_ORB_TOOL_FAILED', 'kec-orb-tool', (e as Error).message)], isError: true};
}

/** `resourceRefs` pins extra artifacts (e.g. integration ref and evidence hashes) into the private packet and the operation payload. */
export async function handoffStage(input: HandoffInput, gate: StageGate, call: ToolCall, operation: string, extras: {resourceRefs?: string[]} = {}): Promise<ScaffoldResult<HandoffData>> {
  const blocked = (problems: Problem[]): ScaffoldResult<HandoffData> => ({status: 'blocked', operation, problems});
  const env = call.environment();
  // ---- preconditions: any failure here has zero side effects -------------------------------------
  const place = spawnPreflight(env);
  if (place.length) return blocked(place);
  if (env.PI_SUBAGENT_CHILD) return blocked([problem('CHILD_SESSION', 'session', 'A subagent child cannot start a stage session.')]);
  const tool: KecOrbToolPort = call.kecOrbTool();
  const caps = await call.bridge.requireCapabilities(['gh_issue_get', 'gh_issue_edit_if_current', 'gh_issue_labels_if_current'], call.scope);
  if (!caps.ok) return blocked(caps.problems);
  const repoOnly = await call.repoContext(input.repo, null);
  if (!repoOnly.ok) return blocked(repoOnly.problems);
  const snap = await readIssue(input.repo, input.epicIssue, call.bridge, call.scope);
  if (!snap.ok) return blocked(snap.problems);
  const doc = snap.value.doc;
  if (doc.kind !== 'epic') return blocked([problem('NOT_AN_EPIC', 'epicIssue', `#${input.epicIssue} is not a Scaffold Epic.`)]);
  const context = await call.repoContext(input.repo, doc.workflowId);
  if (!context.ok) return blocked(context.problems);
  const ctx = context.value;
  const journal = call.journal(ctx);
  // Until this operation commits the stage itself, the Epic must still match the caller's input — also on resume.
  // An Epic that only *names* this operation (no live journal record here) is not trusted as our commit.
  if (!(await committedByUs(snap.value, input, journal))) { const p = await readyForCommit(snap.value, input, gate); if (p.length) return blocked(p); }
  const busy = (await journal.list()).filter(r => !r.abandonedAt && r.operationId !== input.operationId && r.operation === operation && ['running', 'partial', 'unknown'].includes(r.status));
  let agentAbandoned: string[] | undefined;
  if (busy.length) {
    const stuck = problem('HANDOFF_IN_PROGRESS', 'operationId', `Another handoff of this Epic is in progress (${busy.map(r => r.operationId).join(', ')}); resume it, or abandon it from the parent TUI to start over.`);
    // Only a human in the parent TUI may abandon a stuck handoff — or the parent agent itself (no dialog, any mode) when the
    // owner policy lists handoff-abandon or this is an agent-decision stage; never a child. Its session is left as it is.
    const agentDecides = await call.agentMayDecide(input.repo, doc.workflowId, 'handoff-abandon');
    if (!agentDecides && !call.env.approvalUi.interactive) return blocked([stuck]);
    const details = busy.map(r => {
      const started = r.steps.find(s => s.name === 'spawn')?.data as {fqn?: string} | undefined;
      return `- operation ${r.operationId}（状態: ${r.status}、最後の段階: ${r.steps.at(-1)?.name ?? 'なし'}${started?.fqn ? `、セッション ${started.fqn}` : ''}）`;
    }).join('\n');
    let ok = agentDecides;
    if (!agentDecides) try { ok = await call.env.approvalUi.confirm('deterministic-scaffold: 止まっている引き継ぎを放棄しますか？', `Epic #${input.epicIssue}（${input.repo}）に、終わっていない引き継ぎがあります。\n${details}\n\n放棄すると、その引き継ぎは再開できなくなり、新しい引き継ぎを始めます。既存のセッションは止めません。GitHubのStage・本文は変えません。`, {signal: call.scope.signal}); } catch { ok = false; }
    if (!ok || !call.scope.isCurrent()) return blocked([stuck]);
    for (const r of busy) await journal.abandon(r.operationId);
    if (agentDecides) agentAbandoned = busy.map(r => r.operationId);
  }
  if (!isScaffoldProfile(ctx.profileId) || !ctx.profileInstructionsDigest) return blocked([problem('PROFILE_NOT_DEVELOPMENT', 'profile', `Stage sessions start only from a scaffold Profile (${SCAFFOLD_PROFILE_IDS.join(', ')}).`)]);
  if (!ctx.accountBinding) return blocked([problem('ACCOUNT_UNBOUND', 'account', 'Owner policy must declare authMode "file-backed" for this repository.')]);
  const names = call.env.toolNames();
  const missingTools = BASE_REQUIRED_TOOLS.filter(t => !names.includes(t));
  if (missingTools.length) return blocked([problem('REQUIRED_TOOL_MISSING', 'tools', `This session lacks ${missingTools.join(', ')}; the receiving session would too.`)]);
  const requiredTools = [...BASE_REQUIRED_TOOLS, ...names.filter(n => n.startsWith('scaffold_'))].sort();
  const model = call.env.currentModel();
  const browserAccount = resolveBrowserAccount(env, call.runtime.agentDir);
  const dir = handoffDir(ctx.workflowStateRoot, input.operationId);
  const name = `${SESSION_PREFIX[input.nextStage] ?? input.nextStage}-e${input.epicIssue}`;
  // The new stage session opens in the Epic branch's worktree when exactly one exists (design docs live there, not on main).
  // Decided once per operation: a resumed call reuses the cwd stored with `prepared` (the packet's cwd), even if worktrees changed since.
  let targetCwd = pickEpicWorktree(await call.runtime.git.listWorktrees(ctx.repoRoot), input.epicIssue) ?? ctx.repoRoot;
  // A box session is placed by its image and repo (no cwd); a host session runs in the cwd.
  const placeFor = (cwd: string): LaunchPlace => env.KEC_ORB_BOX === '1' ? {in: 'box', image: env.KEC_ORB_IMAGE ?? '', repo: input.repo} : {in: 'host', cwd};
  const launchFor = (packetPath: string, cwd: string, sessionName: string): LaunchValues => ({
    name: sessionName, packetPath, place: placeFor(cwd), profileId: ctx.profileId!, scaffoldDir: call.runtime.scaffoldDir, browserAccount,
    // off and minimal are not valid `--effort` values: the session starts on the model alone.
    ...(model ? {model: model.model, ...(model.thinking === 'off' || model.thinking === 'minimal' ? {} : {thinking: model.thinking})} : {}),
  });
  const unsafe = unsafeLaunchValues(launchFor(join(dir, 'packet.json'), targetCwd, name));
  if (unsafe.length) return blocked([problem('UNSAFE_LAUNCH_VALUE', unsafe.join(','), `The spawn arguments would contain ${unsafe.join(' and ')} with characters other than A-Z a-z 0-9 . _ / : @ + - (for example spaces or non-ASCII in the agent directory path). Nothing was started; use a plain path/model id.`)]);
  const resourceRefs = [...(extras.resourceRefs ?? []), ...pinnedDocRefs(doc)];
  const payloadDigest = taggedDigest('handoff', {input, requiredTools, ...(resourceRefs.length ? {resourceRefs} : {})});
  const result = await withOperation({operation, repo: input.repo, workflowId: doc.workflowId, operationId: input.operationId, payloadDigest, journal, scope: call.scope}, async run => {
    // The step budget starts here: time spent on the preconditions above (readiness, approvals) must not use it up, or a slow readiness would pause every call before `prepared`.
    const opDeadline = call.now() + (call.runtime.budgetMs ?? LIMITS.callTimeoutMs);
    const budget = () => { if (call.now() >= opDeadline) run.pause([problem('CALL_BUDGET_EXHAUSTED', '', 'Call budget used; progress is recorded. Call again with the same operationId.')]); };
    // prepared: private packet with a fresh nonce (journal keeps only its digest and path).
    budget();
    let prepared = run.done('prepared') as {packetPath: string; packetSha256: string; nonceSha256: string; cwd?: string} | undefined;
    // A `prepared` note from an older version has no cwd; its packet holds the repo root.
    if (prepared) targetCwd = prepared.cwd ?? ctx.repoRoot;
    else {
      const nonce = randomBytes(32).toString('hex');
      const packet: HandoffPacketV1 = {
        version: 1, nonce, workflowId: doc.workflowId, repo: input.repo, epicIssue: input.epicIssue, sourceStage: input.expectedStage, targetStage: input.nextStage,
        artifactDigests: {epicBodySha256: snap.value.bodySha256, epicLabelsSha256: snap.value.labelsSha256}, cwd: targetCwd,
        profileId: ctx.profileId!, profileInstructionsDigest: ctx.profileInstructionsDigest!, accountBinding: ctx.accountBinding!, requiredTools, resourceRefs,
      };
      const written = await writePacket(dir, packet, call.namespaceRoot);
      prepared = {packetPath: written.path, packetSha256: written.sha256, nonceSha256: nonceSha256(nonce), cwd: targetCwd};
      run.note('prepared', prepared);
    }
    // spawn: one kec-orb-tool call starts the session with the stage prompt on stdin. A name in use (exit 73) is retried once
    // with -<hex4>. The name a call used is noted (and saved) before the call, so a lost reply is reconciled by the name list.
    const stdin = stagePrompt(input.nextStage, input.repo, input.epicIssue, prepared.nonceSha256);
    const spawnAs = async (sessionName: string) => {
      run.note('spawn-name', {name: sessionName});
      await journal.save(run.record);
      return tool.spawn(buildSpawnArgs(launchFor(prepared!.packetPath, targetCwd, sessionName)), stdin);
    };
    let found: {fqn: string} | undefined;
    /** Looks a session name up in the sovereign name list: `ok: false` when the list cannot be read. */
    const listedAs = async (sessionName: string): Promise<{ok: false} | {ok: true; fqn?: string}> => {
      try {
        const hit = (await tool.nameList({kind: 'sovereign'})).find(n => n.leaf === sessionName);
        return hit ? {ok: true, fqn: hit.fqn} : {ok: true};
      } catch { return {ok: false}; }
    };
    /** One spawn attempt. A lost reply is looked up at once: applied when the name list shows the session. */
    const attempt = async (sessionName: string): Promise<GhOutcome<{fqn: string}> | 'clash'> => {
      try {
        return {status: 'ok', data: {fqn: (await spawnAs(sessionName)).fqn}, problems: [], isError: false};
      } catch (e) {
        if (e instanceof KecOrbToolError && e.exitCode === 73) return 'clash';
        if (e instanceof KecOrbToolError && e.kind === 'unknown') {
          const listed = await listedAs(sessionName);
          if (listed.ok && listed.fqn) return {status: 'ok', data: {fqn: listed.fqn}, problems: [], isError: false};
        }
        return spawnFailure(e);
      }
    };
    const spawned = (await run.write('spawn', async (): Promise<GhOutcome<{fqn: string}>> => {
      const first = await attempt(name);
      if (first !== 'clash') return first;
      const second = await attempt(`${name}-${randomBytes(2).toString('hex')}`);
      return second === 'clash' ? {status: 'blocked', problems: [problem('KEC_ORB_TOOL_FAILED', 'kec-orb-tool', 'The session name was taken twice (exit 73).')], isError: true} : second;
    }, {
      reconcile: async () => {
        const used = (run.done('spawn-name') as {name: string} | undefined)?.name ?? name;
        const listed = await listedAs(used);
        if (!listed.ok) return 'unknown';
        if (!listed.fqn) return 'not-applied';
        found = {fqn: listed.fqn};
        return 'applied';
      },
    })) ?? found;
    if (!spawned) return run.stop([problem('SPAWN_UNKNOWN', 'spawn', 'The new session could not be identified in the kec-orb name list.')]);
    budget();
    const waitReceipt = async (phase: ReceiptPhase) => {
      const deadline = Math.min(call.now() + (call.runtime.waitMs ?? 60_000), opDeadline);
      for (;;) {
        const r = await readReceipt(dir, phase, call.namespaceRoot);
        if (r) {
          if (r.packetSha256 !== prepared!.packetSha256 || r.nonceSha256 !== prepared!.nonceSha256) return run.stop([problem('RECEIVER_PACKET_MISMATCH', 'receipt', 'The receiver confirmed a different packet; it was changed after it was written.')]);
          return r;
        }
        if (call.now() >= deadline || !run.scope.isCurrent()) return undefined;
        await new Promise(res => setTimeout(res, call.runtime.pollMs ?? 500));
      }
    };
    // receiver-ready: the new session confirmed cwd/profile/account/tools for this packet.
    const ready = await waitReceipt('receiver-ready');
    if (!ready) return run.pause([problem('RECEIVER_NOT_READY', 'receiver', 'The new session has not confirmed the packet yet; call again with the same operationId.')]);
    const profileChanged = ready.senderInstructionsDigest && ready.receiverInstructionsDigest ? {senderInstructionsDigest: ready.senderInstructionsDigest, receiverInstructionsDigest: ready.receiverInstructionsDigest} : undefined;
    run.note('receiver-ready', {sessionId: ready.sessionId, ...(profileChanged ? {profileChanged} : {})});
    budget();
    // stage-committed: conditional Epic body (stage + public handoff state) then conditional labels.
    await commitStage(run, call, input, gate, prepared.nonceSha256, dir);
    budget();
    // turn-started: only a started receipt from the same session completes the handoff (the prompt went in with the spawn).
    const started = await waitReceipt('turn-started');
    if (!started) return run.pause([problem('TURN_NOT_STARTED', 'receiver', 'The prompt was sent but the new session has not started its turn yet; call again with the same operationId.')]);
    if (started.sessionId !== ready.sessionId) return run.stop([problem('RECEIVER_SESSION_MISMATCH', 'receiver', 'A different session reported the start.')]);
    return {status: 'applied', data: {nonceSha256: prepared.nonceSha256, fqn: spawned.fqn, targetSessionId: started.sessionId, phase: 'turn-started', ...(profileChanged ? {profileChanged} : {})}};
  });
  if (result.status === 'applied' && call.runtime.watch) {
    const d = result.data as HandoffData;
    try {
      // The owner's own name is recorded when it is known; a failed lookup leaves it out (the registration does not depend on it).
      const ownerFqn = await tool.nameWhoami().catch(() => null);
      await call.runtime.watch.add({
        ownerSessionId: call.env.identity().sessionId, fqn: d.fqn, ...(ownerFqn ? {ownerFqn} : {}), targetSessionId: d.targetSessionId,
        cwd: targetCwd, repo: input.repo, epicIssue: input.epicIssue, targetStage: input.nextStage,
        addedAt: new Date(call.now()).toISOString(),
      });
    } catch { /* Watching is best effort; the handoff itself is already applied. */ }
  }
  return (agentAbandoned && result.data ? {...result, data: {...result.data, agentAbandoned}} : result) as ScaffoldResult<HandoffData>;
}

async function commitStage(run: OperationRun, call: ToolCall, input: HandoffInput, gate: StageGate, nonceSha: string, dir: string): Promise<void> {
  const reread = async () => { const r = await readIssue(input.repo, input.epicIssue, call.bridge, call.scope); if (!r.ok) run.stop(r.problems); return (r as {ok: true; value: IssueSnapshot}).value; };
  const committed = (s: IssueSnapshot) => committedBy(s, input) && (s.doc as EpicDocV1).handoff?.nonceSha256 === nonceSha;
  const bodyStep = run.record.steps.find(st => st.name === 'stage-body');
  // A change an earlier run sent without a confirmed outcome goes through run.write (its reconcile reads GitHub) even
  // when GitHub already shows it; skipping it would leave the handoff uncertain on every resume.
  const pending = (step: string) => run.record.steps.some(st => st.name === step && (st.phase === 'requested' || st.phase === 'unknown'));
  let current = await reread();
  if (bodyStep?.phase !== 'done' && (!committed(current) || pending('stage-body'))) {
    // Re-check everything against the caller's input right before writing (stale body, stage, Blocked, gate).
    if (!bodyStep || bodyStep.phase === 'failed') { const p = await readyForCommit(current, input, gate); if (p.length) run.stop(p); }
    const doc = current.doc as EpicDocV1;
    const next: EpicDocV1 = {...doc, stage: input.nextStage, handoff: {nonceSha256: nonceSha, sourceStage: input.expectedStage, targetStage: input.nextStage, phase: 'stage-committed', operationId: input.operationId}};
    const edit = patchDoc(current, next);
    if (!edit.ok) run.stop(edit.problems);
    const bodyPath = join(dir, 'stage-body.json');
    const expected = current.bodySha256;
    await run.write('stage-body', async () => {
      await writeOwnedFile(bodyPath, JSON.stringify({version: 1, repo: input.repo, operation: 'issue-edit-if-current', issue: input.epicIssue, body: (edit as {ok: true; value: {body: string}}).value.body, expectedBodySha256: expected}), {root: call.namespaceRoot});
      return call.bridge.call('gh_issue_edit_if_current', {changePath: bodyPath}, () => true as const, call.scope);
    }, {reconcile: async () => { const s = await reread(); return committed(s) ? 'applied' : s.bodySha256 === expected ? 'not-applied' : 'unknown'; }});
    current = await reread();
  }
  if (!committed(current)) run.stop([problem('STAGE_NOT_COMMITTED', 'epic', 'The Epic body does not show this operation\'s committed stage.')]);
  const plan = prepareLabelEdit(current, {type: 'Scaffold', scope: 'Epic', stage: input.nextStage});
  if (!plan.ok) return run.stop(plan.problems);
  if (!plan.value.add.length && !plan.value.remove.length && !pending('stage-labels')) return;
  const labelsPath = join(dir, 'stage-labels.json');
  const before = current.labels;
  await run.write('stage-labels', async () => {
    await writeOwnedFile(labelsPath, JSON.stringify({version: 1, repo: input.repo, operation: 'issue-labels-if-current', issue: input.epicIssue, add: plan.value.add, remove: plan.value.remove, expectedLabelsSha256: plan.value.expectedLabelsSha256}), {root: call.namespaceRoot});
    return call.bridge.call('gh_issue_labels_if_current', {changePath: labelsPath}, () => true as const, call.scope);
  }, {reconcile: async () => { const s = await reread(); const ok = plan.value.add.every(l => s.labels.includes(l)) && plan.value.remove.every(l => !s.labels.includes(l)); return ok ? 'applied' : sha256Text(JSON.stringify([...s.labels].sort())) === sha256Text(JSON.stringify([...before].sort())) ? 'not-applied' : 'unknown'; }});
}
