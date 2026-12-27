import { AGENTS } from '../agents.mjs';
import { busSessions } from '../bus-sessions.mjs';
// claude-wt head mark: пометить эту сессию как head — ~/.ccfzf/heads/<sessionId>.json.
// Сессия, записанная чьим-то ребёнком, тоже может быть head (Стас 2026-11-12):
// вывод называет этого родителя. Метка действует, пока сессия жива; её никто не снимает.
// Вывод и коды — как у head-mark.mjs скилла head-session: 0 — помечено (повтор тоже), 1 — отказ.
import { writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { readJson } from '../sources.mjs';
import { legacyPaths } from '../legacy.mjs';

import { currentHead } from '../current-head.mjs';

// Через временный файл: читатель не должен увидеть полу-запись.
export function writeMark(headsDir, sessionId, mark) {
  mkdirSync(headsDir, { recursive: true });
  const tmp = join(headsDir, `.${sessionId}.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(mark)}\n`);
  renameSync(tmp, join(headsDir, `${sessionId}.json`));
}

export default async function headMark(_argv, env) {
  const p = legacyPaths(env);
  const reg = await currentHead(env);
  const sessionId = reg.headId;

  const agent = AGENTS[reg.tool];
  const child = agent.liveFrom === 'bus'
    ? busSessions(p, env, reg.tool).find(s => s.agentId === sessionId)?.child
    : readJson(join(p.childrenDir, `${sessionId}.json`));
  const parent = child?.headId ? { head: child.head ?? null, headId: child.headId } : null;

  const file = join(p.headsDir, `${sessionId}.json`);
  const prev = readJson(file);
  const mark = {
    ...(agent.wire && { tool: agent.wire }),
    sessionId,
    name: reg.name,
    cwd: reg.cwd ?? process.cwd(),
    createdAt: Number.isInteger(prev?.createdAt) ? prev.createdAt : Math.floor(Date.now() / 1000),
    // Ставит head autopilot: повторная метка его не стирает.
    ...(typeof prev?.autopilot === 'boolean' && { autopilot: prev.autopilot }),
  };
  writeMark(p.headsDir, sessionId, mark);
  return { code: 0, out: { ok: true, marked: true, already: Boolean(prev), file, ...mark, parent } };
}
