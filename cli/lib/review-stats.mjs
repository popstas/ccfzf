// claude-wt stats review: как идут ревью codex - по журналу reviews.jsonl (cli/lib/review-log.mjs): прогонов,
// доля с CRITICAL/MAJOR среди завершённых, сбои по причинам (лимит - отдельно), не подтверждённые (история из
// /tmp: код выхода неизвестен), средняя длительность, расход квоты на прогон (по rollout, ≈), находки первого
// прогона ветки (главный показатель окупаемости), прогоны 2+ (с --rejected и [REPEAT]) и прогонов на ветку.
// reviewsByBranch - вход для части 3 (доля fix-PR у PR с ревью и без): список прогонов, не свёрнутая карта.
import { join } from 'node:path';
import { homedir } from 'node:os';
import { listRollouts, readRollout, rolloutsDir } from './codex-rollouts.mjs';
import { EXIT } from './out.mjs';
import { alignTable, groupBy, minutes, pct } from './report-table.mjs';
import { isCompleted, readReviews, reviewsFile, runKey, runNumbers } from './review-log.mjs';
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
const completed = isCompleted;

const worstOf = (r) => (r.critical > 0 ? 'CRITICAL' : r.major > 0 ? 'MAJOR' : r.minor > 0 ? 'MINOR' : 'NONE');

// Прогоны для связи ветки с PR (часть 3): список по возрастанию at, не свёрнутая карта:
// { at, mode, code, repo, branch, headSha, project, run, rejectedGiven, repeats, firstRunWorst }.
// firstRunWorst - худшая severity ПЕРВОГО завершённого прогона той же ветки (для --plan - того же плана):
// CRITICAL | MAJOR | MINOR | NONE (первый прогон чистый), null - у ветки нет завершённого прогона или нет ветки.
// Прогоны 2+ включают повторы отклонённых замечаний, поэтому PR 3 берёт её, а не худшую за все прогоны.
// Решение «есть ли у PR завершённое branch-ревью» принимает вызывающий: mode branch, code 0|1, repo+branch,
// до mergedAt; лимит, таймаут, 127, --plan и неподтверждённые группу не меняют.
export function reviewsByBranch(rows, runs = runNumbers(rows)) {
  const first = new Map();
  for (const r of [...rows].sort((a, b) => String(a.at).localeCompare(String(b.at)))) {
    const k = runKey(r);
    if (k !== null && completed(r) && !first.has(k)) first.set(k, worstOf(r));
  }
  return [...rows]
    .sort((a, b) => String(a.at).localeCompare(String(b.at)))
    .map((r) => ({
      at: r.at, mode: r.mode ?? 'branch', code: r.code ?? null, repo: r.repo ?? null, branch: r.branch ?? null, headSha: r.headSha ?? null,
      project: r.project ?? null, run: runs.get(r) ?? null, rejectedGiven: r.rejectedGiven ?? null, repeats: r.repeats ?? 0,
      firstRunWorst: first.get(runKey(r)) ?? null,
    }));
}

