// claude-wt stats models: отчёт по журналу запусков детей ~/.ccfzf/stats/spawn-models.jsonl - доля запусков
// исполнителей с --model и --no-advisor, модели, --effort; coord и codex отдельно. Спека:
// docs/superpowers/specs/2026-12-04-model-stats-design.md.
import { AGENTS, busKinds, spawnableKinds } from '../agents.mjs';
import { busSessions } from '../bus-sessions.mjs';
import { homedir } from 'node:os';
import { EXIT } from '../out.mjs';
import { inPeriod, localDate, parsePeriod, periodLabel, readStats, statsFile, summarize } from '../stats.mjs';
import { paths, readAgents, readChildren, readState, UUID } from '../sources.mjs';
import { resolveSession, resolveError } from '../resolve.mjs';
import { buildReport, parseSince, readTreeCost, renderReport } from '../tree-cost.mjs';
import { costBySession, lokiUrl } from '../loki.mjs';
import { buildTree, periodOf, spendReport } from '../spend.mjs';
import { decisionsFile, divergenceFile, fromDivergence, readJsonl, readTree, ROLES, summarizeDecisions } from '../decisions.mjs';

const BY = { day: (r) => localDate(r.at), project: (r) => r.project ?? '?' };
const pct = (x) => (x == null ? '' : `${Math.round(x * 100)}%`);
const list = (o) => Object.entries(o).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, n]) => `${k} ${n}`).join(', ');

function overview(s, head) {
  const chosenModels = Object.fromEntries(Object.entries(s.models).filter(([k]) => k !== 'default' && !k.endsWith('?')));
  const unsure = Object.fromEntries(Object.entries(s.models).filter(([k]) => k.endsWith('?')));
  const effortChosen = Object.fromEntries(Object.entries(s.effort).filter(([k]) => !k.endsWith('?')));
  const effortUnsure = Object.fromEntries(Object.entries(s.effort).filter(([k]) => k.endsWith('?')));
  const line = (label, n, rest = '') => `${label.padEnd(16)}${String(n).padStart(4)}${rest ? `  ${rest}` : ''}`.trimEnd();
  const out = [head, line('executors', s.executors)];
  out.push(line('  with --model', s.withModel, `${pct(s.withModelShare).padStart(4)}  ${list(chosenModels)}`));
  out.push(line('  default', s.models.default ?? 0));
  for (const [k, n] of Object.entries(unsure)) out.push(line(`  ${k}`, n, '      backfill: chosen or default, cannot tell'));
  out.push(line('  --no-advisor', s.noAdvisor, pct(s.noAdvisorShare).padStart(4)));
  out.push(line('  --effort', s.withEffort, `${pct(s.executors ? s.withEffort / s.executors : null).padStart(4)}  ${list(effortChosen)}`));
  for (const [k, n] of Object.entries(effortUnsure)) out.push(line(`  effort ${k}`, n, '      backfill: chosen or default, cannot tell'));
  out.push(line('coord', s.coord, list(s.coordModels)));
  // Строка codex есть всегда (так было), остальные агенты - только когда запуски есть.
  for (const k of spawnableKinds()) if (s[k] || k === AGENTS.codex.key) out.push(line(k, s[k]));
  if (s.unknown) out.push(line('unknown outcome', s.unknown));
  if (s.backfill) out.push(line('backfill', s.backfill));
  return out.join('\n');
}

function table(groups, total, by) {
  const head = [by, 'exec', '--model', '%', 'no-adv', '%', 'effort', 'coord', ...spawnableKinds(), 'models'];
  const cells = (key, s) => [key, s.executors, s.withModel, pct(s.withModelShare), s.noAdvisor, pct(s.noAdvisorShare),
    s.withEffort, s.coord, ...spawnableKinds().map((k) => s[k]), list(s.models)].map(String);
  const rows = [head, ...groups.map((g) => cells(g.key, g)), cells('total', total)];
  const width = head.map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((c, i) => {
    if (i === r.length - 1) return c;
    return i === 0 ? c.padEnd(width[i]) : c.padStart(width[i]);
  }).join('  ').trimEnd()).join('\n');
}

