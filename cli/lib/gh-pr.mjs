// PR из GitHub для claude-wt stats outcomes: данные одного PR (gh pr view) и смерженные PR репо за окно
// (gh pr list --state merged). Смерженный PR не меняется - его ответ кешируется в ~/.ccfzf/stats/cache/; список
// смерженных за окно кешируется, только когда окно закрыто. Кеш пишется целиком: временный файл и rename.
// Повреждённый кеш - промах (запрос заново); сбой или неполный ответ gh - { ok: false }, вызывающий различает
// «подтверждённо нет» и «неизвестно».
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const GH_TIMEOUT_MS = 20000;
const VIEW_FIELDS = 'number,url,state,mergedAt,createdAt,headRefName,title,files,changedFiles,commits';
const LIST_FIELDS = 'number,url,state,mergedAt,createdAt,headRefName,title,files,changedFiles';

// Запуск gh: { ok, stdout } | { ok: false, error }. Тесты подставляют свой runner (или gh в PATH).
export function ghRunner(env = process.env) {
  return (args, { timeoutMs = GH_TIMEOUT_MS } = {}) => new Promise((resolve) => {
    execFile('gh', args, { env, timeout: timeoutMs, maxBuffer: 64 << 20, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) resolve({ ok: false, error: err.killed ? `gh timed out after ${timeoutMs} ms` : `gh ${args.slice(0, 2).join(' ')}: ${(stderr || err.message).trim().split('\n')[0].slice(0, 200)}` });
      else resolve({ ok: true, stdout });
    });
  });
}

// Ключ кеша без коллизий: foo/bar-baz и foo-bar/baz - разные файлы.
const safe = (s) => encodeURIComponent(String(s)).replace(/%/g, '_');

function readCache(file) {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'));
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
}

function writeCache(file, data) {
  try {
    mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    renameSync(tmp, file);
  } catch { /* кеш - ускорение, без него отчёт тот же */ }
}

// Ответ gh в форму отчёта. files - пути; filesComplete - gh отдал все файлы (до 100 у GraphQL).
export function normalizePr(p) {
  const files = Array.isArray(p?.files) ? p.files.map((f) => f?.path).filter((x) => typeof x === 'string') : [];
  const changed = Number.isInteger(p?.changedFiles) ? p.changedFiles : files.length;
  return {
    number: p?.number ?? null, url: p?.url ?? null, state: p?.state ?? null, mergedAt: p?.mergedAt ?? null,
    createdAt: p?.createdAt ?? null, headRefName: p?.headRefName ?? null, title: p?.title ?? '',
    files, filesComplete: files.length >= changed,
    commits: Array.isArray(p?.commits) ? p.commits.map((c) => c?.committedDate).filter((x) => typeof x === 'string') : undefined,
  };
}

const parse = (stdout) => { try { return { ok: true, v: JSON.parse(stdout) }; } catch (e) { return { ok: false, error: `gh gave bad JSON (${e.message})` }; } };

export async function ghPr(repo, number, { cacheDir, gh }) {
  const file = cacheDir ? join(cacheDir, `gh-pr-${safe(repo)}-${number}.json`) : null;
  const hit = file ? readCache(file) : null;
  // Кеш - только окончательные состояния (MERGED, CLOSED) и только свой PR (номер и repo в url сверяются).
  const mine = hit && hit.number === number && typeof hit.url === 'string' && hit.url.toLowerCase().includes(`/${String(repo).toLowerCase()}/pull/`);
  if (mine && (hit.state === 'MERGED' || hit.state === 'CLOSED') && Array.isArray(hit.files) && Array.isArray(hit.commits)) return { ok: true, pr: hit, cached: true };
  const res = await gh(['pr', 'view', String(number), '--repo', repo, '--json', VIEW_FIELDS]);
  if (!res.ok) return res;
  const j = parse(res.stdout);
  if (!j.ok) return j;
  const pr = normalizePr(j.v);
  if (file && (pr.state === 'MERGED' || pr.state === 'CLOSED') && pr.number === number) writeCache(file, pr);
  return { ok: true, pr };
}

const DAY = 86400000;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

// Смерженные PR репо с mergedAt в (fromMs, toMs]. Поиск GitHub - по дням UTC, точное окно - фильтром здесь.
// Ответ длиной limit - неполный (gh дальше не листал): { ok: false }. cacheKey + cacheable - кешировать список.
export async function ghMergedBetween(repo, fromMs, toMs, { cacheDir, cacheKey, cacheable = false, gh, limit = 300 }) {
  const file = cacheDir && cacheKey ? join(cacheDir, `gh-merged-${safe(repo)}-${safe(cacheKey)}.json`) : null;
  const hit = file && cacheable ? readCache(file) : null;
  if (hit && Array.isArray(hit.prs)) return { ok: true, prs: hit.prs, cached: true };
  const res = await gh(['pr', 'list', '--repo', repo, '--state', 'merged', '--search', `merged:${day(fromMs - DAY)}..${day(toMs + DAY)}`,
    '--limit', String(limit), '--json', LIST_FIELDS]);
  if (!res.ok) return res;
  const j = parse(res.stdout);
  if (!j.ok) return j;
  if (!Array.isArray(j.v)) return { ok: false, error: 'gh pr list gave no list' };
  if (j.v.length >= limit) return { ok: false, error: `gh pr list hit --limit ${limit}: the list may be incomplete` };
  const prs = j.v.map(normalizePr).filter((p) => {
    const t = Date.parse(p.mergedAt);
    return Number.isFinite(t) && t > fromMs && t <= toMs;
  });
  if (file && cacheable) writeCache(file, { prs });
  return { ok: true, prs };
}