// Ветки: сколько завершённых прогонов на ветку (медиана, максимум), доля веток, у которых последний завершённый
// прогон чистый, и - главный показатель окупаемости - находки ПЕРВОГО завершённого прогона ветки.
function branchStats(rows, mode, runs) {
  const groups = new Map();
  for (const r of [...rows].sort((a, b) => String(a.at).localeCompare(String(b.at)))) {
    if ((r.mode ?? 'branch') !== mode || !completed(r)) continue;
    const k = runKey(r);
    if (k === null) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const counts = [...groups.values()].map((g) => g.length);
  // Первый прогон ветки - завершённый с номером 1; если он вне выбранных строк (до --since, другой день), ветка в
  // показатель не входит.
  const firsts = [...groups.values()].map((g) => g.find((r) => (runs.get(r) ?? 1) === 1)).filter(Boolean);
  const withIssues = firsts.filter((r) => r.code === 1).length;
  const lastClean = [...groups.values()].filter((g) => g[g.length - 1].code === 0).length;
  return {
    total: groups.size,
    firstRun: { branches: firsts.length, issues: withIssues, share: share(withIssues, firsts.length), findings: firsts.reduce((a, r) => a + r.critical + r.major, 0) },
    runsPerBranch: { median: median(counts), max: counts.length ? Math.max(...counts) : null },
    lastClean: { branches: lastClean, share: share(lastClean, groups.size) },
  };
}

// quotaOf(row) -> расход окна 5 ч (процентные пункты) или null. runs - Map строка -> номер прогона (по всему журналу,
// а не по выбранному периоду: первый прогон ветки мог быть до --since); по умолчанию считается по rows.
export function summarizeReviews(rows, { quotaOf, runs = runNumbers(rows) } = {}) {
  const f = { limit: 0, timeout: 0, emptyDiff: 0, failed: 0, notFound: 0 };
  let done = 0; let issues = 0; let clean = 0; let unconfirmed = 0; let durSum = 0; let durN = 0; let quotaSum = 0; let quotaN = 0; let backfill = 0; let repeats = 0;
  const later = { runs: 0, issues: 0, withRejected: 0, repeats: 0 };
  for (const r of rows) {
    if (r.backfill) backfill++;
    repeats += r.repeats ?? 0;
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
    if (completed(r) && runKey(r) !== null && (runs.get(r) ?? 1) >= 2) {
      later.runs++;
      if (r.code === 1) later.issues++;
      if (r.rejectedGiven > 0) later.withRejected++;
      later.repeats += r.repeats ?? 0;
    }
    if (r.durationMs > 0) { durSum += r.durationMs; durN++; }
    const q = quotaOf?.(r);
    if (Number.isFinite(q)) { quotaSum += q; quotaN++; }
  }
  const b = branchStats(rows, 'branch', runs);
  const p = branchStats(rows, 'plan', runs);
  return {
    runs: rows.length, completed: done, clean, issues, issuesShare: share(issues, done), failures: f, unconfirmed, backfill, repeats,
    avgDurationMs: durN ? Math.round(durSum / durN) : null,
    quotaPerRun: quotaN ? Math.round((quotaSum / quotaN) * 100) / 100 : null, quotaRuns: quotaN,
    firstRun: b.firstRun, firstRunPlan: p.firstRun, laterRuns: later,
    branches: { total: b.total, runsPerBranch: b.runsPerBranch, lastClean: b.lastClean },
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
  const fr = s.firstRun;
  out.push(line('first run', fr.branches, `of a branch: with CRITICAL/MAJOR ${fr.issues}${fr.share == null ? '' : ` (${pct(fr.share)})`}, ${fr.findings} CRITICAL/MAJOR findings`));
  if (s.firstRunPlan.branches) out.push(line('  plans', s.firstRunPlan.branches, `first run with CRITICAL/MAJOR ${s.firstRunPlan.issues}${s.firstRunPlan.share == null ? '' : ` (${pct(s.firstRunPlan.share)})`}`));
  const l = s.laterRuns;
  out.push(line('runs 2+', l.runs, `with CRITICAL/MAJOR ${l.issues}, with --rejected ${l.withRejected}, [REPEAT] ${l.repeats}`));
  out.push('  (runs 2+ include repeats of rejected findings; without --rejected they cannot be told apart)');
  const b = s.branches;
  out.push(line('branches', b.total, `runs per branch: median ${b.runsPerBranch.median ?? '-'}, max ${b.runsPerBranch.max ?? '-'}; last run clean ${b.lastClean.branches}${b.lastClean.share == null ? '' : ` (${pct(b.lastClean.share)})`}`));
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
  // Номера прогонов - по всему журналу: первый прогон ветки мог быть раньше --since.
  const runs = runNumbers(all);
  const rows = all.filter((r) => inPeriod(r.at, period));
  const quotas = quotaMap(env, rows);
  const quotaOf = (r) => (r.codexSession ? quotas.get(r.codexSession) : undefined);
  const total = summarizeReviews(rows, { quotaOf, runs });
  const groups = by ? groupBy(rows, BY[by]).map(([k, rs]) => ({ key: k, ...summarizeReviews(rs, { quotaOf, runs }) })) : [];
  const head = `${file}: ${total.runs} review runs${periodLabel(period)}`;
  const text = by ? `${head}\n${table(groups, total, by)}` : overview(total, head);
  return { code: EXIT.OK, warnings, text, file, since: period.since, until: period.until, by: by ?? null, total, groups };
}
