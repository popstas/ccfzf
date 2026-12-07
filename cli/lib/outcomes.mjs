// claude-wt stats outcomes: исходы задач по PR (часть 3 дизайна метрик эффективности,
// docs/superpowers/specs/2026-12-06-efficiency-metrics-design.md). Строка на смерженный PR: исполнитель и его
// модель, время spawn → PR → мерж, стоимость окна PR (исполнитель и потомки, Loki), круги доработки, ревью codex,
// fix-PR после мержа, эскалация, сбои API. Итоги по моделям, доля fix-PR у PR с ревью и без, исполнители без PR.
// Источники: prs.jsonl и messages.jsonl (хук и outcomes-backfill), spawn-models.jsonl, ~/.ccfzf/children,
// reviews.jsonl, gh (с кешем смерженных PR), Loki, транскрипты (isApiErrorMessage).
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ghMergedBetween, ghPr, ghRunner } from './gh-pr.mjs';
import { costBySession, dayStartMs, lokiUrl } from './loki.mjs';
import { EXIT } from './out.mjs';
import { messagesFile, prsFile, readMessages, readPrs } from './outcomes-log.mjs';
import { alignTable, pct } from './report-table.mjs';
import { readReviews, reviewsFile } from './review-log.mjs';
import { reviewsByBranch } from './review-stats.mjs';
import { jsonFiles, readJson } from './sources.mjs';
import { buildTree } from './spend.mjs';
import { inPeriod, localDate, parsePeriod, periodLabel, readStats, statsFile } from './stats.mjs';

const DAY = 86400000;
export const FIX_WINDOW_MS = 7 * DAY;
const GH_COMMITS_MAX = 100;
export const ROUNDS_RULE = 'rounds: a report of the executor after the PR opened → a down to it → a new commit in the PR before the next down or the merge';

const ms = (at) => (typeof at === 'number' ? at : Date.parse(at));
const str = (v) => (typeof v === 'string' && v ? v : null);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const round2 = (x) => (x == null ? null : Math.round(x * 100) / 100);
const share = (n, of) => (of ? Math.round((n / of) * 1000) / 1000 : null);

// --- модели ---

const FAMILY = /(opus|sonnet|haiku|fable)/i;
export const family = (m) => FAMILY.exec(String(m ?? ''))?.[1]?.toLowerCase() ?? null;
// Выбранная head модель без «?» (бэкфилл: выбор от умолчания не отличить) - подтверждённое семейство.
export const chosenFamily = (model) => (typeof model === 'string' && model && !model.endsWith('?') ? family(model) : null);

// --- круги доработки ---

// Круги исполнителя по окнам его смерженных PR (вариант C, решение head 07.12): отчёт исполнителя (`up` без
// вопросов) после открытия PR, за ним `down` ему, и в PR появился новый коммит до следующего `down` или мержа.
// Два отчёта подряд перед одним down - одна пара; ответ на вопрос (`down` после `up` с questions) пару гасит;
// одобрение без нового коммита (принял PR, разрешил мерж) - не круг; «следующий down» - down следующей пары. windows - [{ startMs, openedMs, endMs,
// commits: [мс] }] по возрастанию endMs: окно PR - (spawn или прошлый мерж, mergedAt]. Без commits подтверждение
// коммитом выключено: круг = пара «отчёт после открытия PR → down» (одно место для смены правила).
export function roundsByWindow(messages, executor, windows) {
  const mine = messages
    .filter((m) => (m.dir === 'up' && m.fromId === executor) || (m.dir === 'down' && m.toId === executor))
    .map((m) => ({ ...m, t: ms(m.at) }))
    .filter((m) => Number.isFinite(m.t))
    .sort((a, b) => a.t - b.t);
  return windows.map(({ startMs, openedMs, endMs, commits }) => {
    const opened = Number.isFinite(openedMs) ? openedMs : startMs;
    const inWindow = mine.filter((m) => m.t > startMs && m.t <= endMs);
    const pairs = [];
    let pending = null;
    for (const m of inWindow) {
      if (m.dir === 'up') {
        // Минута допуска: отчёт со ссылкой на PR уходит сразу после gh pr create.
        if (m.t >= opened - 60000) pending = m.questions ? 'question' : 'report';
      } else {
        if (pending === 'report') pairs.push(m.t);
        pending = null;
      }
    }
    if (!Array.isArray(commits)) return pairs.length;
    // «Следующий down» - down следующей пары: дополнение к тому же ответу без нового отчёта окно не закрывает
    // (так считала приёмка варианта C).
    return pairs.filter((t) => {
      const next = pairs.find((d) => d > t) ?? endMs;
      return commits.some((c) => c > t && c <= next);
    }).length;
  });
}

