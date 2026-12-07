// One scaffold-watchdog tick: discover targets → read their lifecycle states (one kec-orb-tool read per tick) → plan →
// act → save. Everything it does is appended to the log as JSON Lines; nothing is notified except a keyed notice for a
// box stage that is gone. Run by launchd every minute with --once.
import {appendFile, mkdir, readFile, rename, rmdir, stat, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {accountOfAgentDir} from '../core/browser-account.js';
import {stageLabelName} from '../core/label-policy.js';
import type {StateEntry, StateResult} from '../handoff/kec-orb-tool-client.js';
import {findSessionFile} from '../watch/session-file.js';
import type {TailResult} from '../watch/session-tail.js';
import {discoverTargets, type StateRoot} from './discover.js';
import type {Fleet} from './fleet.js';
import {planTarget} from './plan.js';
import {initialTargetState, type ChildRun, type EpicObservation, type PaneObservation, type Target, type TargetState, type WatchdogAction} from './types.js';

export interface WatchdogDeps {
  roots: StateRoot[];
  fleet: Fleet;
  epic(repo: string, issue: number): Promise<EpicObservation>;
  readTail(sessionPath: string): Promise<TailResult>;
  statePath: string;
  logPath: string;
  now(): number;
  /** The environment the nudge's account is read from (SCAFFOLD_WATCHDOG_ACCOUNT). */
  env: NodeJS.ProcessEnv;
  /**
   * Decides and logs only: nothing is sent, spawned or notified. The live state file is read but never written; the
   * dry run keeps its own memory beside it (`<statePath>.dry-run`), so it can share a machine with the running watchdog.
   */
  dryRun?: boolean;
  /** Runs pi-subagents' stale-run reconcile; returns its stdout. */
  reconcile?(): Promise<string>;
  /** Free bytes on the home volume. */
  diskFree?(): Promise<number | undefined>;
  /** Every pi-subagents async run; read at most once a tick. */
  childRuns?(): Promise<ChildRun[]>;
}

/** A lock older than this belongs to a run that died; it is taken over. */
export const STALE_LOCK_MS = 10 * 60_000;
interface SavedState { version: 1; targets: Record<string, TargetState> }

async function loadState(path: string): Promise<Record<string, TargetState>> {
  try {
    const v = JSON.parse(await readFile(path, 'utf8')) as SavedState;
    return v && v.version === 1 && typeof v.targets === 'object' && v.targets ? v.targets : {};
  } catch { return {}; }
}
async function saveState(path: string, targets: Record<string, TargetState>): Promise<void> {
  await mkdir(dirname(path), {recursive: true});
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify({version: 1, targets} satisfies SavedState, null, 2)}\n`);
  await rename(tmp, path);
}

async function lock(path: string, now: number): Promise<boolean> {
  await mkdir(dirname(path), {recursive: true});
  try { await mkdir(path); return true; }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    try { if (now - (await stat(path)).mtimeMs < STALE_LOCK_MS) return false; } catch { return false; }
    await rmdir(path).catch(() => undefined);
    try { await mkdir(path); return true; } catch { return false; }
  }
}

const parseOutput = (text: string): unknown => { try { return JSON.parse(text); } catch { return text.trim().slice(0, 2000); } };

export async function runOnce(deps: WatchdogDeps): Promise<'ran' | 'locked'> {
  const lockPath = `${statePathOf(deps)}.lock`;
  if (!await lock(lockPath, deps.now())) return 'locked';
  await mkdir(dirname(deps.logPath), {recursive: true});
  const lines: string[] = [];
  const log = (event: string, fields: Record<string, unknown> = {}) => { lines.push(JSON.stringify({at: new Date(deps.now()).toISOString(), event, ...fields})); };
  try {
    await tick(deps, log);
  } catch (e) {
    log('tick-error', {error: (e as Error).message});
  } finally {
    await appendFile(deps.logPath, lines.length ? `${lines.join('\n')}\n` : '').catch(() => undefined);
    await rmdir(lockPath).catch(() => undefined);
  }
  return 'ran';
}

const statePathOf = (deps: WatchdogDeps) => deps.dryRun ? `${deps.statePath}.dry-run` : deps.statePath;
const exists = (path: string) => stat(path).then(() => true, () => false);

type Log = (event: string, fields?: Record<string, unknown>) => void;

async function tick(deps: WatchdogDeps, log: Log): Promise<void> {
  const now = deps.now();
  if (deps.diskFree) log('disk', {freeBytes: await deps.diskFree().catch(() => undefined)});
  if (deps.reconcile) {
    try { log('subagents-reconcile', {output: parseOutput(await deps.reconcile())}); }
    catch (e) { log('subagents-reconcile-error', {error: (e as Error).message}); }
  }

  const own = statePathOf(deps);
  const saved = deps.dryRun && !await exists(own) ? await loadState(deps.statePath) : await loadState(own);
  const targets = await discoverTargets(deps.roots, now, deps.fleet);
  // A `retired` without a reason came from the old rule and is judged again.
  const active = targets.filter(t => !(saved[t.key]?.retired && saved[t.key]?.retiredReason));
  const next: Record<string, TargetState> = {};
  for (const t of targets) if (saved[t.key]) next[t.key] = saved[t.key]!;

  if (active.length) await watch(deps, log, active, next, now);
  await saveState(own, next);
}

/** What one tick's state read says about one fqn: an entry, gone (missing, or reported gone), or not read at all. */
type Read = {kind: 'entry'; entry: StateEntry} | {kind: 'gone'} | {kind: 'unread'};

async function watch(deps: WatchdogDeps, log: Log, active: Target[], next: Record<string, TargetState>, now: number): Promise<void> {
  // One read covers every stage; the owner of a handoff is read in the same call, to know whether it is alive.
  const fqns = [...new Set(active.flatMap(t => t.ownerFqn ? [t.fqn, t.ownerFqn] : [t.fqn]))];
  let read: StateResult;
  try { read = await deps.fleet.state(fqns); }
  catch (e) { log('state-error', {error: (e as Error).message}); return; }
  if (read.errors.length) log('state-errors', {errors: read.errors});
  const entries = new Map<string, StateEntry>(read.entries.map(e => [e.fqn, e]));
  const missing = new Set(read.missing);
  const readOf = (fqn: string): Read => {
    const e = entries.get(fqn);
    if (e && e.state !== 'gone') return {kind: 'entry', entry: e};
    if (e || missing.has(fqn)) return {kind: 'gone'};
    return {kind: 'unread'};
  };

  let childRuns: Promise<ChildRun[]> | undefined;
  const children = (): Promise<ChildRun[]> => childRuns ??= (deps.childRuns?.() ?? Promise.resolve([])).catch((e: Error) => { log('subagents-read-error', {error: e.message}); return []; });
  const epics = new Map<string, Promise<EpicObservation>>();
  /** A session known only by its name has no repo, so its Epic is not read: its own stage is taken as the label. */
  const epicOf = (t: Target): Promise<EpicObservation> => {
    if (t.repo === undefined) return Promise.resolve({closed: false, stageLabel: stageLabelName(t.targetStage)});
    const key = `${t.repo}#${t.epicIssue}`;
    if (!epics.has(key)) epics.set(key, deps.epic(t.repo, t.epicIssue));
    return epics.get(key)!;
  };

  for (const target of active) {
    const state = next[target.key] ?? initialTargetState();
    const r = readOf(target.fqn);
    if (r.kind === 'unread') { log('state-unread', whoOf(target)); continue; }
    const pane = await observe(deps, target, r.kind === 'entry' ? r.entry : undefined, children);
    const ownerAlive = target.ownerFqn !== undefined && readOf(target.ownerFqn).kind === 'entry';
    const planned = planTarget(target, {epic: await epicOf(target), pane, ownerAlive}, state, now);
    next[target.key] = planned.next;
    for (const action of planned.actions) await act(deps, target, action, log);
  }
}

