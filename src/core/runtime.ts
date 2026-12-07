// Node-only runtime shared by every tool service. The Pi adapter (extensions/tool-kit.ts) fills ToolEnv
// from the tool context; tests fill it with fakes. Factories only build objects; nothing starts here.
import {homedir} from 'node:os';
import {realpath} from 'node:fs/promises';
import {LIMITS, failed, problem, type AgentApprovalKind, type AgentDecisionStage, type CallScope, type Decoded, type RepoContext} from './contracts.js';
import {RuntimeScope} from './lifecycle.js';
import {OperationJournal} from './journal.js';
import {ApprovalStore, type AgentApprovalOptions, type ApprovalUi} from './approvals.js';
import {loadOwnerPolicy, repoAgentApproves, type OwnerPolicy} from './model-bindings.js';
import {resolveAgentDecisionStage, type AcceptedHandoff} from './agent-decision.js';
import {deriveRepoContext, resolveAgentDir, resolveScaffoldDir} from './repo-context.js';
import {DeterministicGhBridge, type ToolExecutor} from '../ports/deterministic-gh.js';
import {createGitReader, type GitReader} from '../ports/git-read.js';
import {createKecOrbToolClient, type KecOrbToolPort} from '../handoff/kec-orb-tool-client.js';
import type {WatchEntry} from '../watch/decide.js';

export interface ToolEnv {
  cwd: string;
  isProjectTrusted(): boolean;
  executeTool: ToolExecutor;
  approvalUi: ApprovalUi;
  identity(): {sessionId: string; leafId: string};
  sessionEntries(): readonly unknown[];
  availableModels(): string[];
  scopedModels(): string[];
  /** Names of the tools registered in this session. */
  toolNames(): string[];
  /** The session's current model and thinking level; undefined when Pi does not report them. Never called, only recorded. */
  currentModel(): {model: string; thinking: string} | undefined;
  /** Where pinned docs are read: the active linked worktree when one is announced, else cwd. Absent in old callers. */
  docsCwd?(): Promise<string>;
}
export interface ScaffoldRuntime {
  scope: RuntimeScope; agentDir: string; scaffoldDir: string; git: GitReader; timeoutMs?: number;
  /** Process environment (KEC_ORB_*, PI_SUBAGENT_CHILD); tests inject a synthetic one. */
  environment?: () => Record<string, string | undefined>;
  /** The kec-orb-tool port (spawn, state, names, messages). Tests inject a fake; the default runs the real executable. */
  kecOrbTool?: () => KecOrbToolPort;
  /** Receipt waits: total per call and poll interval. */
  waitMs?: number; pollMs?: number;
  /** Work budget of one tool call; long work pauses as `partial` and resumes with the same operationId. */
  budgetMs?: number;
  now?: () => number;
  /** Set by the extension: tools currently active for the model (plan mode may narrow this). Falls back to ctx.tools. */
  activeToolNames?: () => string[];
  /** Set by the extension: registers an applied handoff's pane for background watching (Issue #36). */
  watch?: {add(entry: WatchEntry): Promise<void>};
  /** Set by the extension when this session accepted a handoff packet; its targetStage is the session stage. */
  handoff?: AcceptedHandoff;
}

export function createRuntime(options: Partial<ScaffoldRuntime> & {env?: Record<string, string | undefined>; home?: string} = {}): ScaffoldRuntime {
  const env = options.env ?? process.env;
  const agentDir = options.agentDir ?? resolveAgentDir(env, options.home ?? homedir());
  const scaffoldDir = resolveScaffoldDir(options.scaffoldDir === undefined ? env : {DETERMINISTIC_SCAFFOLD_DIR: options.scaffoldDir}, agentDir);
  return {
    scaffoldDir,
    scope: options.scope ?? new RuntimeScope(),
    agentDir,
    git: options.git ?? createGitReader(),
    ...(options.timeoutMs !== undefined ? {timeoutMs: options.timeoutMs} : {}),
    ...(options.budgetMs !== undefined ? {budgetMs: options.budgetMs} : {}),
    ...(options.now !== undefined ? {now: options.now} : {}),
    ...(options.watch ? {watch: options.watch} : {}),
    ...(options.environment ? {environment: options.environment} : {}), ...(options.kecOrbTool ? {kecOrbTool: options.kecOrbTool} : {}),
    ...(options.waitMs !== undefined ? {waitMs: options.waitMs} : {}), ...(options.pollMs !== undefined ? {pollMs: options.pollMs} : {}),
  };
}

