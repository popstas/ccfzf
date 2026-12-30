// claude-wt stats durations: время на задачу по транскриптам. Задача - дерево head (корень, его coord, исполнители,
// консультант, их потомки; дерево - как у stats cost: ~/.ccfzf/children и spawn-models.jsonl) или одиночная сессия.
//   работа ∪ - объединение интервалов работы всех сессий задачи (ходы, cli/lib/durations-parse.mjs; субагенты -
//              часть задачи с ролью subagent; дети codex - пары task_started → task_complete их rollout);
//   работа Σ - сумма без склейки (по сессиям и субагентам);
//   ожидание - говорящая со Стасом сессия (корень) кончила ход и ждёт его промпта; вид - по последнему
//              закончившемуся ходу: decision (вопрос без «(ок)»), ok (только с «(ок)»), read (отчёт или wait set
//              --kind review); wait set --kind external - не ожидание. Пауза AskUserQuestion / ExitPlanMode любой
//              сессии - decision. Из ожидания вычитаются сон, работа ∪ и уже засчитанное; от остатка берутся
//              первые cap минут на одно ожидание (до промпта Стаса), остальное - простой;
//   очередь  - queue_s: потерянное в очередях выкатки (cli/lib/deploy-queue.mjs) - объединение очередей всех
//              сессий задачи минус работа любой её сессии (claim --wait не фоном в своей очереди - не работа) минус
//              ожидания decision и ok; в пределах срока. Отдельная цифра: остальные от неё не зависят. В строках и
//              группах - сумма по дням задач, где за день потеряно от 60 с (tasks_queued - их число);
//   срок     - первый ход → max(последний ход, мерж последнего PR дерева); простой = срок − работа ∪ − ожидание.
//   до main  - lead: первый ход → последний мерж PR дерева (merged; mergedAt) или, если PR нет, последний вызов
//              close-task (closed; closedAt); ни того ни другого - вне метрики. Медиана и p90 по законченным задачам.
// По дням интервалы режутся по полуночи Europe/Belgrade; срок и число задач - в день окончания задачи.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { AGENTS, agentOf } from './agents.mjs';
import { listRollouts, rolloutsDir } from './codex-rollouts.mjs';
import { readJsonl } from './decisions.mjs';
import { writeJson } from './bus/store.mjs';
import { readDeployQueue, RUST } from './deploy-queue.mjs';
import { ghPr, ghRunner } from './gh-pr.mjs';
import { prsFile } from './outcomes-log.mjs';
import { dayStartMs, nextDayKey, pool, shiftDay } from './loki.mjs';
import { EXIT } from './out.mjs';
import { alignTable, groupBy } from './report-table.mjs';
import { paths, readAgents, readChildren, readHeads, readHidden, readState } from './sources.mjs';
import { buildTree } from './spend.mjs';
import { finishedSteps, sumSteps } from './steps-log.mjs';
import { localDate, parsePeriod, periodLabel, projectOf, readStats, statsFile } from './stats.mjs';
import { listTranscripts, loadCache, parsedFile, parseRollout, parseTranscript, saveCache } from './durations-parse.mjs';

export const ROLES = ['head', 'coord', 'executor', 'consultant', 'subagent', 'other'];
export const WAIT_KINDS = ['decision', 'ok', 'read'];
const BY = ['day', 'project', 'type', 'task', 'role'];
const DAY_MS = 86400000;
const QUEUED_MIN_MS = 60000;
const DONE_QUIET_MS = 7 * DAY_MS;
const SLEEP_MAX_MS = 16 * 3600000;
const CONSULT = /^\.consult(-\d+)?$/;

// --- интервалы [a, b), списки отсортированы и не пересекаются ---

export function union(list) {
  const s = list.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [a, b] of s) {
    const last = out.at(-1);
    if (last && a <= last[1]) { if (b > last[1]) last[1] = b; } else out.push([a, b]);
  }
  return out;
}

export const measure = (list) => list.reduce((n, [a, b]) => n + (b - a), 0);

// a − b; оба - результат union.
export function subtract(a, b) {
  const out = [];
  let j = 0;
  for (let [s, e] of a) {
    while (j < b.length && b[j][1] <= s) j++;
    let k = j;
    while (k < b.length && b[k][0] < e) {
      if (b[k][0] > s) out.push([s, b[k][0]]);
      s = Math.max(s, b[k][1]);
      if (s >= e) break;
      k++;
    }
    if (s < e) out.push([s, e]);
  }
  return out;
}

export const clip = (list, lo, hi) => list.map(([a, b]) => [Math.max(a, lo), Math.min(b, hi)]).filter(([a, b]) => b > a);

const intersect = (a, b) => subtract(a, subtract(a, b));

// Ожидания сессии по всем её id (ребёнок codex в дереве - spawn id, в журнале - id треда).
export const queueOf = (waits, ...ids) => waits.filter((w) => ids.includes(w.sessionId));

// Потерянное в очередях задачи: task.queue (ожидания всех её сессий, подходящие под pick) без task.covered.
export const lostQueue = (task, pick = (w) => w.target !== RUST) => subtract(
  clip(union(task.queue.filter(pick).map((w) => [w.a, w.b])), task.start, task.end), task.covered,
);

// --- сон ---

// Окна сна из журнала: последний on перед off → первый off после него; без пары, с обратным порядком или
// длиннее 16 ч - не окно; повторный off без нового on не считается.
export function sleepWindows(rows) {
  const ev = rows.map((r) => ({ t: Date.parse(r.at), e: r.event })).filter((x) => Number.isFinite(x.t) && (x.e === 'on' || x.e === 'off'))
    .sort((a, b) => a.t - b.t);
  const out = [];
  let on = null;
  for (const x of ev) {
    if (x.e === 'on') { on = x.t; continue; }
    if (on != null && x.t > on && x.t - on <= SLEEP_MAX_MS) out.push([on, x.t]);
    on = null;
  }
  return union(out);
}

// --- источники ходов ---