/** The pane as this tick sees it. Pi's transcript is read only for an idle or done session that has one. */
async function observe(deps: WatchdogDeps, target: Target, entry: StateEntry | undefined, children: () => Promise<ChildRun[]>): Promise<PaneObservation> {
  if (!entry) return {kind: 'gone', place: placeOf(target.fqn)};
  const idle = entry.state === 'idle' || entry.state === 'done';
  const sessionPath = idle && target.agentDir !== undefined ? await findSessionFile(join(target.agentDir, 'sessions'), target.sessionId) : undefined;
  const tail = sessionPath ? await deps.readTail(sessionPath) : undefined;
  // Claude's children are Agent-tool children, not pi-subagents runs: only a Pi conversation has a file to match.
  const own = sessionPath ? (await children()).filter(c => c.sessionId === sessionPath) : undefined;
  return {kind: 'agent', status: entry.state, revision: entry.seq, ...(sessionPath ? {sessionPath} : {}), ...(tail ? {tail} : {}), ...(own ? {children: own} : {})};
}

const placeOf = (fqn: string): 'host' | 'box' => (fqn.split('.')[2] === 'host' ? 'host' : 'box');
const whoOf = (target: Target) => ({target: target.key, fqn: target.fqn, agent: target.agent, repo: target.repo, epic: target.epicIssue, stage: target.targetStage});
/** The account a nudge goes as and a relaunch runs in: SCAFFOLD_WATCHDOG_ACCOUNT, else the agent directory's, else kuno. */
const accountOf = (target: Target, env: NodeJS.ProcessEnv): string => env.SCAFFOLD_WATCHDOG_ACCOUNT || accountOfAgentDir(target.agentDir) || 'kuno';

