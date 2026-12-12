import { closeSync, constants, openSync, readlinkSync, writeSync } from 'node:fs';
import { isatty } from 'node:tty';
import { codex } from './bus/adapters/codex.mjs';
import { processState, procOf } from './bus/proc.mjs';
import { cleanName } from './bus/render.mjs';

export const terminalTitle = name => `\x1b]0;${cleanName(name)}\x07`;

// stdout команды rename — JSON. OSC 0 отправляем в терминал самого Codex.
// Не доверяем пути из окружения или шины. После открытия ещё раз сверяем процесс.
export function updateCodexTitle(member, name) {
  let fd;
  try {
    const path = `/proc/${member.pid}/fd/1`;
    if (codex.matchProcess(procOf(member.pid)) !== 'interactive') return false;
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
