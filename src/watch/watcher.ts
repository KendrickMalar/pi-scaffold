// Background watch of the child stage sessions this Pi session handed off. One timer per session, running only while the
// registry holds watches this session owns; each check is observe → decide → act. Spec: Issue #36.
// The child is observed and continued through kec-orb-tool (state / msg send), never through a terminal multiplexer.
import {isDeepStrictEqual} from 'node:util';
import type {KecOrbToolPort, StateEntry} from '../handoff/kec-orb-tool-client.js';
import {CHECK_INTERVAL_MS, MAX_AUTO_CONTINUE, decide, noticeHead, type NoticeLevel, type Observation, type WatchEntry, type WatchProgress} from './decide.js';
import type {WatchRecord, WatchRegistry} from './registry.js';
import type {TailResult} from './session-tail.js';

export type WatchTool = Pick<KecOrbToolPort, 'state' | 'msgSend'>;
export interface WatcherDeps {
  ownerSessionId: string;
  registry: WatchRegistry;
  tool: WatchTool;
  readTail(entry: WatchEntry): Promise<TailResult>;
  notify(text: string, level: NoticeLevel): void;
  now(): number;
  intervalMs?: number;
  setInterval?(fn: () => void, ms: number): unknown;
  clearInterval?(handle: unknown): void;
}

/** JSON drops undefined fields, so `{a: undefined}` and `{}` are the same saved progress. */
const stripUndefined = (p: WatchProgress) => Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined));

export class StageWatcher {
  private timer: unknown;
  private running = false;
  private corruptNotified = false;
  private registryNotified = false;
  /** Watches whose terminal notice (gone/exited/replaced) was shown; a failing remove must not repeat it every check. */
  private readonly ended = new Set<string>();
  constructor(private readonly deps: WatcherDeps) {}

  get active(): boolean { return this.timer !== undefined; }
  /** Registers a handed-off child (idempotent) and makes sure the timer runs. */
  async add(entry: WatchEntry): Promise<void> { await this.deps.registry.upsert(entry); this.ensureTimer(); }
  /** session_start: restart the timer when this session still owns watches. */
  async resume(): Promise<void> { if ((await this.owned()).length) this.ensureTimer(); }
  stop(): void {
    if (this.timer === undefined) return;
    if (this.deps.clearInterval) this.deps.clearInterval(this.timer); else clearInterval(this.timer as ReturnType<typeof setInterval>);
    this.timer = undefined;
  }

  private ensureTimer(): void {
    if (this.timer !== undefined) return;
    const fn = () => { void this.tick().catch(() => undefined); };
    const ms = this.deps.intervalMs ?? CHECK_INTERVAL_MS;
    const handle = this.deps.setInterval ? this.deps.setInterval(fn, ms) : setInterval(fn, ms);
    (handle as {unref?: () => void}).unref?.();
    this.timer = handle;
  }

  private async owned(): Promise<WatchRecord[]> {
    const {records, corrupt} = await this.deps.registry.load();
    if (corrupt && !this.corruptNotified) { this.corruptNotified = true; this.deps.notify('deterministic-scaffold: 監視台帳に読めない項目があったため、読み飛ばしました。', 'warning'); }
    return records.filter(r => r.entry.ownerSessionId === this.deps.ownerSessionId);
  }

  /** One check of every owned watch. A check still running makes this one a no-op. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const records = await this.owned();
      if (!records.length) { this.stop(); return; }
      for (const record of records) {
        // One broken watch must not stop the others; the next check retries it.
        try { await this.check(record); }
        catch (e) {
          if (!this.registryNotified) { this.registryNotified = true; this.deps.notify(`deterministic-scaffold: 監視台帳を更新できませんでした（${(e as Error).message}）。次回の確認で再試行します。`, 'warning'); }
        }
      }
    } finally { this.running = false; }
  }

  /** Reads the child's life state from kec-orb-tool. A failed read is `unclear`; the next check asks again. */
  private async observe(entry: WatchEntry): Promise<Observation> {
    let reply;
    try { reply = await this.deps.tool.state([entry.fqn]); } catch (e) { return {kind: 'unclear', reason: (e as Error).message}; }
    if (reply.missing.includes(entry.fqn)) return {kind: 'gone'};
    const found: StateEntry | undefined = reply.entries.find(x => x.fqn === entry.fqn);
    if (!found) return {kind: 'unclear', reason: 'no-state'};
    switch (found.state) {
      case 'gone': return {kind: 'gone'};
      case 'working': return {kind: 'working'};
      case 'blocked': return {kind: 'blocked'};
      case 'idle': case 'done': return {kind: 'idle', tail: await this.deps.readTail(entry), sessionConfirmed: true};
      default: return {kind: 'unclear', reason: `status-${found.state}`};
    }
  }

  private async check(record: WatchRecord): Promise<void> {
    const {entry} = record;
    const key = `${entry.fqn}\u0000${entry.targetSessionId}`;
    // Ended earlier but not yet removed: only finish the removal. Observing it again could act on a stale watch.
    if (record.progress.endedAt !== undefined || this.ended.has(key)) { await this.deps.registry.remove(entry); this.ended.delete(key); return; }
    const {actions, next} = decide(entry, record.progress, await this.observe(entry), this.deps.now());
    const ending = actions.some(a => a.type === 'stop');
    let progress: WatchProgress = next;
    for (const action of actions) {
      if (action.type === 'notify') { if (!(ending && this.ended.has(key))) this.deps.notify(action.text, action.level); }
      else if (action.type === 'stop') continue;
      else {
        // Re-check right before typing into the child: someone may have moved it on since the observation.
        const again = await this.observe(entry);
        if (again.kind !== 'idle' || !again.sessionConfirmed || again.tail.kind !== 'error' || again.tail.at !== action.errorAt) {
          // Drop the schedule too: a later error must get its own announced wait, never this one's.
          progress = {...record.progress, pendingRetryAt: undefined, pendingErrorAt: undefined};
          continue;
        }
        // Persist the count BEFORE typing: a lost save after a send could otherwise cause a second "continue".
        try { await this.deps.registry.update({entry, progress: next}); }
        catch (e) {
          if (!this.registryNotified) { this.registryNotified = true; this.deps.notify(`deterministic-scaffold: 監視台帳を更新できませんでした（${(e as Error).message}）。次回の確認で再試行します。`, 'warning'); }
          return;
        }
        record = {entry, progress: next}; // saved: compare later writes against this
        try {
          await this.deps.tool.msgSend({to: entry.fqn, text: action.text});
          this.deps.notify(`${noticeHead(entry)}: 自動で再開を送りました（${next.retryCount}/${MAX_AUTO_CONTINUE}回目）。`, 'info');
        } catch (e) {
          // Possibly typed already: count it and do not resend now (a double "continue" is worse than a missed one).
          this.deps.notify(`${noticeHead(entry)}: 再開の送信を確認できませんでした（${(e as Error).message}）。この回は再送しません。`, 'warning');
        }
      }
    }
    if (ending) {
      this.ended.add(key);
      // Mark it ended (schedule already cleared) before removing: if the removal fails, the record that stays behind
      // can never be acted on, not even by a restarted parent. A failed mark is covered by `ended` for this process.
      try { await this.deps.registry.update({entry, progress: {...progress, endedAt: this.deps.now()}}); } catch { /* the removal below reports */ }
      await this.deps.registry.remove(entry);
      this.ended.delete(key);
      return;
    }
    if (!isDeepStrictEqual(stripUndefined(progress), stripUndefined(record.progress))) await this.deps.registry.update({entry, progress});
  }
}
