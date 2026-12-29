// claude-wt stats calls: вызовы команд по дням или по caller из журнала calls.mjs и команды без вызовов.
import { homedir } from 'node:os';
import { EXIT } from './out.mjs';
import { callsFile, NEVER_COUNTED } from './calls.mjs';
import { shiftDay } from './loki.mjs';
import { alignTable, groupBy } from './report-table.mjs';
import { inPeriod, localDate, parsePeriod, periodLabel, readStats } from './stats.mjs';

const CALLERS = ['agent', 'terminal', 'script'];
const BY = ['day', 'caller'];

const count = (rows, keyOf) => Object.fromEntries(groupBy(rows, keyOf).map(([k, rs]) => [k, rs.length]));

// deps: { commands } - все команды диспетчера (для «без вызовов»); now - подмена часов.
export async function callsReport(args, opts, env, deps = {}) {
  if (args.length) return { code: EXIT.REFUSED, error: `stats calls takes no arguments, got: ${args.join(' ')}` };
  if (['file', 'spawns-extra', 'cap-wait'].some((k) => opts[k] !== undefined)) {
    return { code: EXIT.REFUSED, error: 'stats calls takes no --file, --spawns-extra or --cap-wait' };
  }
  const by = opts.by ?? 'day';
  if (!BY.includes(by)) return { code: EXIT.REFUSED, error: `--by must be day or caller, got: ${by}` };
  const asked = parsePeriod(opts);
  if (asked.error) return { code: EXIT.REFUSED, error: asked.error };
  const today = localDate(deps.now ?? Date.now());
  const since = asked.since ?? shiftDay(asked.until ?? shiftDay(today, 1), -7);
  const period = { since, until: asked.until };

  const file = callsFile(env.HOME || homedir());
  const { rows: all, bad, missing } = readStats(file);
  const rows = all.filter((r) => inPeriod(r.at, period));
  const warnings = [];
  if (missing) warnings.push(`no journal yet: ${file}`);
  if (bad) warnings.push(`${bad} unreadable line${bad === 1 ? '' : 's'} skipped in ${file}`);

  const dayOf = (r) => localDate(r.at);
  const commands = groupBy(rows, (r) => r.cmd)
    .map(([command, rs]) => ({ command, total: rs.length, days: count(rs, dayOf), callers: count(rs, (r) => r.caller) }))
    .sort((a, b) => b.total - a.total); // при равенстве - по алфавиту, как отдал groupBy
  const used = new Set(commands.map((c) => c.command));
  const unused = (deps.commands ?? []).filter((c) => !used.has(c) && !NEVER_COUNTED.includes(c)).sort();

  const totals = { total: rows.length, days: count(rows, dayOf), callers: count(rows, (r) => r.caller) };
  // Колонки - только дни с вызовами: длинный период не растит таблицу пустыми.
  const field = by === 'day' ? 'days' : 'callers';
  const columns = by === 'day' ? Object.keys(totals.days) : CALLERS;
  const cells = (name, c) => [name, ...columns.map((k) => c[field][k] ?? 0), c.total];
  const text = [
    `${rows.length} call${rows.length === 1 ? '' : 's'}${periodLabel(period)}: ${CALLERS.map((k) => `${k} ${totals.callers[k] ?? 0}`).join(', ')}`,
    ...(rows.length ? [alignTable([['command', ...columns, 'total'], ...commands.map((c) => cells(c.command, c)), cells('total', totals)])] : []),
    ...(unused.length ? [`no calls (${unused.length}): ${unused.join(', ')}`] : []),
  ].join('\n');

  return {
    code: EXIT.OK, warnings, text, file, since, until: asked.until, by, total: rows.length,
    callers: totals.callers, commands, unused,
  };
}