// Транскрипты сессии (с копиями и субагентами) → источники computeTask; names - переименования по порядку.
export function transcriptSources(files, parse) {
  const main = files.filter((f) => !f.sub).map((f) => ({ f, d: parse(f) })).filter((x) => x.d);
  const sources = main.map(({ f, d }) => ({ turns: d.turns, closes: d.closes, born: f.born, entrypoint: d.entrypoint, cwd: d.cwd }));
  for (const f of files.filter((x) => x.sub)) {
    const d = parse(f);
    if (d) sources.push({ turns: d.turns, closes: d.closes, born: f.born, sub: true, role: 'subagent' });
  }
  return { sources, names: main.flatMap((x) => x.d.names) };
}

// id треда codex → разбор его rollout или null; каталог rollout читается при первом обращении.
export function rolloutReader(env, cache, stats) {
  let files = null;
  return (id) => {
    if (!files) {
      files = new Map();
      for (const file of listRollouts(rolloutsDir(env))) {
        const m = /-([0-9a-f]{8}-[0-9a-f-]{27,})\.jsonl$/i.exec(file);
        if (m) files.set(m[1].toLowerCase(), file);
      }
    }
    const file = files.get(String(id).toLowerCase());
    if (!file) return null;
    let st;
    try { st = statSync(file); } catch { return null; }
    return parsedFile({ file, size: st.size, mtime: st.mtimeMs }, cache, parseRollout, stats);
  };
}

export const sleepFileOf = (env) => env.CCFZF_SLEEP_LOG ?? join(env.HOME || homedir(), '.local', 'state', 'morning-time', 'sleep.jsonl');

// --- одна задача ---

// Копии истории (форк, resume) несут те же записи: ход с тем же uuid входа берётся один раз, самая длинная версия
// (у копии хода, шедшего в момент форка, хвост обрезан); при равной - из файла, созданного раньше.
export function dedupTurns(sources) {
  const best = new Map();
  for (const src of sources) {
    for (const t of src.turns) {
      const prev = best.get(t.u);
      if (!prev || t.e - t.s > prev.t.e - prev.t.s) best.set(t.u, { t, src });
    }
  }
  const out = new Map(sources.map((s) => [s, []]));
  for (const { t, src } of best.values()) out.get(src).push(t);
  for (const list of out.values()) list.sort((a, b) => a.s - b.s);
  return out;
}

// Работа хода без пауз AskUserQuestion.
const workOf = (t) => subtract([[t.s, t.e]], union((t.asks ?? []).map(([a, b]) => [a, b])));

// Ожидания говорящей сессии: группа - от конца первого не-external хода после промпта Стаса до следующего его
// промпта (нет промпта - до конца срока). Отрезки группы - между концами ходов, вид - вид последнего хода.
export function speakerWaits(turns, spanEnd) {
  const groups = [];
  let g = null;
  const closeAt = (t) => {
    if (!g) return;
    const marks = g.sort((a, b) => a.t - b.t);
    const segs = marks.map((m, i) => ({ a: m.t, b: i + 1 < marks.length ? marks[i + 1].t : t, kind: m.kind }))
      .filter((s) => s.kind !== 'external' && s.b > s.a);
    if (segs.length) groups.push(segs);
    g = null;
  };
  for (const t of turns) {
    if (t.src === 'dot') continue;
    if (t.src === 'human') closeAt(t.s);
    if (!g && t.kind === 'external') continue;
    (g ??= []).push({ t: t.e, kind: t.kind });
  }
  closeAt(spanEnd);
  return groups;
}

// Ожидания задачи по видам после вычета сна, работы и обрезки: { decision: [[a,b]], ok, read }.
export function settleWaits(groups, { sleep, work, span, capMs }) {
  const out = Object.fromEntries(WAIT_KINDS.map((k) => [k, []]));
  out.groups = [];
  let taken = [];
  const sorted = groups.filter((g) => g.length).sort((x, y) => x[0].a - y[0].a);
  for (const segs of sorted) {
    const busy = union([...sleep, ...work, ...taken]);
    let left = capMs;
    const got = [];
    for (const s of segs) {
      for (const [a, b] of subtract(clip([[s.a, s.b]], span[0], span[1]), busy)) {
        if (left <= 0) break;
        const end = Math.min(b, a + left);
        left -= end - a;
        out[s.kind].push([a, end]);
        got.push([a, end]);
      }
    }
    taken = union([...taken, ...got]);
    out.groups.push({ from: segs[0].a, to: segs.at(-1).b, kinds: [...new Set(segs.map((x) => x.kind))], counted: measure(got) });
  }
  for (const k of WAIT_KINDS) out[k] = union(out[k]);
  return out;
}

// sessions: [{ id, role, speaker, sources: [{ turns, born }], queue? }] - субагент своим источником с role
// subagent; queue - ожидания сессии в очередях выкатки (readDeployQueue).
// Ответ: интервалы задачи; null - ходов нет.
export function computeTask({ sessions, sleep = [], capMs, merges = [] }) {
  const sources = [];
  for (const s of sessions) for (const src of s.sources) sources.push({ ...src, session: s });
  sources.sort((a, b) => (a.born ?? 0) - (b.born ?? 0));
  const kept = dedupTurns(sources);
  const units = [];
  let speakerTurns = [];
  const allTurns = [];
  const covered = []; // работа, при которой очередь - не потеря
  for (const src of sources) {
    // Пинг продления кеша и ответ на него - не работа и не промпт Стаса.
    const real = kept.get(src).filter((t) => t.src !== 'dot');
    allTurns.push(...real);
    // Промпты Стаса видны только в транскрипте Claude: у codex-корня ожидание не считается.
    if (src.session.speaker && !src.sub && !src.codex) speakerTurns = speakerTurns.concat(real);
    const done = union(real.flatMap(workOf));
    units.push({ role: src.sub ? (src.role ?? 'subagent') : src.session.role, work: done });
    // claim --wait не фоном в своей же очереди - ожидание, а не работа.
    const own = union((src.session.queue ?? []).map((w) => [w.a, w.b]));
    covered.push(...subtract(done, intersect(union(real.flatMap((t) => t.fg ?? [])), own)));
  }
  if (!allTurns.length) return null;
  speakerTurns.sort((a, b) => a.s - b.s);
  const start = Math.min(...allTurns.map((t) => t.s));
  const lastTurn = Math.max(...allTurns.map((t) => t.e));
  // Мерж или close-task раньше первого хода - не этой задачи.
  const lastAfter = (xs) => xs.filter((x) => x > start).reduce((a, x) => Math.max(a ?? x, x), null);
  const mergedAt = lastAfter(merges);
  const closedAt = lastAfter(sources.flatMap((s) => s.closes ?? []));
  const end = Math.max(lastTurn, mergedAt ?? 0);
  const span = [start, Math.max(end, start)];
  const work = union(units.flatMap((u) => u.work));
  const groups = speakerWaits(speakerTurns, span[1]);
  for (const t of allTurns) for (const [a, b] of t.asks ?? []) groups.push([{ a, b, kind: 'decision' }]);
  const waits = settleWaits(groups, { sleep, work, span, capMs });
  const endKind = mergedAt != null ? 'merged' : closedAt != null ? 'closed' : null;
  const task = { start: span[0], end: span[1], lastTurn, work, units, waits, mergedAt, closedAt, endKind, endAt: mergedAt ?? closedAt };
  task.queue = sessions.flatMap((s) => s.queue ?? []);
  task.covered = union([...covered, ...waits.decision, ...waits.ok]);
  task.lost = lostQueue(task);
  return task;
}

