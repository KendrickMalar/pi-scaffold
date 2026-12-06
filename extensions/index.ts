// Factory: registration only. No process/watch/timer starts here; tools own their work per call, and the
// handoff receiver starts its short retry timer only after session_start and clears it on shutdown.
// Exception (Issue #36): after session_start, the stage watcher runs a 60 s timer only while this session owns
// handed-off children in the watch registry; it stops on shutdown and when nothing is left to watch.
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {createRuntime} from '../dist/src/core/runtime.js';
import {loadOwnerPolicy} from '../dist/src/core/model-bindings.js';
import {formatProblemCodes} from '../dist/src/core/pinned-docs.js';
import {acceptStartupPacket, recordTurnStarted, resolvePacketPath} from '../dist/src/handoff/receiver.js';
import {questionGuard} from '../dist/src/core/agent-decision.js';
import {join} from 'node:path';
import {createKecOrbToolClient} from '../dist/src/handoff/kec-orb-tool-client.js';
import {WatchRegistry} from '../dist/src/watch/registry.js';
import {StageWatcher} from '../dist/src/watch/watcher.js';
import {tailReader} from '../dist/src/watch/session-tail.js';
import {ACTIVE_WORKTREE_CHANNEL, setActiveWorktree} from '../dist/src/core/active-worktree.js';
import {registerTools} from './register-tools.ts';

export default function (pi: ExtensionAPI) {
  const runtime = createRuntime();
  registerTools(pi, runtime);
  runtime.activeToolNames = () => pi.getActiveTools();
  // enforce-worktree (dotfiles) announces the linked worktree it redirects to; scaffold_stage_check reads pinned docs there.
  // Hosts without the shared bus (claude-scaffold) simply keep ctx.cwd.
  pi.events?.on(ACTIVE_WORKTREE_CHANNEL, setActiveWorktree);
  pi.registerFlag('scaffold-handoff', {type: 'string', description: 'Internal: owned handoff packet path written by a deterministic-scaffold stage handoff.'});

  let accepted: {packetPath: string; sessionId: string} | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const stopRetry = () => { if (retry) clearTimeout(retry); retry = undefined; };
  const invalidate = () => runtime.scope.invalidate();
  let watcher: StageWatcher | undefined;
  runtime.watch = {add: async entry => { await watcher?.add(entry); }};
  const startWatcher = (ctx: {sessionManager: {getSessionId(): string}; ui: {notify(text: string, level?: 'info' | 'warning' | 'error'): void}}) => {
    watcher?.stop();
    watcher = undefined;
    if (process.env.PI_SUBAGENT_CHILD) return;
    // Runs before the handoff receiver below: a failure here must never skip packet acceptance.
    try {
      // One registry instance per watcher: runtime.watch.add goes through watcher.add, so its writes are serialized
      // with the watcher's own updates.
      watcher = new StageWatcher({
        ownerSessionId: ctx.sessionManager.getSessionId(),
        registry: new WatchRegistry(runtime.agentDir, runtime.scaffoldDir),
        tool: createKecOrbToolClient(),
        readTail: tailReader(join(runtime.agentDir, 'sessions')),
        notify: (text, level) => ctx.ui.notify(text, level),
        now: Date.now,
      });
      void watcher.resume().catch(() => undefined);
    } catch (e) {
      watcher = undefined;
      ctx.ui.notify(`deterministic-scaffold: 下位の監視を開始できませんでした（${(e as Error).message}）。`, 'warning');
    }
  };

  pi.on('session_start', (_event, ctx) => {
    setActiveWorktree(null);
    invalidate();
    stopRetry();
    startWatcher(ctx);
    const flag = pi.getFlag('scaffold-handoff');
    const packetPath = resolvePacketPath(process.env, typeof flag === 'string' ? flag : undefined);
    if (!packetPath || accepted) return;
    const sessionId = ctx.sessionManager.getSessionId();
    let attempts = 0;
    const attempt = async () => {
      retry = undefined;
      const policy = await loadOwnerPolicy(runtime.agentDir, runtime.scaffoldDir);
      // This child's kec-orb-tool name is recorded in the receipt; a failed lookup is recorded as null, never a refusal.
      const fqn = await createKecOrbToolClient().nameWhoami();
      const r = await acceptStartupPacket({
        packetPath, agentDir: runtime.agentDir, scaffoldDir: runtime.scaffoldDir, cwd: ctx.cwd, sessionId, sessionEntries: ctx.sessionManager.getEntries(),
        toolNames: pi.getAllTools().map(t => t.name), policy: policy.ok ? policy.value : undefined, fqn,
      });
      if (r.ok) {
        accepted = {packetPath, sessionId};
        // The session stage for agentDecisionStages: only this session, this packet's repo/workflow.
        const {repo, workflowId, targetStage} = r.value.packet;
        runtime.handoff = {sessionId, repo, workflowId, targetStage};
        ctx.ui.notify('deterministic-scaffold: 工程の引き継ぎを受け付けました。', 'info');
        return;
      }
      // pi-profile may record its Profile snapshot after this handler; retry briefly for that case only.
      if (++attempts < 10 && r.problems.every(p => p.code === 'RECEIVER_PROFILE_MISMATCH')) { retry = setTimeout(() => void attempt(), 200); return; }
      ctx.ui.notify('deterministic-scaffold: 引き継ぎを受け付けませんでした: ' + formatProblemCodes(r.problems), 'error');
    };
    void attempt();
  });
  pi.on('before_agent_start', async (event, ctx) => {
    if (accepted && ctx.sessionManager.getSessionId() === accepted.sessionId) {
      await recordTurnStarted({packetPath: accepted.packetPath, agentDir: runtime.agentDir, scaffoldDir: runtime.scaffoldDir, sessionId: accepted.sessionId, prompt: event.prompt});
    }
    return undefined;
  });
  // Agent decision stages: question tools are refused in a listed implementation/verification session. Hosts that never
  // emit tool_call (e.g. claude-scaffold) simply skip this; approvals still follow the policy in the tools themselves.
  const guard = questionGuard(runtime);
  pi.on('tool_call', (event, ctx) => guard(event, ctx));
  pi.on('session_before_switch', invalidate);
  pi.on('session_before_fork', invalidate);
  pi.on('session_before_tree', invalidate);
  pi.on('session_shutdown', () => { stopRetry(); watcher?.stop(); watcher = undefined; invalidate(); });
}