export async function models(args, opts, env) {
  if (args.length) return { code: EXIT.REFUSED, error: `stats models takes no arguments, got: ${args.join(' ')}` };
  const period = parsePeriod(opts);
  if (period.error) return { code: EXIT.REFUSED, error: period.error };
  const by = opts.by;
  if (by !== undefined && !Object.hasOwn(BY, by)) return { code: EXIT.REFUSED, error: `--by must be day or project, got: ${by}` };
  const file = opts.file ?? statsFile(env.HOME || homedir());
  const { rows: all, bad, missing } = readStats(file);
  const rows = all.filter((r) => inPeriod(r.at, period));
  const warnings = [];
  if (missing) warnings.push(`no journal yet: ${file}`);
  if (bad) warnings.push(`${bad} unreadable line${bad === 1 ? '' : 's'} skipped in ${file}`);
  const total = summarize(rows);
  const groups = [];
  if (by) {
    const keyOf = BY[by];
    const buckets = new Map();
    for (const r of rows) {
      const k = keyOf(r);
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(r);
    }
    for (const k of [...buckets.keys()].sort()) groups.push({ key: k, ...summarize(buckets.get(k)) });
  }
  const head = `${file}: ${total.launches} launches${periodLabel(period)}`;
  const text = by ? `${head}\n${table(groups, total, by)}` : overview(total, head);
  return { code: EXIT.OK, warnings, text, file, since: period.since, until: period.until, by: by ?? null, total, groups };
}

// codex/agy-детей в claude agents не бывает: открыты, если их участник шины жив. Шину не прочитать - null.
function liveBusIds(p, env) {
  try {
    return new Set(busKinds().flatMap((k) => busSessions(p, env, k)).flatMap((s) => [s.sessionId, s.agentId]));
  } catch {
    return null;
  }
}

// claude-wt stats cost [<session>] [--since <время>] [--until <время>]: стоимость дерева head - он сам и все
// потомки по ~/.ccfzf/children и spawn-models.jsonl, закрытые тоже. Деньги - из Loki за период [since, until):
// сессия входит, если расход в периоде был, дата её создания значения не имеет. Loki недоступен: открытый
// период (только --since) - как раньше по status.json (`ccfzf --tree-cost`, накопленная стоимость, потомки
// отбираются по дате создания) с предупреждением; закрытый (--until) - деньги `?`, status.json его не даёт.
// deps.fetchImpl и deps.now - подмена сети и часов в тестах.
export async function cost(args, opts, env, deps = {}) {
  if (args.length > 1) return { code: EXIT.REFUSED, error: `stats cost takes one session at most, got: ${args.join(' ')}` };
  if (opts.by !== undefined || opts.file !== undefined) return { code: EXIT.REFUSED, error: 'stats cost takes no --by or --file' };
  const period = periodOf(opts, { rich: true, now: deps.now });
  if (period.error) return { code: EXIT.REFUSED, error: period.error };
  const since = period.since == null ? null : period.since / 1000;
  const until = period.until == null ? null : period.until / 1000;
  const p = paths(env);
  const warnings = [];
  const arg = args[0] ?? env.CLAUDE_CODE_SESSION_ID;
  if (!arg) return { code: EXIT.REFUSED, error: 'no session: name one, or run inside a Claude Code session (CLAUDE_CODE_SESSION_ID)' };
  // Имена и открытость - необязательны: без них отчёт беднее, но сумма та же.
  let state = null;
  try { state = readState({ bin: p.ccfzfBin }); } catch (e) { warnings.push(`no names from ccfzf --state: ${e.message}`); }
  let agents = null;
  try { agents = readAgents({ bin: p.claudeBin }); } catch (e) { warnings.push(`open/closed unknown: ${e.message}`); }
  // Полный id - как есть: закрытый head мог не попасть в 500 строк --state.
  let id = UUID.test(arg) ? arg.toLowerCase() : null;
  if (!id) {
    const r = resolveSession(arg, { state, agents: agents ?? [] });
    if (r.error) return { code: r.error === 'ambiguous' ? EXIT.REFUSED : EXIT.NOT_FOUND, error: resolveError(arg, r), warnings };
    id = r.id;
  }
  const titles = new Map((state?.sessions ?? []).filter((s) => s.title).map((s) => [s.id, s.title]));
  const live = agents ? new Map(agents.filter((a) => a?.sessionId).map((a) => [a.sessionId, a])) : null;
  const home = env.HOME || homedir();
  const tree = buildTree({ root: id, children: readChildren(p.childrenDir), spawns: readStats(statsFile(home)).rows });
  const liveBus = liveBusIds(p, env);
  const loki = await costBySession({ url: lokiUrl(env), fromMs: period.fromMs, toMs: period.toMs, fetchImpl: deps.fetchImpl });
  let report;
  if (loki.ok) {
    report = buildReport({ ...tree, since }, { titles, live, liveBus, costs: loki, source: 'loki', until });
  } else {
    warnings.push(`loki unavailable: ${loki.error}`);
    if (until != null) {
      warnings.push('--until needs Loki: status.json keeps the cost of a session whole, not of a closed period; costs are unknown');
      report = buildReport({ ...tree, since }, { titles, live, liveBus, source: 'none', until });
    } else {
      report = buildReport(readTreeCost(p.ccfzfBin, id, since), { titles, live, liveBus, source: 'status.json' });
    }
  }
  return { code: EXIT.OK, warnings, text: renderReport(report), ...report };
}

