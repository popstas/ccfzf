// claude-wt stats review: как идут ревью codex - по журналу reviews.jsonl (cli/lib/review-log.mjs): прогонов,
// доля с CRITICAL/MAJOR среди завершённых, сбои по причинам (лимит - отдельно), не подтверждённые (история из
// /tmp: код выхода неизвестен), средняя длительность, расход квоты на прогон (по rollout, ≈) и круги на ветку.
// reviewsByBranch - вход для части 3 (доля fix-PR у PR с ревью и без): список прогонов, не свёрнутая карта.
import { join } from 'node:path';
import { homedir } from 'node:os';
import { listRollouts, readRollout, rolloutsDir } from './codex-rollouts.mjs';
import { EXIT } from './out.mjs';
import { alignTable, groupBy, minutes, pct } from './report-table.mjs';
import { readReviews, reviewsFile } from './review-log.mjs';
import { inPeriod, localDate, parsePeriod, periodLabel } from './stats.mjs';

const BY = { day: (r) => localDate(r.at), project: (r) => r.project ?? '?' };
const share = (n, of) => (of ? Math.round((n / of) * 1000) / 1000 : null);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// Прогон «завершён», если ревью дало вердикт: code 0 или 1. Лимит, таймаут, пустой diff, сбой, 127 и
// неподтверждённая строка истории вердикта не дали.
const completed = (r) => r.code === 0 || r.code === 1;

// Прогоны для связи ветки с PR (часть 3): { at, mode, code, repo, branch, headSha, project } по возрастанию at.
// Решение «есть ли у PR завершённое branch-ревью» принимает вызывающий: mode branch, code 0|1, repo+branch,
// до mergedAt; лимит, таймаут, 127, --plan и неподтверждённые группу не меняют.
export function reviewsByBranch(rows) {
  return rows
    .map((r) => ({ at: r.at, mode: r.mode ?? 'branch', code: r.code ?? null, repo: r.repo ?? null, branch: r.branch ?? null, headSha: r.headSha ?? null, project: r.project ?? null }))
    .sort((a, b) => a.at.localeCompare(b.at));
}

