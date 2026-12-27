// claude-wt head autopilot on|off: поле `autopilot` в метке этой head-сессии, его отдаёт `ccfzf --state`.
// Вывод - как у head mark: одна строка JSON; 0 - записано, 1 - отказ, 2 - не on и не off.
import { join } from 'node:path';
import { AGENTS } from '../agents.mjs';
import { readJson } from '../sources.mjs';
import { legacyPaths } from '../legacy.mjs';
import { currentHead } from '../current-head.mjs';
import { writeMark } from './head-mark.mjs';

export default async function headAutopilot(argv, env) {
  const refuse = (code, error) => ({ code, out: { ok: false, error } });
  const [word, ...rest] = argv;
  if (!['on', 'off'].includes(word) || rest.length) return refuse(2, 'usage: claude-wt head autopilot on|off');
  const { tool, headId: sessionId } = await currentHead(env);
  // Поле в --state есть только у строк Claude: молчаливый успех ничего бы не включил.
  if (AGENTS[tool].liveFrom === 'bus') return refuse(1, `head autopilot is for Claude Code sessions only, not ${tool}`);
  const p = legacyPaths(env);
  const mark = readJson(join(p.headsDir, `${sessionId}.json`));
  if (mark?.sessionId !== sessionId) return refuse(1, 'no head mark: run claude-wt head mark first');
  const autopilot = word === 'on';
  writeMark(p.headsDir, sessionId, { ...mark, autopilot });
  return { code: 0, out: { ok: true, sessionId, autopilot } };
}
