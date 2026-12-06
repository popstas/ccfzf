// claude-wt stats codex: что тратит codex - запуски по видам, токены, расход квоты, длительность. Источник -
// rollout-файлы $CODEX_HOME/sessions (cli/lib/codex-rollouts.mjs), своего журнала нет. Вид запуска:
//   review - ревью claude-wt review (id в reviews.jsonl; без журнала - промпт ревью у codex_exec);
//   child  - дочерняя сессия codex (id в ~/.ccfzf/codex-sessions.jsonl: spawn --agent codex и claude-wt agent codex);
//   exec   - прочий codex_exec (codex:rescue и ручные);
//   tui    - прочий интерактивный codex.
// Квота общая на аккаунт и параллельные запуски смешиваются, поэтому расход - разница used_percent конца и начала
// запуска (≈); сброс окна посередине - расход неизвестен, запуск в сумму этого окна не входит.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readCodexSessions } from './bus/adapters/codex-sessions.mjs';
import { listRollouts, readRollout, rolloutsDir } from './codex-rollouts.mjs';
import { readJson } from './sources.mjs';
import { EXIT } from './out.mjs';
import { alignTable, groupBy, human, minutes } from './report-table.mjs';
import { readReviews, reviewsFile } from './review-log.mjs';
import { inPeriod, localDate, parsePeriod, periodLabel, projectOf } from './stats.mjs';

export const KINDS = ['review', 'child', 'exec', 'tui'];
const BY = { day: (r) => localDate(r.startAt), project: (r) => r.project ?? '?', kind: (r) => r.kind };

export function classify(r, { reviewIds = new Set(), childIds = new Set() } = {}) {
  if (reviewIds.has(r.id) || (r.isReviewPrompt && r.originator === 'codex_exec')) return 'review';
  if (childIds.has(r.id)) return 'child';
  return r.originator === 'codex_exec' ? 'exec' : 'tui';
}

const zeroTokens = () => ({ input: 0, cached: 0, output: 0, reasoning: 0 });
const emptyGroup = () => ({ runs: 0, tokens: zeroTokens(), quota5h: 0, quotaWeek: 0, quotaUnknown: 0, quotaUnknown5h: 0, quotaUnknownWeek: 0, durationMs: 0 });

function add(g, r) {
  g.runs++;
  if (r.tokens) for (const k of Object.keys(g.tokens)) g.tokens[k] += r.tokens[k] ?? 0;
  const p = r.quota?.primary?.used;
  const w = r.quota?.secondary?.used;
  if (Number.isFinite(p)) g.quota5h += p;
  if (Number.isFinite(w)) g.quotaWeek += w;
  // Окно сбросилось посередине или снимков квоты нет - расход неизвестен: в сумму не входит, запуск считается.
  if (!Number.isFinite(p)) g.quotaUnknown5h++;
  if (!Number.isFinite(w)) g.quotaUnknownWeek++;
  if (!Number.isFinite(p) || !Number.isFinite(w)) g.quotaUnknown++;
  g.durationMs += r.durationMs ?? 0;
}

// rollouts - с полем kind. byKind - всегда по всем видам; unknown - запуски без расхода одного из окон.
export function summarizeCodex(rollouts) {
  const total = emptyGroup();
  const byKind = Object.fromEntries(KINDS.map((k) => [k, emptyGroup()]));
  for (const r of rollouts) {
    add(total, r);
    add(byKind[r.kind] ?? (byKind[r.kind] = emptyGroup()), r);
  }
  return { runs: total.runs, tokens: total.tokens, quota5h: total.quota5h, quotaWeek: total.quotaWeek, durationMs: total.durationMs, quotaUnknown: total.quotaUnknown, quotaUnknown5h: total.quotaUnknown5h, quotaUnknownWeek: total.quotaUnknownWeek, byKind };
}

const quotaCell = (v, unknown) => `≈${Math.round(v)}%${unknown ? `+${unknown}?` : ''}`;

