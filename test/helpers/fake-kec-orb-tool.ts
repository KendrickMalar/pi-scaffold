// In-memory kec-orb-tool port and a fake kec-orb-tool executable for handoff/watch tests. Never calls a real kec-orb-tool.
import {chmod, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {KecOrbToolPort, NameEntry, SpawnResult, StateResult} from '../../src/handoff/kec-orb-tool-client.js';

export type FakeCall =
  | {method: 'spawn'; args: readonly string[]; stdin?: string}
  | {method: 'state'; fqns?: readonly string[]}
  | {method: 'nameList'; kind?: NameEntry['kind']}
  | {method: 'nameWhoami'}
  | {method: 'msgSend'; to: string; text: string; as?: string}
  | {method: 'notify'; title: string; body: string; key?: string};

export interface FakeKecOrbTool extends KecOrbToolPort {
  readonly calls: FakeCall[];
  /** spawn の結果のキュー（先頭から使う）。Error を入れると投げる。空なら投げる（黙って成功させない）。 */
  spawnResults: (SpawnResult | Error)[];
  /** spawn が呼ばれたとき、結果のキューを読む前に呼ぶ（偽の受け手の準備・結果の用意に使う）。 */
  onSpawn?: (args: readonly string[], stdin: string | undefined) => void | Promise<void>;
  /** state の答え。関数にすると fqns から作る。Error を入れると投げる。 */
  stateResult: StateResult | Error | ((fqns: readonly string[] | undefined) => StateResult);
  /** name list の答え。Error を入れると投げる。 */
  names: NameEntry[] | Error;
  /** name whoami の答え（null は未登録）。 */
  whoami: string | null;
  /** msg send を投げさせる。 */
  msgSendError?: Error;
  /** notify を投げさせる。 */
  notifyError?: Error;
  /** 呼び出しの記録だけ取り出す。 */
  count(method: FakeCall['method']): number;
}

export function createFakeKecOrbTool(): FakeKecOrbTool {
  const fake: FakeKecOrbTool = {
    calls: [],
    spawnResults: [],
    stateResult: {entries: [], missing: [], errors: []},
    names: [],
    whoami: null,
    count(method) {
      return fake.calls.filter(c => c.method === method).length;
    },
    async spawn(args, stdin) {
      fake.calls.push({method: 'spawn', args: [...args], ...(stdin === undefined ? {} : {stdin})});
      await fake.onSpawn?.(args, stdin);
      const next = fake.spawnResults.shift();
      if (next === undefined) throw new Error('fake kec-orb-tool: spawn の結果が未設定です');
      if (next instanceof Error) throw next;
      return {...next};
    },
    async state(fqns) {
      fake.calls.push({method: 'state', ...(fqns === undefined ? {} : {fqns: [...fqns]})});
      const r = fake.stateResult;
      if (r instanceof Error) throw r;
      return typeof r === 'function' ? r(fqns) : {entries: [...r.entries], missing: [...r.missing], errors: [...r.errors]};
    },
    async nameList(o) {
      fake.calls.push({method: 'nameList', ...(o?.kind === undefined ? {} : {kind: o.kind})});
      if (fake.names instanceof Error) throw fake.names;
      return fake.names.map(n => ({...n}));
    },
    async nameWhoami() {
      fake.calls.push({method: 'nameWhoami'});
      return fake.whoami;
    },
    async msgSend(o) {
      fake.calls.push({method: 'msgSend', to: o.to, text: o.text, ...(o.as === undefined ? {} : {as: o.as})});
      if (fake.msgSendError) throw fake.msgSendError;
    },
    async notify(o) {
      fake.calls.push({method: 'notify', title: o.title, body: o.body, ...(o.key === undefined ? {} : {key: o.key})});
      if (fake.notifyError) throw fake.notifyError;
    },
  };
  return fake;
}

/** spawn の引数から `--<flag> <値>` の値を取る（無ければ undefined）。 */
export function argValue(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

/** spawn の引数から `--env NAME=値` の値を取る（無ければ undefined）。 */
export function envArg(args: readonly string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--env' && args[i + 1]?.startsWith(name + '=')) return args[i + 1]!.slice(name.length + 1);
  }
  return undefined;
}

export interface FakeBehavior {
  stdout?: string;
  exitCode?: number;
  /** 終わる前に待つ（時間切れの試験用）。 */
  sleepMs?: number;
}

export interface FakeBinary {
  bin: string;
  callsFile: string;
  behaviorFile: string;
}

/**
 * dir に偽の kec-orb-tool（JS の実行ファイル）を作る。
 * 呼ばれるたびに {argv, stdin, env, key} を dir/calls.jsonl へ 1 行追記する。
 * key は argv[0]（name・msg は argv[0] と argv[1] を空白で結ぶ。例 "name list"）。
 * 標準出力・終了コードは dir/behavior.json の key ごとの値（無ければ "*"）から決める。
 * stdin は引数に --stdin があるときだけ読む（標準入力を閉じない呼び方でもハングしないため）。
 */
export async function writeFakeBinary(dir: string, behavior: Record<string, FakeBehavior> = {}): Promise<FakeBinary> {
  const bin = join(dir, 'kec-orb-tool');
  const callsFile = join(dir, 'calls.jsonl');
  const behaviorFile = join(dir, 'behavior.json');
  await writeFile(behaviorFile, JSON.stringify(behavior), 'utf8');
  // 包み方: 拡張子の無いファイルは type:module の下で ESM と判定されうるので、import 文だけを使う。
  const source = `#!/usr/bin/env node
import {appendFileSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';

const here = dirname(process.argv[1]);
const argv = process.argv.slice(2);
const key = argv[0] === 'name' || argv[0] === 'msg' ? argv[0] + ' ' + (argv[1] ?? '') : (argv[0] ?? '');
const behavior = JSON.parse(readFileSync(join(here, 'behavior.json'), 'utf8'));
const b = behavior[key] ?? behavior['*'] ?? {};

let stdin = '';
if (argv.includes('--stdin')) {
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) stdin += chunk;
}
const env = {...process.env};
appendFileSync(join(here, 'calls.jsonl'), JSON.stringify({argv, stdin: argv.includes('--stdin') ? stdin : undefined, env, key}) + '\\n');
if (typeof b.sleepMs === 'number') await new Promise(resolve => setTimeout(resolve, b.sleepMs));
if (typeof b.stdout === 'string') process.stdout.write(b.stdout);
process.exitCode = typeof b.exitCode === 'number' ? b.exitCode : 0;
`;
  await writeFile(bin, source, 'utf8');
  await chmod(bin, 0o755);
  return {bin, callsFile, behaviorFile};
}

export interface FakeCallRecord {
  argv: string[];
  stdin?: string;
  env: Record<string, string>;
  key: string;
}

/** 偽の実行ファイルが記録した呼び出しを読む。 */
export async function readFakeCalls(callsFile: string): Promise<FakeCallRecord[]> {
  const text = await readFile(callsFile, 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return '';
    throw e;
  });
  return text.split('\n').filter(line => line.length > 0).map(line => JSON.parse(line) as FakeCallRecord);
}

/** Lists one more name in the fake name list (a session that started shows up as a sovereign name). */
export function addName(tool: FakeKecOrbTool, entry: NameEntry): void {
  const current = tool.names instanceof Error ? [] : tool.names;
  tool.names = [...current, entry];
}