// claude-wt stats spend: деньги Claude из Loki по разрезам; логика - cli/lib/spend.mjs.
export const spend = (args, opts, env, deps) => spendReport(args, opts, env, deps);

// claude-wt stats decisions [--since YYYY-MM-DD] [--by day|project|tree] [--file <path>] [--json]: кто
// сколько решил - Стас (ответы без оков, divergence.jsonl), автопилот (ADR), head и coord (сами, ответы
// детям, вопросы вверх), консультант head-session, доля Стаса и вето (его вето отдельно). Журнал - ~/.ccfzf/decisions/decisions.jsonl (cli/lib/decisions.mjs).
// Ключ группы - для разбиения, подпись - для таблицы: у деревьев ключ - полный id корня (имена и
// префиксы id бывают одинаковыми), подпись - имя или первые 8 знаков.
const str = (v) => (typeof v === 'string' && v ? v : null);
const DECISIONS_BY = {
  day: (r) => localDate(r.at),
  project: (r) => str(r.project) ?? '?',
  tree: (r) => str(r.rootHead) ?? '?',
};
function treeLabels(keys, tree) {
  const label = new Map(keys.map((k) => [k, k === '?' ? '?' : (tree.labelOf(k) ?? k.slice(0, 8))]));
  const seen = new Map();
  for (const l of label.values()) seen.set(l, (seen.get(l) ?? 0) + 1);
  for (const [k, l] of label) if (seen.get(l) > 1 && k !== '?') label.set(k, `${l} (${k.slice(0, 8)})`);
  return label;
}
// ADR одного OP_ID - одна строка: бэкфилл мог дописать его рядом со строкой notify. Живая важнее.
function dedupeAdr(rows) {
  const best = new Map();
  for (const r of rows) {
    if (r.kind !== 'adr' || typeof r.op !== 'string') continue;
    const prev = best.get(r.op);
    if (!prev || (prev.backfill && !r.backfill)) best.set(r.op, r);
  }
  return rows.filter((r) => r.kind !== 'adr' || typeof r.op !== 'string' || best.get(r.op) === r);
}

function rolesTable(s) {
  const head = ['by', 'decided', 'self', 'answered', 'adr', 'up', 'up(cli)', 'ok', 'relayed'];
  const rows = [head, ...ROLES.map((k) => {
    const r = s.roles[k];
    return [k, r.decided, r.self, r.answered, r.adr, r.up, r.upReported, r.ok, r.relayed].map(String);
  })];
  return alignTable(rows);
}

function alignTable(rows) {
  const width = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((c, i) => (i === 0 ? c.padEnd(width[i]) : c.padStart(width[i]))).join('  ').trimEnd()).join('\n');
}

function groupsTable(groups, total, by) {
  const head = [by, 'decided', 'stas', '%', 'autopilot', 'head', 'coord', 'executor', 'consultant', 'veto', 'veto(cons)'];
  const cells = (key, s) => [key, s.decisions, s.roles.stas.decided, pct(s.stasShare), s.roles.autopilot.decided,
    s.roles.head.decided, s.roles.coord.decided, s.roles.executor.decided, s.roles.consultant.decided, s.veto, s.vetoConsultant].map(String);
  return alignTable([head, ...groups.map((g) => cells(g.key, g)), cells('total', total)]);
}

