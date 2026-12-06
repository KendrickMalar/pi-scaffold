// Reads an Epic's state and Stage label through gh (read-only). More than one Stage label is never guessed.
import {execFile} from 'node:child_process';
import type {EpicObservation} from './types.js';

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const parse = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };

/** `gh issue view --json state,labels`. More than one Stage label is never guessed. */
export function parseEpic(text: string): EpicObservation {
  const v = parse(text);
  if (!isRec(v) || typeof v.state !== 'string' || !Array.isArray(v.labels)) return 'unknown';
  const stages = v.labels.filter(isRec).map(l => l.name).filter((n): n is string => typeof n === 'string' && n.startsWith('Stage: '));
  if (stages.length > 1) return 'unknown';
  return {...(stages[0] ? {stageLabel: stages[0]} : {}), closed: v.state.toUpperCase() === 'CLOSED'};
}

function exec(bin: string, args: string[], env: Record<string, string>, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => execFile(bin, args, {env, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, shell: false}, (error, stdout, stderr) => {
    if (error) reject(new Error(`${bin} ${args.slice(0, 3).join(' ')} failed: ${String(stderr).trim().slice(0, 200) || error.message}`));
    else resolve(String(stdout));
  }));
}
const baseEnv = (): Record<string, string> => ({PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '', LANG: 'C.UTF-8'});

export function createGhEpicReader(options: {bin?: string; timeoutMs?: number} = {}): (repo: string, issue: number) => Promise<EpicObservation> {
  return async (repo, issue) => {
    try { return parseEpic(await exec(options.bin ?? 'gh', ['issue', 'view', String(issue), '--repo', repo, '--json', 'state,labels'], {...baseEnv(), ...(process.env.GH_CONFIG_DIR ? {GH_CONFIG_DIR: process.env.GH_CONFIG_DIR} : {}), ...(process.env.GH_TOKEN ? {GH_TOKEN: process.env.GH_TOKEN} : {})}, options.timeoutMs ?? 20_000)); }
    catch { return 'unknown'; }
  };
}
