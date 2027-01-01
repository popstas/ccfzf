// Самозакрытые сессии с итогом - `self-closed.json` рядом с состоянием хуков: по нему windows11-manager
// держит ответ в очереди Answer, пока его не прочтут. Claude Code, agy и codex; только session close --self.
import { join } from 'node:path';
import { jsonFiles, paths } from './sources.mjs';
import { AGENTS, agentOf } from './agents.mjs';
import { openBus } from './bus/adapters/index.mjs';
import { chainEndIn, memberRecords } from './bus/members.mjs';
import { readJson, withLock, writeJson } from './bus/store.mjs';

const KEEP_SEC = 7 * 24 * 3600;

// Ребёнок head не попадает в self-closed.json: у Claude запись лежит в children/<id>.json,
// у agy/codex - в children/<spawnId>.json с agent + agentId (для codex также с учётом movedTo).
export function isChildOfHead(env, p, sessionId, { agent = AGENTS.claude.key, spawnSessionId, aliasIds = [] } = {}) {
  const kind = agentOf(agent);
  if (kind.key === 'unknown') return false;
  if (!kind.agentIdInRecord) {
    return Boolean(readJson(join(p.childrenDir, `${sessionId}.json`))?.headId);
  }
  if (spawnSessionId && readJson(join(p.childrenDir, `${spawnSessionId}.json`))?.headId) {
    return true;
  }
  const wanted = new Set([sessionId, ...aliasIds].filter(Boolean).map((id) => String(id).toLowerCase()));
  let bus = null;
  let members = null;
  let byId = null;
  let busLoaded = false;
  for (const file of jsonFiles(p.childrenDir)) {
    const rec = readJson(join(p.childrenDir, file));
    if (!rec?.headId || typeof rec.sessionId !== 'string' || file !== `${rec.sessionId}.json`) continue;
    if (agentOf(rec.agent).key !== kind.key) continue;
    if (typeof rec.agentId !== 'string' || rec.agentId === '') continue;
    const aid = rec.agentId.toLowerCase();
    if (wanted.has(aid)) return true;
    if (kind.followsMovedTo) {
      if (!busLoaded) {
        busLoaded = true;
        try {
          bus = openBus(env);
          members = memberRecords(bus).members;
          byId = new Map(members.map((m) => [m.id.toLowerCase(), m]));
        } catch {
          bus = null;
        }
      }
      if (bus && byId?.has(aid)) {
        const end = chainEndIn(bus, members, byId.get(aid));
        if (end?.tool === kind.key && wanted.has(end.id.toLowerCase())) return true;
      }
    }
  }
  return false;
}

// Пишет, только если последний пункт истории ответов - итог (kind marked либо вопросы помеченного хода с
// marked: true) и сессия не ребёнок head.
// Пользователь написал после итога (humanAt строго новее) - итог он видел: не пишем, прежнюю запись сессии убираем.
// Codex так не проверяется: его humanAt двигают и письма шины без маркера bell-mail, пропал бы непрочитанный итог.
// Сбой глотается: процесс уже вышел, закрытие он не отменяет.
export async function noteSelfClosed(env, p, sessionId, name, opts = {}) {
  try {
    const { stateDir } = paths(env);
    const last = readJson(join(stateDir, `${sessionId}.answers.json`))?.items?.at(-1);
    if (last?.kind !== 'marked' && last?.marked !== true) return;
    if (isChildOfHead(env, p, sessionId, opts)) return;
    if (opts.agent !== AGENTS.codex.key && Number(readJson(join(stateDir, `${sessionId}.state.json`))?.humanAt) > last.at) {
      await forgetSelfClosed(env, sessionId);
      return;
    }
    const file = join(stateDir, 'self-closed.json');
    await withLock(openBus(env), 'self-closed', () => {
      const now = Math.floor(Date.now() / 1000);
      const prev = readJson(file)?.items;
      const items = (Array.isArray(prev) ? prev : []).filter((i) => i?.id !== sessionId && i?.closedAt > now - KEEP_SEC);
      writeJson(file, { items: [...items, { id: sessionId, name: name ?? '', at: last.at, closedAt: now }] });
    });
  } catch {}
}

// Тихое самозакрытие (--silent): прежней записи сессии в очереди Answer тоже не должно остаться.
// Нет файла или записи - ничего не пишет; сбой глотается, как в noteSelfClosed.
export async function forgetSelfClosed(env, sessionId) {
  try {
    const file = join(paths(env).stateDir, 'self-closed.json');
    await withLock(openBus(env), 'self-closed', () => {
      const items = readJson(file)?.items;
      if (!Array.isArray(items) || !items.some((i) => i?.id === sessionId)) return;
      writeJson(file, { items: items.filter((i) => i?.id !== sessionId) });
    });
  } catch {}
}