export async function decisions(args, opts, env) {
  if (args.length) return { code: EXIT.REFUSED, error: `stats decisions takes no arguments, got: ${args.join(' ')}` };
  const period = parsePeriod(opts);
  if (period.error) return { code: EXIT.REFUSED, error: period.error };
  const by = opts.by;
  if (by !== undefined && !Object.hasOwn(DECISIONS_BY, by)) return { code: EXIT.REFUSED, error: `--by must be day, project or tree, got: ${by}` };
  const file = opts.file ?? decisionsFile(env);
  const divFile = divergenceFile(env);
  const warnings = [];
  const read = (f, key) => {
    if (!f) return [];
    const { rows, bad, missing } = readJsonl(f, key);
    if (missing) warnings.push(`no journal yet: ${f}`);
    if (bad) warnings.push(`${bad} unreadable line${bad === 1 ? '' : 's'} skipped in ${f}`);
    return rows;
  };
  const tree = readTree(env);
  const cache = new Map();
  const all = [...read(file, 'at'), ...read(divFile, 'ts').map((r) => fromDivergence(r, tree, cache))];
  const deduped = dedupeAdr(all);
  const rows = deduped.filter((r) => inPeriod(r.at, period));
  const total = summarizeDecisions(rows);
  const groups = [];
  if (by) {
    const buckets = new Map();
    for (const r of rows) {
      const k = DECISIONS_BY[by](r);
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(r);
    }
    const label = by === 'tree' ? treeLabels([...buckets.keys()], tree) : new Map([...buckets.keys()].map((k) => [k, k]));
    const keys = [...buckets.keys()].sort((a, b) => label.get(a).localeCompare(label.get(b)) || a.localeCompare(b));
    for (const k of keys) {
      groups.push({ key: label.get(k), ...(by === 'tree' && k !== '?' ? { rootHead: k } : {}), ...summarizeDecisions(buckets.get(k)) });
    }
  }
  const headLine = `${total.decisions} decisions${periodLabel(period)}: Stas ${total.roles.stas.decided}`
    + `${total.stasShare == null ? '' : ` (${pct(total.stasShare)})`}, veto ${total.veto}`
    + `${total.vetoReported ? ` (reported ${total.vetoReported})` : ''}`
    + `${total.vetoConsultant ? `, consultant veto ${total.vetoConsultant}` : ''}${total.backfill ? `, backfill ${total.backfill}` : ''}`;
  const text = `${headLine}\n${by ? groupsTable(groups, total, by) : rolesTable(total)}`;
  return { code: EXIT.OK, warnings, text, file, divergenceFile: divFile, since: period.since, until: period.until, by: by ?? null, total, groups };
}

// claude-wt stats codex [--since] [--until] [--by day|project|kind] [--json]: запуски codex по rollout-файлам
// (cli/lib/codex-usage.mjs). stats review - журнал ревью (cli/lib/review-stats.mjs). Логика - в своих модулях.
export async function codex(args, opts, env) {
  return (await import('../codex-usage.mjs')).codexReport(args, opts, env);
}

// claude-wt stats advisor [--since] [--until] [--by day|model|role|session|project] [--json]: вызовы advisor по
// транскриптам (cli/lib/advisor-usage.mjs).
export async function advisor(args, opts, env, deps) {
  return (await import('../advisor-usage.mjs')).advisorReport(args, opts, env, deps);
}

// claude-wt stats review [--since] [--until] [--by day|project] [--file <path>] [--json]: журнал ревью. Есть журнал
// PR (часть 3) - ещё строка «доля fix-PR после мержа у PR с ревью и без» (cli/lib/outcomes.mjs, без Loki).
export async function review(args, opts, env, deps = {}) {
  const res = await (await import('../review-stats.mjs')).reviewReport(args, opts, env);
  if (res.code !== EXIT.OK) return res;
  const { fixLine, reviewFixSection } = await import('../outcomes.mjs');
  // Тот же журнал ревью, что у основной части (--file); сбой дополнительной строки отчёт не роняет.
  let fix;
  try {
    fix = await reviewFixSection(opts.file ? { ...env, CCFZF_REVIEWS_LOG: opts.file } : env, parsePeriod(opts), deps);
  } catch (e) {
    return { ...res, warnings: [...(res.warnings ?? []), `fix-PR line skipped: ${e.message}`] };
  }
  if (!fix) return res;
  return { ...res, fixPr: fix, text: `${res.text}\n${fixLine(fix)}`, warnings: [...(res.warnings ?? []), ...fix.warnings] };
}

// claude-wt stats outcomes [--since] [--until] [--by day|project|model] [--spawns-extra <file>] [--json]: исходы
// задач по PR (cli/lib/outcomes.mjs).
export async function outcomes(args, opts, env, deps) {
  return (await import('../outcomes.mjs')).outcomesReport(args, opts, env, deps);
}

// claude-wt stats durations [--since] [--until] [--by day|project|type|task|role] [--cap-wait MIN] [--json]: время на
// задачу - работа ∪ и Σ, ожидание Стаса по видам, простой, срок (cli/lib/durations.mjs).
export async function durations(args, opts, env, deps) {
  return (await import('../durations.mjs')).durationsReport(args, opts, env, deps);
}
