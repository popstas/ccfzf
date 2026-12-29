// claude-wt stats deploy: очереди и занятость целей выкатки по журналу deploy-queue.jsonl (cli/lib/deploy-log.mjs).
//   queue - всё время в очереди; lost - потерянное (stats durations: очередь задачи без её работы и ожиданий
//   decision/ok), по каждой цели отдельно, в итоге без двойного счёта; busy - сколько цель была захвачена
//   (released даёт since и конец; захват без released - до сейчас, у закрытой сессии - до её последнего хода);
//   holders - сколько другие простояли в очереди, пока цель держала эта сессия. До первой живой строки журнала
//   busy и holders неизвестны (null): захваты за прошлое не восстанавливаются. pc-virt:rust - отдельно.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { claimsNow } from './commands/deploy.mjs';
import { readDeployQueue, RUST } from './deploy-queue.mjs';
import { clip, daysOf, durationsReport, lostQueue, measure, quantile, rolloutReader, union } from './durations.mjs';
import { listTranscripts, loadCache, parsedFile, parseTranscript } from './durations-parse.mjs';
import { dayStartMs, shiftDay } from './loki.mjs';
import { EXIT } from './out.mjs';
import { alignTable } from './report-table.mjs';
import { localDate, parsePeriod, periodLabel } from './stats.mjs';

