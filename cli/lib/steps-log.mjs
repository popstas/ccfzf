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

// Законченные списки сессий ids: Map sessionId → [{ startedAt, finishedAt, forecastMin, count }]. Живой
// `<id>.steps.json` главнее журнала: в нём и то, что закончено до журнала, и то, что снова открыто.
export function finishedSteps(env, ids) {
  const lists = new Map();
  const put = (sid, { startedAt, finishedAt, forecastMin, count }) => {
    const key = `${sid}\0${startedAt}`;
    if (isTime(startedAt) && isTime(finishedAt) && finishedAt >= startedAt && isTime(count)) {
      lists.set(key, { sid, startedAt, finishedAt, forecastMin: isTime(forecastMin) ? forecastMin : null, count });
    } else lists.delete(key);
  };
  const wanted = new Set(ids);
  let rows = [];
  try { ({ rows } = readJsonl(stepsLogFile(env), 'at')); } catch { /* не прочитать - остаются живые файлы */ }
  for (const r of rows) if (wanted.has(r.sessionId)) put(r.sessionId, r);
  for (const sid of wanted) {
    const file = readJson(join(paths(env).stateDir, `${sid}.steps.json`));
    if (!Array.isArray(file?.steps)) continue;
    put(sid, { ...file, forecastMin: file.firstForecastMin ?? file.forecastMin, count: file.steps.length });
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