// --- fix-PR ---

export const isFix = (p) => /^fix(?:[/_.-]|$)/i.test(p.headRefName ?? '') || /^fix(?:\([^)]*\))?!?:|^fix\b/i.test((p.title ?? '').trim());

// Документация и lock-файлы в пересечение не идут: README, AGENTS.md и docs/ трогает почти каждый PR, и «общий
// файл» с ними делал fix-PR едва ли не каждому PR.
const NOT_CODE = /(?:^|\/)docs\/|\.(?:md|mdx|rst|txt)$|(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|uv\.lock|poetry\.lock|Cargo\.lock)$/i;
export const isCodeFile = (f) => !NOT_CODE.test(f);

// fix-PR исходного PR среди смерженных после него за 7 дней: ветка или заголовок с fix и общий файл кода.
// Один fix-PR - одному PR: ближайшему до него, кто менял общий файл. Если между исходным PR и fix-PR эти файлы
// менял другой смерженный PR (others - весь список репо), fix-PR чинит его (на живой истории один fix горячего
// файла иначе доставался десятку PR). { status: 'found', url } | { status: 'none' } | { status: 'unknown',
// reason }. Неполные списки файлов без найденного пересечения - unknown: «нет» не подтверждено.
export function findFix(source, candidates, others = []) {
  const files = new Set((source.files ?? []).filter(isCodeFile));
  const t0 = ms(source.mergedAt);
  let partial = !source.filesComplete;
  for (const c of candidates) {
    if (c.number === source.number || !isFix(c)) continue;
    const code = (c.files ?? []).filter(isCodeFile);
    if (code.some((f) => files.has(f))) {
      // Владелец fix-PR - последний смерженный до него PR с любым его файлом кода; PR между ними с неполным
      // списком файлов мог им оказаться - владелец не установлен.
      // PR с тем же mergedAt, что у исходного, с общим файлом - порядок не установить; неполный список файлов у
      // fix-PR или у PR между - пропущенный файл мог сделать владельцем другого.
      const t1 = ms(c.mergedAt);
      const between = others.filter((p) => p.number !== source.number && p.number !== c.number && ms(p.mergedAt) >= t0 && ms(p.mergedAt) < t1);
      const touching = between.filter((p) => (p.files ?? []).some((f) => code.includes(f)));
      if (touching.some((p) => ms(p.mergedAt) > t0)) continue;
      if (touching.length || between.some((p) => !p.filesComplete) || (!c.filesComplete && between.length)) { partial = true; continue; }
      return { status: 'found', url: c.url, number: c.number };
    }
    if (!c.filesComplete) partial = true;
  }
  return partial ? { status: 'unknown', reason: 'file list incomplete' } : { status: 'none' };
}

// Худшая severity ПЕРВОГО завершённого прогона ветки - firstRunWorst из reviewsByBranch (решение head 07.12:
// повторы с отклонёнными находками искажают худшую за все прогоны). CRITICAL | MAJOR | MINOR | NONE | null.
// Первый завершённый прогон окна PR не первый у ветки (ветку использовали повторно) - firstRunWorst про прошлый PR:
// null.
export const reviewWorstOf = (doneRuns) => (doneRuns[0]?.run === 1 ? doneRuns[0].firstRunWorst ?? null : null);

// --- эскалация ---

const stem = (name) => String(name ?? '').replace(/-(?:opus|sonnet|haiku|fable|\d+)$/i, '');

// Основной ли это каталог репо (не worktree): worktrees.json пикера помнит worktree, `.git`-файл - тоже worktree.
// Каталога нет (или нет .git) - не основной: удаляют после мержа worktree, а не основной checkout.
export function isMainCheckout(cwd, recall = {}) {
  if (!cwd) return false;
  if (Object.keys(recall).some((root) => cwd === root || cwd.startsWith(`${root}/`))) return false;
  // .git ищется вверх от cwd: сессия в подкаталоге основного checkout - тоже в основном.
  for (let dir = cwd; dir && dir !== '/'; dir = dirname(dir)) {
    try { return statSync(join(dir, '.git')).isDirectory(); } catch { /* выше */ }
  }
  return false;
}

