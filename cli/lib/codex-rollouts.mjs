// Rollout-файлы codex: $CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl, по файлу на запуск (`codex exec` и
// интерактивный codex). Источник отчётов `claude-wt stats codex|review` и истории ревью: своего журнала у codex-
// запусков нет, всё читается из них. Формат (codex 0.172): строка JSON `{timestamp, type, payload}`; нужны
// `session_meta` (id, cwd, originator, git, время старта), `turn_context` (model, effort), `event_msg` с
// payload.type `token_count` (total_token_usage и rate_limits - окна квоты 5 ч и неделя) и `task_complete`
// (last_agent_message, error), `response_item` message от user (промпт ревью).
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MARKER = 'NO ISSUES FOUND';
// Окно квоты у codex сбрасывается по `resets_at`; внутри окна поле дрожит на 1-2 секунды между снимками, поэтому
// сброс - это скачок больше минуты.
const RESET_JITTER_S = 60;

// $CODEX_HOME/sessions, как $CODEX_HOME/config.toml в session-spawn.mjs.
export function rolloutsDir(env = process.env) {
  return join(env.CODEX_HOME || join(env.HOME || homedir(), '.codex'), 'sessions');
}

const subdirs = (dir) => {
  try { return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(); } catch { return []; }
};

// Файлы rollout по дате в пути YYYY/MM/DD (день старта по часам хоста), не по mtime: mtime у запущенного
// codex плывёт. sinceMs/untilMs - границы по моменту старта: файл дня D стартовал в [D 00:00, D+1 00:00) по часам хоста
// (+1 ч запаса на переход времени), а граница отчёта - в Europe/Belgrade; точный отбор делает вызывающий по `startMs`.
export function listRollouts(dir, { sinceMs, untilMs } = {}) {
  const DAY = 86400000;
  const out = [];
  for (const y of subdirs(dir)) {
    if (!/^\d{4}$/.test(y)) continue;
    for (const m of subdirs(join(dir, y))) {
      if (!/^\d{2}$/.test(m)) continue;
      for (const d of subdirs(join(dir, y, m))) {
        if (!/^\d{2}$/.test(d)) continue;
        const dayStart = new Date(Number(y), Number(m) - 1, Number(d)).getTime();
        if (sinceMs !== undefined && dayStart + DAY + 3600000 <= sinceMs) continue;
        if (untilMs !== undefined && dayStart >= untilMs) continue;
        const folder = join(dir, y, m, d);
        let names = [];
        try { names = readdirSync(folder); } catch { /* каталог исчез между чтениями */ }
        for (const n of names.sort()) if (/^rollout-.*\.jsonl$/.test(n)) out.push(join(folder, n));
      }
    }
  }
  return out;
}

const TS = /^\{"timestamp":"([^"]+)"/;
const isLimit = (e) => e?.codex_error_info === 'usage_limit_exceeded' || /hit your usage limit/i.test(String(e?.message ?? ''));

function windowOf(snapshots, pick) {
  const seen = snapshots.map((s) => pick(s)).filter((w) => w && Number.isFinite(w.used_percent));
  if (!seen.length) return null;
  const a = seen[0];
  const b = seen[seen.length - 1];
  let used = b.used_percent - a.used_percent;
  // Один снимок - не измерение: разницы нет, расход неизвестен, а не ноль.
  if (seen.length < 2) used = null;
  // Окно сбросилось посередине (другой resets_at) или процент упал - расход неизвестен, не ноль и не минус.
  const jump = Number.isFinite(a.resets_at) && Number.isFinite(b.resets_at) && Math.abs(b.resets_at - a.resets_at) > RESET_JITTER_S;
  if (jump || used < 0) used = null;
  return { start: a.used_percent, end: b.used_percent, used, resetsAt: b.resets_at ?? null };
}

