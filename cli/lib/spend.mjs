// Деньги Claude из Loki: период --since/--until, дерево head из записей детей и журнала запусков, роли сессий,
// сводка stats spend. Сам клиент Loki - cli/lib/loki.mjs; вывод и разбор аргументов - cli/lib/commands/stats.mjs.
import { homedir } from 'node:os';
import { costBySession, dayStartMs, lokiUrl } from './loki.mjs';
import { EXIT } from './out.mjs';
import { paths, readChildren, readHeads, UUID } from './sources.mjs';
import { readStats, statsFile } from './stats.mjs';
import { modelShort, usd } from './tree-cost.mjs';

// Loki хранит api_request с начала июля 2026: без --since считаем от этого дня.
export const LOKI_FLOOR_MS = dayStartMs('2026-07-01');

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

// YYYY-MM-DD -> полночь этих суток по Europe/Belgrade (мс); не дата или несуществующий день -> null.
// Общий разбор периода для всех отчётов - в PR с `stats codex|review`; пока свой, тонкий.
export function parseDay(s) {
  const m = DAY.exec(s ?? '');
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return null;
  return dayStartMs(s);
}

// Период [since, until): since нет - с начала данных Loki, until нет - до сих пор. `parse` - разбор одной границы
// в мс (null - не разобралась). Ошибка - { error } с названием флага; until не позже since - тоже ошибка.
export function periodOf({ since, until }, parse, now = Date.now()) {
  const bound = (name, v) => {
    if (v === undefined) return { ms: null };
    const ms = parse(v);
    return ms == null ? { error: name } : { ms };
  };
  const s = bound('--since', since);
  if (s.error) return { error: s.error };
  const u = bound('--until', until);
  if (u.error) return { error: u.error };
  const fromMs = s.ms ?? LOKI_FLOOR_MS;
  const toMs = u.ms ?? now;
  if (u.ms != null && s.ms != null && u.ms <= s.ms) return { error: '--until must be after --since' };
  return { fromMs, toMs, since: s.ms, until: u.ms };
}

// --- дерево head ---

const createdSec = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v >= 1e12 ? Math.floor(v / 1000) : v > 0 ? Math.floor(v) : 0;
  if (typeof v === 'string' && v.trim()) {
    if (/^\d+(\.\d+)?$/.test(v.trim())) return Math.floor(Number(v));
    const t = Date.parse(v.trim());
    return Number.isFinite(t) ? Math.floor(t / 1000) : 0;
  }
  return 0;
};
const str = (v) => (typeof v === 'string' && v ? v : '');

// Дерево от root по записям детей (~/.ccfzf/children) и журналу запусков (spawn-models.jsonl): родитель -
// headId; при расхождении побеждает запись ребёнка. Журнал нужен тем потомкам, у кого записи уже нет.
// Обход в ширину с памятью посещённых, как tree_cost в ccfzf: цикл в правленых вручную записях обходится один раз.
// Узлы - как у `ccfzf --tree-cost` (id, parentId, depth, name, createdAt, counted), сумм у дерева нет.
export function buildTree({ root, children = [], spawns = [] }) {
  const info = new Map();
  const set = (id, rec) => { if (UUID.test(id ?? '') && !info.has(id)) info.set(id, rec); };
  for (const c of children) {
    const head = str(c.headId);
    const agent = c.agent === 'codex' ? 'codex' : '';
    set(c.sessionId, { headId: UUID.test(head) && head !== c.sessionId ? head : '', name: str(c.name), created: createdSec(c.createdAt), agent, model: '' });
  }
  for (const r of spawns) {
    const head = str(r.headId);
    set(r.sessionId, { headId: UUID.test(head) && head !== r.sessionId ? head : '', name: str(r.name), created: createdSec(r.at), agent: r.role === 'codex' ? 'codex' : '', model: str(r.model) });
  }
  // Что у записи ребёнка пусто (head не записан, codex-признака нет), берётся из журнала запусков.
  for (const r of spawns) {
    const rec = info.get(r.sessionId);
    const head = str(r.headId);
    if (!rec) continue;
    if (!rec.headId && UUID.test(head) && head !== r.sessionId) rec.headId = head;
    if (!rec.agent && r.role === 'codex') rec.agent = 'codex';
    if (!rec.model) rec.model = str(r.model);
    if (!rec.name) rec.name = str(r.name);
    if (!rec.created) rec.created = createdSec(r.at);
  }
  const edges = new Map();
  for (const [id, rec] of info) {
    if (!rec.headId) continue;
    if (!edges.has(rec.headId)) edges.set(rec.headId, []);
    edges.get(rec.headId).push(id);
  }
  for (const kids of edges.values()) kids.sort();
  const nodes = [];
  const heads = [];
  const seen = new Set([root]);
  const queue = [{ id: root, parentId: '', depth: 0 }];
  while (queue.length) {
    const { id, parentId, depth } = queue.shift();
    const rec = info.get(id);
    const node = { id, parentId, depth, name: rec?.name ?? '', createdAt: rec?.created ?? 0, counted: true };
    if (rec?.agent) node.agent = rec.agent;
    if (rec?.model) node.model = rec.model;
    nodes.push(node);
    const kids = edges.get(id) ?? [];
    if (kids.length) heads.push(id);
    for (const kid of kids) {
      if (seen.has(kid)) continue;
      seen.add(kid);
      queue.push({ id: kid, parentId: id, depth: depth + 1 });
    }
  }
  return { root, since: null, nodes, heads };
}

