// kec-orb-tool 経由で子のエージェントを起こす・状態を読む・話す（shell を通さず、引数は配列で渡す）。
// herdr は呼ばない。子プロセスへ渡す環境は allowlist だけ（KEC_ORB_・HERDR_ で始まる名前と基本の変数）。
import {execFile} from 'node:child_process';
import {LIMITS} from '../core/contracts.js';

export type LifeState = 'working' | 'idle' | 'done' | 'blocked' | 'unknown' | 'gone';
export type NameKind = 'sovereign' | 'oracle' | 'human' | 'topic';

/**
 * not-started: 実行されていない（確実に効いていない）。
 * failed: 失敗が確定した（読み取り系、または spawn の名前の重なり 73）。
 * unknown: 効いたかもしれない（spawn・msg send の失敗・時間切れ）。
 */
export class KecOrbToolError extends Error {
  constructor(readonly kind: 'not-started' | 'failed' | 'unknown', message: string, readonly exitCode?: number) {
    super(message);
  }
}

export interface SpawnResult { fqn: string; mac?: string; place?: string }

export interface StateEntry {
  fqn: string;
  state: LifeState;
  seq: number;
  changedAt: string;
  place: string;
  session?: string;
  pane?: string;
  unreadableSince?: string;
}

export interface StateResult { entries: StateEntry[]; missing: string[]; errors: string[] }

export interface NameEntry {
  fqn: string;
  kind: NameKind;
  mac?: string;
  crew?: string;
  leaf: string;
  parent?: string;
}

export interface KecOrbToolPort {
  /** `kec-orb-tool spawn <args…>`。stdin があれば標準入力へ書く（args に `--stdin` を含めること）。標準出力の fqn=・mac=・place= を読む。 */
  spawn(args: readonly string[], stdin?: string): Promise<SpawnResult>;
  /** `kec-orb-tool state --json [<fqn>…]`。失敗は KecOrbToolError('failed')。 */
  state(fqns?: readonly string[]): Promise<StateResult>;
  /** `kec-orb-tool name list [--kind K] --json`。 */
  nameList(o?: {kind?: NameKind}): Promise<NameEntry[]>;
  /** `kec-orb-tool name whoami` の1行目。失敗・空は null（投げない）。 */
  nameWhoami(): Promise<string | null>;
  /** `kec-orb-tool msg send <to> --kind notice [--as <人>] --stdin`。 */
  msgSend(o: {to: string; text: string; as?: string}): Promise<void>;
  /** `kec-orb-tool notify --title T --body B [--key K]`。 */
  notify(o: {title: string; body: string; key?: string}): Promise<void>;
}

export type KecOrbToolClient = KecOrbToolPort;

export interface KecOrbToolClientOptions {
  /** 実行ファイル。既定は環境変数 SCAFFOLD_KEC_ORB_TOOL、無ければ `kec-orb-tool`。 */
  bin?: string;
  timeoutMs?: number;
  /** 子へ渡す環境の出どころ。既定は process.env。 */
  env?: Record<string, string | undefined>;
}

const ALLOWED_ENV_NAMES = new Set(['PATH', 'HOME', 'LANG', 'TMPDIR', 'USER']);
const MAX_BUFFER = 16 * 1024 * 1024;

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** 子へ渡す環境。基本の変数と KEC_ORB_・HERDR_ で始まる名前だけを通す。 */
export function childEnv(source: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (ALLOWED_ENV_NAMES.has(name) || name.startsWith('KEC_ORB_') || name.startsWith('HERDR_')) out[name] = value;
  }
  out.PATH ??= '/usr/bin:/bin';
  out.LANG ??= 'C.UTF-8';
  return out;
}

interface RunOutcome {
  stdout: string;
  /** 終了コード。シグナルなどで終了コードが無いときは null。 */
  code: number | null;
  timedOut: boolean;
  notStarted: boolean;
}

// 実行は失敗しても投げず、結果を返す。分類は呼び出し側が操作ごとに決める。
function runOnce(bin: string, args: readonly string[], opts: {env: Record<string, string>; timeoutMs: number; stdin: string}): Promise<RunOutcome> {
  return new Promise(resolve => {
    const child = execFile(bin, [...args], {env: opts.env, timeout: opts.timeoutMs, maxBuffer: MAX_BUFFER, shell: false}, (error, stdout) => {
      const out = String(stdout);
      if (!error) return resolve({stdout: out, code: 0, timedOut: false, notStarted: false});
      const e = error as NodeJS.ErrnoException & {killed?: boolean};
      if (e.code === 'ENOENT' || e.code === 'EACCES') return resolve({stdout: out, code: null, timedOut: false, notStarted: true});
      if (e.killed) return resolve({stdout: out, code: null, timedOut: true, notStarted: false});
      resolve({stdout: out, code: typeof e.code === 'number' ? e.code : null, timedOut: false, notStarted: false});
    });
    // 子が標準入力を読まずに終わっても EPIPE で落とさない。
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(opts.stdin);
  });
}