// Rollout | null (файл не прочесть или в нём нет session_meta). Недописанный файл (codex ещё работает,
// последняя строка обрезана) читается по целым строкам.
export function readRollout(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  let meta = null;
  let turn = null;
  let lastTs = null;
  let lastUsage = null;
  let lastAgentText = null;
  let error = null;
  let completed = false;
  let reviewPrompt = null;
  const limits = [];
  const parts = text.split('\n');
  // Последняя запись без \n - codex ещё пишет её: берём, только если она разбирается целиком (обрезок может
  // кончаться на внутренней `}` и сдвинул бы конец запуска).
  const unterminated = !text.endsWith('\n') ? parts.length - 1 : -1;
  for (const [i, line] of parts.entries()) {
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    if (i === unterminated) { try { JSON.parse(line); } catch { continue; } }
    const ts = TS.exec(line);
    // Разбирать только нужные записи: rollout бывают мегабайтными.
    const wantMeta = !meta && line.includes('"type":"session_meta"');
    const wantTurn = !turn && line.includes('"type":"turn_context"');
    const wantEvent = line.includes('"type":"token_count"') || line.includes('"type":"task_complete"');
    const wantUser = !reviewPrompt && line.includes('"role":"user"') && line.includes(MARKER);
    if (!wantMeta && !wantTurn && !wantEvent && !wantUser) {
      if (ts) lastTs = ts[1];
      continue;
    }
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (ts) lastTs = ts[1];
    const p = r.payload ?? {};
    if (wantMeta && r.type === 'session_meta') meta = p;
    else if (wantTurn && r.type === 'turn_context') turn = p;
    else if (r.type === 'event_msg' && p.type === 'token_count') {
      if (p.info?.total_token_usage) lastUsage = p.info.total_token_usage;
      if (p.rate_limits) limits.push(p.rate_limits);
    } else if (r.type === 'event_msg' && p.type === 'task_complete') {
      completed = true;
      lastAgentText = typeof p.last_agent_message === 'string' ? p.last_agent_message : null;
      error = p.error ? (isLimit(p.error) ? 'limit' : String(p.error.message ?? 'error')) : null;
    } else if (wantUser && r.type === 'response_item' && p.type === 'message' && p.role === 'user') {
      const t = (Array.isArray(p.content) ? p.content : []).map((c) => c?.text ?? '').join('\n');
      // Ревью - промпт claude-wt review: маркер вердикта и описание severity. Первое сообщение пользователя
      // - инструкции AGENTS.md, промпт идёт следом, поэтому смотрим все.
      if (t.includes(MARKER) && t.includes('Tag each finding with severity')) reviewPrompt = t;
    }
  }
  if (!meta || typeof meta.id !== 'string') return null;
  const startAt = typeof meta.timestamp === 'string' ? meta.timestamp : null;
  const startMs = startAt ? Date.parse(startAt) : NaN;
  const endMs = lastTs ? Date.parse(lastTs) : NaN;
  const num = (v) => (Number.isFinite(v) ? v : 0);
  return {
    file,
    id: meta.id,
    originator: meta.originator ?? null,
    cwd: meta.cwd ?? null,
    git: meta.git ? { repositoryUrl: meta.git.repository_url ?? null, branch: meta.git.branch ?? null, commitHash: meta.git.commit_hash ?? null } : null,
    model: turn?.model ?? meta.model ?? null,
    effort: turn?.effort ?? null,
    startAt,
    endAt: Number.isFinite(endMs) ? new Date(endMs).toISOString() : null,
    startMs: Number.isFinite(startMs) ? startMs : null,
    endMs: Number.isFinite(endMs) ? endMs : null,
    durationMs: Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : null,
    tokens: lastUsage
      ? { input: num(lastUsage.input_tokens), cached: num(lastUsage.cached_input_tokens), output: num(lastUsage.output_tokens), reasoning: num(lastUsage.reasoning_output_tokens) }
      : null,
    quota: limits.length ? { primary: windowOf(limits, (l) => l.primary), secondary: windowOf(limits, (l) => l.secondary) } : null,
    completed,
    error,
    lastAgentText,
    isReviewPrompt: reviewPrompt !== null,
    reviewPrompt,
  };
}

// Rollout по id (из заголовка `session id:` stderr codex) среди недавних: id сидит в имени файла, а
// подтверждает его session_meta внутри.
export function findRolloutById(dir, id, { sinceMs } = {}) {
  if (!/^[0-9a-f-]{8,}$/i.test(id ?? '')) return null;
  for (const f of listRollouts(dir, { sinceMs })) {
    if (!f.endsWith(`-${id}.jsonl`)) continue;
    const r = readRollout(f);
    if (r?.id === id) return r;
  }
  return null;
}
