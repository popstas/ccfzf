import { closeSync, constants, openSync, readlinkSync, writeSync } from 'node:fs';
import { isatty } from 'node:tty';
import { codex } from './bus/adapters/codex.mjs';
import { processState, procOf } from './bus/proc.mjs';
import { cleanName } from './bus/render.mjs';

export const terminalTitle = name => `\x1b]0;${cleanName(name)}\x07`;

// Записать OSC 0 в fd n процесса, если это его pty. Не доверяем пути из окружения или шины: после открытия
// ещё раз сверяем процесс. undefined - fd не pty или не открылся (можно пробовать следующий).
export function writeTtyTitle(member, n, name, readProc = procOf) {
  const path = `/proc/${member.pid}/fd/${n}`;
  let fd;
  try {
    if (!/^\/dev\/pts\/\d+$/.test(readlinkSync(path))) return undefined;
    fd = openSync(path, constants.O_WRONLY | constants.O_NOCTTY | constants.O_NONBLOCK);
    if (!isatty(fd) || processState(member, readProc) !== 'alive') return false;
    const title = terminalTitle(name);
    return writeSync(fd, title) === Buffer.byteLength(title);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* заголовок уже отправлен */ }
    }
  }
}

// stdout команды rename — JSON. OSC 0 отправляем в терминал самого Codex.
export function updateCodexTitle(member, name) {
  try {
    if (codex.matchProcess(procOf(member.pid)) !== 'interactive') return false;
  } catch {
    return false;
  }
  return writeTtyTitle(member, 1, name) === true;
}
