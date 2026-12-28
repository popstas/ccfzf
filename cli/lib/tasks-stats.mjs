// claude-wt stats tasks: решения, оки, время агентов, ожидание и деньги на закрытую задачу. Закрытые задачи - пункты
// верхнего уровня с ✅ в вольтах, остальное - из отчётов decisions, durations и spend; своего журнала нет.
// Наружу идут только числа: тексты задач живут внутри closedTasks.
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { decisions, durations, spend } from './commands/stats.mjs';
import { vaultList } from './durations.mjs';
import { nextDayKey, shiftDay } from './loki.mjs';
import { EXIT } from './out.mjs';
import { alignTable } from './report-table.mjs';
import { localDate, parsePeriod, periodLabel } from './stats.mjs';
import { usd } from './tree-cost.mjs';

// Пункт без отступа: закрытый чекбокс или без чекбокса. Дата - у последней ✅.
const TASK = /^- (?:\[[xX]\] |(?!\[.\](?: |$))).*✅\s*(\d{4}-\d{2}-\d{2})(?!\d)/;
// Для ключа: без маркера, чекбокса и дат Obsidian Tasks. Не cleanLabel - тот режет и текст после даты.
const textOf = (line) => line.replace(/^- (\[[xX]\] )?/, '').replace(/\s*[➕✅📅⏳🛫]\s*\d{4}-\d{2}-\d{2}/gu, '').trim().toLowerCase();

// Закрытые задачи вольтов: день → число. weekly-report переносит задачу из tasks.md в Log/Reports, поэтому
// одна и та же (вольт, текст, дата) считается один раз.
export function closedTasks(vaults, warnings) {
  const seen = new Set();
  const days = new Map();
  for (const { vault, tasks } of vaults) {
    const read = (path, fn) => {
      try { return fn(path); } catch (e) { warnings.push(`vault unreadable (${path}): ${e.code ?? e.message}`); return null; }
    };
    const reports = join(vault, 'Log', 'Reports');
    const names = read(reports, readdirSync) ?? [];
    for (const file of [resolve(vault, tasks), ...names.filter((n) => n.endsWith('.md')).map((n) => join(reports, n))]) {
      for (const line of (read(file, (f) => readFileSync(f, 'utf8')) ?? '').split(/\r?\n/)) {
        const day = TASK.exec(line)?.[1];
        if (!day) continue;
        const key = [vault, textOf(line), day].join('\n');
        if (seen.has(key)) continue;
        seen.add(key);
        days.set(day, (days.get(day) ?? 0) + 1);
      }
    }
  }
  return days;
}

const SUMS = ['tasks_closed', 'stas', 'stas_ok', 'work_sum_s', 'wait_s', 'usd'];
const PER_TASK = SUMS.slice(1);
const zero = () => Object.fromEntries(SUMS.map((k) => [k, 0]));
// Отношение сумм; задач нет или денег нет - null, не 0.
const withPerTask = (row) => ({
  ...row,
  per_task: Object.fromEntries(PER_TASK.map((k) => [k, row.tasks_closed && row[k] != null ? row[k] / row.tasks_closed : null])),
});

const num = (x) => (x == null ? '-' : x.toFixed(1));
const hours = (s) => (s == null ? '-' : `${(s / 3600).toFixed(1)}h`);
const money = (x) => (x == null ? '-' : usd(x));

function table(days, total) {
  const head = ['day', 'closed', 'stas', 'ok', 'agents', 'wait', '$', 'stas/t', 'ok/t', 'agents/t', 'wait/t', '$/t'];
  const cells = (key, r) => [key, r.tasks_closed, r.stas, r.stas_ok, hours(r.work_sum_s), hours(r.wait_s), money(r.usd),
    num(r.per_task.stas), num(r.per_task.stas_ok), hours(r.per_task.work_sum_s), hours(r.per_task.wait_s), money(r.per_task.usd)];
  return alignTable([head, ...days.map((d) => cells(d.day, d)), cells('total', total)]);
}

// deps: { now, decisions, durations, spend, vaults } - подмена в тестах; по умолчанию живые отчёты.
export async function tasksReport(args, opts, env, deps = {}) {
  if (args.length) return { code: EXIT.REFUSED, error: `stats tasks takes no arguments, got: ${args.join(' ')}` };
  if (['file', 'spawns-extra', 'cap-wait'].some((k) => opts[k] !== undefined)) {
    return { code: EXIT.REFUSED, error: 'stats tasks takes no --file, --spawns-extra or --cap-wait' };
  }
  if (opts.by !== undefined && opts.by !== 'day') return { code: EXIT.REFUSED, error: `--by must be day, got: ${opts.by}` };
  const asked = parsePeriod(opts);
  if (asked.error) return { code: EXIT.REFUSED, error: asked.error };
  const today = localDate(deps.now ?? Date.now());
  const since = asked.since ?? shiftDay(asked.until ?? shiftDay(today, 1), -7);

  // Все три отчёта получают один период: без since decisions и spend считали бы всё время.
  const sub = { since, ...(asked.until ? { until: asked.until } : {}), by: 'day' };
  // По очереди и spend первым: durations разбирает транскрипты синхронно и держит цикл событий дольше таймаута
  // запроса к Loki (5 с) - параллельно деньги пропадали.
  const reports = [];
  for (const report of [deps.spend ?? spend, deps.decisions ?? decisions, deps.durations ?? durations]) {
    reports.push(await report([], { ...sub }, env));
  }
  const failed = reports.find((r) => r.code !== EXIT.OK);
  if (failed) return failed;
  const [cost, dec, dur] = reports;

  const warnings = [...new Set(reports.flatMap((r) => r.warnings ?? []))];
  const closed = closedTasks(deps.vaults ?? vaultList(env, env.HOME || homedir()), warnings);

  const rows = new Map();
  for (let day = since; day < (asked.until ?? nextDayKey(today)); day = nextDayKey(day)) {
    rows.set(day, { day, ...zero(), tasks_closed: closed.get(day) ?? 0 });
  }
  for (const g of dec.groups) {
    const row = rows.get(g.key);
    if (row) { row.stas = g.roles.stas.decided; row.stas_ok = g.roles.stas.ok; }
  }
  for (const d of dur.days) {
    const row = rows.get(d.day);
    if (!row) continue;
    row.work_sum_s += d.work_sum_s;
    row.wait_s += d.wait_decision_s + d.wait_ok_s + d.wait_read_s;
  }
  const spent = new Map(cost.groups.map((g) => [g.key, g.usd]));
  for (const row of rows.values()) row.usd = cost.total == null ? null : spent.get(row.day) ?? 0;

  const total = zero();
  for (const row of rows.values()) for (const k of SUMS) total[k] += row[k] ?? 0;
  total.usd = cost.total == null ? null : Math.round(total.usd * 1e6) / 1e6;

  const t = withPerTask(total);
  const days = [...rows.values()].map(withPerTask);
  const p = t.per_task;
  const head = `${t.tasks_closed} task${t.tasks_closed === 1 ? '' : 's'} closed${periodLabel({ since, until: asked.until })}; per task: `
    + `Stas ${num(p.stas)}, ok ${num(p.stas_ok)}, agents ${hours(p.work_sum_s)}, waiting ${hours(p.wait_s)}, ${money(p.usd)}`;
  return {
    code: EXIT.OK, warnings, text: opts.by ? `${head}\n${table(days, t)}` : head,
    since, until: asked.until ?? null, by: opts.by ?? null, total: t, days,
  };
}
