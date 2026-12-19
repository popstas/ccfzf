// claude-wt stats cost: стоимость дерева head и разбивка по сессиям.
// Сумму считает ccfzf (`ccfzf --tree-cost`, tree_cost в python-блоке) - тот же код, что даёт
// `treeCostUsd` в `--state`; здесь только разбор --since, имена, роли, открыта ли сессия и вывод.
import { execFileSync } from 'node:child_process';
import { AGENTS, agentOf } from './agents.mjs';

// --since: unix-секунды; YYYY-MM-DD или YYYY-MM-DDTHH:MM[:SS] - местное время (new Date('2026-12-06')
// разобрал бы дату как UTC); ISO с зоной (Z, +03:00) - как есть. Ответ - unix-секунды или null.
const LOCAL = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;
const ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;

export function parseSince(s) {
  if (typeof s !== 'string' || !s.trim()) return null;
  const v = s.trim();
  if (/^\d+$/.test(v)) return Number(v);
  const m = LOCAL.exec(v);
  if (m) {
    const [y, mo, d, h = 0, mi = 0, se = 0] = m.slice(1).map((x) => (x === undefined ? undefined : Number(x)));
    const t = new Date(y, mo - 1, d, h, mi, se);
    if (t.getFullYear() !== y || t.getMonth() !== mo - 1 || t.getDate() !== d || t.getHours() !== h
      || t.getMinutes() !== mi || t.getSeconds() !== se) return null;
    return Math.floor(t.getTime() / 1000);
  }
  if (ZONED.test(v)) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? Math.floor(t / 1000) : null;
  }
  return null;
}

// Роль по месту в дереве и имени: корень - head, `co-…` - coord, остальные - исполнители.
export function roleOf(node, name) {
  if (node.depth === 0) return 'head';
  return typeof name === 'string' && name.startsWith('co-') ? 'coord' : 'executor';
}

// Семейство модели как в ccfzf model_family: claude-opus-5-5 → opus; чужой id - как есть.
export function modelShort(model) {
  const m = /^claude-([A-Za-z]+)-/.exec(model ?? '');
  return m ? m[1].toLowerCase() : (model || '');
}

export const usd = (x) => (x == null ? '?' : `$${x.toFixed(2)}`);

