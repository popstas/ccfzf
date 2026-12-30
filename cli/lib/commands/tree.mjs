// claude-wt tree: сессии, окна, head/дети, снимки; «свои» помечены.
import { agentOf, agentOfEnv, inAgy, inCodex } from '../agents.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import { listMembers } from '../bus/members.mjs';
import { codexThreadIds } from '../codex-lineage.mjs';
import { vendorAgentId } from '../lineage.mjs';
import { EXIT } from '../out.mjs';
import { paths, readState, readChildren, readHeads } from '../sources.mjs';
import { callerSessionId, ownSet } from '../own.mjs';

// Общая сборка картины: её же используют команды действия.
export function picture(env, { callerId = callerSessionId(env) } = {}) {
  const p = paths(env);
  const state = readState({ bin: p.ccfzfBin });
  const children = readChildren(p.childrenDir);
  const agy = inAgy(env);
  const codex = inCodex(env);
  let resolvedCaller = callerId;
  let lineage = children;
  if (agentOfEnv(env)?.followsMovedTo && callerId) {
    try {
      const bus = openBus(env);
      const currentId = codexThreadIds(bus, listMembers(bus));
      resolvedCaller = currentId(callerId) ?? callerId;
      lineage = children.map((child) => ({
        ...child,
        headId: currentId(child.headId) ?? child.headId,
        agentId: agentOf(child.agent).followsMovedTo ? (currentId(child.agentId) ?? child.agentId) : child.agentId,
      }));
    } catch { /* шина недоступна - оставляем исходные id */ }
  }
  const own = ownSet(resolvedCaller, p.childrenDir, lineage);
  const heads = readHeads(p.headsDir);
  const parentOf = new Map();
  for (const c of lineage) {
    if (!c.headId || c.headId === c.sessionId) continue;
    parentOf.set(c.sessionId, c.headId);
    const aid = vendorAgentId(c);
    if (aid && aid !== c.headId) parentOf.set(aid, c.headId);
    heads.add(c.headId);
  }

  const sessions = (state.sessions ?? []).map((s) => ({
    id: s.id,
    title: s.title ?? null,
    live: Boolean(s.live),
    cwd: s.cwd ?? null,
    window: s.window ? { host: s.window.host ?? null, title: s.window.title ?? null } : null,
    own: own.has(s.id),
    head: heads.has(s.id),
    parent: parentOf.get(s.id) ?? s.headId ?? null,
  }));
  const snapshots = (state.snapshots ?? []).map((x) => {
    const ids = (x.sessions ?? []).map((s) => s.id).filter(Boolean);
    return { id: x.id, created: x.created ?? null, host: x.host ?? null, sessions: ids, own: ids.length > 0 && ids.every((id) => own.has(id)) };
  });
  return { p, caller: resolvedCaller, inAgy: agy, isBusAgent: agy || codex, state, children, own, sessions, snapshots };
}

// Для человека — только живые, свои и с окном: закрытых в --state сотни.
function human({ caller, sessions: all, snapshots }) {
  const sessions = all.filter((s) => s.live || s.own || s.window);
  const byParent = new Map();
  const ids = new Set(sessions.map((s) => s.id));
  for (const s of sessions) {
    const k = s.parent && ids.has(s.parent) ? s.parent : null;
    if (!byParent.has(k)) byParent.set(k, []);
    byParent.get(k).push(s);
  }
  const lines = [`caller: ${caller ?? '(none: not inside an agent session)'}`];
  const walk = (parent, depth, seen) => {
    for (const s of byParent.get(parent) ?? []) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      const flags = [s.own ? 'own' : null, s.head ? 'head' : null, s.live ? 'live' : null].filter(Boolean).join(',');
      const win = s.window ? `window@${s.window.host}` : 'no window';
      lines.push(`${'  '.repeat(depth)}${s.title ?? '?'}  ${s.id.slice(0, 8)}  ${win}${flags ? `  [${flags}]` : ''}`);
      walk(s.id, depth + 1, seen);
    }
  };
  walk(null, 0, new Set());
  if (all.length > sessions.length) lines.push(`(${all.length - sessions.length} closed sessions without a window not shown; see --json)`);
  lines.push(`snapshots: ${snapshots.length}${snapshots.length ? ` (own: ${snapshots.filter((x) => x.own).length})` : ''}`);
  return lines.join('\n');
}

export default async function tree(_args, _opts, env) {
  const { caller, sessions, snapshots } = picture(env);
  return { code: EXIT.OK, caller, sessions, snapshots, text: human({ caller, sessions, snapshots }) };
}
