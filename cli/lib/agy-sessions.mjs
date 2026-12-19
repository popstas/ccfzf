// Живые agy-сессии шины, обновление OSC 0 заголовка и сохранение имени.
import { closeSync, constants, openSync, readlinkSync, writeSync } from 'node:fs';
import { isatty } from 'node:tty';
import { AGENTS } from './agents.mjs';
import { busSessions } from './bus-sessions.mjs';
import {
  agy, agyDirOf, sendSocketRequest, wakeSocketPath, writeAnnotationTitle,
} from './bus/adapters/agy.mjs';
import { processState, procOf } from './bus/proc.mjs';
import { cleanName } from './bus/render.mjs';
import { terminalTitle } from './codex-title.mjs';

export const inAgy = (env) => Boolean(env?.[AGENTS.agy.envId] || env?.CLAUDE_WT_AGENT === AGENTS.agy.key);

export const agySessions = (p, env) => busSessions(p, env, 'agy');

// OSC 0 отправляем через Unix-сокет agy-pty.py (атомарно в stdout прокси -> WezTerm);
// если прокси нет, ищем /dev/pts/N в /proc/<pid>/fd/{1,0,2} (у живого agy fd/1 — лог, PTY на fd/0).
export async function updateAgyTitle(member, name, { bus, procOf: readProc = procOf } = {}) {
  const clean = cleanName(name);
  if (!clean) return false;
  try {
    if (agy.matchProcess(readProc(member.pid)) !== 'interactive') return false;
    if (processState(member, readProc) !== 'alive') return false;
  } catch {
    return false;
  }

  if (bus && Number.isInteger(member.pid) && member.pidStarted !== undefined) {
    try {
      const sockPath = wakeSocketPath(bus, member.pid, member.pidStarted);
      const resp = await sendSocketRequest(sockPath, { action: 'title', name: clean });
      if (resp?.ok === true) return true;
    } catch { /* fallback на прямой PTY ниже */ }
  }

  for (const n of ['1', '0', '2']) {
    const path = `/proc/${member.pid}/fd/${n}`;
    let target;
    try { target = readlinkSync(path); } catch { continue; }
    if (!/^\/dev\/pts\/\d+$/.test(target)) continue;
    let fd;
    try {
      fd = openSync(path, constants.O_WRONLY | constants.O_NOCTTY | constants.O_NONBLOCK);
      if (!isatty(fd) || processState(member, readProc) !== 'alive') return false;
      const title = terminalTitle(clean);
      return writeSync(fd, title) === Buffer.byteLength(title);
    } catch {
      continue;
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* заголовок уже отправлен */ }
      }
    }
  }
  return false;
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
