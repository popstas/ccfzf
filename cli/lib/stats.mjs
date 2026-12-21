// Журнал запусков детей (~/.ccfzf/stats/spawn-models.jsonl) и сводка по нему: пишет session spawn и бэкфилл,
// читает claude-wt stats models. Спека: docs/superpowers/specs/2026-12-04-model-stats-design.md.
import { agentOf, spawnableKinds } from './agents.mjs';
import { appendFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

export const statsFile = (home) => join(home, '.ccfzf', 'stats', 'spawn-models.jsonl');

function firstLine(path) {
  try { return readFileSync(path, 'utf8').split('\n')[0].trim(); } catch { return null; }
}

const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

// Ближайший запомненный worktree, внутри которого лежит cwd (как _wt_recall в ccfzf).
function recalled(cwd, recall) {
  let best = '';
  for (const root of Object.keys(recall ?? {})) {
    if ((cwd === root || cwd.startsWith(`${root}/`)) && root.length > best.length) best = root;
  }
  return best ? recall[best].main : undefined;
}

// Проект запуска: basename основного репо. Тот же алгоритм, что _worktree_at() / worktree_of() в ccfzf
// (тесты tests/test_worktree_owner.py): от cwd вверх до первого .git. Каталог .git - обычный клон;
// файл с gitdir: - worktree или подмодуль, различает их commondir в gitdir: у worktree он указывает на
// общий .git основного репо, основной репо - его родитель; общий каталог с другим именем - голый репо.
// Gitdir пропал (git worktree prune) - память пикера worktrees.json (recall), если её дали.
// Отличия от пикера: каталог .git без HEAD пропускается; у обычного клона и подмодуля проект - корень репо, а не сам cwd.
export function projectOf(cwd, { recall } = {}) {
  const start = resolve(cwd);
  if (!isDir(start)) {
    const main = recalled(start, recall);
    return basename(main ?? start);
  }
  for (let d = start; ; d = dirname(d)) {
    const dotgit = join(d, '.git');
    // Каталог .git без HEAD - не репо (git идёт выше; на pc-virt лежит пустой /.git).
    if (isDir(dotgit)) {
      if (isFile(join(dotgit, 'HEAD'))) return basename(d) || basename(start);
      if (dirname(d) === d) return basename(start);
      continue;
    }
    if (isFile(dotgit)) {
      const line = firstLine(dotgit) ?? '';
      if (!line.startsWith('gitdir:')) return basename(d);
      const gitdir = resolve(d, line.slice('gitdir:'.length).trim());
      if (!isDir(gitdir)) return basename(recalled(start, recall) ?? d);
      const common = firstLine(join(gitdir, 'commondir'));
      if (!common) return basename(d);
      const shared = resolve(gitdir, common);
      if (basename(shared) !== '.git') return basename(d);
      return basename(dirname(shared));
    }
    if (dirname(d) === d) return basename(start);
  }
}

// Агент по role журнала: coord и executor - роли Claude, остальное - слово агента.
export const agentOfRole = (role) => agentOf(role === 'coord' || role === 'executor' ? '' : role);

// Явный внешний агент (codex / agy) важнее префикса имени.
export function roleOf({ name, agent }) {
  if (agent) return agent;
  if (typeof name === 'string' && name.startsWith('co-')) return 'coord';
  return 'executor';
}

export function statLine({ at, ok, sessionId, name, headId, project, cwd, agent, model, noAdvisor, effort, fork, env, sandbox }) {
  return {
    at,
    ok,
    sessionId,
    name,
    headId,
    project: project ?? projectOf(cwd),
    cwd,
    role: roleOf({ name, agent }),
    model: model ?? null,
    noAdvisor: Boolean(noAdvisor),
    effort: effort ?? null,
    fork: Boolean(fork),
    env: env ?? null,
    ...(sandbox === undefined ? {} : { sandbox }),
  };
}

// Одна запись O_APPEND на строку: строки параллельных spawn не перемешиваются. Не бросает:
// ребёнок уже открыт, и сбой журнала не должен превратить успех в отказ (и повторный spawn).
export function appendStat(home, line) {
  const file = statsFile(home);
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    return undefined;
  } catch (e) {
    return `spawn-models journal not written (${file}): ${e.code ?? e.message}`;
  }
}

