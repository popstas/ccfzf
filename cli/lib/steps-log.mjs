// Журнал законченных списков шагов ~/.ccfzf/stats/steps.jsonl: сам `<id>.steps.json` хук удаляет через неделю,
// а `steps clear` и новый `steps set` - сразу. Пишет claude-wt steps под своей блокировкой. Ключ списка -
// sessionId + startedAt, главнее последняя строка ключа; finishedAt: null - список снова открыт (undo, add).
// Читают claude-wt task summary и stats durations.
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { readJsonl } from './decisions.mjs';
import { paths, readJson } from './sources.mjs';

export const stepsLogFile = (env) => join(env.HOME || homedir(), '.ccfzf', 'stats', 'steps.jsonl');

// Не бросает: шаги уже записаны, сбой журнала - предупреждение.
export function logSteps(env, row) {
  const file = stepsLogFile(env);
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`, { mode: 0o600 });
    return undefined;
  } catch (e) {
    return `steps journal not written (${file}): ${e.code ?? e.message}`;
  }
}

const isTime = (v) => Number.isInteger(v) && v > 0;

// Отметки ближе PIECE_SEC друг к другу - один кусок работы.
const PIECE_SEC = 60;

// Сделанные шаги (с doneAt) → куски в порядке завершения: { start, end, steps }. Начало куска - конец
// прошлого, у первого - начало списка.
export function piecesOf(done, startedAt) {
  const out = [];
  let end = startedAt;
  for (const step of [...done].sort((a, b) => a.doneAt - b.doneAt)) {
    if (!out.length || step.doneAt - end >= PIECE_SEC) out.push({ start: end, steps: [] });
    end = step.doneAt;
    out.at(-1).steps.push(step);
    out.at(-1).end = end;
  }
  return out;
}

// planMin шага - его доля прогноза в минутах на момент создания. Недостающие планы ставятся по долям, только
// пока прогноз ни разу не меняли: после смены начальный план по долям не восстановить.
export function withPlans(steps, { forecastMin, firstForecastMin } = {}) {
  if (!isTime(forecastMin) || (isTime(firstForecastMin) && firstForecastMin !== forecastMin)) return steps;
  return steps.map((s) => (s.planMin > 0 ? s : { ...s, planMin: (s.percent * forecastMin) / 100 }));
}

// План-факт по кускам законченных списков; нет плана или отметки хоть у одного шага - null.
export function planFactPieces(lists) {
  const out = [];
  for (const list of [...(lists ?? [])].sort((a, b) => a.finishedAt - b.finishedAt)) {
    if (!list.steps?.length || !list.steps.every((s) => typeof s?.name === 'string' && s.planMin > 0 && isTime(s.doneAt))) return null;
    for (const piece of piecesOf(list.steps, list.startedAt)) {
      out.push({
        names: piece.steps.map((s) => s.name),
        planMin: Math.max(1, Math.round(piece.steps.reduce((n, s) => n + s.planMin, 0))),
        factSec: Math.max(0, piece.end - piece.start),
        added: piece.steps.every((s) => s.added === true),
      });
    }
  }
  return out.length ? out : null;
}

// Законченные списки сессий ids: Map sessionId → [{ startedAt, finishedAt, forecastMin, count, steps }]. Живой
// `<id>.steps.json` главнее журнала: в нём и то, что закончено до журнала, и то, что снова открыто.
export function finishedSteps(env, ids) {
  const lists = new Map();
  // steps - [{name, planMin?, doneAt?, added?}]; у строк журнала без них - null.
  const put = (sid, { startedAt, finishedAt, forecastMin, count, steps }) => {
    const key = `${sid}\0${startedAt}`;
    if (isTime(startedAt) && isTime(finishedAt) && finishedAt >= startedAt && isTime(count)) {
      lists.set(key, {
        sid, startedAt, finishedAt, forecastMin: isTime(forecastMin) ? forecastMin : null, count, steps: Array.isArray(steps) ? steps : null,
      });
    } else lists.delete(key);
  };
  const wanted = new Set(ids);
  let rows = [];
  try { ({ rows } = readJsonl(stepsLogFile(env), 'at')); } catch { /* не прочитать - остаются живые файлы */ }
  for (const r of rows) if (wanted.has(r.sessionId)) put(r.sessionId, r);
  for (const sid of wanted) {
    const file = readJson(join(paths(env).stateDir, `${sid}.steps.json`));
    if (!Array.isArray(file?.steps)) continue;
    put(sid, { ...file, steps: withPlans(file.steps, file), forecastMin: file.firstForecastMin ?? file.forecastMin, count: file.steps.length });
  }
  const out = new Map();
  for (const { sid, ...list } of lists.values()) {
    if (!out.has(sid)) out.set(sid, []);
    out.get(sid).push(list);
  }
  return out;
}

// Несколько списков сессии (несколько задач) - сумма; прогноз - только когда он есть у каждого, иначе его
// сумму не сравнить с суммой времени.
export function sumSteps(lists) {
  if (!lists?.length) return null;
  const sum = (f) => lists.reduce((n, l) => n + f(l), 0);
  return {
    count: sum((l) => l.count),
    seconds: sum((l) => l.finishedAt - l.startedAt),
    forecastMin: lists.every((l) => l.forecastMin) ? sum((l) => l.forecastMin) : null,
    finishedAt: Math.max(...lists.map((l) => l.finishedAt)),
  };
}