// --- роли и сводка (stats spend) ---

export const SPEND_ROLES = ['head', 'coord', 'executor', 'codex', 'other'];

// Роль сессии: запись журнала запусков (coord/executor/codex) важнее всего - coord сам помечен как head;
// иначе метка head или потомки у сессии - head; запись ребёнка без журнала - coord по `co-…`, иначе executor;
// остальное - other.
export function rolesOf({ spawns = [], children = [], heads = new Set() }) {
  const spawnRole = new Map();
  for (const r of spawns) if (r.sessionId && !spawnRole.has(r.sessionId)) spawnRole.set(r.sessionId, r.role);
  const kidsOf = new Set([...children, ...spawns].map((c) => c.headId).filter(Boolean));
  const childName = new Map(children.map((c) => [c.sessionId, str(c.name)]));
  return (id) => {
    if (!id) return 'other';
    const sr = spawnRole.get(id);
    if (sr === 'coord' || sr === 'executor' || sr === 'codex') return sr;
    if (heads.has(id) || kidsOf.has(id)) return 'head';
    if (childName.has(id)) return childName.get(id).startsWith('co-') ? 'coord' : 'executor';
    return 'other';
  };
}

// Проект сессии: из журнала запусков (worktree склеен с основным репо), иначе метка project из Loki, иначе ?.
export function projectsOf(spawns) {
  const by = new Map();
  for (const r of spawns) if (r.sessionId && r.project && !by.has(r.sessionId)) by.set(r.sessionId, r.project);
  return (id) => by.get(id) ?? null;
}

const micro = (x) => Math.round(x * 1e6);

// Группы по разрезу: rows - строки Loki (sessionId, project, model, usd); day - только для разреза day:
// byDay (день -> строки). Итог и сумма групп считаются из одних строк: сходятся до микродоллара.
export function summarizeSpend(loki, { roleOf, projectOf }, by) {
  const buckets = new Map();
  const add = (key, r) => {
    let b = buckets.get(key);
    if (!b) { b = { key, micro: 0, ids: new Set() }; buckets.set(key, b); }
    b.micro += micro(r.usd);
    if (r.sessionId) b.ids.add(r.sessionId);
  };
  let totalMicro = 0;
  const ids = new Set();
  const feed = (rows, keyOf) => {
    for (const r of rows) { add(keyOf(r), r); totalMicro += micro(r.usd); if (r.sessionId) ids.add(r.sessionId); }
  };
  if (by === 'day') {
    for (const [day, rows] of loki.byDay) feed(rows, () => day);
  } else {
    const keyOf = {
      project: (r) => projectOf(r.sessionId) ?? r.project ?? '?',
      model: (r) => modelShort(r.model) || '?',
      role: (r) => roleOf(r.sessionId),
    }[by];
    feed(loki.rows, keyOf);
  }
  const total = totalMicro / 1e6;
  const groups = [...buckets.values()].map((b) => ({ key: b.key, usd: b.micro / 1e6, sessions: b.ids.size, share: totalMicro ? b.micro / totalMicro : null }));
  if (by === 'day') groups.sort((a, b) => a.key.localeCompare(b.key));
  else if (by === 'role') groups.sort((a, b) => SPEND_ROLES.indexOf(a.key) - SPEND_ROLES.indexOf(b.key));
  else groups.sort((a, b) => b.usd - a.usd || a.key.localeCompare(b.key));
  return { total, sessions: ids.size, groups };
}

