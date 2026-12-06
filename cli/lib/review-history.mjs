// История ревью по первоисточникам, для cli/scripts/reviews-backfill.mjs: строки reviews.jsonl с `backfill: true`
// для прогонов, у которых живой строки нет. Три источника по убыванию доверия:
//   1. живая строка журнала (пишет сам claude-wt review) - историей не заменяется и не дублируется;
//   2. rollout-файл codex (ревью - по промпту): код выхода в нём не записан, вердикт - по правилам judge() по
//      последнему сообщению агента и `task_complete.error`;
//   3. /tmp/claude-wt-review-*/ (codex.stdout, codex.stderr, prompt.md) - запасной, для прогонов без rollout.
//      Кода выхода там нет, поэтому успех не подтверждён: `code: null, reason: "unconfirmed"`, кроме лимита по stderr.
// Пары «источник - живая строка» склеиваются, только если неоднозначности нет ни с одной стороны.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { listRollouts, readRollout } from './codex-rollouts.mjs';
import { parseFindings } from './commands/review.mjs';
import { codeOfFindings, limitInStderr, repoFromUrl, repoOf, reviewKey, sessionIdFromStderr } from './review-log.mjs';
import { projectOf } from './stats.mjs';

const WINDOW_MS = 120000; // живая строка пишет момент запуска, rollout - старт сессии codex через секунды
const RUNNING_MS = 30 * 60000; // rollout без task_complete и свежий - codex ещё работает

const planOf = (prompt) => /Review the implementation plan at (\S+) before any/.exec(prompt ?? '')?.[1] ?? null;
const commitOf = (prompt) => /Review code changes of commit ([0-9a-f]{7,40})/.exec(prompt ?? '')?.[1] ?? null;

const near = (a, b) => a.cwd === b.cwd && Math.abs(a.startMs - b.startMs) <= WINDOW_MS && (!a.headSha || !b.headSha || a.headSha === b.headSha);

// Строка из rollout-файла: вердикт по правилам judge().
export function rowFromRollout(r, { recall } = {}) {
  const plan = planOf(r.reviewPrompt);
  let code = 2;
  let reason = 'failed';
  let p = { counts: { critical: 0, major: 0, minor: 0 }, findings: [], marker: false };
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

const mtimeMs = (f) => { try { return statSync(f).mtimeMs; } catch { return null; } };
const read = (f) => { try { return readFileSync(f, 'utf8'); } catch { return ''; } };

// Прогоны из каталогов claude-wt-review-* в tmp; без prompt.md или без разбираемого заголовка - не прогон.
export function readTmpRuns(tmp) {
  let names = [];
  try { names = readdirSync(tmp).filter((n) => n.startsWith('claude-wt-review-')); } catch { return []; }
  const runs = [];
  for (const n of names.sort()) {
    const dir = join(tmp, n);
    const prompt = read(join(dir, 'prompt.md'));
    const stderr = read(join(dir, 'codex.stderr'));
    const startMs = mtimeMs(join(dir, 'prompt.md'));
    if (!prompt || startMs == null) continue;
    const h = header(stderr);
    if (!h.workdir) continue;
    const endMs = Math.max(startMs, mtimeMs(join(dir, 'codex.stderr')) ?? 0, existsSync(join(dir, 'codex.stdout')) ? mtimeMs(join(dir, 'codex.stdout')) : 0);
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
    backfill: true,
  };
}

// ---- сборка

// existing - строки журнала (уже со схлопнутыми дублями). Возвращает { rows, skipped: {...}, sources }.
export function buildHistory({ existing, sessionsDir, tmpDir, sinceMs, recall, now = Date.now() }) {
  const skipped = { existing: 0, live: 0, running: 0, 'has-rollout': 0, ambiguous: 0 };
  const have = new Set(existing.map(reviewKey));
  const sessions = new Set(existing.map((r) => r.codexSession).filter(Boolean));
  const live = existing.filter((r) => !r.backfill && !r.codexSession).map((r) => ({ row: r, cwd: r.cwd, startMs: Date.parse(r.at), headSha: r.headSha, items: [] }));

  // Источники как элементы с моментом старта, чтобы сопоставлять с живыми строками.
  const rollouts = [];
  for (const f of listRollouts(sessionsDir, { sinceMs })) {
    const r = readRollout(f);
    if (r?.isReviewPrompt && r.startMs != null && r.startMs >= sinceMs) rollouts.push(r);
  }
  const rolloutIds = new Set(rollouts.map((r) => r.id));
  const items = rollouts.map((r) => ({ kind: 'rollout', r, id: r.id, cwd: r.cwd, startMs: r.startMs, headSha: commitOf(r.reviewPrompt) ?? r.git?.commitHash ?? null }));
  const tmpRuns = tmpDir ? readTmpRuns(tmpDir).filter((t) => t.startMs >= sinceMs) : [];
  for (const t of tmpRuns) {
    // Прогон, чей rollout уже в отчёте (id из заголовка stderr), источником не нужен.
    if (t.session && (rolloutIds.has(t.session) || sessions.has(t.session))) { skipped['has-rollout']++; continue; }
    items.push({ kind: 'tmp', t, id: t.session, cwd: t.header.workdir, startMs: t.startMs, headSha: commitOf(t.prompt) });
  }
  const pending = items.filter((it) => !(it.id && sessions.has(it.id)));
  skipped.existing += items.length - pending.length; // id уже записан в журнале
  // Элемент tmp без id, у которого по cwd и времени есть rollout, - тот же прогон либо неоднозначность: не пишем.
  const out = [];
  for (const it of pending) {
    for (const l of live) if (near(it, l)) { it.nearLive = [...(it.nearLive ?? []), l]; l.items.push(it); }
  }
  for (const it of pending) {
    if (it.nearLive?.length === 1 && it.nearLive[0].items.length === 1) { skipped.live++; continue; }
    if (it.kind === 'rollout') {
      const r = it.r;
      if (!r.completed && now - (r.endMs ?? 0) < RUNNING_MS) { skipped.running++; continue; }
      out.push(rowFromRollout(r, { recall }));
    } else {
      // Rollout этого прогона мог не попасть в окно или не читаться: нашёлся кандидат по cwd и времени - не пишем.
      // С id из заголовка stderr rollout этого прогона точно не среди найденных (иначе он был бы выше).
      const cand = it.id ? [] : rollouts.filter((r) => near({ cwd: r.cwd, startMs: r.startMs, headSha: null }, it));
      if (cand.length) { skipped[cand.length === 1 ? 'has-rollout' : 'ambiguous']++; continue; }
      out.push(rowFromTmp(it.t, { recall }));
    }
  }
  // Повторный запуск: строки с тем же ключом уже в журнале.
  const rows = out.filter((r) => !have.has(reviewKey(r)));
  skipped.existing += out.length - rows.length;
  rows.sort((a, b) => a.at.localeCompare(b.at));
  return { rows, skipped, sources: { rollouts: rollouts.length, tmp: tmpRuns.length } };
}