// Эскалация (решение coord 07.12): позже spawn исполнителя и до мержа его PR тот же head запустил в том же cwd
// исполнителя другого подтверждённого семейства; в worktree это перезапуск, в основном каталоге - только с тем
// же именем без хвоста -opus|-sonnet|-haiku|-N (параллельные исполнители с другими именами - не эскалация).
export function escalationOf(spawn, mergedMs, spawns, { familyOf, recall }) {
  if (!spawn) return null;
  const mine = familyOf(spawn);
  if (!mine) return null;
  const t0 = ms(spawn.at);
  const main = isMainCheckout(spawn.cwd, recall);
  for (const s of spawns) {
    if (s.sessionId === spawn.sessionId || s.headId !== spawn.headId || s.cwd !== spawn.cwd) continue;
    if (s.role !== 'executor' || s.ok !== true) continue; // замена - подтверждённый запуск исполнителя
    const t = ms(s.at);
    if (!(t > t0 && t <= mergedMs)) continue;
    const other = familyOf(s);
    if (!other || other === mine) continue;
    if (main && stem(s.name) !== stem(spawn.name)) continue;
    return { sessionId: s.sessionId, from: mine, to: other };
  }
  return null;
}

// --- источники ---

function childrenOf(env) {
  const dir = env.CCFZF_CHILDREN_DIR || join(env.HOME || homedir(), '.ccfzf', 'children');
  return jsonFiles(dir).map((f) => readJson(join(dir, f))).filter((r) => r && typeof r.sessionId === 'string');
}

