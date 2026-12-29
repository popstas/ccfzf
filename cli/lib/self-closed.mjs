// Самозакрытые сессии с итогом - `self-closed.json` рядом с состоянием хуков: по нему windows11-manager
// держит ответ в очереди Answer, пока его не прочтут. Только Claude Code и только session close --self.
import { join } from 'node:path';
import { paths } from './sources.mjs';
import { openBus } from './bus/adapters/index.mjs';
import { readJson, withLock, writeJson } from './bus/store.mjs';

const KEEP_SEC = 7 * 24 * 3600;

// Пишет, только если последний пункт истории ответов - итог (marked) и сессия не ребёнок head.
// Сбой глотается: процесс уже вышел, закрытие он не отменяет.
export async function noteSelfClosed(env, p, sessionId, name) {
  try {
    const { stateDir } = paths(env);
    const last = readJson(join(stateDir, `${sessionId}.answers.json`))?.items?.at(-1);
    if (last?.kind !== 'marked') return;
    if (readJson(join(p.childrenDir, `${sessionId}.json`))?.headId) return;
    const file = join(stateDir, 'self-closed.json');
    await withLock(openBus(env), 'self-closed', () => {
      const now = Math.floor(Date.now() / 1000);
      const prev = readJson(file)?.items;
      const items = (Array.isArray(prev) ? prev : []).filter((i) => i?.id !== sessionId && i?.closedAt > now - KEEP_SEC);
      writeJson(file, { items: [...items, { id: sessionId, name, at: last.at, closedAt: now }] });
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
