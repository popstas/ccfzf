// Файлы шины: каталог, id, атомарная запись JSON, журнал и блокировки.
// Каталоги 0700, файлы 0600 - письма читает только владелец.
import {
  openSync, closeSync, writeSync, writeFileSync, mkdirSync, chmodSync, fchmodSync, renameSync, unlinkSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readJson } from '../sources.mjs';

export { readJson };

export function busDir(env = process.env) {
  return env.CCFZF_BUS_DIR || join(env.HOME || homedir(), '.ccfzf', 'bus');
}

// id попадает в пути файлов, поэтому только безопасный алфавит (и без `$`-сюрпризов с \n).
export function checkId(id) {
  if (typeof id !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z_-]{5,127}$/.test(id)) throw new Error('bad id');
  return id;
}

// mkdir -p с режимом 0700. umask может отрезать биты (например, 0277 лишает владельца
// записи), поэтому каталоги создаются по одному и сразу получают chmod - иначе следующий
// уровень не создать. Уже существующие каталоги не трогаем.
export function ensureDir(dir) {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if (e.code === 'EEXIST') return;
    if (e.code !== 'ENOENT' || dirname(dir) === dir) throw e;
    ensureDir(dirname(dir));
    try { mkdirSync(dir, { mode: 0o700 }); } catch (e2) { if (e2.code === 'EEXIST') return; throw e2; }
  }
  chmodSync(dir, 0o700);
}

// Временный файл рядом и rename: читатель не увидит половину записи.
export function writeJson(file, obj) {
  ensureDir(dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    fchmodSync(fd, 0o600);
    // writeFileSync пишет до конца или бросает: одиночный writeSync мог записать часть
    // данных молча, и усечённый файл заменил бы целый.
    writeFileSync(fd, JSON.stringify(obj));
    closeSync(fd);
    fd = null;
    renameSync(tmp, file);
  } catch (e) {
    if (fd !== null) { try { closeSync(fd); } catch { /* уже закрыт */ } }
    try { unlinkSync(tmp); } catch { /* временного файла нет */ }
    throw e;
  }
}

// Журнал без текста писем. Пишут сразу несколько процессов: строка уходит одним
// write в режиме append, поэтому не перемешивается. Сбой журнала не должен ломать доставку.
export function journal(bus, entry) {
  let fd = null;
  try {
    const line = `${JSON.stringify({ t: bus.now(), ...entry })}\n`;
    ensureDir(bus.dir);
    fd = openSync(join(bus.dir, 'journal.jsonl'), 'a', 0o600);
    fchmodSync(fd, 0o600);
    writeSync(fd, line);
  } catch { /* журнал вторичен */ } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* уже закрыт */ } }
  }
}

// Код выхода flock, когда блокировку не получили (срок или -n). Свой, чтобы не путать
// с общим «1», который flock отдаёт и при других сбоях.
const BUSY = 200;

// Имя блокировки содержит id и названия инструментов - наружу из locks/ оно выйти не должно.
function lockPath(bus, name) {
  if (typeof name !== 'string' || !/^[0-9A-Za-z_][0-9A-Za-z._-]*$/.test(name)) throw new Error('bad lock name');
  return join(bus.dir, 'locks', `${name}.lock`);
}

// Файл блокировки не удаляют никогда: блокировка принадлежит открытому файлу,
// её снимает closeSync или смерть процесса. Удалить файл значило бы дать двоим
// держать «одну» блокировку на разных inode.
function openLock(bus, name) {
  const file = lockPath(bus, name);
  ensureDir(dirname(file));
  const fd = openSync(file, 'a', 0o600);
  try { fchmodSync(fd, 0o600); } catch (e) { closeSync(fd); throw e; }
  return fd;
}

const flockArgs = (extra) => ['-x', '-E', String(BUSY), ...extra, '3'];

function flockFailure(what) {
  return new Error(`flock failed: ${what}`);
}

// Ждём блокировку не блокируя event loop: иначе второй withLock того же имени
// в этом процессе не дал бы первому дойти до освобождения.
function lockAsync(fd, waitMs) {
  const sec = (Math.max(waitMs, 1) / 1000).toFixed(3);
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn('flock', flockArgs(['-w', sec]), { stdio: ['ignore', 'ignore', 'pipe', fd] });
    } catch (e) {
      reject(flockFailure(e.message));
      return;
    }
    let err = '';
    let done = false;
    const finish = (fn, v) => { if (!done) { done = true; fn(v); } };
    // Слушатели - до любых обращений к child: при EMFILE node отдаёт ребёнка без stderr
    // и шлёт error позже; без слушателя это необработанное событие и падение процесса.
    child.on('error', (e) => finish(reject, flockFailure(e.message)));
    child.on('close', (code, signal) => {
      if (code === 0) finish(resolve);
      else if (code === BUSY) finish(reject, new Error('lock timeout'));
      else finish(reject, flockFailure(signal ? `killed by ${signal}` : `exit code ${code}${err.trim() ? `: ${err.trim()}` : ''}`));
    });
    child.stderr?.on('data', (d) => { if (err.length < 1024) err += d; });
  });
}

export async function withLock(bus, name, fn, { waitMs = 10000 } = {}) {
  const fd = openLock(bus, name);
  try {
    await lockAsync(fd, waitMs);
    return await fn();
  } finally {
    closeSync(fd);
  }
}

// Без ожидания: функция снятия или null, если блокировка занята.
export function tryLock(bus, name) {
  const fd = openLock(bus, name);
  let r;
  try {
    r = spawnSync('flock', flockArgs(['-n']), { stdio: ['ignore', 'ignore', 'pipe', fd], encoding: 'utf8' });
  } catch (e) {
    closeSync(fd);
    throw flockFailure(e.message);
  }
  if (r.status === 0) {
    let open = true;
    return () => { if (open) { open = false; closeSync(fd); } };
  }
  closeSync(fd);
  if (r.status === BUSY) return null;
  const why = r.error ? r.error.message
    : r.signal ? `killed by ${r.signal}`
      : `exit code ${r.status}${String(r.stderr || '').trim() ? `: ${String(r.stderr).trim()}` : ''}`;
  throw flockFailure(why);
}
