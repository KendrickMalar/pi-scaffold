// Invokes a real tool definition (createTool) with fake remote ports only. Reducers, gates and codecs are real.
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import {Check, Errors} from 'typebox/value';
import {validateToolArguments} from '@earendil-works/pi-ai';
import type {TSchema} from 'typebox';
import {createRuntime, type ScaffoldRuntime} from '../../src/core/runtime.js';
import type {GitReader} from '../../src/ports/git-read.js';
import type {OwnerPolicy} from '../../src/core/model-bindings.js';
import type {AcceptedHandoff} from '../../src/core/agent-decision.js';
import type {ScaffoldResult} from '../../src/core/contracts.js';
import {FakeDeterministicGh} from './fake-deterministic-gh.js';

export interface ToolDefinitionLike {
  name: string; parameters: TSchema; prepareArguments?: (args: unknown) => unknown; outputSchema?: TSchema; executionMode?: string;
  execute(id: string, params: unknown, signal: AbortSignal | undefined, update: unknown, ctx: unknown): Promise<{structuredContent: unknown; isError: boolean; content: unknown[]}>;
}
export type CreateTool = (runtime: ScaffoldRuntime) => ToolDefinitionLike;
import type {KecOrbToolPort} from '../../src/handoff/kec-orb-tool-client.js';
import {createFakeKecOrbTool, type FakeKecOrbTool} from './fake-kec-orb-tool.js';
export interface Scenario {
  gh?: FakeDeterministicGh; trusted?: boolean; interactive?: boolean; confirm?: boolean | ((title: string, message: string) => boolean); child?: boolean;
  /** ctx.cwd of the session (default /synthetic/repo). */
  cwd?: string;
  origin?: string; sessionEntries?: unknown[]; policy?: OwnerPolicy; availableModels?: string[]; scopedModels?: string[];
  defaultParams?: Record<string, unknown>; kecOrbTool?: FakeKecOrbTool;
  /** Process environment seen by the tool (KEC_ORB_BOX, KEC_ORB_IMAGE, PI_SUBAGENT_CHILD…). Defaults to the host (empty). */
  environment?: Record<string, string | undefined>; waitMs?: number; pollMs?: number;
  /** Tool names registered in the calling session (ctx.tools). */
  tools?: string[];
  /** Tools active for the model (runtime.activeToolNames, as the extension sets it); when set it wins over ctx.tools. */
  activeTools?: string[]; budgetMs?: number; now?: () => number;
  /** Reuse another harness's agent directory (same journal), e.g. to resume from a different session model. */
  agentDir?: string;
  /** Session model; null means Pi reports no model. */
  model?: {provider: string; id: string} | null; thinkingLevel?: string | null;
  /** Repository files by `<commit>:<path>` for the read-only git port. */
  blobs?: Record<string, string>;
  /** Commits known to the read-only git port and ancestor pairs [ancestor, descendant]. */
  commits?: {exists: string[]; ancestors: [string, string][]};
  /** origin's default branch as `git ls-remote --symref origin HEAD` reports it (network in reality; synthetic here). */
  remote?: {branch: string; sha: string};
  /** Files under a repo path for `git ls-tree` (read-only). */
  tree?: Record<string, string[]>;
  /** Local worktrees for `git worktree list` (read-only). */
  worktrees?: {path: string; branch: string | null}[];
  /** The handoff packet this session accepted (set by the extension on session_start in reality). Session id is `session-harness`. */
  handoff?: AcceptedHandoff;
}
export interface Invocation {
  r: ScaffoldResult; isError: boolean; inputSchemaValid: boolean; inputSchemaErrors: string[]; outputSchemaValid: boolean;
  ghWrites: number; kecOrbToolCalls: number; confirmCalls: number;
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
/** Loads a TypeScript module (extensions/tools/*.ts or test/fixtures/*.ts) the same way Pi does, through jiti. */
export async function loadToolModule(relativePath: string): Promise<{createTool: CreateTool}> {
  const jiti = createJiti(import.meta.url, {moduleCache: false, fsCache: false});
  return jiti.import(join(root, relativePath)) as Promise<{createTool: CreateTool}>;
}

export async function createHarness(createTool: CreateTool, {scenario = {}}: {scenario?: Scenario} = {}) {
  const home = await mkdtemp(join(tmpdir(), 'deterministic-scaffold-harness-'));
  const agentDir = scenario.agentDir ?? join(home, 'agent');
  await mkdir(join(agentDir, 'deterministic-scaffold'), {recursive: true, mode: 0o700});
  if (scenario.policy) await writeFile(join(agentDir, 'deterministic-scaffold', 'policy.json'), JSON.stringify(scenario.policy), {mode: 0o600});
  const gh = scenario.gh ?? new FakeDeterministicGh();
  const kecOrbTool = scenario.kecOrbTool ?? createFakeKecOrbTool();
  const git: GitReader = {
    listWorktrees: async () => scenario.worktrees ?? [],
    run: async (args: readonly string[]) => {
      // Synthetic commit graph: `cat-file -e <ref>^{commit}` and `merge-base --is-ancestor <a> <b>`.
      const commits = scenario.commits ?? {exists: [], ancestors: []};
      if (args[0] === 'cat-file' && args[1] === '-e') return {code: commits.exists.includes(String(args[2]).replace(/\^\{commit\}$/, '')) ? 0 : 1, stdout: ''};
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        // Like git: an unambiguous prefix resolves to the full id.
        const ref = String(args.at(-1)).replace(/\^\{commit\}$/, ''), hits = commits.exists.filter(c => c.startsWith(ref));
        return hits.length === 1 ? {code: 0, stdout: hits[0]! + '\n'} : {code: 128, stdout: ''};
      }
      if (args[0] === 'ls-remote' && args.includes('--symref')) {
        const remote = scenario.remote;
        return remote ? {code: 0, stdout: `ref: refs/heads/${remote.branch}\tHEAD\n${remote.sha}\tHEAD\n`} : {code: 2, stdout: ''};
      }
      if (args[0] === 'merge-base' && args[1] === '--is-ancestor') return {code: args[2] === args[3] || commits.ancestors.some(([a, b]) => a === args[2] && b === args[3]) ? 0 : 1, stdout: ''};
      return {code: 1, stdout: ''};
    },
    repoIdentity: async () => ({repoRoot: '/synthetic/repo', gitCommonDir: '/synthetic/repo/.git', origin: scenario.origin ?? 'https://github.com/example/demo.git'}),
    readBlob: async (commit, path) => { const v = scenario.blobs?.[`${commit}:${path}`]; if (v === '__THROW__') throw new Error('TOO_LARGE: synthetic'); return v === undefined ? undefined : Buffer.from(v); },
    listTree: async (_ref, path) => scenario.tree?.[path] ?? [],
  };
  const runtime = createRuntime({agentDir, git, timeoutMs: 2000, environment: () => scenario.environment ?? {}, kecOrbTool: () => kecOrbTool as KecOrbToolPort, ...(scenario.waitMs !== undefined ? {waitMs: scenario.waitMs} : {}), ...(scenario.pollMs !== undefined ? {pollMs: scenario.pollMs} : {}), ...(scenario.budgetMs !== undefined ? {budgetMs: scenario.budgetMs} : {}), ...(scenario.now ? {now: scenario.now} : {})});
  if (scenario.handoff) runtime.handoff = scenario.handoff;
  if (scenario.activeTools) runtime.activeToolNames = () => scenario.activeTools!;
  const tool = createTool(runtime);
  let confirmCalls = 0;
  const ctx = {
    cwd: scenario.cwd ?? '/synthetic/repo', mode: scenario.interactive === false ? 'print' : 'tui', hasUI: scenario.interactive !== false,
    isProjectTrusted: () => scenario.trusted !== false,
    executeTool: (name: string, args: unknown, options?: {signal?: AbortSignal}) => gh.execute(name, args, options),
    ui: {confirm: async (title: string, message: string) => { confirmCalls++; const c = scenario.confirm ?? true; return typeof c === 'function' ? c(title, message) : c; }},
    tools: (scenario.tools ?? []).map(name => ({name})),
    sessionManager: {getSessionId: () => 'session-harness', getLeafId: () => 'leaf-harness', getEntries: () => scenario.sessionEntries ?? []},
    modelRegistry: {getAvailable: () => (scenario.availableModels ?? []).map(m => ({provider: m.split('/')[0], id: m.split('/').slice(1).join('/')}))},
    model: scenario.model === null ? undefined : (scenario.model ?? {provider: 'example-provider', id: 'planner-1'}),
    thinkingLevel: scenario.thinkingLevel === null ? undefined : (scenario.thinkingLevel ?? 'medium'),
    scopedModels: (scenario.scopedModels ?? []).map(m => ({model: {provider: m.split('/')[0], id: m.split('/').slice(1).join('/')}})),
  };
  const previousChild = process.env.PI_SUBAGENT_CHILD;
  return {
    tool, runtime, gh, kecOrbTool, agentDir,
    defaultParams: scenario.defaultParams ?? {},
    async invoke(params: unknown = scenario.defaultParams, signal?: AbortSignal): Promise<Invocation> {
      const inputSchemaValid = Check(tool.parameters, params);
      const inputSchemaErrors = inputSchemaValid ? [] : [...Errors(tool.parameters, params)].map(e => `${e.instancePath} ${e.message}`);
      const writesBefore = gh.writes, toolBefore = kecOrbTool.calls.length, confirmBefore = confirmCalls;
      if (scenario.child) process.env.PI_SUBAGENT_CHILD = '1';
      try {
        const out = await tool.execute('harness-call', params, signal, undefined, ctx);
        return {
          r: out.structuredContent as ScaffoldResult, isError: out.isError, inputSchemaValid, inputSchemaErrors,
          outputSchemaValid: tool.outputSchema ? Check(tool.outputSchema, out.structuredContent) : false,
          ghWrites: gh.writes - writesBefore, kecOrbToolCalls: kecOrbTool.calls.length - toolBefore, confirmCalls: confirmCalls - confirmBefore,
        };
      } finally { if (previousChild === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = previousChild; }
    },
    /** Pi's own pipeline: prepareArguments → structuredClone → Value.Convert → schema check → execute. */
    async invokeAsPi(raw: unknown): Promise<{piRejected: true; errors: string[]; ghWrites: number} | (Invocation & {piRejected: false})> {
      const prepared = tool.prepareArguments ? tool.prepareArguments(raw) : raw;
      let args: unknown;
      try { args = validateToolArguments(tool as never, {type: 'toolCall', id: 'pi', name: tool.name, arguments: prepared} as never); }
      catch (e) { return {piRejected: true, errors: [(e as Error).message], ghWrites: 0}; }
      return {...await this.invoke(args), piRejected: false};
    },
    dispose: () => rm(home, {recursive: true, force: true}),
  };
}