// Живой журнал запусков и дополнительный (--spawns-extra, бэкфилл spawn-models) - по sessionId, живой важнее.
export function mergeSpawns(live, extra = []) {
  const by = new Map();
  for (const r of extra) if (r?.sessionId) by.set(r.sessionId, r);
  for (const r of live) if (r?.sessionId) by.set(r.sessionId, r);
  return [...by.values()].sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

// Транскрипт сессии: ~/.claude/projects/*/<id>.jsonl. Каталог проектов читается один раз.
function transcriptIndex(projectsDir) {
  const idx = new Map();
  let dirs = [];
  try { dirs = readdirSync(projectsDir); } catch { return idx; }
  for (const d of dirs) {
    let names = [];
    try { names = readdirSync(join(projectsDir, d)); } catch { continue; }
    for (const n of names) if (n.endsWith('.jsonl')) idx.set(n.slice(0, -'.jsonl'.length), join(projectsDir, d, n));
  }
  return idx;
}

// Сбои API в окне: записи транскрипта с `isApiErrorMessage: true` (текст «API Error» в переписке - не сбой).
export function apiErrorsIn(raw, fromMs, toMs) {
  let n = 0;
  for (const line of raw.split('\n')) {
    if (!line.includes('"isApiErrorMessage":true')) continue;
    try {
      const r = JSON.parse(line);
      const t = ms(r.timestamp);
      if (r.isApiErrorMessage === true && t > fromMs && t <= toMs) n++;
    } catch { /* оборванная строка */ }
  }
  return n;
}

// --- сборка ---

async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i], i); };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// Всё для отчёта за период: { rows, executors, noPr, unconfirmed, afterMerge, warnings, lokiOk }.
// withCost: false - без Loki (секция fix-PR в stats review).
export async function collectOutcomes(env, period, { gh = ghRunner(env), fetchImpl, now = Date.now(), withCost = true, spawnsExtra } = {}) {
  const warnings = [];
  const home = env.HOME || homedir();
  const note = (file, r) => {
    if (r.off) return;
    if (r.missing) warnings.push(`no journal yet: ${file}`);
    if (r.bad) warnings.push(`${r.bad} unreadable line${r.bad === 1 ? '' : 's'} skipped in ${file}`);
  };
  const pf = prsFile(env);
  const mf = messagesFile(env);
  const prsR = readPrs(pf);
  // Письма нужны только кругам: секции fix-PR в stats review (withCost: false) журнал писем не читается.
  const msgR = withCost ? readMessages(mf) : { rows: [], bad: 0, missing: false, off: true };
  note(pf, prsR);
  note(mf, msgR);
  const sf = statsFile(home);
  const live = readStats(sf);
  if (live.missing) warnings.push(`no journal yet: ${sf}`);
  let extra = [];
  if (spawnsExtra) {
    const e = readStats(spawnsExtra);
    if (e.missing) warnings.push(`no file: ${spawnsExtra}`);
    extra = e.rows;
  }
  const spawns = mergeSpawns(live.rows, extra);
  const spawnOf = new Map(spawns.map((s) => [s.sessionId, s]));
  const children = childrenOf(env);
  const childOf = new Map(children.map((c) => [c.sessionId, c]));
  const recall = readJson(env.CCFZF_WORKTREES_FILE || join(home, '.ccfzf', 'worktrees.json')) ?? {};
  const cacheDir = env.CCFZF_GH_CACHE_DIR || join(home, '.ccfzf', 'stats', 'cache');
  const reviews = reviewsByBranch(readReviews(reviewsFile(env) || join(home, '.ccfzf', 'stats', 'reviews.jsonl')).rows);
  const periodEndMs = period.until ? dayStartMs(period.until) : now;
  const periodStartMs = period.since ? dayStartMs(period.since) : null;

  // PR-кандидаты: все открытые до конца периода - мерж в периоде мог быть у давно открытого, а прошлый мерж
  // исполнителя задаёт начало окна. gh зовётся только для открытых: MERGED и CLOSED - из кеша.
  const cands = prsR.rows.filter((p) => ms(p.at) < periodEndMs && str(p.repo) && Number.isInteger(p.number));
  const ghFails = [];
  const fetched = await pool(cands, 4, async (p) => {
    const r = await ghPr(p.repo, p.number, { cacheDir, gh });
    if (!r.ok) ghFails.push(`${p.repo}#${p.number}: ${r.error}`);
    return r.ok ? r.pr : null;
  });
  if (ghFails.length) warnings.push(`gh failed for ${ghFails.length} PR${ghFails.length === 1 ? '' : 's'} (not in the report): ${ghFails.slice(0, 3).join('; ')}`);
  const merged = cands.map((p, i) => ({ log: p, gh: fetched[i] })).filter((x) => x.gh?.state === 'MERGED' && Number.isFinite(ms(x.gh.mergedAt)));

  // Окна PR по исполнителю: (spawn или прошлый мерж, mergedAt].
  const byExec = new Map();
  for (const x of merged) {
    if (!byExec.has(x.log.sessionId)) byExec.set(x.log.sessionId, []);
    byExec.get(x.log.sessionId).push(x);
  }
  const spawnMs = (sid) => {
    const s = spawnOf.get(sid);
    if (s && Number.isFinite(ms(s.at))) return ms(s.at);
    const c = childOf.get(sid)?.createdAt;
    return typeof c === 'number' ? (c > 1e12 ? c : c * 1000) : null;
  };
  // Spawn позже открытия первого PR (строка бэкфилла по повторному запуску) - не начало работы: как без spawn.
  const firstOpened = new Map();
  for (const [sid, list] of byExec) firstOpened.set(sid, Math.min(...list.map((x) => ms(x.gh.createdAt ?? x.log.at))));
  const startOf = (sid) => {
    const sp = spawnMs(sid);
    return sp != null && !(sp > firstOpened.get(sid)) ? sp : null;
  };
  for (const [sid, list] of byExec) {
    list.sort((a, b) => ms(a.gh.mergedAt) - ms(b.gh.mergedAt));
    const sp = startOf(sid);
    list.forEach((x, i) => {
      const opened = ms(x.gh.createdAt ?? x.log.at);
      // Без spawn (сессия не из spawn-models и children) окно первого PR - неделя до его открытия.
      x.startMs = i ? ms(list[i - 1].gh.mergedAt) : (sp ?? opened - FIX_WINDOW_MS);
      x.openedMs = opened;
      x.endMs = ms(x.gh.mergedAt);
    });
    const rounds = roundsByWindow(msgR.rows, sid, list.map((x) => ({ startMs: x.startMs, openedMs: x.openedMs, endMs: x.endMs, commits: (x.gh.commits ?? []).map(ms) })));
    // gh pr view отдаёт не больше 100 коммитов: список мог быть обрезан - круги неизвестны.
    list.forEach((x, i) => { x.rounds = (x.gh.commits ?? []).length >= GH_COMMITS_MAX ? null : rounds[i]; });
  }
  const inP = merged.filter((x) => inPeriod(x.gh.mergedAt, period));
  const cut = inP.filter((x) => x.rounds === null);
  if (cut.length) warnings.push(`rounds unknown for ${cut.length} PR${cut.length === 1 ? '' : 's'} with ${GH_COMMITS_MAX} commits (the most gh pr view gives): ${cut.slice(0, 3).map((x) => `${x.log.repo}#${x.log.number}`).join(', ')}`);

  // Деньги: окно PR и хвост после последнего мержа - исполнитель и его потомки (children + spawn-models).
  const descendants = (sid) => buildTree({ root: sid, children, spawns }).nodes.map((n) => n.id);
  const url = lokiUrl(env);
  let lokiOk = withCost;
  let lokiError = null;
  const lokiFamily = new Map();
  const cost = async (sessions, fromMs, toMs) => {
    if (!lokiOk) return null;
    if (!(toMs > fromMs)) return { usd: null, rows: [] };
    const r = await costBySession({ url, fromMs, toMs, sessions, ...(fetchImpl ? { fetchImpl } : {}) });
    if (!r.ok) { lokiOk = false; lokiError = r.error; return null; }
    // Ни одной строки по сессиям - данных нет (usd null, в отчёте ?), а не «потратил ноль».
    return { usd: r.rows.length ? r.total : null, rows: r.rows };
  };
  const noteFamily = (rows) => {
    for (const r of rows ?? []) {
      const f = family(r.model);
      if (!r.sessionId || !f) continue;
      const m = lokiFamily.get(r.sessionId) ?? new Map();
      m.set(f, (m.get(f) ?? 0) + r.usd);
      lokiFamily.set(r.sessionId, m);
    }
  };
  const actualFamily = (sid) => {
    const m = lokiFamily.get(sid);
    return m ? [...m].sort((a, b) => b[1] - a[1])[0][0] : null;
  };
  const topFamily = (rows) => {
    const m = new Map();
    for (const r of rows) { const f = family(r.model); if (f) m.set(f, (m.get(f) ?? 0) + r.usd); }
    return m.size ? [...m].sort((a, b) => b[1] - a[1])[0][0] : null;
  };
  const execSessions = new Map();
  const sessionsOf = (sid) => {
    if (!execSessions.has(sid)) execSessions.set(sid, descendants(sid));
    return execSessions.get(sid);
  };
  // Деньги - только у создателя с известным началом (spawn не позже открытия PR): иначе «неделя до открытия»
  // захватывает чужое - у head его дерево с исполнителями, у которых свои строки.
  const priced = (sid) => startOf(sid) != null;
  if (withCost) {
    await pool(inP.filter((x) => priced(x.log.sessionId)), 4, async (x) => {
      const c = await cost(sessionsOf(x.log.sessionId), x.startMs, x.endMs);
      x.cost = c ? c.usd : null;
      noteFamily(c?.rows);
      // Фактическая модель PR - по деньгам создателя в окне этого PR (у сессии на разных PR модели разные).
      x.family = topFamily((c?.rows ?? []).filter((r) => r.sessionId === x.log.sessionId));
    });
  }

  // Исполнители периода (знаменатель): role executor из spawn-models; без строки PR - noPr; ok unknown - отдельно.
  const execs = spawns.filter((s) => s.role === 'executor' && inPeriod(s.at, period));
  const confirmed = execs.filter((s) => s.ok === true);
  const unconfirmed = execs.filter((s) => s.ok === 'unknown');
  const withPr = new Set(prsR.rows.map((p) => p.sessionId));
  const noPrList = confirmed.filter((s) => !withPr.has(s.sessionId));
  let afterMerge = null;
  let noPrCost = null;
  if (withCost) {
    const starts = execs.map((s) => ms(s.at)).filter(Number.isFinite);
    const fromP = periodStartMs ?? (starts.length ? Math.min(...starts) : periodEndMs);
    const c = noPrList.length ? await cost([...new Set(noPrList.flatMap((s) => sessionsOf(s.sessionId)))], fromP, periodEndMs) : { usd: 0, rows: [] };
    noPrCost = c ? c.usd : null;
    noteFamily(c?.rows);
    let tail = 0;
    for (const [sid, list] of byExec) {
      const last = list.at(-1);
      if (!inP.includes(last) || !priced(sid)) continue;
      const t = await cost(sessionsOf(sid), last.endMs, periodEndMs);
      if (t == null) break;
      tail += t.usd ?? 0; // после мержа строк нет - ничего не тратил
    }
    afterMerge = lokiOk ? round2(tail) : null;
    if (!lokiOk) warnings.push(`loki unavailable: ${lokiError}; cost is ?`);
  }

  // fix-PR: смерженные в том же репо за 7 дней после мержа; окно не закрыто - windowOpen, вне доли. Один
  // `gh pr list --search` на репо за весь диапазон: у search API лимит 30 запросов в минуту, запрос на PR его
  // выбирает и gh зависает на повторах. Список кешируется, когда закрыты окна всех PR репо.
  const fixFails = [];
  const byRepo = new Map();
  for (const x of inP) {
    x.windowOpen = x.endMs + FIX_WINDOW_MS > now;
    const k = x.log.repo.toLowerCase();
    if (!byRepo.has(k)) byRepo.set(k, []);
    byRepo.get(k).push(x);
  }
  await pool([...byRepo.values()], 2, async (list) => {
    const from = Math.min(...list.map((x) => x.endMs));
    const to = Math.max(...list.map((x) => x.endMs)) + FIX_WINDOW_MS;
    const got = await ghMergedBetween(list[0].log.repo, from, to, {
      cacheDir, cacheKey: `${from}-${to}`, cacheable: to <= now, gh, limit: 1000,
    });
    for (const x of list) {
      if (!got.ok) { x.fix = { status: 'unknown', reason: got.error }; fixFails.push(got.error); continue; }
      x.fix = findFix(x.gh, got.prs.filter((c) => { const t = ms(c.mergedAt); return t > x.endMs && t <= x.endMs + FIX_WINDOW_MS; }), got.prs);
    }
  });
  if (fixFails.length) warnings.push(`fix-PR unknown for ${fixFails.length} PR${fixFails.length === 1 ? '' : 's'} (gh: ${fixFails[0]}): left out of the fix-PR share`);

  // Ревью: branch-ревью по repo + headRefName до мержа и после прошлого мержа той же ветки.
  const sameBranch = (x) => merged.filter((y) => y !== x && y.log.repo.toLowerCase() === x.log.repo.toLowerCase() && y.gh.headRefName === x.gh.headRefName && y.endMs < x.endMs);
  const idx = transcriptIndex(join(home, '.claude', 'projects'));
  const rawCache = new Map();
  const familyOf = (s) => chosenFamily(s.model) ?? (lokiOk ? actualFamily(s.sessionId) : null);

  // Замена-кандидат эскалации без выбранной модели, чьи деньги ещё не читались (у неё открытый PR) - семейство
  // из Loki по её сессии от запуска до мержа исходного PR.
  if (withCost && lokiOk) {
    const ask = new Map();
    for (const x of inP) {
      const s0 = spawnOf.get(x.log.sessionId);
      if (!s0) continue;
      for (const s of spawns) {
        if (s.sessionId === s0.sessionId || s.headId !== s0.headId || s.cwd !== s0.cwd || s.role !== 'executor' || s.ok !== true) continue;
        const t = ms(s.at);
        if (!(t > ms(s0.at) && t <= x.endMs) || chosenFamily(s.model) || lokiFamily.has(s.sessionId)) continue;
        const was = ask.get(s.sessionId);
        ask.set(s.sessionId, { fromMs: t, toMs: Math.max(was?.toMs ?? 0, x.endMs) });
      }
    }
    for (const [sid, w] of ask) {
      const c = await cost([sid], w.fromMs, w.toMs);
      if (!c) break;
      noteFamily(c.rows);
    }
  }

  const rows = inP.map((x) => {
    const sid = x.log.sessionId;
    const prev = Math.max(-Infinity, ...sameBranch(x).map((y) => y.endMs));
    const runs = reviews.filter((r) => r.mode === 'branch' && r.repo && r.repo.toLowerCase() === x.log.repo.toLowerCase()
      && r.branch === x.gh.headRefName && ms(r.at) > prev && ms(r.at) <= x.endMs);
    const done = runs.filter((r) => r.code === 0 || r.code === 1);
    const worst = reviewWorstOf(done);
    const s = spawnOf.get(sid);
    let apiErrors = null;
    const file = idx.get(sid);
    if (file) {
      if (!rawCache.has(sid)) { try { rawCache.set(sid, readFileSync(file, 'utf8')); } catch { rawCache.set(sid, ''); } }
      apiErrors = apiErrorsIn(rawCache.get(sid), x.startMs, x.endMs);
    }
    const esc = escalationOf(s, x.endMs, spawns, { familyOf, recall });
    const sp = startOf(sid);
    return {
      url: x.gh.url ?? x.log.url, repo: x.log.repo, number: x.log.number, project: x.log.project ?? x.log.repo.split('/')[1],
      branch: x.gh.headRefName, executor: sid, name: s?.name ?? childOf.get(sid)?.name ?? null, role: s?.role ?? null,
      model: s?.model ?? null, modelActual: lokiOk ? (x.family ?? null) : null, noAdvisor: s?.noAdvisor ?? null, effort: s?.effort ?? null,
      spawnAt: sp == null ? null : new Date(sp).toISOString(), openedAt: x.gh.createdAt ?? x.log.at, mergedAt: x.gh.mergedAt,
      hoursToMerge: sp == null ? null : round2((x.endMs - sp) / 3600000),
      cost: withCost && lokiOk && priced(sid) ? round2(x.cost) : null, rounds: x.rounds,
      reviewRuns: runs.length, reviewed: done.length > 0, reviewWorst: worst,
      fixPr: x.fix.status === 'found' ? x.fix.url : x.fix.status === 'unknown' ? 'unknown' : null,
      windowOpen: x.windowOpen, escalated: Boolean(esc), escalation: esc, apiErrors, backfill: Boolean(x.log.backfill),
    };
  }).sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));

  // Покрытие: дети периода без строки spawn-models (ни живой, ни --spawns-extra) - не в знаменателе.
  const gaps = children.filter((c) => !c.agent && !c.adopted && typeof c.createdAt === 'number'
    && inPeriod(c.createdAt > 1e12 ? c.createdAt : c.createdAt * 1000, period) && !spawnOf.has(c.sessionId));
  if (gaps.length) warnings.push(`spawns skipped: ${gaps.length} children in ~/.ccfzf/children have no spawn-models line (not counted); fill with spawn-models-backfill.mjs --out <file> and --spawns-extra <file>`);

  return {
    rows, warnings, lokiOk: withCost && lokiOk, executors: confirmed.length,
    noPr: { executors: noPrList.length, cost: withCost && lokiOk ? round2(noPrCost) : null },
    unconfirmed: { executors: unconfirmed.length }, afterMerge, prsFile: pf, messagesFile: mf,
  };
}

