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
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT } from '../out.mjs';
import { UUID, paths, readJson } from '../sources.mjs';
import { withLock, writeJson } from '../bus/store.mjs';
import { registryRecord } from '../type.mjs';
import notify from './notify.mjs';
import { AGENTS, agentOf } from '../agents.mjs';
import { idleType } from './session-compact.mjs';

export const TEXT = '.';

function notClaude(row) {
  const agent = agentOf(row.vendor);
  if (agent === AGENTS.claude) return null;
  return { reason: 'not-claude', error: `${agent.label ?? row.vendor} sessions are not extended: only Claude Code sessions are` };
}

const refused = (reason, error) => ({ ok: false, code: EXIT.REFUSED, result: 'refused', reason, error });

// Один файл на сессию. Сравниваем cacheAt, а не время последнего вызова:
// два пикера могут видеть один ответ и после успешного Enter.
export function globalExtend(id, env, opts, type, send, clock = () => Math.floor(Date.now() / 1000)) {
  const dir = paths(env).stateDir;
  const file = join(dir, id + '.extend.json');
  const dry = opts['dry-run'];
  return withLock({ dir, env }, 'extend-' + id, async () => {
    const userAt = () => readJson(join(dir, id + '.state.json'))?.userInputAt ?? 0;
    let budget = readJson(file);
    if (existsSync(file) && !(Number.isSafeInteger(budget?.startedAt) && budget.startedAt >= 0)) {
      return refused('budget', 'invalid extension budget');
    }
    if (budget?.startedAt && userAt() > budget.startedAt) budget = null;
    const save = () => writeJson(file, budget, { fsync: true });
    const expired = () => budget?.startedAt && clock() >= budget.startedAt + 43200;
    const stop = () => refused('expired', 'global extension reached 12 hours');
    if (expired()) return stop();
    let warning;
    if (!dry && budget?.startedAt && !budget.notified && clock() >= budget.startedAt + 10800) {
      const op = `extend-${id}-${budget.startedAt}`;
      const result = await send(op);
      if (result.code === EXIT.OK) {
        budget.notified = true;
        save();
      } else warning = result.error || 'notify failed';
    }
    if (opts['notify-only']) {
      if (warning) return refused('notify', warning);
      return { code: 0, ok: true, id, result: budget?.notified ? 'notified' : 'skipped' };
    }
    if (expired()) return stop();
    let cacheAt;
    const result = type((row) => {
      // Незнакомый id резолвер ищет ещё по имени и заголовку: срок и замок
      // здесь по id, и печатать можно только в него.
      if (row.id !== id) return refused('not-found', `session not found: ${id}`);
      cacheAt = row.agent?.cacheAt;
      if (cacheAt && budget?.cacheAt === cacheAt) return refused('duplicate', 'already extended this cache');
      return null;
    });
    if (warning) result.warnings = [...(result.warnings ?? []), warning];
    // Если исход неизвестен, повтор по той же метке тоже запрещён.
    // Начало серии ставит только подтверждённый Enter.
    if (!dry && ['ok', 'unknown'].includes(result.result)) {
      budget ??= { startedAt: 0 };
      if (!budget.startedAt && result.result === 'ok') budget.startedAt = clock();
      budget.cacheAt = cacheAt;
      try { save(); } catch (e) {
        return { ...result, ok: false, result: 'unknown', reason: 'budget', code: EXIT.UNKNOWN,
          error: `dot may have been sent but budget was not saved: ${e.message}` };
      }
    }
    return result;
  });
}

export default function sessionExtend(args, opts, env) {
  const id = args[0];
  const type = (check) => idleType({ name: 'extend', text: TEXT, allowForce: true,
    refuse: (row) => notClaude(row) ?? check?.(row) }, args, opts, env);
  if (!opts.global) return opts['notify-only'] ? refused('usage', '--notify-only needs --global') : type();
  if (args.length !== 1 || !UUID.test(id) || opts.force) {
    return refused('usage', '--global needs a session UUID and cannot be combined with --force');
  }
  if (opts['notify-only'] && !registryRecord(paths(env).sessionsDir, id)) {
    return refused('not-claude', 'notification requires a registered Claude session');
  }
  opts = { 'min-idle': '52', ...opts };
  return globalExtend(id, env, opts, type, (op) => notify([], { session: id, op, stdin: true }, env, {
    stdin: 'Глобальное продление кеша работает уже 3 часа без вашего ввода. Через 12 часов от начала серии оно остановится.',
  }));
}
