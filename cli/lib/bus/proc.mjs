// Процессы глазами шины: кто это, кто его родитель и тот ли это процесс,
// что был при записи участника. Всё читается из /proc; корень подменяется в тестах.
import { existsSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };

// Ответ procOf «не узнали»: stat не прочитать или не разобрать, или нет самого /proc. null значит, что
// процесса нет. Значение ложное: кто спрашивает только «жив ли», видит его как null. Заменять его на null
// нельзя, иначе processState примет ошибку чтения за конец процесса.
export const PROC_UNKNOWN = false;

// Загрузка прочитана целиком: непустая строка без пробелов по краям. procOf её обрезает, поэтому иная
// не совпала бы ни с одним чтением.
export const isFullBoot = (boot) => typeof boot === 'string' && boot !== '' && boot === boot.trim();

// Процесс прочитан целиком: pid, время запуска и загрузка (isFullBoot).
export const isFullProc = (p) => Boolean(p) && Number.isInteger(p.pid) && Number.isFinite(p.started) && isFullBoot(p.boot);

// Ответы procOf, времени запуска в которых верить нельзя: stat обрезан (ядро заканчивает его переводом строки)
// или время - не целое число. Обрезанное время похоже на другое. Это знает только processState:
// сам объект и остальные вызовы прежние.
const doubtful = new WeakSet();

// Поле started - 22-е поле stat (тики от загрузки), boot - id загрузки: pid
// переиспользуются, и только пара (started, boot) отличает тот же процесс от нового.
// Тот же источник и тот же смысл, что у meta.json от хука состояния.
export function procOf(pid, root = '/proc') {
  // pid склеивается в путь, поэтому только целое положительное число.
  if (!Number.isInteger(pid) || pid <= 0) return null;
  let stat;
  try {
    stat = readFileSync(join(root, String(pid), 'stat'), 'utf8');
  } catch (e) {
    // ESRCH: процесс закончился между открытием и чтением. Файла нет и тогда, когда /proc не смонтирован:
    // его каталог остаётся, но пустой. self есть в любом смонтированном /proc, даже с subset=pid. В /proc
    // чужого пространства pid, где нас не видно, ссылка self никуда не ведёт: там ENOENT тоже ничего не доказывает.
    const gone = (e.code === 'ENOENT' || e.code === 'ESRCH') && existsSync(join(root, 'self'));
    return gone ? null : PROC_UNKNOWN;
  }
  // comm стоит во втором поле в скобках и может содержать пробелы и скобки:
  // режем по ПОСЛЕДНЕЙ «)», а не по номеру поля.
  const open = stat.indexOf('(');
  const close = stat.lastIndexOf(')');
  if (open < 0 || close < open) return PROC_UNKNOWN;
  const rest = stat.slice(close + 1).trim().split(/\s+/); // с 3-го поля: rest[0] - state
  const ppid = Number(rest[1]);
  const started = Number(rest[19]);
  if (!Number.isInteger(ppid) || !Number.isFinite(started)) return PROC_UNKNOWN;
  const cmdline = read(join(root, String(pid), 'cmdline'));
  let exe = null;
  try { exe = readlinkSync(join(root, String(pid), 'exe')); } catch { /* ссылка недоступна */ }
  const boot = (read(join(root, 'sys', 'kernel', 'random', 'boot_id')) || '').trim();
  const proc = {
    pid,
    ppid,
    comm: stat.slice(open + 1, close),
    argv: cmdline ? cmdline.replace(/\0$/, '').split('\0') : [],
    exe,
    started,
    boot,
  };
  if (!stat.endsWith('\n') || !/^\d+$/.test(rest[19])) doubtful.add(proc);
  return proc;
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

// Что с процессом участника: 'alive', 'gone' или 'unknown'. Нужно там, где по ответу «закрыт» удаляют ящик или
// отдают имя. Для остальных «не узнали» - это «не жив», им хватает sameProcess.
// 'gone' нужно доказать: процесса нет, либо прочитано другое время запуска или другая загрузка. cmdline и exe
// ничего не решают. Запись без pid, времени запуска или загрузки живой не бывает.
export function processState(member, of) {
  if (!Number.isInteger(member.pid) || !Number.isFinite(member.pidStarted)) return 'gone';
  if (typeof member.boot !== 'string' || member.boot === '') return 'gone';
  // Пустая и обрезанная загрузки - начало той, что в записи, и ничего не доказывают.
  const otherBoot = (boot) => typeof boot === 'string' && !member.boot.startsWith(boot);
  const p = of(member.pid);
  if (p === PROC_UNKNOWN || doubtful.has(p)) {
    // Времени запуска нет, доказать может только загрузка. Она общая, её знает и наш собственный процесс.
    return otherBoot((p || of(process.pid))?.boot) ? 'gone' : 'unknown';
  }
  if (!p || p.started !== member.pidStarted || otherBoot(p.boot)) return 'gone';
  return p.boot === member.boot ? 'alive' : 'unknown';
}
