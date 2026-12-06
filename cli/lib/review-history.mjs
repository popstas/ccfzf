// История ревью по первоисточникам, для cli/scripts/reviews-backfill.mjs: строки reviews.jsonl с `backfill: true`
// для прогонов, у которых живой строки нет. Три источника по убыванию доверия:
//   1. живая строка журнала (пишет сам claude-wt review) - историей не заменяется и не дублируется;
//   2. rollout-файл codex (ревью - по промпту): код выхода в нём не записан, вердикт - по правилам judge() по
//      последнему сообщению агента и `task_complete.error`;
//   3. /tmp/claude-wt-review-*/ (codex.stdout, codex.stderr, prompt.md) - запасной, для прогонов без rollout.
//      Кода выхода там нет, поэтому успех не подтверждён: `code: null, reason: "unconfirmed"`, кроме лимита по stderr.
// Пары «источник - живая строка» склеиваются, только если неоднозначности нет ни с одной стороны.
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { listRollouts, readRollout } from './codex-rollouts.mjs';
import { parseFindings } from './commands/review.mjs';
import { codeOfFindings, limitInStderr, rankOf, repoFromUrl, repoOf, reviewKey, sessionIdFromStderr } from './review-log.mjs';
import { localDate, projectOf } from './stats.mjs';

const WINDOW_MS = 120000; // живая строка пишет момент запуска, rollout - старт сессии codex через секунды
const RUNNING_MS = 30 * 60000; // rollout без task_complete и свежий - codex ещё работает

// Путь плана - всё между фиксированными фразами промпта (в пути могут быть пробелы).
const planOf = (prompt) => /Review the implementation plan at (.+?) before any of it is implemented/.exec(prompt ?? '')?.[1] ?? null;
const commitOf = (prompt) => /Review code changes of commit ([0-9a-f]{7,40})/.exec(prompt ?? '')?.[1] ?? null;

const near = (a, b) => a.cwd === b.cwd && a.mode === b.mode && Math.abs(a.startMs - b.startMs) <= WINDOW_MS && (!a.headSha || !b.headSha || a.headSha === b.headSha);

// Строка из rollout-файла: вердикт по правилам judge().
export function rowFromRollout(r, { recall } = {}) {
  const plan = planOf(r.reviewPrompt);
  let code = 2;
  let reason = 'failed';
  let p = { counts: { critical: 0, major: 0, minor: 0 }, findings: [], marker: false, repeats: 0 };
  if (r.error === 'limit') reason = 'limit';
  else if (!r.error && r.lastAgentText && r.lastAgentText.trim()) {
    p = parseFindings(r.lastAgentText);
    code = codeOfFindings(p);
    reason = code === 2 ? 'failed' : null;
  } else if (r.lastAgentText) p = parseFindings(r.lastAgentText); // ошибка при наличии текста: сбой, счётчики - как есть
  return {
    at: r.startAt,
    durationMs: r.durationMs ?? 0,
    mode: plan ? 'plan' : 'branch',
    sessionId: null,
    cwd: r.cwd,
    project: r.cwd ? projectOf(r.cwd, { recall }) : null,
    repo: repoFromUrl(r.git?.repositoryUrl),
    branch: r.git?.branch ?? null,
    base: null,
    headSha: (plan ? null : commitOf(r.reviewPrompt)) ?? r.git?.commitHash ?? null,
    plan,
    model: r.model,
    effort: r.effort,
    code,
    reason,
    critical: p.counts.critical,
    major: p.counts.major,
    minor: p.counts.minor,
    marker: p.marker,
    codexSession: r.id,
    run: null, // история номера не хранит: отчёты считают его при чтении
    rejectedGiven: null, // --rejected появился позже истории
    repeats: p.repeats,
    backfill: true,
  };
}

// ---- /tmp/claude-wt-review-*/

