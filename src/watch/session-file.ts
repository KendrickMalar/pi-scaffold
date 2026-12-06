// pi のセッションファイルを探す。配置は `<sessionsDir>/<dir>/<時刻>_<sessionId>.jsonl`（1段下だけを見る）。
import {readdir} from 'node:fs/promises';
import {join} from 'node:path';

/** sessionId のファイルを探す。無ければ undefined。同じ dir に複数あれば名前の順で一番後ろ（新しい時刻）を返す。 */
export async function findSessionFile(sessionsDir: string, sessionId: string): Promise<string | undefined> {
  const suffix = `_${sessionId}.jsonl`;
  let dirs: import('node:fs').Dirent[];
  try {
    dirs = await readdir(sessionsDir, {withFileTypes: true});
  } catch {
    return undefined;
  }
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const sub = join(sessionsDir, dir.name);
    let names: string[];
    try {
      names = await readdir(sub);
    } catch {
      continue;
    }
    const hits = names.filter(name => name.endsWith(suffix)).sort();
    const last = hits[hits.length - 1];
    if (last !== undefined) return join(sub, last);
  }
  return undefined;
}