const BY = ['target', 'holder', 'task', 'day'];
const TOP_HOLDERS = 3;
const ms = (at) => Date.parse(at ?? '');
const sec = (x) => Math.round(x / 1000);
const fmt = (s) => (s == null ? '-' : s < 3600 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`);
const short = (name, sid) => name ?? String(sid).slice(0, 8);

// Последний ход сессии (транскрипт, иначе rollout codex) или null. Кеш разбора только читается.
function sessionEnds(env) {
  const home = env.HOME || homedir();
  const cache = loadCache(join(home, '.ccfzf', 'stats', 'cache'));
  const stats = { hits: 0, misses: 0, unreadable: 0 };
  const rollout = rolloutReader(env, cache, stats);
  return (sid) => {
    const files = listTranscripts(join(home, '.claude', 'projects'), () => {}, new Set([sid]));
    const parsed = files.filter((f) => !f.sub).map((f) => parsedFile(f, cache, parseTranscript, stats));
    const turns = [...parsed, parsed.length ? null : rollout(sid)].flatMap((d) => d?.turns ?? []);
    return turns.length ? Math.max(...turns.map((t) => t.e)) : null;
  };
}

// Захваты [a, b): [{ target, sessionId, name, a, b }].
function claimsOf(rows, env, now) {
  const out = [];
  const add = (r, a, b) => { if (b > a) out.push({ target: r.target, sessionId: r.sessionId, name: r.name ?? null, a, b }); };
  const ended = new Set();
  for (const r of rows) {
    if (r.event !== 'released') continue;
    ended.add(`${r.target}|${r.since}`);
    add(r, ms(r.since), ms(r.at));
  }
  const claimed = rows.filter((r) => r.event === 'claimed');
  const open = claimed.filter((r) => !ended.has(`${r.target}|${r.at}`));
  if (!open.length) return out;
  const current = new Map(claimsNow(env).map((c) => [`${c.target}|${c.since}`, c]));
  const endOf = sessionEnds(env);
  for (const r of open) {
    const a = ms(r.at);
    const cur = current.get(`${r.target}|${r.at}`);
    // Захвата уже нет, а released не записан: конец - следующий захват цели, иначе последний ход.
    const next = cur ? [] : claimed.map((x) => (x.target === r.target ? ms(x.at) : NaN)).filter((t) => t > a);
    const end = cur?.alive ? now : next.length ? Math.min(...next) : (endOf(r.sessionId) ?? a);
    add(r, a, Math.min(end, now));
  }
  return out;
}

const within = (list, lo, hi) => list.map((x) => ({ ...x, a: Math.max(x.a, lo), b: Math.min(x.b, hi) })).filter((x) => x.b > x.a);

function waitStats(waits) {
  const d = waits.map((w) => w.b - w.a);
  return {
    waits: d.length, queue_s: sec(d.reduce((n, x) => n + x, 0)),
    median_s: d.length ? sec(quantile(d, 0.5)) : null, max_s: d.length ? sec(Math.max(...d)) : null,
  };
}

// Кто держал цель, пока другие стояли в очереди: [{ sessionId, name, blocked (мс), waits }].
function blockers(waits, claims) {
  const out = new Map();
  waits.forEach((w, i) => {
    for (const c of claims) {
      if (c.target !== w.target || c.sessionId === w.sessionId) continue;
      const overlap = Math.min(w.b, c.b) - Math.max(w.a, c.a);
      if (overlap <= 0) continue;
      const o = out.get(c.sessionId) ?? { sessionId: c.sessionId, name: c.name, blocked: 0, waits: new Set() };
      o.blocked += overlap;
      o.name = c.name ?? o.name;
      o.waits.add(i);
      out.set(c.sessionId, o);
    }
  });
  return [...out.values()].sort((x, y) => y.blocked - x.blocked || short(x.name, x.sessionId).localeCompare(short(y.name, y.sessionId)));
}

// Занятость: объединение по каждой цели, цели складываются.
const busyMs = (claims) => [...new Set(claims.map((c) => c.target))]
  .reduce((n, t) => n + measure(union(claims.filter((c) => c.target === t).map((c) => [c.a, c.b]))), 0);

export async function deployReport(args, opts, env, deps = {}) {
  if (args.length) return { code: EXIT.REFUSED, error: `stats deploy takes no arguments, got: ${args.join(' ')}` };
  if (opts.file !== undefined) return { code: EXIT.REFUSED, error: 'stats deploy takes no --file (the journal: CCFZF_DEPLOY_LOG)' };
  const by = opts.by ?? 'target';
  if (!BY.includes(by)) return { code: EXIT.REFUSED, error: `--by must be target, holder, task or day, got: ${by}` };
  const asked = parsePeriod(opts);
  if (asked.error) return { code: EXIT.REFUSED, error: asked.error };
  const now = deps.now ?? Date.now();
  const since = asked.since ?? shiftDay(asked.until ?? shiftDay(localDate(now), 1), -7);
  const fromMs = dayStartMs(since);
  const toMs = Math.min(asked.until ? dayStartMs(asked.until) : now, now);

  const { rows, waits: allWaits, warnings } = readDeployQueue(env, { now });
  const live = rows.filter((r) => !r.backfill).map((r) => ms(r.at));
  const journalFrom = live.length ? live.reduce((min, a) => Math.min(min, a), Infinity) : null;
  const known = (hi) => journalFrom != null && hi > journalFrom;
  const waits = within(allWaits, fromMs, toMs);
  const claims = within(claimsOf(rows, env, now), fromMs, toMs);
  const refused = rows.filter((r) => r.event === 'refused' && ms(r.at) >= fromMs && ms(r.at) < toMs);

  // Потерянное - по задачам stats durations; без ожиданий в периоде транскрипты не читаем (--by task нужны и
  // отказам: без деревьев они легли бы на детей, а не на head).
  let tasks = [];
  if (waits.length || (by === 'task' && refused.length)) {
    const period = { since, ...(asked.until ? { until: asked.until } : {}) };
    // Тот же снимок журнала и то же now: иначе left между двумя чтениями дал бы lost больше queue.
    const r = await durationsReport([], period, env, { ...deps, now, deployQueue: { rows, waits: allWaits, warnings: [] }, onTasks: (t) => { tasks = t; } });
    if (r.code !== EXIT.OK) return r;
    warnings.push(...r.warnings.filter((w) => !warnings.includes(w)));
  }
  const lost = (pick, lo = fromMs, hi = toMs, list = tasks) => sec(list.reduce((n, t) => n + measure(clip(lostQueue(t, pick), lo, hi)), 0));

  const row = (key, ws, cs, rs, pick, lo = fromMs, hi = toMs) => ({
    key, ...waitStats(ws), refused: rs.length, lost_s: lost(pick, lo, hi),
    busy_s: known(hi) ? sec(busyMs(cs)) : null,
    holders: known(hi) ? blockers(ws, cs).map((h) => ({ sessionId: h.sessionId, name: h.name, blocked_s: sec(h.blocked) })) : null,
  });
  const deploys = (x) => x.target !== RUST;
  const main = { waits: waits.filter(deploys), claims: claims.filter(deploys), refused: refused.filter(deploys) };
  const total = row('total', main.waits, main.claims, main.refused, deploys);
  const ofTarget = (t) => row(t, waits.filter((x) => x.target === t), claims.filter((x) => x.target === t), refused.filter((x) => x.target === t), (w) => w.target === t);
  const rust = [...waits, ...claims, ...refused].some((x) => x.target === RUST) ? ofTarget(RUST) : null;
  const byQueue = (x, y) => y.queue_s - x.queue_s || x.key.localeCompare(y.key);

  let groups;
  if (by === 'target') {
    groups = [...new Set([...main.waits, ...main.claims, ...main.refused].map((x) => x.target))].map(ofTarget).sort(byQueue);
  } else if (by === 'holder') {
    groups = blockers(main.waits, main.claims).map((h) => {
      const own = main.claims.filter((c) => c.sessionId === h.sessionId);
      return { key: short(h.name, h.sessionId), sessionId: h.sessionId, waits: h.waits.size, queue_s: sec(h.blocked), busy_s: sec(busyMs(own)), targets: [...new Set(own.map((c) => c.target))].sort() };
    });
  } else if (by === 'task') {
    // Сессия без задачи (manual, agy, без транскрипта) - своей строкой, без потерянного.
    const taskOf = new Map(tasks.flatMap((t) => t.ids.map((sid) => [sid, t])));
    const keyOf = (x) => taskOf.get(x.sessionId)?.id ?? x.sessionId;
    groups = [...new Set([...main.waits, ...main.refused].map(keyOf))].map((k) => {
      const ws = main.waits.filter((x) => keyOf(x) === k);
      const rs = main.refused.filter((x) => keyOf(x) === k);
      const task = taskOf.get((ws[0] ?? rs[0]).sessionId);
      return { key: short(task ? task.name : (ws[0] ?? rs[0]).name, k), sessionId: k, ...waitStats(ws), refused: rs.length, lost_s: lost(deploys, fromMs, toMs, task ? [task] : []) };
    }).sort(byQueue);
  } else {
    groups = daysOf(fromMs, toMs).map((d) => row(d.day, within(main.waits, d.lo, d.hi), within(main.claims, d.lo, d.hi),
      main.refused.filter((x) => ms(x.at) >= d.lo && ms(x.at) < d.hi), deploys, d.lo, d.hi))
      .filter((r) => r.waits || r.refused || r.busy_s);
  }

  const period = { since, until: asked.until };
  return {
    code: EXIT.OK, warnings, ...period, by, journalSince: journalFrom == null ? null : new Date(journalFrom).toISOString(),
    total, groups, rust, text: render(by, groups, total, rust, period),
  };
}

const top = (holders) => (holders == null ? '-' : holders.slice(0, TOP_HOLDERS).map((h) => `${short(h.name, h.sessionId)} ${fmt(h.blocked_s)}`).join(', '));

function render(by, groups, total, rust, period) {
  const head = `${total.waits} wait${total.waits === 1 ? '' : 's'}${periodLabel(period)}: queue ${fmt(total.queue_s)}, lost ${fmt(total.lost_s)}, refused ${total.refused}`;
  const rustLine = rust ? `\npc-virt:rust (cargo queue, not a deploy, not in the total): ${rust.waits} waits, queue ${fmt(rust.queue_s)}, refused ${rust.refused}, busy ${fmt(rust.busy_s)}` : '';
  if (!groups.length) return `${head}${rustLine}`;
  if (by === 'holder') {
    const table = alignTable([['holder', 'waits', 'blocked', 'busy', 'targets'], ...groups.map((g) => [g.key, g.waits, fmt(g.queue_s), fmt(g.busy_s), g.targets.join(' ')])]);
    return `${head}\n${table}${rustLine}`;
  }
  const busy = by !== 'task';
  const cells = (g) => [g.key, g.waits, g.refused, fmt(g.queue_s), fmt(g.lost_s), fmt(g.median_s), fmt(g.max_s), ...(busy ? [fmt(g.busy_s)] : [])];
  const lines = alignTable([[by, 'waits', 'refused', 'queue', 'lost', 'median', 'max', ...(busy ? ['busy'] : [])], ...groups.map(cells), cells(total)]).split('\n');
  // Держатели - свободным хвостом строки, вне выравнивания чисел.
  const tails = by === 'target' ? ['top holders', ...groups.map((g) => top(g.holders)), top(total.holders)] : [];
  return `${head}\n${lines.map((l, i) => (tails[i] ? `${l}  ${tails[i]}` : l)).join('\n')}${rustLine}`;
}