// claude-wt stats spend [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--by day|project|model|role] [--json]: деньги
// Claude из Loki за период [since, until) по разрезам; без --by - по ролям. Loki недоступен: код 0, total null,
// предупреждение (своего журнала денег нет, считать нечем). deps.fetchImpl и deps.now - подмена сети и часов в тестах.
const SPEND_BY = ['day', 'project', 'model', 'role'];
const pct = (x) => (x == null ? '' : `${Math.round(x * 100)}%`);

export async function spendReport(args, opts, env, deps = {}) {
  if (args.length) return { code: EXIT.REFUSED, error: `stats spend takes no arguments, got: ${args.join(' ')}` };
  if (opts.file !== undefined) return { code: EXIT.REFUSED, error: 'stats spend takes no --file' };
  const by = opts.by ?? 'role';
  if (!SPEND_BY.includes(by)) return { code: EXIT.REFUSED, error: `--by must be day, project, model or role, got: ${opts.by}` };
  const period = periodOf(opts, parseDay, deps.now);
  if (period.error === '--since' || period.error === '--until') {
    return { code: EXIT.REFUSED, error: `${period.error} must be a date YYYY-MM-DD, got: ${opts[period.error.slice(2)]}` };
  }
  if (period.error) return { code: EXIT.REFUSED, error: period.error };
  const p = paths(env);
  const home = env.HOME || homedir();
  const warnings = [];
  const { rows: spawns, bad } = readStats(statsFile(home));
  if (bad) warnings.push(`${bad} unreadable line${bad === 1 ? '' : 's'} skipped in the spawn journal`);
  const children = readChildren(p.childrenDir);
  const loki = await costBySession({ url: lokiUrl(env), fromMs: period.fromMs, toMs: period.toMs, fetchImpl: deps.fetchImpl });
  const head = { since: opts.since ?? null, until: opts.until ?? null, by, source: 'loki' };
  const span = `${opts.since ? ` since ${opts.since}` : ''}${opts.until ? ` until ${opts.until}` : ''}`;
  if (!loki.ok) {
    warnings.push(`loki unavailable: ${loki.error}`);
    return { code: EXIT.OK, warnings, text: `spend${span}: ? (Loki unavailable)`, ...head, source: null, total: null, sessions: null, groups: [] };
  }
  const ctx = { roleOf: rolesOf({ spawns, children, heads: readHeads(p.headsDir) }), projectOf: projectsOf(spawns) };
  const sum = summarizeSpend(loki, ctx, by);
  const table = [[by, 'cost', 'sessions', '%'], ...sum.groups.map((g) => [g.key, usd(g.usd), String(g.sessions), pct(g.share)]),
    ['total', usd(sum.total), String(sum.sessions), sum.total ? '100%' : '']];
  const width = table[0].map((_, i) => Math.max(...table.map((r) => r[i].length)));
  const lines = table.map((r) => r.map((c, i) => (i === 0 ? c.padEnd(width[i]) : c.padStart(width[i]))).join('  ').trimEnd());
  return { code: EXIT.OK, warnings, text: `spend${span}: ${usd(sum.total)}\n${lines.join('\n')}`, ...head, total: sum.total, sessions: sum.sessions, groups: sum.groups };
}