function keyValues(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const eq = line.indexOf('=');
    if (eq > 0) map.set(line.slice(0, eq), line.slice(eq + 1));
  }
  return map;
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new KecOrbToolError('failed', `kec-orb-tool ${what} printed unreadable output.`);
  }
}

export function createKecOrbToolClient(options: KecOrbToolClientOptions = {}): KecOrbToolClient {
  const source = options.env ?? process.env;
  const bin = options.bin ?? source.SCAFFOLD_KEC_ORB_TOOL ?? 'kec-orb-tool';
  const env = childEnv(source);
  const timeoutMs = options.timeoutMs ?? LIMITS.callTimeoutMs;
  const exec = (args: readonly string[], stdin = '') => runOnce(bin, args, {env, timeoutMs, stdin});

  // 読み取り系: 起動できない・失敗・時間切れは failed。
  const readOrFail = (r: RunOutcome, what: string): string => {
    if (r.notStarted) throw new KecOrbToolError('not-started', 'kec-orb-tool is not installed.');
    if (r.timedOut) throw new KecOrbToolError('failed', `kec-orb-tool ${what} did not finish in time.`);
    if (r.code !== 0) throw new KecOrbToolError('failed', `kec-orb-tool ${what} failed (exit ${r.code}).`, r.code ?? undefined);
    return r.stdout;
  };

  return {
    async spawn(args, stdin) {
      const r = await exec(['spawn', ...args], stdin ?? '');
      if (r.notStarted) throw new KecOrbToolError('not-started', 'kec-orb-tool is not installed.');
      if (r.timedOut) throw new KecOrbToolError('unknown', 'kec-orb-tool spawn did not finish in time; the result is unknown.');
      if (r.code === 73) throw new KecOrbToolError('failed', 'kec-orb-tool spawn: the name is already in use (73).', 73);
      if (r.code !== 0) throw new KecOrbToolError('unknown', `kec-orb-tool spawn did not confirm (exit ${r.code}).`, r.code ?? undefined);
      const kv = keyValues(r.stdout);
      const fqn = kv.get('fqn');
      if (!fqn) throw new KecOrbToolError('unknown', 'kec-orb-tool spawn printed no fqn; the result is unknown.');
      const mac = kv.get('mac');
      const place = kv.get('place');
      return {fqn, ...(mac ? {mac} : {}), ...(place ? {place} : {})};
    },

    async state(fqns) {
      const text = readOrFail(await exec(['state', '--json', ...(fqns ?? [])]), 'state');
      const v = parseJson(text, 'state');
      if (!isRec(v) || !Array.isArray(v.entries) || !Array.isArray(v.missing) || !Array.isArray(v.errors)) {
        throw new KecOrbToolError('failed', 'kec-orb-tool state returned an unexpected answer.');
      }
      return {entries: v.entries as StateEntry[], missing: v.missing as string[], errors: v.errors as string[]};
    },

    async nameList(o) {
      const args = ['name', 'list', ...(o?.kind ? ['--kind', o.kind] : []), '--json'];
      const v = parseJson(readOrFail(await exec(args), 'name list'), 'name list');
      if (!Array.isArray(v)) throw new KecOrbToolError('failed', 'kec-orb-tool name list returned an unexpected answer.');
      return v as NameEntry[];
    },

    async nameWhoami() {
      const r = await exec(['name', 'whoami']);
      if (r.notStarted || r.timedOut || r.code !== 0) return null;
      const first = r.stdout.split('\n')[0]?.trim() ?? '';
      return first === '' ? null : first;
    },

    async msgSend(o) {
      const args = ['msg', 'send', o.to, '--kind', 'notice', ...(o.as ? ['--as', o.as] : []), '--stdin'];
      const r = await exec(args, o.text);
      if (r.notStarted) throw new KecOrbToolError('not-started', 'kec-orb-tool is not installed.');
      if (r.timedOut) throw new KecOrbToolError('unknown', 'kec-orb-tool msg send did not finish in time; the result is unknown.');
      if (r.code !== 0) throw new KecOrbToolError('unknown', `kec-orb-tool msg send did not confirm (exit ${r.code}).`, r.code ?? undefined);
    },

    async notify(o) {
      const args = ['notify', '--title', o.title, '--body', o.body, ...(o.key ? ['--key', o.key] : [])];
      readOrFail(await exec(args), 'notify');
    },
  };
}