// Модель строки для разбивки: фактическая (Loki), если она есть; иначе выбранная с «?»; создатель без строки
// spawn (head, сессия верхнего уровня) - «no spawn», а не «умолчание».
export const modelKey = (r, lokiOk) => {
  if (lokiOk && r.modelActual) return r.modelActual;
  if (r.role == null && r.model == null) return 'no spawn';
  return `${family(r.model) ?? r.model ?? 'default'}?`;
};

// Доля fix-PR: у PR с ревью и без; windowOpen и unknown - вне доли.
export function fixShare(rows) {
  const part = (list) => {
    const known = list.filter((r) => !r.windowOpen && r.fixPr !== 'unknown');
    const fix = known.filter((r) => typeof r.fixPr === 'string').length;
    return { prs: list.length, counted: known.length, fix, share: share(fix, known.length) };
  };
  return {
    reviewed: part(rows.filter((r) => r.reviewed)), unreviewed: part(rows.filter((r) => !r.reviewed)),
    windowOpen: rows.filter((r) => r.windowOpen).length, unknown: rows.filter((r) => !r.windowOpen && r.fixPr === 'unknown').length,
  };
}

export function summarizeOutcomes(rows) {
  const costs = rows.map((r) => r.cost).filter((x) => x != null);
  const hours = rows.map((r) => r.hoursToMerge).filter((x) => x != null);
  return {
    prs: rows.length,
    medianHoursToMerge: round2(median(hours)),
    cost: costs.length ? round2(costs.reduce((a, b) => a + b, 0)) : null,
    medianCost: round2(median(costs)),
    rounds: rows.reduce((a, r) => a + (r.rounds ?? 0), 0),
    withRounds: rows.filter((r) => r.rounds > 0).length,
    reviewed: rows.filter((r) => r.reviewed).length,
    escalated: rows.filter((r) => r.escalated).length,
    apiErrors: rows.reduce((a, r) => a + (r.apiErrors ?? 0), 0),
    fix: fixShare(rows),
  };
}

