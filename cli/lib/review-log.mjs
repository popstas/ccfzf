// Журнал ревью ~/.ccfzf/stats/reviews.jsonl: строку на каждый прогон `claude-wt review` пишет сама команда
// (cli/lib/commands/review.mjs), историю с 25.11 - cli/scripts/reviews-backfill.mjs (строки с `backfill: true`).
// Читает claude-wt stats review. В журнале только счётчики, id, пути и ветки - ни промптов, ни текста находок.
// Дизайн: docs/superpowers/specs/2026-12-06-efficiency-metrics-design.md, «Журнал ревью».
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { appendJsonl } from './journal.mjs';
import { findRolloutById, rolloutsDir } from './codex-rollouts.mjs';
import { readJsonl } from './decisions.mjs';
import { callerSessionId } from './own.mjs';
import { projectOf } from './stats.mjs';

// Пустая переменная - журнал выключен (как у CCFZF_DECISIONS_LOG).
export const reviewsFile = (env) => env.CCFZF_REVIEWS_LOG ?? join(env.HOME || homedir(), '.ccfzf', 'stats', 'reviews.jsonl');

// owner/repo из url remote: git@github.com:o/r.git, https://github.com/o/r, ssh://git@host/o/r.git.
export function repoFromUrl(url) {
  if (typeof url !== 'string') return null;
  const m = /[:/]([^:/\s]+\/[^:/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? m[1] : null;
}

export function branchOf(top) {
  try { return execFileSync('git', ['branch', '--show-current'], { cwd: top, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { return null; }
}

export function repoOf(top) {
  try {
    return repoFromUrl(execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: top, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch { return null; }
}

// ---- stderr codex

// Заголовок codex: блок между двумя строками `--------`, в нём `session id: <id>`. Дальше в stderr идёт эхо
// промпта и файлов - строка `session id:` там не заголовок.
export function sessionIdFromStderr(text) {
  const lines = String(text ?? '').split('\n');
  const a = lines.findIndex((l) => l.trim() === '--------');
  if (a < 0) return null;
  const b = lines.findIndex((l, i) => i > a && l.trim() === '--------');
  for (const l of lines.slice(a + 1, b < 0 ? undefined : b)) {
    const m = /^session id:\s*([0-9a-f][0-9a-f-]{7,})\s*$/i.exec(l);
    if (m) return m[1];
  }
  return null;
}

// Лимит: строка `ERROR: You’ve hit your usage limit` (апостроф U+2019 или ') в конце stderr. Только хвост и
// только начало строки: промпт и файлы выше, а прогон, который сам про лимит пишет в находках, не лимит.
const LIMIT = /^ERROR: You[’']ve hit your usage limit/m;
export const limitInStderr = (text) => LIMIT.test(String(text ?? '').slice(-4096));

// ---- вердикт по тексту (общие правила judge() и истории)

// code по находкам и маркеру: CRITICAL/MAJOR - 1; только MINOR или маркер - 0; ни находок, ни маркера - 2.
export function codeOfFindings({ counts, findings, marker }) {
  if (counts.critical + counts.major > 0) return 1;
  if (marker || findings.length) return 0;
  return 2;
}

// ---- номер прогона ветки

// Ветка прогона: repo (иначе project) + имя ветки; для --plan - путь плана. Без ветки (detached HEAD) - null.
export const runKey = (r) => (r.mode === 'plan' ? (r.plan ? `plan:${r.plan}` : null) : (r.branch ? `${r.repo ?? r.project ?? '?'}:${r.branch}` : null));
export const isCompleted = (r) => r.code === 0 || r.code === 1;

// run = 1 + число завершённых прогонов (code 0/1) той же ветки раньше: лимит, таймаут и пустой diff ревью не дали и
// номер не двигают. Строки по возрастанию `at` (при равных - по порядку в файле). Map строка -> run | null.
export function runNumbers(rows) {
  const order = rows.map((r, i) => [r, i]).sort((a, b) => String(a[0].at).localeCompare(String(b[0].at)) || a[1] - b[1]);
  const done = new Map();
  const out = new Map();
  for (const [r] of order) {
    const k = runKey(r);
    if (k === null) { out.set(r, null); continue; }
    const n = done.get(k) ?? 0;
    out.set(r, n + 1);
    if (isCompleted(r)) done.set(k, n + 1);
  }
  return out;
}

// ---- строка живого прогона

export function reviewRow({ env, ctx, res }) {
  const { top, startMs, endMs, mode } = ctx;
  const stderr = ctx.stderrText ?? '';
  const id = sessionIdFromStderr(stderr);
  let codexSession = null;
  // Подтверждаем rollout по session_meta.id: только имя из stderr доверия не заслуживает. Нет rollout (ещё не
  // сброшен на диск, другой CODEX_HOME) - null.
  if (id) {
    try { if (findRolloutById(rolloutsDir(env), id, { sinceMs: startMs - 86400000 })) codexSession = id; } catch { /* нет подтверждения - null */ }
  }
  // Ветка - снятая до запуска codex вместе с SHA (ctx.branch): переключение во время ревью не должно приписать
  // проверенный коммит другой ветке.
  const branch = ctx.branch !== undefined ? ctx.branch : branchOf(top);
  const c = res.counts ?? { critical: 0, major: 0, minor: 0 };
  const row = {
    at: new Date(startMs).toISOString(),
    durationMs: Math.max(0, endMs - startMs),
    mode,
    sessionId: callerSessionId(env),
    cwd: top,
    project: projectOf(top),
    repo: repoOf(top),
    branch,
    base: mode === 'branch' ? (res.base ?? null) : null,
    headSha: res.headSha ?? null,
    plan: mode === 'plan' ? (res.plan ?? null) : null,
    model: res.model ?? null,
    effort: res.effort ?? null,
    code: res.code,
    reason: res.reason ?? null,
    critical: c.critical,
    major: c.major,
    minor: c.minor,
    marker: Boolean(res.marker),
    codexSession,
    run: null,
    rejectedGiven: ctx.rejectedGiven ?? 0,
    repeats: res.repeats ?? 0,
  };
  // Номер прогона - по журналу на момент записи; отчёты пересчитывают его при чтении (история номера не хранит).
  const all = [...(ctx.existing ?? []), row];
  row.run = runNumbers(all).get(row);
  return row;
}

// Какие исходы журналируются: 0, 1, 127 и 2 с причиной (limit|timeout|empty-diff|failed). Ошибка аргументов и
// сбои до запуска codex (не git, нет базы) - без строки.
export const isLoggedOutcome = (res) => res.code === 0 || res.code === 1 || res.code === 127 || (res.code === 2 && Boolean(res.reason));

export const appendReview = (env, row) => appendJsonl(reviewsFile(env), row);

// ---- чтение

// Ключ прогона: id rollout codex, иначе момент старта + корень + HEAD.
export const reviewKey = (r) => r.codexSession || `${r.at}|${r.cwd ?? ''}|${r.headSha ?? ''}`;

// Приоритет источников: живая строка > история из rollout > история из /tmp (`source: "tmp"`; код выхода там
// неизвестен, а лимит по stderr - всё равно запасной источник: rollout того же прогона главнее).
export const rankOf = (r) => (!r.backfill ? 3 : (r.source === 'tmp' || r.reason === 'unconfirmed') ? 1 : 2);

// Дубли схлопываются на чтении: запись O_APPEND не делает «проверил ключ, дописал» атомарным. Побеждает строка
// старшего источника (при равных - первая); порядок - по первому появлению ключа.
export function dedupeReviews(rows) {
  const best = new Map();
  for (const r of rows) {
    const k = reviewKey(r);
    const prev = best.get(k);
    if (!prev || rankOf(r) > rankOf(prev)) best.set(k, r);
  }
  return [...best.values()];
}

export function readReviews(file) {
  const { rows, bad, missing } = readJsonl(file, 'at');
  return { rows: dedupeReviews(rows), bad, missing };
}