// --- сводка ---

const zero = () => ({
  tasks: 0, work_union_s: 0, work_sum_s: 0, wait_decision_s: 0, wait_ok_s: 0, wait_read_s: 0, idle_s: 0, span_s: 0,
  queue_s: 0, tasks_queued: 0,
  tasks_done: 0, span_median_s: null, span_p90_s: null, tasks_merged: 0, tasks_closed: 0, parallel: null,
  ...Object.fromEntries(ROLES.map((r) => [`work_${r}_s`, 0])), spans: [], leads: { merged: [], closed: [] },
  steps_median_s: null, stepTimes: [], steps_ratio_median: null, steps_ratio_n: 0, steps_within_25: null, stepRatios: [],
});
const sec = (x) => Math.round(x / 1000);
// Факт шагов к первому прогнозу; без прогноза - null.
const ratioOf = (steps) => (steps?.forecastMin ? Math.round((steps.seconds / (steps.forecastMin * 60)) * 100) / 100 : null);

// Вклад задачи в окно [lo, hi): секунды по полям.
export function slice(task, lo, hi) {
  const span = Math.max(0, Math.min(task.end, hi) - Math.max(task.start, lo));
  const work = measure(clip(task.work, lo, hi));
  const w = Object.fromEntries(WAIT_KINDS.map((k) => [k, measure(clip(task.waits[k], lo, hi))]));
  const roles = Object.fromEntries(ROLES.map((r) => [r, 0]));
  for (const u of task.units) roles[u.role] += measure(clip(u.work, lo, hi));
  const sum = ROLES.reduce((n, r) => n + roles[r], 0);
  const queue = measure(clip(task.lost ?? [], lo, hi));
  return { span, work, sum, w, roles, queue, idle: Math.max(0, span - work - w.decision - w.ok - w.read) };
}

function addSlice(acc, s) {
  acc.work_union_s += s.work / 1000;
  acc.work_sum_s += s.sum / 1000;
  for (const k of WAIT_KINDS) acc[`wait_${k}_s`] += s.w[k] / 1000;
  acc.idle_s += s.idle / 1000;
  acc.span_s += s.span / 1000;
  for (const r of ROLES) acc[`work_${r}_s`] += s.roles[r] / 1000;
}

// Квантиль p линейной интерполяцией соседних значений (как numpy); p=0.5 - медиана; пусто - null.
export function quantile(list, p) {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b);
  const i = (s.length - 1) * p;
  const lo = Math.floor(i);
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (i - lo);
}
const qs = (list, p) => { const v = quantile(list, p); return v == null ? null : Math.round(v); };

function finish(acc) {
  const out = { ...acc };
  for (const k of Object.keys(out)) if (k.endsWith('_s') && out[k] != null) out[k] = Math.round(out[k]);
  out.span_median_s = qs(acc.spans, 0.5);
  out.span_p90_s = qs(acc.spans, 0.9);
  for (const k of ['merged', 'closed']) {
    out[`tasks_${k}`] = acc.leads[k].length;
    out[`lead_${k}_median_s`] = qs(acc.leads[k], 0.5);
    out[`lead_${k}_p90_s`] = qs(acc.leads[k], 0.9);
  }
  out.steps_median_s = qs(acc.stepTimes, 0.5);
  const n = acc.stepRatios.length;
  const median = quantile(acc.stepRatios, 0.5);
  out.steps_ratio_n = n;
  out.steps_ratio_median = median == null ? null : Math.round(median * 100) / 100;
  out.steps_within_25 = n ? Math.round((acc.stepRatios.filter((r) => r >= 0.75 && r <= 1.25).length / n) * 1000) / 1000 : null;
  out.parallel = out.work_union_s ? Math.round((acc.work_sum_s / acc.work_union_s) * 100) / 100 : null;
  delete out.spans;
  delete out.leads;
  delete out.stepTimes;
  delete out.stepRatios;
  return out;
}

// Дни периода [fromMs, toMs) с границами по Europe/Belgrade.
export function daysOf(fromMs, toMs) {
  const out = [];
  for (let day = localDate(fromMs); ; day = nextDayKey(day)) {
    const lo = dayStartMs(day);
    if (lo >= toMs) break;
    out.push({ day, lo: Math.max(lo, fromMs), hi: Math.min(dayStartMs(nextDayKey(day)), toMs) });
  }
  return out;
}

