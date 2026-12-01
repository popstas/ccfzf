// Процессы глазами шины: кто это, кто его родитель и тот ли это процесс,
// что был при записи участника. Всё читается из /proc; корень подменяется в тестах.
import { readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };

// Поле started - 22-е поле stat (тики от загрузки), boot - id загрузки: pid
// переиспользуются, и только пара (started, boot) отличает тот же процесс от нового.
// Тот же источник и тот же смысл, что у meta.json от хука состояния.
export function procOf(pid, root = '/proc') {
  // pid склеивается в путь, поэтому только целое положительное число.
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const stat = read(join(root, String(pid), 'stat'));
  if (stat === null) return null;
  // comm стоит во втором поле в скобках и может содержать пробелы и скобки:
  // режем по ПОСЛЕДНЕЙ «)», а не по номеру поля.
  const open = stat.indexOf('(');
  const close = stat.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const rest = stat.slice(close + 1).trim().split(/\s+/); // с 3-го поля: rest[0] - state
  const ppid = Number(rest[1]);
  const started = Number(rest[19]);
  if (!Number.isInteger(ppid) || !Number.isFinite(started)) return null;
  const cmdline = read(join(root, String(pid), 'cmdline'));
  let exe = null;
  try { exe = readlinkSync(join(root, String(pid), 'exe')); } catch { /* ссылка недоступна */ }
  const boot = (read(join(root, 'sys', 'kernel', 'random', 'boot_id')) || '').trim();
  return {
    pid,
    ppid,
    comm: stat.slice(open + 1, close),
    argv: cmdline ? cmdline.replace(/\0$/, '').split('\0') : [],
    exe,
    started,
    boot,
  };
}

// От pid вверх по родителям. Петля (битая таблица, гонка с переиспользованием pid)
// и слишком длинная цепочка обрываются, а не виснут.
export function ancestors(pid, of) {
  const out = [];
  const seen = new Set();
  let cur = pid;
  while (cur > 0 && !seen.has(cur) && out.length < 256) {
    seen.add(cur);
    const p = of(cur);
    if (!p) break;
    out.push(p);
    cur = p.ppid;
  }
  return out;
}

// Пустой boot ничего не доказывает (загрузку не прочли), поэтому совпадением не считается.
export function sameProcess(member, of) {
  if (!member || !Number.isInteger(member.pid) || !member.boot) return false;
  const p = of(member.pid);
  return Boolean(p) && p.started === member.pidStarted && p.boot === member.boot;
}
