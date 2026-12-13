// Цепочка head → дети по записям ~/.ccfzf/children/<id>.json (headId — родитель).
// Записи правят руками, поэтому каждый обход помнит, где был, и на повторе встаёт.
import { join } from 'node:path';
import {
  jsonFiles, readJson, readChildren, UUID,
} from './sources.mjs';

// Родитель, дед, … сессии. Стоп: нет записи, нет headId или повтор.
export function ancestors(sessionId, childrenDir) {
  const out = [];
  const seen = new Set([sessionId]);
  for (let id = sessionId; ;) {
    const parent = readJson(join(childrenDir, `${id}.json`))?.headId;
    if (!parent || seen.has(parent)) return out;
    seen.add(parent);
    out.push(parent);
    id = parent;
  }
}

// parent → [дети] по записям children.
export function kidsByParent(children) {
  const m = new Map();
  for (const c of children) {
    if (!c.headId || c.headId === c.sessionId) continue;
    if (!m.has(c.headId)) m.set(c.headId, []);
    m.get(c.headId).push(c);
  }
  return m;
}


// id сессии codex/agy-ребёнка: его строка и окно ключуются по agentId, а sessionId записи - spawn-id.
export const codexAgentId = (c) => (c?.agent === 'codex' && typeof c.agentId === 'string' && UUID.test(c.agentId) ? c.agentId : null);
export const vendorAgentId = (c) => ((c?.agent === 'codex' || c?.agent === 'agy') && typeof c.agentId === 'string' && UUID.test(c.agentId) ? c.agentId : null);

// Все потомки вглубь, без самой сессии. У codex/agy-ребёнка - и spawn-id, и agentId; вглубь идём
// по обоим (у 3-уровневой цепочки head -> coord -> executor дети coord ссылаются на его agentId).
export function descendants(id, childrenDir, children = readChildren(childrenDir)) {
  const kids = kidsByParent(children);
  const out = new Set();
  const seen = new Set([id]);
  const queue = [id];
  while (queue.length) {
    for (const c of kids.get(queue.shift()) ?? []) {
      const aid = vendorAgentId(c);
      if (!seen.has(c.sessionId)) {
        seen.add(c.sessionId);
        out.add(c.sessionId);
        queue.push(c.sessionId);
      }
      if (aid && !seen.has(aid)) {
        seen.add(aid);
        out.add(aid);
        queue.push(aid);
      }
    }
  }
  return out;
}

// Где работает сессия: её метка head, иначе запись ребёнка, иначе живая запись реестра.
export function sessionCwd(id, { headsDir, childrenDir, sessionsDir }) {
  const fromMark = readJson(join(headsDir, `${id}.json`))?.cwd;
  if (fromMark) return fromMark;
  const fromChild = readJson(join(childrenDir, `${id}.json`))?.cwd;
  if (fromChild) return fromChild;
  const files = jsonFiles(sessionsDir);
  for (const f of files) {
    const r = readJson(join(sessionsDir, f));
    if (r?.sessionId === id && r.cwd) return r.cwd;
  }
  return null;
}