async function act(deps: WatchdogDeps, target: Target, action: WatchdogAction, log: Log): Promise<void> {
  const who = whoOf(target);
  if (action.type === 'log') { log(action.event, {...who, ...(action.detail !== undefined ? {detail: action.detail} : {})}); return; }
  if (deps.dryRun) { log('dry-run', {...who, action: action.type}); return; }

  if (action.type === 'nudge') {
    // Re-read just before sending: the nudge goes only if the session still shows the revision it was seen at.
    const now = await readEntry(deps, action.fqn);
    if (!now || now.seq !== action.revision || (now.state !== 'idle' && now.state !== 'done')) {
      log('prompt-skipped', {...who, reason: 'pane changed before sending'});
      return;
    }
    try { await deps.fleet.msgSend({to: action.fqn, text: action.text, as: `human.${accountOf(target, deps.env)}`}); log('prompted', who); }
    catch (e) { log('prompt-error', {...who, error: (e as Error).message}); }
    return;
  }

  if (action.type === 'relaunch') {
    const current = await deps.fleet.state([action.fqn]).catch(() => undefined);
    if (!current) { log('relaunch-skipped', {...who, reason: 'state unreadable before relaunch'}); return; }
    if (current.entries.some(e => e.fqn === action.fqn && e.state !== 'gone')) { log('relaunch-skipped', {...who, reason: 'stage is back before relaunch'}); return; }
    const args = ['--agent', action.agent, '--in', 'host', '--cwd', action.cwd, '--name', action.name, '--resume', action.sessionId, '--prompt', 'none',
      ...(action.profileId ? ['--profile', action.profileId] : []), '--account', accountOf(target, deps.env)];
    try { await deps.fleet.spawn(args); log('relaunched', {...who, args}); }
    catch (e) { log('relaunch-error', {...who, error: (e as Error).message}); }
    return;
  }

  try { await deps.fleet.notify({title: action.title, body: action.body, key: action.key}); log('notified', {...who, key: action.key}); }
  catch (e) { log('notify-error', {...who, error: (e as Error).message}); }
}

/** The session's entry in a fresh one-fqn read; undefined when the read fails or the fqn is not in it. */
async function readEntry(deps: WatchdogDeps, fqn: string): Promise<StateEntry | undefined> {
  const r = await deps.fleet.state([fqn]).catch(() => undefined);
  return r?.entries.find(e => e.fqn === fqn);
}