function header(stderr) {
  const lines = String(stderr).split('\n');
  const a = lines.findIndex((l) => l.trim() === '--------');
  const b = a < 0 ? -1 : lines.findIndex((l, i) => i > a && l.trim() === '--------');
  const out = {};
  for (const l of lines.slice(a + 1, b < 0 ? a + 1 : b)) {
    const m = /^(workdir|model|reasoning effort):\s*(.+?)\s*$/.exec(l);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

// /tmp общий: каталог и файлы читаем, только если они свои (владелец - текущий пользователь), обычные (не ссылка,
// не FIFO: чтение FIFO повисло бы) и не огромные; иначе - как будто их нет.
const MAX_FILE = 32 * 1024 * 1024;
const uid = typeof process.getuid === 'function' ? process.getuid() : null;
function ownStat(path, kind) {
  try {
    const st = lstatSync(path);
    if (kind === 'dir' ? !st.isDirectory() : !st.isFile()) return null;
    if (uid !== null && st.uid !== uid) return null;
    if (kind === 'file' && st.size > MAX_FILE) return null;
    return st;
  } catch { return null; }
}
const mtimeMs = (f) => ownStat(f, 'file')?.mtimeMs ?? null;
const read = (f) => { if (!ownStat(f, 'file')) return ''; try { return readFileSync(f, 'utf8'); } catch { return ''; } };

// Прогоны из каталогов claude-wt-review-* в tmp; без prompt.md или без разбираемого заголовка - не прогон.
export function readTmpRuns(tmp) {
  let names = [];
  try { names = readdirSync(tmp).filter((n) => n.startsWith('claude-wt-review-')); } catch { return []; }
  const runs = [];
  for (const n of names.sort()) {
    const dir = join(tmp, n);
    if (!ownStat(dir, 'dir')) continue;
    const prompt = read(join(dir, 'prompt.md'));
    const stderr = read(join(dir, 'codex.stderr'));
    const startMs = mtimeMs(join(dir, 'prompt.md'));
    if (!prompt || startMs == null) continue;
    const h = header(stderr);
    if (!h.workdir) continue;
    const endMs = Math.max(startMs, mtimeMs(join(dir, 'codex.stderr')) ?? 0, mtimeMs(join(dir, 'codex.stdout')) ?? 0);
    runs.push({ dir, prompt, stderr, stdout: read(join(dir, 'codex.stdout')), startMs, endMs, header: h, session: sessionIdFromStderr(stderr) });
  }
  return runs;
}

export function rowFromTmp(t, { recall } = {}) {
  const plan = planOf(t.prompt);
  const limit = limitInStderr(t.stderr);
  const p = parseFindings(t.stdout);
  return {
    at: new Date(t.startMs).toISOString(),
    durationMs: Math.max(0, t.endMs - t.startMs),
    mode: plan ? 'plan' : 'branch',
    sessionId: null,
    cwd: t.header.workdir,
    project: projectOf(t.header.workdir, { recall }),
    repo: repoOf(t.header.workdir),
    branch: null,
    base: null,
    headSha: plan ? null : commitOf(t.prompt),
    plan,
    model: t.header.model ?? null,
    effort: t.header['reasoning effort'] ?? null,
    code: limit ? 2 : null,
    reason: limit ? 'limit' : 'unconfirmed',
    critical: p.counts.critical,
    major: p.counts.major,
    minor: p.counts.minor,
    marker: p.marker,
    codexSession: t.session,
    run: null,
    rejectedGiven: null,
    repeats: p.repeats,
    backfill: true,
    source: 'tmp',
  };
}

// ---- сборка

// existing - строки журнала; since - день YYYY-MM-DD по Europe/Belgrade (как у отчётов). Возвращает
// { rows, skipped: {...}, sources }. Строка источника пишется, если в журнале по её ключу нет строки такого же или
// старшего источника (живая > rollout > /tmp): /tmp-строка с id, к которой позже нашёлся rollout, не мешает ему.
export function buildHistory({ existing, sessionsDir, tmpDir, since, recall, now = Date.now() }) {
  const skipped = { existing: 0, live: 0, running: 0, 'has-rollout': 0, ambiguous: 0 };
  const rank = new Map();
  for (const r of existing) rank.set(reviewKey(r), Math.max(rank.get(reviewKey(r)) ?? 0, rankOf(r)));
  const covered = (key, r) => (rank.get(key) ?? 0) >= rankOf(r);
  const sinceMs = Date.parse(`${since}T00:00:00Z`) - 86400000;
  const inSince = (ms) => localDate(ms) >= since;
  // Живые строки без codexSession - кандидаты на пару. Исходы до запуска codex (пустой diff, нет codex) прогонам
  // источников не соответствуют.
  const live = existing
    .filter((r) => !r.backfill && !r.codexSession && r.reason !== 'empty-diff' && r.reason !== 'not-found')
    .map((r) => ({ row: r, cwd: r.cwd, mode: r.mode ?? 'branch', startMs: Date.parse(r.at), headSha: r.headSha, items: [] }));

  // Ревью - промпт claude-wt review у codex_exec; интерактивная сессия с таким же текстом - не ревью.
  const rollouts = [];
  for (const f of listRollouts(sessionsDir, { sinceMs })) {
    const r = readRollout(f);
    if (r?.isReviewPrompt && r.originator === 'codex_exec' && r.startMs != null && inSince(r.startMs)) rollouts.push(r);
  }
  const rolloutIds = new Set(rollouts.map((r) => r.id));
  const items = rollouts.map((r) => ({
    kind: 'rollout', r, id: r.id, cwd: r.cwd, mode: planOf(r.reviewPrompt) ? 'plan' : 'branch', startMs: r.startMs,
    headSha: (planOf(r.reviewPrompt) ? null : commitOf(r.reviewPrompt)) ?? r.git?.commitHash ?? null,
  }));
  // /tmp: сначала решаем, не принадлежит ли прогон rollout-у (по id заголовка, иначе по cwd, режиму и времени),
  // и только оставшиеся сопоставляем с живыми строками: иначе прогон без id и его rollout конкурировали бы за одну строку.
  const tmpRuns = tmpDir ? readTmpRuns(tmpDir).filter((t) => inSince(t.startMs)) : [];
  const rolloutItems = items.slice();
  const tmpItems = [];
  for (const t of tmpRuns) {
    const mode = planOf(t.prompt) ? 'plan' : 'branch';
    const it = { kind: 'tmp', t, id: t.session, cwd: t.header.workdir, mode, startMs: t.startMs, headSha: mode === 'plan' ? null : commitOf(t.prompt) };
    if (t.session && rolloutIds.has(t.session)) { skipped['has-rollout']++; continue; }
    tmpItems.push(it);
  }
  // Прогон без id в заголовке - тот же, что rollout, только если пара однозначна с обеих сторон (cwd, режим, SHA и
  // время); иначе обе строки остаются, лучше дубль, чем потерянный прогон.
  const idless = tmpItems.filter((it) => !it.id);
  for (const it of idless) it.nearRollouts = rolloutItems.filter((r) => near(r, it));
  for (const r of rolloutItems) r.nearTmp = idless.filter((it) => near(r, it));
  for (const it of tmpItems) {
    if (!it.id && it.nearRollouts.length === 1 && it.nearRollouts[0].nearTmp.length === 1) { skipped['has-rollout']++; continue; }
    if (!it.id && it.nearRollouts.length) skipped.ambiguous++;
    items.push(it);
  }

  for (const it of items) {
    for (const l of live) if (near(it, l)) { (it.nearLive ??= []).push(l); l.items.push(it); }
  }
  const out = [];
  for (const it of items) {
    if (it.nearLive?.length === 1 && it.nearLive[0].items.length === 1) { skipped.live++; continue; }
    if (it.kind === 'rollout') {
      const r = it.r;
      if (!r.completed && now - (r.endMs ?? 0) < RUNNING_MS) { skipped.running++; continue; }
      out.push(rowFromRollout(r, { recall }));
    } else out.push(rowFromTmp(it.t, { recall }));
  }
  const rows = out.filter((r) => !covered(reviewKey(r), r));
  skipped.existing += out.length - rows.length;
  rows.sort((a, b) => a.at.localeCompare(b.at));
  return { rows, skipped, sources: { rollouts: rollouts.length, tmp: tmpRuns.length } };
}