function renderTable(by, groups, total) {
  const head = [by, 'runs', 'input', 'cached', 'output', 'reasoning', '5h', 'week', 'time'];
  const cells = (key, s) => [key, s.runs, human(s.tokens.input), human(s.tokens.cached), human(s.tokens.output), human(s.tokens.reasoning),
    quotaCell(s.quota5h, s.quotaUnknown5h), quotaCell(s.quotaWeek, s.quotaUnknownWeek), minutes(s.durationMs)].map(String);
  return alignTable([head, ...groups.map((g) => cells(g.key, g)), cells('total', total)]);
}

export function loadRollouts(env, period) {
  const dir = rolloutsDir(env);
  const sinceMs = period.since ? Date.parse(`${period.since}T00:00:00Z`) - 86400000 : undefined;
  const untilMs = period.until ? Date.parse(`${period.until}T00:00:00Z`) + 86400000 : undefined;
  const recall = readJson(env.CCFZF_WORKTREES_FILE || join(env.HOME || homedir(), '.ccfzf', 'worktrees.json')) ?? {};
  const out = [];
  let bad = 0;
  for (const f of listRollouts(dir, { sinceMs, untilMs })) {
    const r = readRollout(f);
    if (!r) { bad++; continue; }
    if (!r.startAt || !inPeriod(r.startAt, period)) continue;
    out.push({ ...r, project: r.cwd ? projectOf(r.cwd, { recall }) : null });
  }
  return { dir, rollouts: out, bad };
}

export async function codexReport(args, opts, env) {
  if (args.length) return { code: EXIT.REFUSED, error: `stats codex takes no arguments, got: ${args.join(' ')}` };
  if (opts.file !== undefined) return { code: EXIT.REFUSED, error: 'stats codex takes no --file: it reads the rollout files of codex ($CODEX_HOME/sessions)' };
  const period = parsePeriod(opts);
  if (period.error) return { code: EXIT.REFUSED, error: period.error };
  const by = opts.by;
  if (by !== undefined && !Object.hasOwn(BY, by)) return { code: EXIT.REFUSED, error: `--by must be day, project or kind, got: ${by}` };
  const warnings = [];
  const { dir, rollouts, bad } = loadRollouts(env, period);
  if (bad) warnings.push(`${bad} rollout file${bad === 1 ? '' : 's'} unreadable, skipped`);
  const reviewFile = reviewsFile(env);
  // Журнал ревью - только уточнение вида (review): не читается - предупреждение, ревью узнаются по промпту.
  let reviewIds = new Set();
  if (reviewFile) {
    try { reviewIds = new Set(readReviews(reviewFile).rows.map((r) => r.codexSession).filter(Boolean)); } catch (e) { warnings.push(`reviews journal unreadable (${reviewFile}): ${e.code ?? e.message}`); }
  }
  const sessions = readCodexSessions({ env });
  const childIds = new Set([...sessions.keys(), ...[...sessions.values()].flatMap((r) => r.movedFrom ?? [])]);
  const rows = rollouts.map((r) => ({ ...r, kind: classify(r, { reviewIds, childIds }) }));
  const total = summarizeCodex(rows);
  const groups = [];
  const groupBy_ = by ?? 'kind';
  if (groupBy_ === 'kind') {
    for (const k of KINDS) if (total.byKind[k].runs) groups.push({ key: k, ...total.byKind[k] });
  } else {
    for (const [k, rs] of groupBy(rows, BY[groupBy_])) groups.push({ key: k, ...summarizeCodex(rs) });
  }
  const kinds = KINDS.map((k) => `${k} ${total.byKind[k].runs}`).join(', ');
  const head = `${total.runs} codex runs${periodLabel(period)} (${kinds}); quota is ≈ the change of the shared account's used_percent, "+N?" - runs whose window was reset or unseen`;
  const text = rows.length ? `${head}\n${renderTable(groupBy_, groups, total)}` : `${head}`;
  const { byKind, ...totals } = total;
  return { code: EXIT.OK, warnings, text, sessionsDir: dir, since: period.since, until: period.until, by: by ?? null, total: totals, byKind, groups };
}
