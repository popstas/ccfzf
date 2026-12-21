// Живой интерактивный agy по открытому fd .../presence/<sid>.lock: им пользуются session end и deploy claim.
import { readdirSync, readlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { agy } from './bus/adapters/agy.mjs';
import { procOf } from './bus/proc.mjs';

function holdsLock(fdDir, suffix) {
  let fds;
  try { fds = readdirSync(fdDir); } catch { return false; }
  return fds.some((fd) => {
    try { return readlinkSync(join(fdDir, fd)).toLowerCase().endsWith(suffix); } catch { return false; }
  });
}

// pid | null (такого процесса нет) | 'unreadable' (сам /proc не прочитать - о процессах ничего не известно).
// Неинтерактивные вызовы (agy -p, подкоманды) не в счёт; после находки процесс читается ещё раз: (started, boot)
// те же, значит pid не переиспользован. Замок держат несколько - меньший pid, чтобы ответ не зависел от readdir.
export function agyPresencePid(sid, { procDir = '/proc', procOf: readProc = procOf } = {}) {
  let entries;
  try { entries = readdirSync(procDir); } catch { return 'unreadable'; }
  const suffix = `/presence/${String(sid).toLowerCase()}.lock`;
  const pids = entries.filter((name) => /^\d+$/.test(name)).map(Number).sort((a, b) => a - b);
  for (const pid of pids) {
    const proc = readProc(pid, procDir);
    if (!proc) continue;
    if (proc.comm !== 'agy' && basename(proc.argv[0] ?? '') !== 'agy') continue;
    if (agy.matchProcess({ comm: 'agy', argv: proc.argv }) !== 'interactive') continue;
    if (!holdsLock(join(procDir, String(pid), 'fd'), suffix)) continue;
    const again = readProc(pid, procDir);
    if (again && again.started === proc.started && again.boot === proc.boot) return pid;
  }
  return null;
}