// --- отчёт ---

const BY = {
  day: (r) => localDate(r.mergedAt),
  project: (r) => r.project ?? '?',
  model: (r, lokiOk) => modelKey(r, lokiOk),
};
const money = (x) => (x == null ? '?' : `$${x.toFixed(2)}`);
const hrs = (x) => (x == null ? '?' : x < 1 ? `${Math.round(x * 60)}m` : `${x.toFixed(1)}h`);
const fixCell = (r) => {
  if (r.fixPr && r.fixPr !== 'unknown') return `#${r.fixPr.split('/').pop()}`;
  if (r.windowOpen) return 'open';
  return r.fixPr === 'unknown' ? '?' : '-';
};
const fixPart = (p) => (p.counted ? `${p.fix}/${p.counted}${p.share == null ? '' : ` (${pct(p.share)})`}` : '-');

// Строка доли fix-PR - в stats outcomes и в stats review.
export const fixLine = (f) => `fix-PR within 7 days after the merge: with review ${fixPart(f.reviewed)}, without ${fixPart(f.unreviewed)}`
  + `${f.windowOpen ? `; window still open ${f.windowOpen}` : ''}${f.unknown ? `; unknown ${f.unknown}` : ''}`;

function rowsTable(rows, lokiOk) {
  const head = ['pr', 'executor', 'model', 'spawn→merge', 'cost', 'rounds', 'review', 'fix', 'esc', 'api'];
  const cells = (r) => [`${r.project}#${r.number}`, r.name ?? r.executor.slice(0, 8), modelKey(r, lokiOk), hrs(r.hoursToMerge), money(r.cost),
    String(r.rounds), r.reviewRuns ? `${r.reviewRuns} ${r.reviewWorst ?? 'failed'}` : '-', fixCell(r), r.escalated ? 'yes' : '', r.apiErrors ? String(r.apiErrors) : ''];
  return alignTable([head, ...rows.map(cells)]);
}

