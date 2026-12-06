// 棚卸しの検査（scripts/check-herdr-calls.mjs）と、F005-T5 の片付け後の状態（package.json・旧い部品の不在）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {TestContext} from 'node:test';

const root = fileURLToPath(new URL('../../', import.meta.url));
const toolRel = 'scripts/check-herdr-calls.mjs';
const tool = join(root, toolRel);
// 直呼びの 1 行。語を分けて組み立てる（この試験ファイル自体が検査に当たらないように）。
const directCall = "execFileSync('" + 'her' + "dr', ['tab', 'list'])";

function git(dir: string, args: string[]): void {
  execFileSync('git', ['-C', dir, '-c', 'core.hooksPath=/dev/null', ...args], {stdio: 'ignore'});
}

// 道具と、src/x.ts（何も当たらない 1 行目）を持つ一時 git repo を作る。/tmp は使わず、repo の .work/ の下に置く。
async function fixture(t: TestContext): Promise<string> {
  assert.ok(existsSync(tool), `${toolRel} がまだ無い（未実装）`);
  await mkdir(join(root, '.work'), {recursive: true});
  const dir = await mkdtemp(join(root, '.work', 'herdr-calls-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  await mkdir(join(dir, 'scripts'), {recursive: true});
  await mkdir(join(dir, 'src'), {recursive: true});
  await copyFile(tool, join(dir, toolRel));
  await writeFile(join(dir, 'src', 'x.ts'), 'export const ok = 1;\n');
  execFileSync('git', ['init', '-q', dir], {stdio: 'ignore'});
  git(dir, ['add', '-A']);
  return dir;
}

function runTool(dir: string) {
  return spawnSync(process.execPath, [toolRel], {cwd: dir, encoding: 'utf8'});
}

test('道具の 1 行目は v1 の印で始まる', async () => {
  assert.ok(existsSync(tool), `${toolRel} がまだ無い（未実装）`);
  const first = (await readFile(tool, 'utf8')).split('\n', 1)[0];
  assert.equal(first, '// check-herdr-calls v1');
});

test('本番 repo は棚卸しの検査が終了 0（当たり無し）で通る', () => {
  const r = spawnSync(process.execPath, [toolRel], {cwd: root, encoding: 'utf8'});
  assert.equal(r.status, 0, `終了 ${r.status}\n${r.stdout}${r.stderr}`);
});

test('仕込み (a): 何も足さないと終了 0', async t => {
  const dir = await fixture(t);
  const r = runTool(dir);
  assert.equal(r.status, 0, `終了 ${r.status}\n${r.stdout}${r.stderr}`);
});

test('仕込み (b): 直呼びの 1 行を足すと終了 1 で、ファイル名と行番号が出る', async t => {
  const dir = await fixture(t);
  await writeFile(join(dir, 'src', 'x.ts'), `export const ok = 1;\n${directCall}\n`);
  git(dir, ['add', '-A']);
  const r = runTool(dir);
  assert.equal(r.status, 1, `終了 ${r.status}\n${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /src\/x\.ts:2: /);
});

test('仕込み (c): 許す一覧に行の全文と理由を足すと終了 0', async t => {
  const dir = await fixture(t);
  await writeFile(join(dir, 'src', 'x.ts'), `export const ok = 1;\n${directCall}\n`);
  await writeFile(join(dir, 'scripts', 'check-herdr-calls.allow'), `src/x.ts|${directCall}|試験用の仕込み（許す行の確認）\n`);
  git(dir, ['add', '-A']);
  const r = runTool(dir);
  assert.equal(r.status, 0, `終了 ${r.status}\n${r.stdout}${r.stderr}`);
});

test('仕込み (d): 許す行の理由が空なら終了 2', async t => {
  const dir = await fixture(t);
  await writeFile(join(dir, 'src', 'x.ts'), `export const ok = 1;\n${directCall}\n`);
  await writeFile(join(dir, 'scripts', 'check-herdr-calls.allow'), `src/x.ts|${directCall}|\n`);
  git(dir, ['add', '-A']);
  const r = runTool(dir);
  assert.equal(r.status, 2, `終了 ${r.status}\n${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /理由が空/);
});

test('package.json: scaffold-orchestrator-wait は bin と files から外れ、scaffold-watchdog は残り、version は 0.16.0', async () => {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
    version: string;
    bin: Record<string, string>;
    files: string[];
    scripts: Record<string, string>;
  };
  assert.equal(pkg.bin['scaffold-orchestrator-wait'], undefined, 'bin に scaffold-orchestrator-wait が残っている');
  assert.ok(!pkg.files.includes('bin/scaffold-orchestrator-wait'), 'files に bin/scaffold-orchestrator-wait が残っている');
  assert.equal(pkg.bin['scaffold-watchdog'], 'bin/scaffold-watchdog');
  assert.ok(pkg.files.includes('bin/scaffold-watchdog'), 'files から bin/scaffold-watchdog が消えた');
  assert.equal(pkg.version, '0.16.0');
  assert.equal(pkg.scripts['test:native'], undefined, 'test:native スクリプトが残っている');
});

test('package-lock.json の版も 0.16.0 に揃っている', async () => {
  const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8')) as {
    version: string;
    packages: Record<string, {version?: string}>;
  };
  assert.equal(lock.version, '0.16.0');
  assert.equal(lock.packages['']?.version, '0.16.0');
});

test('旧い部品が無い（AC504-a）: 別プロセスの待ち・herdr 直呼びの部品・native 試験の旧い版', async () => {
  const gone = [
    'src/orchestrator-wait',
    'bin/scaffold-orchestrator-wait',
    'src/watchdog/herdr-fleet.ts',
    'src/handoff/herdr-client.ts',
    'scripts/test-native-handoff.py',
    'scripts/test-native-pi.py',
    'scripts/test-native-watch.py',
    'scripts/test-native-workflow.py',
    'test/helpers/fake-herdr.ts',
    'test/herdr-client.test.ts',
  ];
  assert.deepEqual(gone.filter(p => existsSync(join(root, p))), []);
  const testFiles = await readdir(join(root, 'test'));
  assert.deepEqual(testFiles.filter(f => f.startsWith('orchestrator-wait-')), []);
});
