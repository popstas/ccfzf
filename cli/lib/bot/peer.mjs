// Сессии Codex и agy для `notify` и очереди held: в реестре Claude Code их нет,
// имя, cwd и признак жизни - у участника шины (bus/members.mjs).
import { codexSessions } from '../codex-sessions.mjs';
import { agySessions } from '../agy-sessions.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import { getMember, visibleName } from '../bus/members.mjs';
import { processState } from '../bus/proc.mjs';

// Живой участник по id: agentId (CODEX_THREAD_ID, conversationId) или id запуска из реестра детей.
// null - такого нет; записи шины не читаются - исключение.
export function findPeer(p, env, id) {
  return [...codexSessions(p, env), ...agySessions(p, env)].find((s) => s.agentId === id || s.sessionId === id) ?? null;
}

// Участник из записи очереди: {live, name, cwd}. live: true, false или 'unknown' (запись или процесс не
// прочитать) - вопрос снимается только у доказанно закрытой сессии. Переехавший id закрыт, как у Claude
// после /clear.
export function heldPeer(env, id) {
  try {
    const bus = openBus(env);
    const m = getMember(bus, id);
    if (!m || m.movedTo != null) return { live: false };
    const state = processState(m, bus.procOf);
    return { live: state === 'unknown' ? 'unknown' : state === 'alive', name: visibleName(bus, m), cwd: m.cwd };
  } catch {
    return { live: 'unknown' };
  }
}
