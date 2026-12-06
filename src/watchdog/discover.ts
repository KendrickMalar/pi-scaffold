// Finds the stage sessions to watch from two sources. scaffold's handoff records say which Epic and stage a handoff
// started (packet.json) and which session received it (ready.json). The sovereign names of running stage sessions
// (leaf <stage>-e<N>) cover a stage whose handoff record is missing, but only for an Epic no handoff record names.
// Read-only; anything malformed is skipped, never guessed.
import {readdir, readFile} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';
import type {Fleet} from './fleet.js';
import type {NameEntry} from '../handoff/kec-orb-tool-client.js';
import type {AgentKind, Target, TargetStage} from './types.js';
import {isScaffoldProfile} from '../handoff/profiles.js';
import {accountOfAgentDir} from '../core/browser-account.js';

export interface StateRoot { /** A scaffold dir, e.g. ~/.pi/agent/deterministic-scaffold */ dir: string; agent: AgentKind }
/** Pi only: the agent directory a scaffold dir belongs to (…/.pi/agent or agent-<account>, then /deterministic-scaffold), so a relaunch keeps its account. */
export function agentDirOfRoot(root: StateRoot): string | undefined {
  return root.agent === 'pi' && basename(root.dir) === 'deterministic-scaffold' && accountOfAgentDir(dirname(root.dir)) ? dirname(root.dir) : undefined;
}
/** Handoffs older than this are not watched: an Epic left that long is not a stop to recover. */
export const MAX_HANDOFF_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const STAGES: readonly TargetStage[] = ['specification', 'basic-design', 'implementation', 'verification'];

/** A stage session's sovereign leaf: <stage>-e<N>, then optionally a relaunch count (-r<n>) and a short hash. */
const STAGE_NAME = /^(spec|design|impl|verify)-e(\d+)(?:-r\d+)?(?:-[0-9a-f]{4})?$/;
const STAGE_OF_WORD = new Map<string, TargetStage>([['spec', 'specification'], ['design', 'basic-design'], ['impl', 'implementation'], ['verify', 'verification']]);

interface StageName { fqn: string; targetStage: TargetStage; epicIssue: number }
/** The stage sessions among the sovereign names. Other kinds and other leaves are dropped. */
export function stageNamesOf(names: NameEntry[]): StageName[] {
  return names.flatMap(n => {
    if (n.kind !== 'sovereign') return [];
    const m = STAGE_NAME.exec(n.leaf);
    const stage = m?.[1] ? STAGE_OF_WORD.get(m[1]) : undefined;
    return m?.[2] && stage ? [{fqn: n.fqn, targetStage: stage, epicIssue: Number(m[2])}] : [];
  });
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
async function json(path: string): Promise<unknown> { try { return JSON.parse(await readFile(path, 'utf8')); } catch { return undefined; } }
async function dirs(path: string): Promise<string[]> {
  try { return (await readdir(path, {withFileTypes: true})).filter(d => d.isDirectory()).map(d => d.name); } catch { return []; }
}

async function owners(dir: string): Promise<Map<string, {ownerSessionId: string; ownerFqn?: string}>> {
  const raw = await json(join(dir, 'state', 'watches.json'));
  const map = new Map<string, {ownerSessionId: string; ownerFqn?: string}>();
  if (!isRec(raw) || !Array.isArray(raw.watches)) return map;
  for (const w of raw.watches) {
    if (!isRec(w) || !isRec(w.entry)) continue;
    const e = w.entry;
    if (typeof e.targetSessionId === 'string' && typeof e.ownerSessionId === 'string') {
      map.set(e.targetSessionId, {ownerSessionId: e.ownerSessionId, ...(typeof e.ownerFqn === 'string' ? {ownerFqn: e.ownerFqn} : {})});
    }
  }
  return map;
}

export async function discoverTargets(roots: StateRoot[], now: number, fleet: Fleet): Promise<Target[]> {
  const stageNames = await fleet.names().then(stageNamesOf, (): StageName[] => []);
  const found = new Map<string, {target: Target; at: number}>();
  /** Epics that some handoff record names: a name-only stage is not added for them (its records decide). */
  const handedEpics = new Set<number>();
  const offer = (target: Target, at: number) => {
    const prev = found.get(target.fqn);
    if (!prev || prev.at < at) found.set(target.fqn, {target, at});
  };
  for (const root of roots) {
    const owner = await owners(root.dir), agentDir = agentDirOfRoot(root);
    const state = join(root.dir, 'state');
    for (const repo of await dirs(state)) for (const wf of await dirs(join(state, repo))) {
      const handoffs = join(state, repo, wf, 'handoff');
      for (const op of await dirs(handoffs)) {
        const p = await json(join(handoffs, op, 'packet.json')), r = await json(join(handoffs, op, 'ready.json'));
        if (!isRec(p) || !isRec(r) || r.phase !== 'receiver-ready' || typeof r.sessionId !== 'string' || typeof r.at !== 'string') continue;
        if (typeof p.repo !== 'string' || !Number.isInteger(p.epicIssue) || typeof p.cwd !== 'string' || !STAGES.includes(p.targetStage as TargetStage)) continue;
        const epicIssue = p.epicIssue as number, targetStage = p.targetStage as TargetStage;
        handedEpics.add(epicIssue);
        const at = Date.parse(r.at);
        if (!Number.isFinite(at) || now - at > MAX_HANDOFF_AGE_MS) continue;
        // A ready.json without an fqn takes the one stage name of its stage and Epic; several are never guessed.
        const named = stageNames.filter(s => s.targetStage === targetStage && s.epicIssue === epicIssue);
        const fqn = typeof r.fqn === 'string' ? r.fqn : named.length === 1 ? named[0]!.fqn : undefined;
        if (!fqn) continue;
        const sessionId = r.sessionId, own = owner.get(sessionId);
        offer({
          key: fqn, fqn, agent: root.agent, repo: p.repo, epicIssue, targetStage, cwd: p.cwd, sessionId, handoffAt: at,
          ...(own ? {ownerSessionId: own.ownerSessionId, ...(own.ownerFqn ? {ownerFqn: own.ownerFqn} : {})} : {}),
          ...(agentDir ? {agentDir} : {}),
          ...(isScaffoldProfile(p.profileId as string) && p.profileId !== 'developer' ? {profileId: p.profileId as string} : {}),
        }, at);
      }
    }
  }
  // A stage session known only by its name: watched and nudged, but with no repo, no cwd, and no Epic read.
  for (const s of stageNames) {
    if (found.has(s.fqn) || handedEpics.has(s.epicIssue)) continue;
    found.set(s.fqn, {target: {key: s.fqn, fqn: s.fqn, agent: 'claude', epicIssue: s.epicIssue, targetStage: s.targetStage, cwd: '', sessionId: s.fqn}, at: Number.NEGATIVE_INFINITY});
  }
  return [...found.values()].map(v => v.target);
}