// Прогонов на ветку до первого чистого: считаются завершённые прогоны ветки (mode branch) по порядку, включая первый
// code 0. Ветка = repo (иначе project) + имя: одноимённые ветки разных репо - разные ветки.
export function runsToClean(rows) {
  const groups = new Map();
  for (const r of reviewsByBranch(rows)) {
    if (r.mode !== 'branch' || !r.branch || !completed(r)) continue;
    const k = `${r.repo ?? r.project ?? '?'}:${r.branch}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const values = [];
  for (const runs of groups.values()) {
    const i = runs.findIndex((r) => r.code === 0);
    if (i >= 0) values.push(i + 1);
  }
  return { branches: groups.size, clean: values.length, values, avg: values.length ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 100) / 100 : null, median: median(values) };
}

// quotaOf(row) -> расход окна 5 ч (процентные пункты) или null.
export function summarizeReviews(rows, { quotaOf } = {}) {
  const f = { limit: 0, timeout: 0, emptyDiff: 0, failed: 0, notFound: 0 };
  let done = 0; let issues = 0; let clean = 0; let unconfirmed = 0; let durSum = 0; let durN = 0; let quotaSum = 0; let quotaN = 0; let backfill = 0;
  for (const r of rows) {
    if (r.backfill) backfill++;
    if (r.code === 0) { done++; clean++; } else if (r.code === 1) { done++; issues++; } else if (r.code === 127) f.notFound++;
    else if (r.code === 2) {
      if (r.reason === 'limit') f.limit++;
      else if (r.reason === 'timeout') f.timeout++;
      else if (r.reason === 'empty-diff') f.emptyDiff++;
      else f.failed++;
    } else if (r.code === null || r.code === undefined) {
      // Неподтверждённая строка истории: лимит по stderr в ней уже code 2, остальное - вердикт неизвестен.
      unconfirmed++;
    }
    if (r.durationMs > 0) { durSum += r.durationMs; durN++; }
    const q = quotaOf?.(r);
    if (Number.isFinite(q)) { quotaSum += q; quotaN++; }
  }
  const b = runsToClean(rows);
  return {
    runs: rows.length, completed: done, clean, issues, issuesShare: share(issues, done), failures: f, unconfirmed, backfill,
    avgDurationMs: durN ? Math.round(durSum / durN) : null,
    quotaPerRun: quotaN ? Math.round((quotaSum / quotaN) * 100) / 100 : null, quotaRuns: quotaN,
    branches: { total: b.branches, clean: b.clean, runsToClean: { avg: b.avg, median: b.median, values: b.values } },
  };
}

// Расход окна 5 ч по id rollout: читаются только нужные файлы.
function quotaMap(env, rows) {
  const ids = new Set(rows.map((r) => r.codexSession).filter(Boolean));
  const out = new Map();
  if (!ids.size) return out;
  const times = rows.map((r) => Date.parse(r.at)).filter(Number.isFinite);
  const sinceMs = Math.min(...times) - 86400000;
  for (const f of listRollouts(rolloutsDir(env), { sinceMs })) {
    const id = /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(f)?.[1];
    if (!id || !ids.has(id)) continue;
    const u = readRollout(f)?.quota?.primary?.used;
    if (Number.isFinite(u)) out.set(id, u);
  }
  return out;
}

const failSum = (s) => s.failures.limit + s.failures.timeout + s.failures.emptyDiff + s.failures.failed + s.failures.notFound;

function overview(s, head) {
  const f = s.failures;
  const line = (label, n, rest = '') => `${label.padEnd(16)}${String(n).padStart(4)}${rest ? `  ${rest}` : ''}`.trimEnd();
  const out = [head, line('runs', s.runs)];
  out.push(line('  completed', s.completed, `clean ${s.clean}, with CRITICAL/MAJOR ${s.issues}${s.issuesShare == null ? '' : ` (${pct(s.issuesShare)})`}`));
  out.push(line('  failed', failSum(s), `limit ${f.limit}, timeout ${f.timeout}, empty-diff ${f.emptyDiff}, failed ${f.failed}, not-found ${f.notFound}`));
  if (s.unconfirmed) out.push(line('  unconfirmed', s.unconfirmed, 'history from /tmp: the exit code is unknown, neither clean nor failed'));
  if (s.backfill) out.push(line('backfill', s.backfill));
  if (s.avgDurationMs != null) out.push(line('avg duration', minutes(s.avgDurationMs)));
  if (s.quotaPerRun != null) out.push(line('quota per run', `≈${s.quotaPerRun}%`, `of the 5 h window, over ${s.quotaRuns} runs with a rollout`));
  const b = s.branches;
  out.push(line('branches', b.total, `clean ${b.clean}${b.runsToClean.avg == null ? '' : `, runs to clean: avg ${b.runsToClean.avg}, median ${b.runsToClean.median}`}`));
  return out.join('\n');
}

function table(groups, total, by) {
  const head = [by, 'runs', 'clean', 'issues', '%', 'limit', 'other fail', 'unconfirmed'];
  const cells = (key, s) => [key, s.runs, s.clean, s.issues, pct(s.issuesShare), s.failures.limit, failSum(s) - s.failures.limit, s.unconfirmed].map(String);
  return alignTable([head, ...groups.map((g) => cells(g.key, g)), cells('total', total)]);
}

export async function reviewReport(args, opts, env) {
  if (args.length) return { code: EXIT.REFUSED, error: `stats review takes no arguments, got: ${args.join(' ')}` };
  const period = parsePeriod(opts);
  if (period.error) return { code: EXIT.REFUSED, error: period.error };
  const by = opts.by;
  if (by !== undefined && !Object.hasOwn(BY, by)) return { code: EXIT.REFUSED, error: `--by must be day or project, got: ${by}` };
  const file = opts.file ?? (reviewsFile(env) || join(env.HOME || homedir(), '.ccfzf', 'stats', 'reviews.jsonl'));
  const warnings = [];
  const { rows: all, bad, missing } = readReviews(file);
  if (missing) warnings.push(`no journal yet: ${file}`);
  if (bad) warnings.push(`${bad} unreadable line${bad === 1 ? '' : 's'} skipped in ${file}`);
  const rows = all.filter((r) => inPeriod(r.at, period));
  const quotas = quotaMap(env, rows);
  const quotaOf = (r) => (r.codexSession ? quotas.get(r.codexSession) : undefined);
  const total = summarizeReviews(rows, { quotaOf });
  const groups = by ? groupBy(rows, BY[by]).map(([k, rs]) => ({ key: k, ...summarizeReviews(rs, { quotaOf }) })) : [];
  const head = `${file}: ${total.runs} review runs${periodLabel(period)}`;
  const text = by ? `${head}\n${table(groups, total, by)}` : overview(total, head);
  return { code: EXIT.OK, warnings, text, file, since: period.since, until: period.until, by: by ?? null, total, groups };
}