export function readTreeCost(bin, id, since) {
  const args = ['--tree-cost', id, ...(since == null ? [] : ['--since', String(since)])];
  let out;
  try {
    out = execFileSync(bin, args, { encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const why = (e.stderr && String(e.stderr).trim()) || e.message;
    throw new Error(`ccfzf --tree-cost failed: ${why}`);
  }
  try {
    return JSON.parse(out);
  } catch (e) {
    throw new Error(`ccfzf --tree-cost failed: bad JSON (${e.message}); an older ccfzf without --tree-cost?`);
  }
}

// Самая дорогая модель сессии по строкам Loki: фактическая, а не запрошенная при запуске.
function lokiModel(rows, id) {
  let best = null;
  for (const r of rows ?? []) if (r.sessionId === id && r.model && (!best || r.usd > best.usd)) best = r;
  return best?.model ?? null;
}

// Дерево + имена (живое имя из `claude agents`, иначе заголовок из `--state`, иначе имя записи ребёнка) и
// открытость (есть в `claude agents`) → строки отчёта и итог.
// open: true/false, null - список живых получить не удалось (codex/agy - liveBus, участники шины).
// Источник денег - `source`: 'status.json' (дерево от `ccfzf --tree-cost`, суммы и граница оттуда), 'loki'
// (`costs` - ответ costBySession: деньги каждой сессии за период, итог и пропуски пересчитываются здесь же из
// них; закрытая сессия и старый потомок входят, если расход в периоде был), 'none' (Loki нужен, но не
// ответил: деньги неизвестны, `?`).
export function buildReport(tree, { titles = new Map(), live = null, liveBus = null, costs = null, source = 'status.json', until = null } = {}) {
  const loki = source === 'loki' ? costs : null;
  const rows = tree.nodes.map((n) => {
    const name = live?.get(n.id)?.name || titles.get(n.id) || n.name || '';
    const agent = agentOf(n.agent);
    const unknown = agent.key === 'unknown';
    // Открыта ли: сессии Claude - по claude agents, codex/agy - по участнику шины.
    const openIn = { 'claude-agents': live, bus: liveBus }[agent.liveFrom];
    const row = {
      id: n.id,
      parentId: n.parentId || null,
      depth: n.depth,
      name,
      role: roleOf(n, name),
      model: n.model || null,
      usd: n.usd,
      exact: n.usd == null ? null : Boolean(n.exact),
      open: openIn ? openIn.has(n.id) : null,
      ...(n.agent ? { agent: n.agent } : {}),
      counted: unknown ? false : n.counted,
      ...(n.reason ? { reason: n.reason } : {}),
      ...(unknown ? { reason: `unknown:${n.agent}` } : {}),
      createdAt: n.createdAt || null,
    };
    if (source === 'none' || unknown) {
      row.usd = null;
      row.exact = null;
    } else if (loki && !agent.costInLoki) {
      // Ребёнка codex/agy в Loki не бывает: его деньги не Claude, в сумму не входят.
      Object.assign(row, { usd: null, exact: null, counted: false, reason: n.agent });
    } else if (loki) {
      row.usd = loki.byId.get(n.id) ?? 0;
      row.exact = true;
      row.counted = true;
      delete row.reason;
      row.model = lokiModel(loki.rows, n.id) || row.model;
    }
    return row;
  });
  const nameOf = new Map(rows.map((r) => [r.id, r.name]));
  let totalUsd = tree.totalUsd;
  let lowerBound = tree.lowerBound;
  let missingIds = tree.missing;
  if (source !== 'status.json') {
    // Один источник: итог и пропуски - из тех же строк, что показаны, а не из ответа ccfzf.
    const counted = rows.filter((r) => r.counted && r.usd != null);
    totalUsd = source === 'none' ? null : counted.reduce((s, r) => s + Math.round(r.usd * 1e6), 0) / 1e6;
    lowerBound = false;
    missingIds = [];
  }
  return {
    root: tree.root,
    since: tree.since ?? null,
    until,
    source,
    totalUsd,
    lowerBound,
    missing: missingIds.map((id) => ({ id, name: nameOf.get(id) || null })),
    heads: tree.heads.map((id) => ({ id, name: nameOf.get(id) || null })),
    excluded: rows.filter((r) => !r.counted).map((r) => ({ id: r.id, name: r.name || null, reason: r.reason })),
    sessions: rows,
  };
}

const sinceText = (t) => {
  const d = new Date(t * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

// Сессии в порядке обхода в глубину: потомки сразу за своим родителем, иначе отступ по глубине
// поставил бы детей одного coord под другим. ccfzf отдаёт их в ширину; узлы, до которых от корня
// не дойти (не бывает, но порядок не должен терять строки), - в конце.
export function depthFirst(sessions) {
  const kids = new Map();
  for (const s of sessions.slice(1)) {
    if (!kids.has(s.parentId)) kids.set(s.parentId, []);
    kids.get(s.parentId).push(s);
  }
  const out = [];
  const seen = new Set();
  const walk = (s) => {
    if (seen.has(s.id)) return;
    seen.add(s.id);
    out.push(s);
    for (const k of kids.get(s.id) ?? []) walk(k);
  };
  if (sessions.length) walk(sessions[0]);
  for (const s of sessions) if (!seen.has(s.id)) out.push(s);
  return out;
}

// Текст для человека: строка на сессию (имя с отступом по глубине, роль, модель, $, открыта),
// итог, затем не вошедшие, пропущенные и обойдённые head.
export function renderReport(r) {
  const total = `${r.lowerBound ? '≥' : ''}${usd(r.totalUsd)}`;
  const rootName = r.sessions[0]?.name || r.root;
  const period = `${r.since != null ? ` since ${sinceText(r.since)}` : ''}${r.until != null ? ` until ${sinceText(r.until)}` : ''}`;
  const out = [`tree of ${rootName} (${r.root})${period}: ${total}`];
  const cells = depthFirst(r.sessions).map((s) => {
    const notes = [];
    // Накопленная стоимость head в status.json по времени не делится; деньги из Loki - за период.
    if (s.depth === 0 && r.since != null && r.source === 'status.json') notes.push('head for all time');
    if (s.usd == null) notes.push('no cost data');
    if (s.reason === 'before-since') notes.push('created before --since, not counted');
    if (s.reason === 'undated') notes.push('no createdAt, not counted');
    if (AGENTS[s.reason]?.spawnable) notes.push(`${s.reason}: not in Loki, not counted`);
    if (s.reason?.startsWith('unknown:')) notes.push(`unknown agent ${s.reason.slice('unknown:'.length)}, not counted`);
    return [
      `${'  '.repeat(s.depth)}${s.name || s.id.slice(0, 8)}`,
      s.role,
      modelShort(s.model) || '?',
      `${s.exact === false ? '≈' : ''}${usd(s.usd)}`,
      s.open == null ? '?' : s.open ? 'open' : 'closed',
      notes.join('; '),
    ];
  });
  const head = ['session', 'role', 'model', 'cost', 'state', ''];
  const all = [head, ...cells];
  const width = head.map((_, i) => Math.max(...all.map((c) => c[i].length)));
  for (const c of all) {
    out.push(c.map((x, i) => (i === 3 ? x.padStart(width[i]) : i === c.length - 1 ? x : x.padEnd(width[i]))).join('  ').trimEnd());
  }
  out.push(`total ${total}${r.lowerBound ? ' (lower bound: some sessions have no cost data)' : ''}`);
  if (r.sessions.some((s) => s.exact === false)) out.push('≈ whole dollars: no costUsdExact in its status.json (statusline before tree cost)');
  if (r.missing.length) out.push(`no cost data: ${r.missing.map((m) => m.name || m.id).join(', ')}`);
  if (r.excluded.length) out.push(`not counted: ${r.excluded.length} session${r.excluded.length === 1 ? '' : 's'} (see notes)`);
  out.push(`heads walked: ${r.heads.map((h) => `${h.name || '?'} ${h.id}`).join(', ') || 'none (no children)'}`);
  return out.join('\n');
}