// --- чтение и сводка (claude-wt stats models) ---

// Строки журнала; битая строка (обрыв записи, правка руками) пропускается и считается.
export function readStats(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { rows: [], bad: 0, missing: true };
    throw e;
  }
  const rows = [];
  let bad = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r === 'object' && typeof r.at === 'string') rows.push(r);
      else bad++;
    } catch { bad++; }
  }
  return { rows, bad, missing: false };
}

// Дни отчётов - по часам Europe/Belgrade, а не по зоне процесса: отчёт за «вчера» не должен зависеть от того,
// где запущен claude-wt (ноутбук, мак, контейнер в UTC). Форматтер на зону - один, их создание дорогое.
export const REPORT_TZ = 'Europe/Belgrade';
const dayFormats = new Map();
function dayFormat(tz) {
  if (!dayFormats.has(tz)) {
    dayFormats.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }));
  }
  return dayFormats.get(tz);
}
export function localDate(at, tz = REPORT_TZ) {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return '?';
  // Порядок и разделители зависят от локали и версии ICU - собираем YYYY-MM-DD из частей, а не из строки формата.
  const p = Object.fromEntries(dayFormat(tz).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
export function validDate(s) {
  const m = DATE.exec(s ?? '');
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

// Период отчёта [since, until): оба - дни YYYY-MM-DD, until исключительно (две соседние недели не
// пересекаются). Один разбор на все отчёты: { since, until } (null - границы нет) или { error }.
export function parsePeriod(opts) {
  const { since, until } = opts ?? {};
  if (since !== undefined && !validDate(since)) return { error: `--since must be a date YYYY-MM-DD, got: ${since}` };
  if (until !== undefined && !validDate(until)) return { error: `--until must be a date YYYY-MM-DD, got: ${until}` };
  if (since !== undefined && until !== undefined && until <= since) {
    return { error: `--until must be after --since (the period is [since, until)), got: ${since} .. ${until}` };
  }
  return { since: since ?? null, until: until ?? null };
}

// Попадает ли момент at (ISO или мс) в период по дню Europe/Belgrade. Строка без разбираемого времени - нет.
export function inPeriod(at, period, tz = REPORT_TZ) {
  const day = localDate(at, tz);
  if (day === '?') return false;
  return (!period.since || day >= period.since) && (!period.until || day < period.until);
}

// Подпись периода для первой строки отчётов: « since A», « until B», « in [A, B)».
export const periodLabel = (p) => (p.since && p.until ? ` in [${p.since}, ${p.until})` : p.since ? ` since ${p.since}` : p.until ? ` until ${p.until}` : '');

// Значение с ? в конце (opus?, high?) - бэкфилл: выбрал ли его head, не узнать.
const chosen = (v) => typeof v === 'string' && v !== '' && !v.endsWith('?');
const share = (n, of) => (of ? Math.round((n / of) * 1000) / 1000 : null);
const bump = (o, k) => { o[k] = (o[k] ?? 0) + 1; };

export function summarize(rows) {
  const s = {
    launches: rows.length, executors: 0, withModel: 0, withModelShare: null, models: {},
    noAdvisor: 0, noAdvisorShare: null, withEffort: 0, effort: {},
    coord: 0, coordModels: {}, ...Object.fromEntries(spawnableKinds().map((k) => [k, 0])),
    unknownAgent: 0, unknown: 0, backfill: 0,
  };
  for (const r of rows) {
    if (r.ok === 'unknown') s.unknown++;
    if (r.backfill) s.backfill++;
    const agent = agentOfRole(r.role);
    if (agent.key === 'unknown') { s.unknownAgent++; continue; }
    if (agent.spawnable) { s[agent.key]++; continue; }
    if (r.role === 'coord') { s.coord++; bump(s.coordModels, r.model ?? 'default'); continue; }
    s.executors++;
    bump(s.models, r.model ?? 'default');
    if (chosen(r.model)) s.withModel++;
    if (r.noAdvisor === true) s.noAdvisor++;
    if (r.effort != null) bump(s.effort, r.effort);
    if (chosen(r.effort)) s.withEffort++;
  }
  s.withModelShare = share(s.withModel, s.executors);
  s.noAdvisorShare = share(s.noAdvisor, s.executors);
  return s;
}
