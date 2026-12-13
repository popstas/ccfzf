import { codexSessions } from '../codex-sessions.mjs';
import { agySessions } from '../agy-sessions.mjs';
// claude-wt head mark: пометить эту сессию как head — ~/.ccfzf/heads/<sessionId>.json.
// Сессия, записанная чьим-то ребёнком, тоже может быть head (Стас 2026-11-12):
// вывод называет этого родителя. Метка действует, пока сессия жива; её никто не снимает.
// Вывод и коды — как у head-mark.mjs скилла head-session: 0 — помечено (повтор тоже), 1 — отказ.
import { writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { readJson } from '../sources.mjs';
import { legacyPaths } from '../legacy.mjs';

import { currentHead } from '../current-head.mjs';

export default async function headMark(_argv, env) {
  const p = legacyPaths(env);
  const reg = await currentHead(env);
  const sessionId = reg.headId;

  const child = reg.tool === 'codex'
    ? codexSessions(p, env).find(s => s.agentId === sessionId)?.child
    : reg.tool === 'agy'
      ? agySessions(p, env).find(s => s.agentId === sessionId)?.child
      : readJson(join(p.childrenDir, `${sessionId}.json`));
  const parent = child?.headId ? { head: child.head ?? null, headId: child.headId } : null;

  const file = join(p.headsDir, `${sessionId}.json`);
  const prev = readJson(file);
  const mark = {
    ...((reg.tool === 'codex' || reg.tool === 'agy') && { tool: reg.tool }),
    sessionId,
    name: reg.name,
    cwd: reg.cwd ?? process.cwd(),
    createdAt: Number.isInteger(prev?.createdAt) ? prev.createdAt : Math.floor(Date.now() / 1000),
  };
  mkdirSync(p.headsDir, { recursive: true });
  // Через временный файл: читатель не должен увидеть полу-запись.
  const tmp = join(p.headsDir, `.${sessionId}.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(mark)}\n`);
  renameSync(tmp, file);
  return { code: 0, out: { ok: true, marked: true, already: Boolean(prev), file, ...mark, parent } };
}
