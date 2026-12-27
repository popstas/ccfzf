// Записка о соседях для head и coord: кто ещё работает, где и над чем.
// Строки - из `ccfzf --state`, дерево - из записей ~/.ccfzf/children.
import { vendorAgentId } from './lineage.mjs';

const MAX_LINES = 30;
const TASK_MAX = 100;
const NAME_MAX = 60;
const STATES = { working: 'работает', waiting: 'ждёт' };
const FOOT = 'Обновить: claude-wt neighbors';

// Имя и задача приходят из промптов и заметок: перенос строки подделал бы строку записки.
function oneLine(text, max) {
  const chars = Array.from(String(text ?? '').replace(/\s+/g, ' ').trim());
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}

export function buildNeighbors({ sessions, children, selfId, home }) {
  const parentOf = new Map();
  for (const c of children) {
    if (!c.headId || c.headId === c.sessionId) continue;
    parentOf.set(c.sessionId, c.headId);
    const agentId = vendorAgentId(c);
    if (agentId) parentOf.set(agentId, c.headId);
  }
  const chain = (id) => {
    const out = [];
    for (let p = parentOf.get(id); p && p !== id && !out.includes(p); p = parentOf.get(p)) out.push(p);
    return out;
  };
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const taskOf = (id) => oneLine(byId.get(id)?.task?.text, TASK_MAX);
  const short = (cwd) => (home && (cwd === home || cwd.startsWith(`${home}/`)) ? `~${cwd.slice(home.length)}` : cwd);

  const above = new Set(selfId ? chain(selfId) : []);
  const listed = new Map();
  for (const s of sessions) {
    if (!s.live || s.hidden || s.kind === 'background') continue;
    if (s.id === selfId || above.has(s.id) || chain(s.id).includes(selfId)) continue;
    const own = taskOf(s.id);
    const task = own || chain(s.id).map(taskOf).find(Boolean) || null;
    listed.set(s.id, {
      id: s.id,
      name: oneLine(s.title, NAME_MAX) || s.id.slice(0, 8),
      dir: oneLine(short(s.cwd ?? ''), 200),
      branch: s.worktree?.branch || null,
      task,
      inherited: Boolean(!own && task),
      state: s.agent?.state === 'active' || s.shell ? 'working' : 'waiting',
    });
  }

  // Дети - под ближайшим предком из списка.
  const under = new Map();
  for (const id of listed.keys()) {
    const parent = chain(id).find((p) => listed.has(p)) ?? null;
    if (!under.has(parent)) under.set(parent, []);
    under.get(parent).push(id);
  }
  const rows = new Map();
  const walk = (id, depth) => {
    if (rows.has(id)) return;
    rows.set(id, { ...listed.get(id), depth });
    for (const c of under.get(id) ?? []) walk(c, depth + 1);
  };
  for (const id of under.get(null) ?? []) walk(id, 0);
  // Цикл в записях: корня нет, а строки терять нельзя.
  for (const id of listed.keys()) walk(id, 0);
  return [...rows.values()];
}

// Состояние и отступ изменением не считаются: записка шла бы постоянно.
export function diffNeighbors(prev, next) {
  const before = new Map(prev.map((r) => [r.id, r]));
  const now = new Set(next.map((r) => r.id));
  return {
    added: next.filter((r) => !before.has(r.id)),
    gone: prev.filter((r) => !now.has(r.id)),
    changed: next
      .filter((r) => before.has(r.id) && ['name', 'dir', 'branch', 'task'].some((k) => before.get(r.id)[k] !== r[k]))
      .map((r) => ({ ...r, was: before.get(r.id).name })),
  };
}

function line(r, same) {
  const name = r.was && r.was !== r.name ? `${r.name} (был ${r.was})` : r.name;
  const task = same ? 'та же задача' : r.task ? `${r.task}${r.inherited ? ' (та же задача)' : ''}` : 'без задачи';
  return [name, r.branch ? `${r.dir}, ветка ${r.branch}` : r.dir, task, STATES[r.state]].filter(Boolean).join(' · ');
}

const note = (title, lines) => [title, ...lines.slice(0, MAX_LINES),
  ...(lines.length > MAX_LINES ? [`ещё ${lines.length - MAX_LINES}`] : []), FOOT].join('\n');

export function render(rows) {
  if (!rows.length) return `Соседей нет\n${FOOT}`;
  const above = []; // задача последней строки на каждом отступе: цепочка предков текущей
  return note('Соседи:', rows.map((r) => {
    // Задача родителя уже видна (текстом или таким же «та же задача») - не повторяем.
    const same = r.inherited && above[r.depth - 1] === r.task;
    above[r.depth] = r.task;
    return `${'  '.repeat(r.depth)}${line(r, same)}`;
  }));
}

export function renderDiff({ added, gone, changed }) {
  const lines = [
    ...added.map((r) => `+ ${line(r)}`),
    ...gone.map((r) => `- ${line({ ...r, state: null })}`),
    ...changed.map((r) => `~ ${line(r)}`),
  ];
  return lines.length ? note('Соседи, изменения:', lines) : '';
}