// Строки по дням и типу (контракт --json для выгрузки) и группы по разрезу.
export function aggregate(tasks, { fromMs, toMs, by }) {
  const days = daysOf(fromMs, toMs);
  const dayRows = new Map();
  const groups = new Map();
  const total = zero();
  const keyOf = { day: null, project: (t) => t.project, type: (t) => t.type, task: (t) => t.id, role: null }[by];
  const group = (k) => { if (!groups.has(k)) groups.set(k, zero()); return groups.get(k); };
  const dayRow = (day, type) => {
    const key = `${day}\t${type}`;
    if (!dayRows.has(key)) dayRows.set(key, { day, type, ...zero() });
    return dayRows.get(key);
  };
  for (const t of tasks) {
    let touched = false;
    const queued = new Set(); // группы, где задача уже посчитана в tasks_queued
    for (const d of days) {
      if (t.end <= d.lo || t.start >= d.hi) continue;
      const s = slice(t, d.lo, d.hi);
      const row = dayRow(d.day, t.type);
      addSlice(row, s);
      row.tasks++;
      addSlice(total, s);
      if (by === 'day') { addSlice(group(d.day), s); group(d.day).tasks++; }
      else if (keyOf) addSlice(group(keyOf(t)), s);
      if (s.queue >= QUEUED_MIN_MS) {
        for (const acc of [row, total, by === 'day' ? group(d.day) : keyOf ? group(keyOf(t)) : null]) {
          if (!acc) continue;
          acc.queue_s += s.queue / 1000;
          if (acc === row || !queued.has(acc)) acc.tasks_queued++;
          queued.add(acc);
        }
      }
      touched = true;
    }
    if (!touched) continue;
    total.tasks++;
    if (keyOf) group(keyOf(t)).tasks++;
    // День законченной задачи - день её конца: срока (endMs) и «до main» (endAt, мерж или close-task).
    const finishedIn = (ms) => t.done && ms >= fromMs && ms < toMs;
    const accs = (day) => [dayRow(day, t.type), total, by === 'day' ? group(day) : keyOf ? group(keyOf(t)) : null].filter(Boolean);
    if (finishedIn(t.endMs)) {
      for (const acc of accs(localDate(t.endMs))) {
        acc.tasks_done++;
        acc.spans.push((t.end - t.start) / 1000);
      }
    }
    if (t.endKind && finishedIn(t.endAt)) {
      for (const acc of accs(localDate(t.endAt))) acc.leads[t.endKind].push((t.endAt - t.start) / 1000);
    }
    // Время шагов - в день конца последнего списка; законченным списком задача быть не обязана.
    const stepsAt = t.steps ? t.steps.finishedAt * 1000 : null;
    if (stepsAt != null && stepsAt >= fromMs && stepsAt < toMs) {
      const ratio = ratioOf(t.steps);
      for (const acc of accs(localDate(stepsAt))) {
        acc.stepTimes.push(t.steps.seconds);
        if (ratio != null) acc.stepRatios.push(ratio);
      }
    }
  }
  const dayList = [...dayRows.values()].map(finish).sort((a, b) => a.day.localeCompare(b.day) || a.type.localeCompare(b.type));
  let groupList;
  if (by === 'role') {
    const t = finish(total);
    groupList = ROLES.map((r) => ({ key: r, work_sum_s: t[`work_${r}_s`], share: t.work_sum_s ? Math.round((t[`work_${r}_s`] / t.work_sum_s) * 1000) / 1000 : null }));
  } else {
    groupList = [...groups.entries()].map(([key, acc]) => ({ key, ...finish(acc) }));
    if (by === 'day') groupList.sort((a, b) => a.key.localeCompare(b.key));
    else groupList.sort((a, b) => b.work_union_s - a.work_union_s || String(a.key).localeCompare(String(b.key)));
  }
  return { days: dayList, groups: groupList, total: finish(total) };
}

// --- подписи и тип ---

function readdirSafe(p) { try { return readdirSync(p); } catch { return null; } }

// Путь проекта-владельца: cwd из git worktree - тот же путь внутри основного репо (как owner_cwd в ccfzf).
export function mainCwdOf(cwd) {
  const start = resolve(cwd);
  for (let d = start; ; d = dirname(d)) {
    let line = null;
    try { line = readFileSync(join(d, '.git'), 'utf8').split('\n')[0].trim(); } catch (e) {
      if (e.code === 'EISDIR') return start; // обычный клон
    }
    if (line?.startsWith('gitdir:')) {
      const gitdir = resolve(d, line.slice('gitdir:'.length).trim());
      let common = null;
      try { common = readFileSync(join(gitdir, 'commondir'), 'utf8').trim(); } catch { return start; }
      const shared = resolve(gitdir, common);
      if (basename(shared) !== '.git') return start;
      return join(dirname(shared), relative(d, start));
    }
    if (dirname(d) === d) return start;
  }
}

// Тип проекта по cwd: ближайший предок среди проектов --state с типом.
export function typeOfCwd(cwd, projects) {
  if (!cwd) return 'unknown';
  const own = mainCwdOf(cwd);
  let best = null;
  for (const p of projects) {
    const root = String(p.path).replace(/\/+$/, '');
    if (root && (own === root || own.startsWith(`${root}/`)) && (!best || root.length > best.root.length)) best = { root, type: p.type };
  }
  return best?.type ?? 'unknown';
}

