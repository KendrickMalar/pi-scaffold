// check-herdr-calls v1
// 棚卸しの検査（basic-design 5.7）。git で追跡しているファイルから、herdr を呼ぶ当たりの行を探す。
// 使い方: node scripts/check-herdr-calls.mjs [--repo <dir>] [--allow <file>]
// 終了コード: 0 当たり無し・1 当たりあり・2 使い方・許す一覧・環境の誤り。
// 依存なし（node: の組み込みだけ）。写しの 7 repo と同じ中身で置く。

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOL_REL = 'scripts/check-herdr-calls.mjs';
const DEFAULT_REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ALLOW_REL = 'scripts/check-herdr-calls.allow';

// 当たりの正規表現。ここの 1 か所だけに置く。
const HIT_PATTERNS = [
  // P1: herdr のサブコマンド（herdr --help の一覧に、設計書の wait・notify・plugin を足したもの）
  {
    id: 'P1',
    re: /(^|[^A-Za-z0-9_-])herdr\s+(agent|pane|tab|workspace|worktree|session|wait|notification|notify|server|status|api|plugin|integration|config|machine|channel|update|completion)\b/,
  },
  // P2: herdr を包む道具
  { id: 'P2', re: /host-herdr|child-herdr|box\s+herdr/ },
  // P3: herdr を直接起こす呼び出し
  { id: 'P3', re: /(execFile|execFileSync|spawn|spawnSync|Command::new)\(\s*["']herdr["']/ },
  // P4: herdr の場所の変数
  { id: 'P4', re: /HERDR_BIN(?:_PATH)?|herdr_bin|herdrBin/ },
  // P5: 子の pi を pane へ起こす
  { id: 'P5', re: /pi-profile spawn --pane/ },
];

class UsageError extends Error {}

function usage() {
  return [
    'usage: node scripts/check-herdr-calls.mjs [--repo <dir>] [--allow <file>]',
    '  --repo  検査する git repo（既定は道具の 1 つ上）',
    '  --allow 許す一覧（既定は <repo>/scripts/check-herdr-calls.allow。無ければ空）',
    '',
  ].join('\n');
}

// glob を正規表現にする。* は区切り 1 つの中、** は区切りをまたぐ。
function globToRe(glob) {
  let s = '';
  let i = 0;
  while (i < glob.length) {
    if (glob.startsWith('**/', i)) {
      s += '(?:.*/)?';
      i += 3;
    } else if (glob.startsWith('**', i)) {
      s += '.*';
      i += 2;
    } else if (glob[i] === '*') {
      s += '[^/]*';
      i += 1;
    } else {
      s += glob[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  return new RegExp(`^${s}$`);
}

// 許す一覧を読む。形の誤りは errors に 1 行ずつ積む。
function parseAllow(text, label) {
  const rows = [];
  const errors = [];
  text.split('\n').forEach((raw, idx) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '' || line.startsWith('#')) return;
    const where = `${label}:${idx + 1}`;
    const first = line.indexOf('|');
    const last = line.lastIndexOf('|');
    if (first < 0 || last === first) {
      errors.push(`${where}: 形が違います（<path>|<行の全文 か *>|<理由> の 3 欄）`);
      return;
    }
    const pathGlob = line.slice(0, first).trim();
    const lineText = line.slice(first + 1, last);
    const reason = line.slice(last + 1).trim();
    if (pathGlob === '') {
      errors.push(`${where}: path が空です`);
      return;
    }
    if (lineText === '') {
      errors.push(`${where}: 行の欄が空です（全文か * を書く）`);
      return;
    }
    if (reason === '') {
      errors.push(`${where}: 理由が空です`);
      return;
    }
    rows.push({ where, re: globToRe(pathGlob), lineText, used: false });
  });
  return { rows, errors };
}

function isExcluded(rel, allowRel) {
  if (rel === TOOL_REL || rel === allowRel) return true;
  if (/^docs\/spec\/epic-[^/]*\//.test(rel)) return true;
  if (rel.startsWith('docs/superpowers/')) return true;
  if (rel.startsWith('node_modules/')) return true;
  return false;
}

function gitOk(repo, args) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 1 << 30 });
  return r;
}

function scan(repo, allowRel, rows) {
  const ls = gitOk(repo, ['ls-files', '-z']);
  if (ls.error || ls.status !== 0) {
    throw new UsageError(`git ls-files に失敗しました: ${repo}`);
  }
  const files = ls.stdout.split('\0').filter((f) => f !== '');
  const out = [];
  for (const rel of files) {
    if (isExcluded(rel, allowRel)) continue;
    const abs = join(repo, rel);
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      continue; // 追跡しているが消えたファイルは読まない
    }
    if (!st.isFile()) continue; // シンボリックリンク・gitlink は辿らない
    const buf = readFileSync(abs);
    if (buf.includes(0)) continue; // NUL を含むバイナリ
    const lines = buf.toString('utf8').split('\n');
    lines.forEach((raw, idx) => {
      const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (!HIT_PATTERNS.some((p) => p.re.test(text))) return;
      let suppressed = false;
      for (const row of rows) {
        if (!row.re.test(rel)) continue;
        if (row.lineText === '*' || row.lineText === text) {
          row.used = true;
          suppressed = true;
        }
      }
      if (!suppressed) out.push(`${rel}:${idx + 1}: ${text}`);
    });
  }
  return out;
}

function main(argv) {
  let repoArg = null;
  let allowArg = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--repo' || a === '--allow') {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} の値がありません`);
      if (a === '--repo') repoArg = v;
      else allowArg = v;
      i++;
    } else if (a === '--help' || a === '-h') {
      process.stdout.write(usage());
      return 0;
    } else {
      throw new UsageError(`未知の引数です: ${a}`);
    }
  }

  const repo = resolve(repoArg ?? DEFAULT_REPO);
  let realRepo;
  try {
    realRepo = realpathSync(repo);
  } catch {
    throw new UsageError(`--repo のフォルダがありません: ${repo}`);
  }
  const top = gitOk(repo, ['rev-parse', '--show-toplevel']);
  if (top.error || top.status !== 0 || realpathSync(top.stdout.trim()) !== realRepo) {
    throw new UsageError(`git repo ではありません: ${repo}`);
  }

  let allowAbs;
  let allowText = null;
  if (allowArg !== null) {
    allowAbs = resolve(allowArg);
    if (!existsSync(allowAbs)) throw new UsageError(`--allow のファイルがありません: ${allowAbs}`);
  } else {
    allowAbs = join(repo, ALLOW_REL);
    if (!existsSync(allowAbs)) allowAbs = null;
  }
  if (allowAbs !== null) {
    try {
      allowText = readFileSync(allowAbs, 'utf8');
    } catch (e) {
      throw new UsageError(`許す一覧を読めません: ${allowAbs} (${e.code ?? e.message})`);
    }
  }

  const { rows, errors } = allowText === null ? { rows: [], errors: [] } : parseAllow(allowText, allowAbs);
  if (errors.length > 0) {
    for (const e of errors) process.stderr.write(`check-herdr-calls: ${e}\n`);
    return 2;
  }

  const allowRel = allowAbs === null ? '' : relative(repo, allowAbs).split(sep).join('/');
  const out = scan(repo, allowRel, rows);

  const unused = rows.filter((r) => !r.used);
  if (unused.length > 0) {
    for (const r of unused) {
      process.stderr.write(`check-herdr-calls: ${r.where}: どの当たりにも当たらない許し行です\n`);
    }
    return 2;
  }

  if (out.length > 0) process.stdout.write(out.map((l) => `${l}\n`).join(''));
  return out.length > 0 ? 1 : 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  if (e instanceof UsageError) {
    process.stderr.write(`check-herdr-calls: ${e.message}\n${usage()}`);
    process.exitCode = 2;
  } else {
    process.stderr.write(`check-herdr-calls: ${e.stack ?? e}\n`);
    process.exitCode = 2;
  }
}
