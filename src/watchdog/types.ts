// Shapes shared by the scaffold-watchdog: one Target per stage session it watches, what one tick saw of it, and
// what the watchdog remembers between ticks. Spec: ai-secretary docs/superpowers/plans/2026-10-18-scaffold-autonomy-W3.md
import {INITIAL_PROGRESS, type WatchProgress} from '../watch/decide.js';
import type {TailResult} from '../watch/session-tail.js';

export type AgentKind = 'pi' | 'claude';
export type TargetStage = 'specification' | 'basic-design' | 'implementation' | 'verification';

/**
 * One stage session the watchdog watches. `fqn` is its sovereign name, and it is the key. A session known only by its
 * name has no repo and no cwd: it is observed and nudged, never relaunched.
 */
export interface Target {
  key: string;
  fqn: string;
  agent: AgentKind;
  /** Undefined for a session known only by its name. */
  repo?: string;
  epicIssue: number;
  targetStage: TargetStage;
  /** Empty for a session known only by its name (nothing to relaunch it in). */
  cwd: string;
  /** The conversation the stage runs in: the `--resume` target when the stage is relaunched. */
  sessionId: string;
  /** When the receiver confirmed the handoff (ready.json `at`), ms. Only a handoff record has one. */
  handoffAt?: number;
  /** The Profile the stage runs in (packet.json `profileId`), when it is not the default developer one. */
  profileId?: string;
  /** Pi only: the agent directory of the scaffold dir the handoff was found in (~/.pi/agent or ~/.pi/agent-<account>). */
  agentDir?: string;
  /** The session that handed off (watches.json); its in-process watcher handles transient errors while it is alive. */
  ownerSessionId?: string;
  /** The sovereign name of that session, when the handoff recorded it. */
  ownerFqn?: string;
}

/** One pi-subagents async run (its status.json). `sessionId` is the owning conversation's session file. */
export interface ChildRun { id: string; state: string; sessionId: string; lastUpdate?: number; endedAt?: number; pidAlive?: boolean }

export type EpicObservation = 'unknown' | {stageLabel?: string; closed: boolean};

export type PaneObservation =
  /** The stage session is gone. `place` is where it ran: a host relaunch is possible, a box stage is only reported. */
  | {kind: 'gone'; place: 'host' | 'box'}
  | {kind: 'agent'; status: string; revision: number; sessionPath?: string; tail?: TailResult;
    /** Pi only, read when idle/done: the async subagent runs this conversation started. */
    children?: ChildRun[]};

export interface TargetObservation { epic: EpicObservation; pane: PaneObservation; ownerAlive: boolean }

export interface TargetState {
  lastRevision?: number; revisionChangedAt?: number;
  /** "Continue" prompts sent in this stage, and for the current stop (`stopKey`). */
  nudges: number; stopKey?: string; stopNudges: number; lastNudgeAt?: number;
  relaunches: number; lastRelaunchAt?: number;
  /** Progress of the transient-error retry, kept in deterministic-scaffold's own decide() format. */
  watch: WatchProgress;
  loggedKey?: string;
  retired?: boolean;
  /** Why it was retired. A `retired` without one was written by the old rule and is judged again. */
  retiredReason?: 'closed' | 'later';
  /** The Epic label last logged as `stage-not-yet` / `stage-unknown` (`''` = unlabelled), so each is logged once. */
  stageLabelLogged?: string;
}
export const initialTargetState = (): TargetState => ({nudges: 0, stopNudges: 0, relaunches: 0, watch: {...INITIAL_PROGRESS}});

export type WatchdogAction =
  | {type: 'log'; event: string; detail?: string}
  /** Sent only if the session still shows `revision` and is idle or done right before sending. */
  | {type: 'nudge'; fqn: string; text: string; revision: number}
  /** Starts the stage again as a host session that resumes its conversation. */
  | {type: 'relaunch'; fqn: string; name: string; agent: AgentKind; cwd: string; sessionId: string; profileId?: string}
  /** A keyed notice: the tool drops a repeat of the same key within its window. */
  | {type: 'notify'; key: string; title: string; body: string};