// Вольты с задачами: CCFZF_VAULT_DIR - только он; иначе секции vaults-config.md с полями vault и tasks (разбор - как
// read_vaults_config в ccfzf); конфига нет или в нём нет таких секций - домашний вольт.
export function vaultList(env, home) {
  const own = [{ vault: env.CCFZF_VAULT_DIR ?? join(home, 'projects', 'text', 'obsidian', 'home'), tasks: 'tasks.md' }];
  if (env.CCFZF_VAULT_DIR !== undefined) return own;
  const tilde = (s) => s.replace(/^~(?=\/|$)/, home);
  let text;
  try { text = readFileSync(tilde(env.CCFZF_VAULTS_CONFIG ?? '~/.claude/vaults-config.md'), 'utf8'); } catch { return own; }
  const found = text.split(/^## .*$/m).slice(1)
    // reverse: из повторов поля берётся первый.
    .map((s) => Object.fromEntries([...s.matchAll(/^\s*-\s*`(vault|tasks)`\s*:\s*`([^`]*)`/gm)].reverse().map((m) => [m[1], m[2].trim()])))
    .filter((v) => v.vault && v.tasks)
    .map((v) => ({ vault: tilde(v.vault), tasks: v.tasks }));
  return found.length ? found : own;
}

// Текст пункта без маркера, чекбокса и дат Obsidian Tasks.
export const cleanLabel = (s) => s.replace(/^\s*[-*]\s*(\[.\]\s*)?/, '').replace(/\s*[➕✅📅⏳🛫][^➕✅📅⏳🛫]*$/u, '').replace(/\s*[➕✅📅⏳🛫]\s*\d{4}-\d{2}-\d{2}/gu, '').trim();

// Подписи задач из вольтов: строка `Сессия <имя>`. Порядок: tasks.md и projects.md всех вольтов → saved (подпись,
// сохранённая прошлым прогоном) → Log/ всех вольтов (новые дни первыми). В tasks.md и projects.md подпункт
// `- Сессия <имя>` подписывается текстом пункта-родителя; в Log/ - своей строкой. vault и done - имя каталога вольта
// и `[x]` у той же строки, что дала подпись. `.docs(names)` - для ребёнка: только tasks.md и projects.md.
export function vaultLabels(vaults) {
  const docs = [];
  const logs = [];
  // at - номера строк со словом «Сессия»: имён в отчёте тысячи, остальные строки на каждое не перебираются.
  const read = (list, vault, rel) => {
    try {
      const lines = readFileSync(join(vault, rel), 'utf8').split('\n');
      list.push({ rel, vault: basename(vault), lines, at: lines.flatMap((l, i) => (l.includes('Сессия') ? [i] : [])) });
    } catch { /* нет файла */ }
  };
  for (const { vault, tasks } of vaults) {
    read(docs, vault, relative(vault, resolve(vault, tasks)));
    read(docs, vault, 'projects.md');
    const days = [];
    const walk = (dir) => {
      for (const name of readdirSafe(join(vault, dir)) ?? []) {
        const rel = join(dir, name);
        if (name.endsWith('.md')) days.push(rel); else walk(rel);
      }
    };
    walk('Log');
    for (const rel of days) read(logs, vault, rel);
  }
  logs.sort((a, b) => b.rel.localeCompare(a.rel));
  const isDone = (l) => /^\s*[-*]\s*\[x\]/i.test(l);
  const added = (l) => l.match(/➕\s*(\d{4}-\d{2}-\d{2})/u)?.[1] ?? '';
  // Строка, дающая подпись: у подпункта `- Сессия` вне Log/ - пункт-родитель, иначе сама. Ребёнку - ближайший предок
  // с чекбоксом (как в parse_vault_tasks: заметка между задачей и подпунктом не в счёт), без такого - пункт-родитель;
  // любая строка левее сужает границу отступа (заголовок закрывает блок), без пункта над подпунктом строки нет (null).
  const owner = (doc, i, child) => {
    const line = doc.lines[i];
    if (doc.rel.startsWith('Log') || !/^\s*[-*]\s*Сессия\s/u.test(line)) return line;
    let parent;
    // Ребёнку таб - до кратной четырём колонки (expandtabs(4)); корню - символ, как было.
    const widthOf = (l) => { const lead = l.match(/^\s*/)[0]; return (child ? lead.replace(/[^\t]{4}|[^\t]{0,3}\t/g, '    ') : lead).length; };
    let indent = widthOf(line);
    for (let j = i - 1; j >= 0; j--) {
      const l = doc.lines[j];
      const width = widthOf(l);
      if (!l.trim() || width >= indent) continue;
      if (!child || /^\s*[-*]\s*\[.\]/.test(l)) return l;
      if (/^\s*[-*]\s/.test(l)) parent ??= l;
      indent = width;
    }
    return parent ?? (child ? null : line);
  };
  const row = (doc, l) => ({ label: cleanLabel(l).slice(0, 160), source: doc.rel, vault: doc.vault, done: isDone(l) });
  // Корню - первая строка с именем. Ребёнку - как в --state (parse_vault_tasks, pick_task): только подпункт
  // `- Сессия`, имя - всё слово без мусора перед ним (`└имя`) и знаков после, из задач - открытая, затем свежая по ➕.
  const find = (list, names, child) => {
    for (const name of names) {
      if (!name) continue;
      const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(child ? `^\\s*- Сессия\\s+[^\\s\\p{L}\\p{N}._]*${esc}(?=[\`;,.:)]*(?:\\s|$))` : `Сессия\\s+\`?${esc}\`?(?![\\p{L}\\p{N}_.-])`, 'u');
      const hits = [];
      for (const doc of list) {
        for (const i of doc.at) {
          if (!re.test(doc.lines[i])) continue;
          const l = owner(doc, i, child);
          if (!child) return row(doc, l);
          if (l) hits.push([doc, l]);
        }
      }
      if (hits.length) return row(...hits.sort(([, a], [, b]) => isDone(a) - isDone(b) || added(b).localeCompare(added(a)))[0]);
    }
    return null;
  };
  return Object.assign((names, saved) => find(docs, names) ?? saved ?? find(logs, names), { docs: (names) => find(docs, names, true) });
}

// Сохранённые подписи {sessionId: {label, source, vault, done}} корней и детей со своей строкой `Сессия`:
// weekly-report удаляет закрытую задачу из tasks.md вместе с подписью. Не cache/: восстановить файл не из чего, поэтому неразобранный не перезаписывается.
function loadLabels(file, warnings) {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    warnings.push(`saved task labels unreadable, not overwritten (${file}): not an object`);
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    warnings.push(`saved task labels unreadable, not overwritten (${file}): ${e.code ?? e.message}`);
  }
  return null;
}

function saveLabels(file, data, warnings) {
  try {
    writeJson(file, data);
  } catch (e) {
    warnings.push(`task labels not saved (${file}): ${e.code ?? e.message}`);
  }
}

// --- отчёт ---

const strs = (...xs) => [...new Set(xs.flat().filter((x) => typeof x === 'string' && x))];

// Время мержа PR дерева (prs.jsonl → gh pr view, ответ смерженного PR кешируется). Сбой gh - без мержа.
export async function mergesOf(prs, ids, { gh, cacheDir, warnings }) {
  const mine = prs.filter((p) => ids.has(p.sessionId) && typeof p.repo === 'string' && Number.isInteger(p.number));
  const uniq = [...new Map(mine.map((p) => [`${p.repo.toLowerCase()}#${p.number}`, p])).values()];
  let failed = 0;
  const res = await pool(uniq, 6, (p) => ghPr(p.repo, p.number, { cacheDir, gh }));
  const out = [];
  for (const r of res) {
    if (!r.ok) { failed++; continue; }
    const t = Date.parse(r.pr.mergedAt ?? '');
    if (r.pr.state === 'MERGED' && Number.isFinite(t)) out.push(t);
  }
  if (failed) warnings.push(`gh: ${failed} PR${failed === 1 ? '' : 's'} unknown, merge time not counted`);
  return out;
}

const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
const hours = (s) => (s == null ? '-' : `${(s / 3600).toFixed(1)}h`);

function render(by, groups, total, labelOf) {
  if (by === 'role') {
    return alignTable([['role', 'work Σ', '%'], ...groups.map((g) => [g.key, hours(g.work_sum_s), g.share == null ? '' : `${Math.round(g.share * 100)}%`]),
      ['total', hours(total.work_sum_s), '']]);
  }
  const head = [by, 'tasks', 'work ∪', 'Σ', 'par', 'wait dec', 'ok', 'read', 'idle', 'queue', 'span', 'done', 'span med', 'steps med', 'fact/fc', 'n m', 'lead m', 'm p90', 'n c', 'lead c', 'c p90'];
  const cells = (key, s) => [key, s.tasks, hours(s.work_union_s), hours(s.work_sum_s), s.parallel ?? '-', hours(s.wait_decision_s),
    hours(s.wait_ok_s), hours(s.wait_read_s), hours(s.idle_s), hours(s.queue_s), hours(s.span_s), s.tasks_done, hours(s.span_median_s), hours(s.steps_median_s), s.steps_ratio_median ?? '-',
    s.tasks_merged, hours(s.lead_merged_median_s), hours(s.lead_merged_p90_s), s.tasks_closed, hours(s.lead_closed_median_s), hours(s.lead_closed_p90_s)];
  return alignTable([head, ...groups.map((g) => cells(labelOf ? labelOf(g) : g.key, g)), cells('total', total)]);
}

export async function durationsReport(args, opts, env, deps = {}) {
  if (args.length) return { code: EXIT.REFUSED, error: `stats durations takes no arguments, got: ${args.join(' ')}` };
  if (opts.file !== undefined || opts['spawns-extra'] !== undefined) {
    return { code: EXIT.REFUSED, error: 'stats durations takes no --file or --spawns-extra: it reads the transcripts in ~/.claude/projects' };
  }
  const by = opts.by ?? 'day';
  if (!BY.includes(by)) return { code: EXIT.REFUSED, error: `--by must be day, project, type, task or role, got: ${by}` };
  const capRaw = opts['cap-wait'] ?? '60';
  if (!/^\d+$/.test(String(capRaw))) return { code: EXIT.REFUSED, error: `--cap-wait must be whole minutes, got: ${capRaw}` };
  const capMs = Number(capRaw) * 60000;
  const asked = parsePeriod(opts);
  if (asked.error) return { code: EXIT.REFUSED, error: asked.error };
  const now = deps.now ?? Date.now();
  const since = asked.since ?? shiftDay(asked.until ?? shiftDay(localDate(now), 1), -7);
  const period = { since, until: asked.until };
  const fromMs = dayStartMs(since);
  let toMs = Math.min(asked.until ? dayStartMs(asked.until) : now, now);

  const home = env.HOME || homedir();
  const p = paths(env);
  const warnings = [];
  // Разбор транскриптов - в общем каталоге кеша stats; ответы gh - там же, как у stats outcomes.
  const cacheDir = join(home, '.ccfzf', 'stats', 'cache');
  const ghCacheDir = env.CCFZF_GH_CACHE_DIR || cacheDir;
  const cache = loadCache(cacheDir);
  const stats = { hits: 0, misses: 0, unreadable: 0, dirty: false };
  let unreadableDirs = 0;
  const all = listTranscripts(join(home, '.claude', 'projects'), () => { unreadableDirs++; });
  const bySid = new Map(groupBy(all, (f) => f.sid));

  // Дерево: записи детей важнее журнала запусков (как buildTree у stats cost).
  const children = readChildren(p.childrenDir);
  const { rows: spawns } = readStats(statsFile(home));
  const heads = readHeads(p.headsDir);
  const parent = new Map();
  for (const r of spawns) if (r.sessionId && r.headId && r.headId !== r.sessionId) parent.set(r.sessionId, r.headId);
  for (const c of children) if (c.sessionId && c.headId && c.headId !== c.sessionId) parent.set(c.sessionId, c.headId);
  const hasKids = new Set(parent.values());
  const rootOf = (sid) => {
    let cur = sid;
    const seen = new Set([sid]);
    while (parent.has(cur) && !seen.has(parent.get(cur))) { cur = parent.get(cur); seen.add(cur); }
    return cur;
  };
  const inTree = (sid) => parent.has(sid) || hasKids.has(sid) || heads.has(sid);
  const childRec = new Map(children.map((c) => [c.sessionId, c]));
  const spawnRec = new Map();
  for (const r of spawns) if (r.sessionId && !spawnRec.has(r.sessionId)) spawnRec.set(r.sessionId, r);

  const parse = (f) => parsedFile(f, cache, parseTranscript, stats);
  // Активные в периоде сессии: файл менялся после начала периода, ход пересекает период.
  const active = new Set();
  const recent = []; // все сессии с ходами, и после --until: тёзки для связок детей
  for (const f of all) {
    if (f.mtime < fromMs) continue;
    const d = parse(f);
    if (!f.sub && d?.turns.length) recent.push({ id: f.sid, renames: d.names, start: Math.min(...d.turns.map((t) => t.s)) });
    if (d?.turns.some((t) => t.e >= fromMs && t.s < toMs)) active.add(f.sid);
  }
  const roots = new Set([...active].map(rootOf));

  const rollout = rolloutReader(env, cache, stats);

  let state = null;
  try { state = (deps.readState ?? readState)({ bin: p.ccfzfBin }); } catch (e) { warnings.push(`project type unknown: ${e.message}`); }
  const stateTypes = new Map((state?.sessions ?? []).filter((s) => s.projectType).map((s) => [s.id, s.projectType]));
  const stateTitles = new Map((state?.sessions ?? []).filter((s) => s.title).map((s) => [s.id, s.title]));
  const typedProjects = (state?.projects ?? []).filter((x) => typeof x.path === 'string' && x.type);
  let live = null;
  try { live = new Set((deps.readAgents ?? readAgents)({ bin: p.claudeBin }).map((a) => a?.sessionId).filter(Boolean)); } catch (e) {
    warnings.push(`open sessions unknown, a task is done after 7 quiet days only: ${e.message}`);
  }
  let hidden = new Set();
  try { hidden = (deps.readHidden ?? readHidden)(env, [...roots]); } catch (e) { warnings.push(`hidden sessions are counted: ${e.message}`); }

  const sleepFile = sleepFileOf(env);
  const journal = (file, what) => {
    try { return readJsonl(file, 'at'); } catch (e) { warnings.push(`${what} unreadable (${file}): ${e.code ?? e.message}`); return { rows: [], missing: false }; }
  };
  const sleepRead = journal(sleepFile, 'sleep journal');
  if (sleepRead.missing) warnings.push(`no sleep journal (${sleepFile}): waits are not cut by sleep`);
  const sleep = sleepWindows(sleepRead.rows);
  const prsPath = prsFile(env);
  const prs = prsPath ? journal(prsPath, 'PR journal').rows : [];
  const gh = deps.gh ?? ghRunner(env);

  const deploy = deps.deployQueue ?? readDeployQueue(env, { now });
  warnings.push(...deploy.warnings);

  const tasks = [];
  let skippedSdk = 0;
  for (const root of [...roots].sort()) {
    if (hidden.has(root)) continue;
    const tree = inTree(root);
    const nodes = tree ? buildTree({ root, children, spawns }).nodes : [{ id: root, depth: 0, name: '' }];
    const sessions = [];
    const namesOf = new Map();
    for (const n of nodes) {
      const rec = childRec.get(n.id);
      const sp = spawnRec.get(n.id);
      const agent = n.agent || rec?.agent || '';
      const { sources, names: renames } = transcriptSources(bySid.get(n.id) ?? [], parse);
      // Имена от старых к новым: запуск, запись ребёнка, переименования в транскрипте, текущее из --state.
      const names = strs(sp?.name, n.name, rec?.name, renames, stateTitles.get(n.id));
      namesOf.set(n.id, names);
      let role;
      if (n.depth === 0) role = tree ? 'head' : 'other';
      else if (names.some((x) => CONSULT.test(x))) role = 'consultant';
      else if (sp?.role === 'coord' || names.some((x) => x.startsWith('co-'))) role = 'coord';
      else role = 'executor';
      if (agentOf(agent).key === AGENTS.codex.key) {
        // Ребёнок codex в дереве - по spawn id, а его rollout назван по id треда (agentId).
        const d = rollout(rec?.agentId ?? n.id);
        if (d) sources.push({ turns: d.turns, born: 0, cwd: d.cwd, codex: true });
      }
      sessions.push({ id: n.id, role, speaker: n.depth === 0, sources, queue: queueOf(deploy.waits, n.id, rec?.agentId) });
    }
    const rootSources = sessions[0].sources.filter((s) => !s.sub);
    if (!tree && rootSources.length && rootSources.every((s) => s.entrypoint && s.entrypoint !== 'cli')) { skippedSdk++; continue; }
    const ids = new Set(nodes.map((n) => n.id));
    const merges = await mergesOf(prs, ids, { gh, cacheDir: ghCacheDir, warnings });
    const r = computeTask({ sessions, sleep, capMs, merges });
    if (!r || r.end <= fromMs || r.start >= toMs) continue;
    const cwd = rootSources.find((s) => s.cwd)?.cwd ?? sessions.flatMap((s) => s.sources).find((s) => s.cwd)?.cwd ?? null;
    const type = stateTypes.get(root) ?? typeOfCwd(cwd, typedProjects);
    const isLive = live ? live.has(root) : null;
    const done = now - r.lastTurn >= DONE_QUIET_MS || isLive === false;
    // Дети без ходов (не прочитаны, agy) связки не получают и тёзкам не мешают.
    const kids = sessions.slice(1).flatMap((x) => {
      const names = namesOf.get(x.id);
      const start = Math.min(...x.sources.filter((src) => !src.sub).flatMap((src) => src.turns.map((turn) => turn.s)));
      return Number.isFinite(start) ? [{ id: x.id, name: names.at(-1) ?? null, names, start }] : [];
    });
    tasks.push({
      kids, ids: nodes.flatMap((n) => [n.id, childRec.get(n.id)?.agentId].filter(Boolean)), id: root, name: namesOf.get(root)?.at(-1) ?? null, names: namesOf.get(root) ?? [], tree, sessions: nodes.length,
      cwd, project: spawnRec.get(root)?.project ?? (cwd ? projectOf(cwd) : '?'), type, done, endMs: r.end, ...r,
    });
  }
  if (stats.dirty) { const w = saveCache(cacheDir, pruneCache(cache, all, join(home, '.claude', 'projects'))); if (w) warnings.push(w); }
  if (unreadableDirs + stats.unreadable) warnings.push(`${unreadableDirs + stats.unreadable} transcript files or folders unreadable, the times are partial`);

  deps.onTasks?.(tasks); // stats deploy считает потерянное по целям из тех же задач

  // Шаги задачи - списки её корня: списки детей идут параллельно и дважды считали бы одно время.
  const lists = finishedSteps(env, tasks.map((x) => x.id));
  for (const x of tasks) x.steps = sumSteps(lists.get(x.id));

  // Открытый период кончается не раньше последней записи: транскрипты дописываются, пока идёт отчёт.
  if (!asked.until) toMs = Math.max(toMs, ...tasks.map((x) => x.end));
  const agg = aggregate(tasks, { fromMs, toMs, by });
  const labels = by === 'task' || opts.json ? vaultLabels(vaultList(env, home)) : null;
  const labelsFile = join(dirname(statsFile(home)), 'task-labels.json');
  const stored = labels ? loadLabels(labelsFile, warnings) : null;
  let relabelled = false;
  // Текущие имена сессий: старое имя задачи, которое сейчас носит другая сессия, подписью не служит - иначе
  // `Сессия <имя>` в вольте про ту, другую, подписала бы и эту.
  const holders = new Map();
  const hold = (name, sid) => { if (name) { if (!holders.has(name)) holders.set(name, new Set()); holders.get(name).add(sid); } };
  for (const [sid, title] of stateTitles) hold(title, sid);
  for (const t of tasks) hold(t.name, t.id);
  const ownName = (t) => (n) => n === t.name || ![...(holders.get(n) ?? [])].some((sid) => sid !== t.id);
  // Запоминается только подпись из tasks.md и projects.md, не из Log/; запись меняется, когда изменилось любое поле.
  const keep = (sid, found) => {
    if (!stored || !found?.label || found.source.startsWith('Log')) return;
    if (['label', 'source', 'vault', 'done'].every((k) => found[k] === stored[sid]?.[k])) return;
    stored[sid] = { label: found.label, source: found.source, vault: found.vault, done: found.done };
    relabelled = true;
  };
  const taskRows = tasks.map((t) => {
    const s = slice(t, fromMs, toMs);
    const kept = stored?.[t.id];
    const saved = typeof kept?.label === 'string' && typeof kept.source === 'string' ? kept : undefined;
    // Имя взяла более новая задача: строка вольта теперь про неё, у этой остаётся сохранённая.
    const taken = saved && tasks.some((o) => o.name === t.name && o.start > t.start);
    const found = taken ? saved : labels ? labels([...t.names].reverse().filter(ownName(t)), saved) : null;
    keep(t.id, found);
    return {
      id: t.id, name: t.name, label: found?.label ?? null, labelSource: found?.source ?? null, type: t.type, project: t.project,
      tree: t.tree, sessions: t.sessions, start: new Date(t.start).toISOString(), end: new Date(t.end).toISOString(), done: t.done,
      span_total_s: sec(t.end - t.start), mergedAt: iso(t.mergedAt), closedAt: iso(t.closedAt), endKind: t.endKind,
      steps_s: t.steps?.seconds ?? null, steps_forecast_min: t.steps?.forecastMin ?? null, steps_ratio: ratioOf(t.steps),
      lead_s: t.endKind ? sec(t.endAt - t.start) : null, work_union_s: sec(s.work), work_sum_s: sec(s.sum),
      wait_decision_s: sec(s.w.decision), wait_ok_s: sec(s.w.ok), wait_read_s: sec(s.w.read), idle_s: sec(s.idle),
      queue_s: sec(s.queue), tasks_queued: daysOf(fromMs, toMs).some((d) => measure(clip(t.lost, d.lo, d.hi)) >= QUEUED_MIN_MS) ? 1 : 0,
      ...Object.fromEntries(ROLES.map((r) => [`work_${r}_s`, sec(s.roles[r])])),
      // Каждое ожидание целиком (до промпта Стаса) и засчитанное из него - для проверки одной задачи.
      ...(by === 'task' ? { waits: t.waits.groups.map((g) => ({ from: new Date(g.from).toISOString(), to: new Date(g.to).toISOString(), kinds: g.kinds, counted_s: sec(g.counted) })) } : {}),
    };
  }).sort((a, b) => a.start.localeCompare(b.start));
  // Дети со своей строкой `Сессия`: Log/ не читается, связка предка не приписывается. Тёзки - все сессии отчёта и
  // все с ходами с начала периода (прогон за старый период не отдаст ребёнку строку новой). В holders они попадают
  // после строк корней, чтобы подписи отчёта не менялись.
  if (stored) {
    const kids = tasks.flatMap((t) => t.kids);
    const everyone = [...tasks, ...kids, ...recent.map((x) => ({
      ...x, name: strs(spawnRec.get(x.id)?.name, childRec.get(x.id)?.name, x.renames, stateTitles.get(x.id)).at(-1) ?? null,
    }))];
    for (const o of everyone) hold(o.name, o.id);
    for (const k of kids) {
      if (everyone.some((o) => o.id !== k.id && o.name === k.name && o.start > k.start)) continue;
      keep(k.id, labels.docs([...k.names].reverse().filter(ownName(k))));
    }
  }
  if (relabelled) saveLabels(labelsFile, stored, warnings);
  const rowOf = new Map(taskRows.map((t) => [t.id, t]));
  const labelOf = by === 'task' ? (g) => {
    const t = rowOf.get(g.key);
    return `${(t?.label ?? t?.name ?? g.key.slice(0, 8)).slice(0, 60)} (${g.key.slice(0, 8)})`;
  } : null;
  const t = agg.total;
  const head = `${t.tasks} task${t.tasks === 1 ? '' : 's'}${periodLabel(period)}: work ∪ ${hours(t.work_union_s)}, Σ ${hours(t.work_sum_s)}`
    + `${t.parallel == null ? '' : ` (×${t.parallel})`}, waiting for Stas ${hours(t.wait_decision_s + t.wait_ok_s + t.wait_read_s)}`
    + `, idle ${hours(t.idle_s)}${t.tasks_queued ? `, lost in deploy queue ${hours(t.queue_s)} (${t.tasks_queued} task${t.tasks_queued === 1 ? '' : 's'})` : ''}; done ${t.tasks_done}, median span ${hours(t.span_median_s)}`
    + `\nto main: merged ${t.tasks_merged}, median ${hours(t.lead_merged_median_s)}, p90 ${hours(t.lead_merged_p90_s)}`
    + `; closed ${t.tasks_closed}, median ${hours(t.lead_closed_median_s)}, p90 ${hours(t.lead_closed_p90_s)}`
    + (t.steps_ratio_n ? `\nforecast: ${t.steps_ratio_n} task${t.steps_ratio_n === 1 ? '' : 's'}, median fact/forecast ${t.steps_ratio_median}`
      + `, within 25% ${Math.round(t.steps_within_25 * t.steps_ratio_n)} (${Math.round(t.steps_within_25 * 100)}%)` : '')
    + `\nwaits are cut by sleep and to ${capRaw} min each; days by Europe/Belgrade`
    + (skippedSdk ? `; ${skippedSdk} non-interactive session${skippedSdk === 1 ? '' : 's'} (claude -p) not counted` : '');
  return {
    code: EXIT.OK, warnings, text: t.tasks ? `${head}\n${render(by, agg.groups, t, labelOf)}` : head,
    since, until: period.until, by, capWaitMin: Number(capRaw), total: agg.total, groups: agg.groups, days: agg.days, tasks: taskRows,
    cache: { hits: stats.hits, misses: stats.misses },
  };
}

// Кеш - только для файлов, что ещё есть: удалённый транскрипт не держит место.
function pruneCache(cache, all, projectsDir) {
  const keep = new Set(all.map((f) => f.file));
  for (const k of Object.keys(cache.files)) if (k.startsWith(`${projectsDir}/`) && !keep.has(k)) delete cache.files[k];
  return cache;
}
