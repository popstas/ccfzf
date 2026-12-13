// Живые agy-сессии шины (сшитые с children/*.json), обновление OSC 0 заголовка и сохранение имени.
import { closeSync, constants, openSync, readlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { isatty } from 'node:tty';
import { jsonFiles, readJson } from './sources.mjs';
import { openBus } from './bus/adapters/index.mjs';
import {
  agy, agyDirOf, writeAnnotationTitle,
} from './bus/adapters/agy.mjs';
import { chainEndIn, listMembers, visibleName } from './bus/members.mjs';
import { processState, procOf } from './bus/proc.mjs';
import { terminalTitle } from './codex-title.mjs';

export const inAgy = (env) => Boolean(env?.ANTIGRAVITY_CONVERSATION_ID || env?.CLAUDE_WT_AGENT === 'agy');

export function agySessions(p, env) {
  const bus = openBus(env);
  const members = listMembers(bus);
  const byId = new Map(members.map((m) => [m.id, m]));
  const children = new Map();
  for (const file of jsonFiles(p.childrenDir)) {
    const child = readJson(join(p.childrenDir, file));
    if (child?.agent !== 'agy' || !child.agentId || file !== `${child.sessionId}.json`) continue;
    const m = chainEndIn(bus, members, byId.get(child.agentId));
    if (m?.tool === 'agy') children.set(m.id, child);
  }
  return members
    .filter((m) => m.tool === 'agy' && !m.movedTo && processState(m, bus.procOf) === 'alive')
    .map((m) => ({
      agentId: m.id,
      sessionId: children.get(m.id)?.sessionId ?? m.id,
      child: children.get(m.id),
      name: visibleName(bus, m),
      cwd: m.cwd,
      pid: m.pid,
      kind: 'agy',
      status: 'alive',
    }));
}

// OSC 0 отправляем напрямую в PTY живого процесса agy, перепроверяя matchProcess и processState.
export function updateAgyTitle(member, name) {
  let fd;
  try {
    const path = `/proc/${member.pid}/fd/1`;
    if (agy.matchProcess(procOf(member.pid)) !== 'interactive') return false;
    if (!/^\/dev\/pts\/\d+$/.test(readlinkSync(path))) return false;
    fd = openSync(path, constants.O_WRONLY | constants.O_NOCTTY | constants.O_NONBLOCK);
    if (!isatty(fd) || processState(member, procOf) !== 'alive') return false;
    const title = terminalTitle(name);
    return writeSync(fd, title) === Buffer.byteLength(title);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* заголовок уже отправлен */ }
    }
  }
}

// Сохранить имя разговора: сначала пробуем локальный ConversationService/UpdateConversation
// (если в окружении есть ANTIGRAVITY_LS_ADDRESS и ANTIGRAVITY_CSRF_TOKEN), затем гарантированно
// записываем title в annotations/<id>.pbtxt (сохраняя остальные поля файла).
export async function persistAgyTitle(env, id, name) {
  let via = 'pbtxt';
  const addr = typeof env?.ANTIGRAVITY_LS_ADDRESS === 'string' ? env.ANTIGRAVITY_LS_ADDRESS.trim() : '';
  const csrf = typeof env?.ANTIGRAVITY_CSRF_TOKEN === 'string' ? env.ANTIGRAVITY_CSRF_TOKEN.trim() : '';
  if (addr && csrf) {
    try {
      const res = await fetch(`http://${addr}/product.v1.ConversationService/UpdateConversation`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify({ conversationId: id, title: name }),
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) via = 'api';
    } catch { /* fallback на локальный .pbtxt ниже */ }
  }
  const ok = writeAnnotationTitle(agyDirOf(env), id, name, { onlyIfMissing: false });
  if (!ok && via !== 'api') throw new Error(`failed to persist agy title for ${id}`);
  return { ok: true, via };
}