function groupsTable(groups, total, by) {
  const head = [by, 'prs', 'med time', 'cost', 'med cost', 'rounds', 'with rounds', 'fix (review)', 'fix (none)', 'esc'];
  const cells = (key, s) => [key, s.prs, hrs(s.medianHoursToMerge), money(s.cost), money(s.medianCost), s.rounds, s.withRounds,
    fixPart(s.fix.reviewed), fixPart(s.fix.unreviewed), s.escalated].map(String);
  return alignTable([head, ...groups.map((g) => cells(g.key, g)), cells('total', total)]);
}

export async function outcomesReport(args, opts, env, deps = {}) {
  if (args.length) return { code: EXIT.REFUSED, error: `stats outcomes takes no arguments, got: ${args.join(' ')}` };
  const period = parsePeriod(opts);
  if (period.error) return { code: EXIT.REFUSED, error: period.error };
  const by = opts.by;
  if (by !== undefined && !Object.hasOwn(BY, by)) return { code: EXIT.REFUSED, error: `--by must be day, project or model, got: ${by}` };
  const extra = opts['spawns-extra'];
  if (extra !== undefined && !existsSync(extra)) return { code: EXIT.REFUSED, error: `--spawns-extra: no file ${extra}` };
  const o = await collectOutcomes(env, period, { ...deps, spawnsExtra: extra });
  const total = summarizeOutcomes(o.rows);
  const groups = [];
  if (by) {
    const buckets = new Map();
    for (const r of o.rows) {
      const k = BY[by](r, o.lokiOk);
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(r);
    }
    for (const k of [...buckets.keys()].sort()) groups.push({ key: k, ...summarizeOutcomes(buckets.get(k)) });
  }
  const t = total;
  const lines = [
    `${o.prsFile}: ${t.prs} merged PR${t.prs === 1 ? '' : 's'}${periodLabel(period)}; executors ${o.executors}, without a PR ${o.noPr.executors} (${money(o.noPr.cost)})`
      + `${o.unconfirmed.executors ? `, launch not confirmed ${o.unconfirmed.executors}` : ''}`,
    ROUNDS_RULE,
  ];
  if (t.prs) lines.push(by ? groupsTable(groups, total, by) : rowsTable(o.rows, o.lokiOk));
  const f = t.fix;
  lines.push(fixLine(f));
  lines.push(`total ${money(t.cost)}, median ${money(t.medianCost)} per PR, median spawn→merge ${hrs(t.medianHoursToMerge)}; after the last merge ${money(o.afterMerge)}`);
  return {
    code: EXIT.OK, warnings: o.warnings, text: lines.join('\n'), since: period.since, until: period.until, by: by ?? null,
    prsFile: o.prsFile, messagesFile: o.messagesFile, rounds: ROUNDS_RULE, loki: o.lokiOk,
    executors: o.executors, noPr: o.noPr, unconfirmed: o.unconfirmed, afterMerge: o.afterMerge, total, groups, rows: o.rows,
  };
}

// Секция stats review: доля fix-PR после мержа у PR с ревью и без (без Loki). Нет журнала PR - null, gh не зовётся.
export async function reviewFixSection(env, period, deps = {}) {
  const file = prsFile(env);
  if (!file || !existsSync(file) || !readPrs(file).rows.length) return null;
  const o = await collectOutcomes(env, period, { ...deps, withCost: false });
  return { ...fixShare(o.rows), prs: o.rows.length, warnings: o.warnings };
}