/** Per-call services handed to a tool's run(). */
export class ToolCall {
  readonly bridge: DeterministicGhBridge;
  readonly namespaceRoot: string;
  readonly approvals: ApprovalStore;
  /** Time after which a tool stops starting new steps (an in-flight approval is not cut). */
  readonly deadline: number;
  constructor(readonly runtime: ScaffoldRuntime, readonly env: ToolEnv, readonly scope: CallScope) {
    this.bridge = new DeterministicGhBridge(env.executeTool, {interactiveWrites: env.approvalUi.interactive, ...(runtime.timeoutMs !== undefined ? {timeoutMs: runtime.timeoutMs} : {})});
    this.namespaceRoot = runtime.scaffoldDir;
    this.approvals = new ApprovalStore(this.namespaceRoot);
    this.deadline = this.now() + (runtime.budgetMs ?? LIMITS.callTimeoutMs);
  }
  now(): number { return (this.runtime.now ?? Date.now)(); }
  overBudget(): boolean { return this.now() >= this.deadline; }
  policy(): Promise<Decoded<OwnerPolicy | undefined>> { return loadOwnerPolicy(this.runtime.agentDir, this.runtime.scaffoldDir); }
  async repoContext(repo: string, workflowId: string | null): Promise<Decoded<RepoContext>> {
    const policy = await this.policy();
    if (!policy.ok) return policy;
    let agentDirRealpath: string;
    try { agentDirRealpath = await realpath(this.runtime.agentDir); } catch { return failed([problem('AGENT_DIR_MISSING', 'agentDir', 'The Pi agent directory does not exist.')]); }
    return deriveRepoContext({
      cwd: this.env.cwd, repo, workflowId, trusted: this.env.isProjectTrusted(), agentDir: this.runtime.agentDir, scaffoldDir: this.runtime.scaffoldDir, agentDirRealpath,
      sessionEntries: this.env.sessionEntries(), policy: policy.value, git: this.runtime.git,
    });
  }
  /** The agent-decision stage of this call (see agent-decision.ts); never for a subagent child. */
  async agentDecisionStage(repo: string, workflowId: string): Promise<AgentDecisionStage | undefined> {
    if (this.env.approvalUi.child || this.environment().PI_SUBAGENT_CHILD || !this.runtime.handoff) return undefined;
    const policy = await this.policy();
    return resolveAgentDecisionStage(this.runtime.handoff, policy.ok ? policy.value : undefined, {sessionId: this.scope.sessionId, repo, workflowId});
  }
  private isChild(): boolean { return !!(this.env.approvalUi.child || this.environment().PI_SUBAGENT_CHILD); }
  /**
   * How this call may record an approval of `kind` without a human: `policy` when the owner policy lists the kind in
   * agentApprovals, otherwise the older agent-decision stage of this session. Empty (= ask the human) for a subagent child.
   */
  async approvalOptions(repo: string, workflowId: string, kind: AgentApprovalKind): Promise<AgentApprovalOptions> {
    if (this.isChild()) return {};
    const policy = await this.policy();
    if (repoAgentApproves(policy.ok ? policy.value : undefined, repo, kind)) return {policy: true};
    const agentStage = await this.agentDecisionStage(repo, workflowId);
    return agentStage ? {agentStage} : {};
  }
  /** True when the parent agent may decide `kind` itself (owner policy or an agent-decision stage); never a child. */
  async agentMayDecide(repo: string, workflowId: string, kind: AgentApprovalKind): Promise<boolean> {
    const o = await this.approvalOptions(repo, workflowId, kind);
    return !!(o.policy || o.agentStage);
  }
  environment(): Record<string, string | undefined> { return this.runtime.environment ? this.runtime.environment() : process.env; }
  kecOrbTool(): KecOrbToolPort { return this.runtime.kecOrbTool ? this.runtime.kecOrbTool() : createKecOrbToolClient({env: this.environment()}); }
  journal(context: RepoContext): OperationJournal { return new OperationJournal({root: this.namespaceRoot, workflowStateRoot: context.workflowStateRoot}); }
}
