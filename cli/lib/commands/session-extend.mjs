// claude-wt session extend <session> [--min-idle <мин>] [--force] [--dry-run]: набрать
// `.` в поле ввода простаивающей сессии — просьба пикера продлить кеш промпта
// ребёнку живого проекта вместо автокомпакта (решения Стаса 19.12: пока не
// погас хотя бы один предок, ребёнок не сжимается, а получает `.`).
//
// Всё как у `session compact` (session-compact.mjs, idleType): любая сессия,
// без вызывающего, гейты type-session.mjs, отказ `disabled` при выключенном
// автокомпакте (кроме `--force`: ручной Auto extend на выбранное время),
// --min-idle от `cacheAt`, коды и слаги `reason`. Отличия: текст
// `.`, в журнале `command: "extend"` (по строке-намерению Enter хук делает ход
// тихим, агрегатор не считает его ходом), `--force` (в журнале `force: true`)
// и отказ `not-claude`: codex и agy не продлеваются, у них нет ни поля `❯`,
// ни хука, который сделал бы ход тихим.
//
// Пустое поле до печати обязательно (иначе input-busy), поэтому `.` в поле
// после вставки однозначно наша, и проверки boxHasText хватает и для одного
// символа.
import { AGENTS, agentOf } from '../agents.mjs';
import { idleType } from './session-compact.mjs';

export const TEXT = '.';

function notClaude(row) {
  const agent = agentOf(row.vendor);
  if (agent === AGENTS.claude) return null;
  return { reason: 'not-claude', error: `${agent.label ?? row.vendor} sessions are not extended: only Claude Code sessions are` };
}

export default function sessionExtend(args, opts, env) {
  return idleType({ name: 'extend', text: TEXT, allowForce: true, refuse: notClaude }, args, opts, env);
}
