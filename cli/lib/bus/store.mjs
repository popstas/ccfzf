// Файлы шины: каталог, id, атомарная запись JSON, журнал и блокировки.
// Каталоги 0700, файлы 0600 - письма читает только владелец.
import {
  openSync, closeSync, readSync, writeSync, writeFileSync, fsyncSync, mkdirSync, chmodSync, fchmodSync, fstatSync, renameSync, unlinkSync,
  readFileSync, existsSync, readdirSync, statSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { join, dirname, relative } from 'node:path';
import { randomBytes } from 'node:crypto';
import { paths, readJson } from '../sources.mjs';
import { errorMessage } from './render.mjs';

export { readJson };

export function busDir(env = process.env) {
  return paths(env).busDir;
}

// Объект JSON: не null и не массив.
export const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Закрыть файл, если открыт; ошибку закрытия глотаем (уже закрыт).
function quietClose(fd) {
  if (fd !== null) { try { closeSync(fd); } catch { /* уже закрыт */ } }
}

// id попадает в пути файлов, поэтому только безопасный алфавит (и без `$`-сюрпризов с \n).
export function checkId(id) {
  if (typeof id !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z_-]{5,127}$/.test(id)) throw new Error('bad id');
  return id;
}

// Пути записей. Оба модуля шины (участники и ящики) берут их отсюда, чтобы не импортировать друг друга.
// id попадает в путь, поэтому каждый проходит checkId.
export const memberFile = (bus, id) => join(bus.dir, 'members', `${checkId(id)}.json`);
export const mailDir = (bus, id) => join(bus.dir, 'mail', checkId(id));
// Запись приёмника участника: {pid, pidStarted, boot} процесса самого приёмника.
export const waiterFile = (bus, id) => join(bus.dir, 'waiters', `${checkId(id)}.json`);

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
// fsync: true (только записи участников) - сбросить временный файл на диск до rename. Ошибка fsync - это
// ошибка записи: rename не будет. Каталог после rename сбрасывает вызывающий (syncDir).
export function writeJson(file, obj, { fsync = false } = {}) {
  writeText(file, JSON.stringify(obj), { fsync });
}

// Строки текстом, по строке на элемент, той же атомарной записью.
export function writeLines(file, lines) {
  writeText(file, lines.map((l) => `${l}\n`).join(''));
}

export function writeText(file, data, { fsync = false } = {}) {
  ensureDir(dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    fchmodSync(fd, 0o600);
    // writeFileSync пишет до конца или бросает: одиночный writeSync мог записать часть
    // данных молча, и усечённый файл заменил бы целый.
    writeFileSync(fd, data);
    if (fsync) fsyncSync(fd);
    // fd обнуляем до close: Linux освобождает номер даже при ошибке закрытия, и второй close
    // закрыл бы чужой файл. Ошибка закрытия остаётся ошибкой: данные могли не записаться.
    const done = fd;
    fd = null;
    closeSync(done);
    renameSync(tmp, file);
  } catch (e) {
    quietClose(fd);
    try { unlinkSync(tmp); } catch { /* временного файла нет */ }
    throw e;
  }
}

// Сбросить каталог на диск после rename или удаления в нём. Файл уже заменён или удалён, поэтому ничего не
// бросает: ошибка открытия, fsync или закрытия (или файловая система этого не умеет) - одна строка журнала
// с кодом первой ошибки. Каталога нет (ENOENT) - сбрасывать нечего, строки тоже нет.
export function syncDir(bus, dir) {
  let fd;
  let failed = null;
  try {
    fd = openSync(dir, 'r');
  } catch (e) {
    if (e.code === 'ENOENT') return;
    failed = e;
  }
  if (fd !== undefined) {
    try { fsyncSync(fd); } catch (e) { failed = e; }
    // Закрываем один раз: после ошибки close этот номер уже мог достаться другому файлу.
    try { closeSync(fd); } catch (e) { failed ??= e; }
  }
  if (failed) journal(bus, { ev: 'fsync-failed', path: relative(bus.dir, dir), code: failed.code ?? 'unknown' });
}

// Шина с этим полем (Set) пишет одинаковую строку read-failed (тот же путь и код) один раз: её заводит
// тот, кто читает одни и те же файлы долго и часто (приёмник), на своей копии шины через Object.create.
export const READ_ONCE = Symbol('read-once');

// Журнал без текста писем. Пишут сразу несколько процессов: строка уходит одним
// write в режиме append, поэтому не перемешивается. Сбой журнала не должен ломать доставку.
export function journal(bus, entry) {
  const seen = bus[READ_ONCE];
  if (seen && entry.ev === 'read-failed') {
    const key = `${entry.path}\n${entry.code}`;
    if (seen.has(key)) return;
    seen.add(key);
  }
  let fd = null;
  try {
    const line = `${JSON.stringify({ t: bus.now(), ...entry })}\n`;
    ensureDir(bus.dir);
    fd = openSync(join(bus.dir, 'journal.jsonl'), 'a', 0o600);
    fchmodSync(fd, 0o600);
    writeSync(fd, line);
  } catch { /* журнал вторичен */ } finally {
    quietClose(fd);
  }
}

// Сколько конца журнала просматривает journalOnce.
const JOURNAL_TAIL = 65536;

// Есть ли такая строка в конце журнала. journal пишет время первым полем, поэтому остальные поля -
// это конец строки. Не смогли прочитать (кроме «журнала ещё нет») - отвечаем «есть»: иначе
// строка появлялась бы при каждом чтении.
function inJournalTail(bus, entry) {
  const end = `,${JSON.stringify(entry).slice(1)}`;
  let fd = null;
  try {
    fd = openSync(join(bus.dir, 'journal.jsonl'), 'r');
    const { size } = fstatSync(fd);
    const start = Math.max(0, size - JOURNAL_TAIL);
    const buf = Buffer.alloc(size - start);
    const read = readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8', 0, read).split('\n').some((line) => line.endsWith(end));
  } catch (e) {
    return e.code !== 'ENOENT';
  } finally {
    quietClose(fd);
  }
}

// Строка журнала о состоянии, которое видно при каждом чтении: пишем, только если её нет в конце
// журнала. Проверка и запись идут под блокировкой `lock` (или она уже взята - HELD), иначе два
// процесса написали бы по строке. Занята - не ждём, строку напишет следующее чтение.
// Если журнал вырос больше чем на JOURNAL_TAIL, а состояние осталось, строка появится ещё раз.
// Никогда не бросает: журнал вторичен.
export function journalOnce(bus, entry, lock) {
  try {
    if (inJournalTail(bus, entry)) return;
    if (lock === HELD) { journal(bus, entry); return; }
    const release = tryLock(bus, lock);
    if (!release) return;
    try {
      if (!inJournalTail(bus, entry)) journal(bus, entry);
    } finally {
      release();
    }
  } catch { /* нет flock или файла блокировки: чтение важнее */ }
}

// Список каталога. Нет каталога (ENOENT) - это пустой список, а любая другая ошибка - нет: «не смогли
// посмотреть» не то же самое, что «ничего нет». Читатель без блокировки пишет её в журнал и
// возвращает пусто, а тот, кто меняет состояние (strict), получает исключение и ничего не меняет.
export function listDir(bus, dir, { strict }) {
  try {
    return readdirSync(dir);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    if (strict) throw e;
    journal(bus, { ev: 'read-failed', path: relative(bus.dir, dir), code: e.code ?? 'unknown' });
    return [];
  }
}

// Записи каталога: read(id) для каждого файла `<id>.json` с годным id, в порядке каталога (остальные имена -
// .tmp, .bad, чужие - не записи). Что делать с нечитаемой записью, решает read. strict - как у listDir.
export function listRecords(bus, dir, read, { strict }) {
  const out = [];
  for (const name of listDir(bus, dir, { strict })) {
    if (!name.endsWith('.json')) continue;
    let id;
    try { id = checkId(name.slice(0, -5)); } catch { continue; }
    out.push(read(id));
  }
  return out;
}

// Есть ли путь. Только ENOENT и ENOTDIR значат «нет»: прав на каталог выше может не быть,
// и тогда ответ неизвестен, а не «нет».
export function present(path) {
  try {
    statSync(path);
    return true;
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false;
    throw e;
  }
}

// Один проход чтения. Исходы:
// - ok: целый файл нужной формы;
// - gone: файла нет (его подтвердили или перенесли), тихо, это норма;
// - error: прочитать не удалось (права, ввод-вывод), строка в журнале, файл не трогаем: он может быть целым;
// - bad: прочитали, но это не JSON (reason json) или не та форма (reason shape).
// Файлы не меняет. Напрямую её зовёт тот, кому нельзя ничего переименовывать; остальные - readChecked.
export function readOnce(bus, file, rel, valid) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { ok: false, why: 'gone' };
    journal(bus, { ev: 'read-failed', path: rel, code: e.code ?? 'unknown' });
    return { ok: false, why: 'error', code: e.code ?? 'unknown' };
  }
  let value;
  try { value = JSON.parse(text); } catch { value = undefined; }
  if (value !== undefined && valid(value)) return { ok: true, value };
  return { ok: false, why: 'bad', reason: value === undefined ? 'json' : 'shape' };
}

// Вызывающий уже держит блокировку, под которой лежит этот файл.
export const HELD = Symbol('held');

// Чтение файла шины, который обязан быть целым: письмо, ожидание. readJson для этого не годится,
// он прячет ошибки чтения. Битый файл переименовывается в `.bad` с одной строкой журнала (путь, без текста):
// он не мешает остальным и не разбирается заново на каждом чтении.
// `lock` обязателен и говорит, под чем это делается:
// - HELD: блокировка уже взята, файл не изменится, переименовываем сразу;
// - имя блокировки (читатель без блокировки): файл мог измениться после чтения, например перенос
//   положил на это место целое письмо. Поэтому берём блокировку без ожидания (порядок захвата не
//   нарушить), читаем файл ещё раз и переименовываем, только если он по-прежнему битый.
//   Блокировка занята - файл не трогаем и ничего не пишем: следующее чтение попробует снова.
// Возвращает {ok: true, value} или {ok: false, why: 'gone' | 'error' | 'bad'}.
export function readChecked(bus, file, valid, lock) {
  if (lock !== HELD && typeof lock !== 'string') throw new TypeError('readChecked: lock must be HELD or a lock name');
  const rel = relative(bus.dir, file);
  const first = readOnce(bus, file, rel, valid);
  if (first.why !== 'bad') return first;
  if (lock === HELD) {
    quarantine(bus, file, rel, first.reason);
    return { ok: false, why: 'bad' };
  }
  return quarantineLocked(bus, file, rel, valid, lock);
}

function quarantineLocked(bus, file, rel, valid, lock) {
  const bad = { ok: false, why: 'bad' };
  let release;
  try {
    release = tryLock(bus, lock);
  } catch (e) {
    // Нет flock или не открыть файл блокировки: читатель не должен падать, файл остаётся как есть.
    journal(bus, { ev: 'lock-failed', path: rel, error: errorMessage(e) });
    return bad;
  }
  if (!release) return bad;
  try {
    const again = readOnce(bus, file, rel, valid);
    if (again.why !== 'bad') return again; // стал целым, пропал или нечитаем: решает обычное правило
    quarantine(bus, file, rel, again.reason);
    return bad;
  } finally {
    release();
  }
}

// Старый `.bad` с тем же именем не затираем: в нём может быть другой испорченный файл.
function quarantine(bus, file, rel, why) {
  let target = `${file}.bad`;
  if (existsSync(target)) target = `${file}.${randomBytes(3).toString('hex')}.bad`;
  try {
    renameSync(file, target);
  } catch (e) {
    // Файл успел исчезнуть: его перенёс или удалил другой процесс, писать нечего.
    if (e.code === 'ENOENT') return;
    journal(bus, { ev: 'bad-file', path: rel, why, renamed: false });
    return;
  }
  journal(bus, { ev: 'bad-file', path: rel, why });
}

// Код выхода flock, когда блокировку не получили (срок или -n). Свой, чтобы не путать
// с общим «1», который flock отдаёт и при других сбоях.
const BUSY = 200;

// Имя блокировки содержит id и названия инструментов - наружу из locks/ оно выйти не должно.
function lockPath(bus, name) {
  if (typeof name !== 'string' || !/^[0-9A-Za-z_][0-9A-Za-z._-]*$/.test(name)) throw new Error('bad lock name');
  return join(bus.dir, 'locks', `${name}.lock`);
}

// Закрыть файл блокировки. Ошибка закрытия никогда не заменяет итог и не бросается: к этому
// моменту результат или ошибка вызывающего уже есть. Пишем одну строку журнала (путь и причина,
// без текста писем). Второй close по тому же номеру нельзя: он мог достаться другому файлу.
function closeLock(bus, name, fd) {
  try {
    closeSync(fd);
  } catch (e) {
    journal(bus, {
      ev: 'lock-failed', path: relative(bus.dir, lockPath(bus, name)), error: errorMessage(e), op: 'close',
    });
  }
}

// Файл блокировки не удаляют никогда: блокировка принадлежит открытому файлу,
// её снимает closeSync или смерть процесса. Удалить файл значило бы дать двоим
// держать «одну» блокировку на разных inode.
function openLock(bus, name) {
  const file = lockPath(bus, name);
  ensureDir(dirname(file));
  const fd = openSync(file, 'a', 0o600);
  try { fchmodSync(fd, 0o600); } catch (e) { closeLock(bus, name, fd); throw e; }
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
      else finish(reject, flockFailure(flockExit(code, signal, err)));
    });
    child.stderr?.on('data', (d) => { if (err.length < 1024) err += d; });
  });
}

// Причина сбоя flock по его выходу: сигнал или код со stderr.
function flockExit(code, signal, stderr) {
  if (signal) return `killed by ${signal}`;
  return `exit code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ''}`;
}

// Сколько withLock ждёт блокировку, когда вызывающий срок не задал. CCFZF_BUS_LOCK_WAIT_MS из окружения
// шины (целое > 0, мс) - только для тестов: настоящий срок 10 с они ждали бы честно.
export const LOCK_WAIT_MS = 10000;
export function lockWaitMs(bus) {
  const raw = bus?.env?.CCFZF_BUS_LOCK_WAIT_MS;
  const ms = typeof raw === 'string' && /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(ms) && ms > 0 ? ms : LOCK_WAIT_MS;
}

export async function withLock(bus, name, fn, { waitMs = lockWaitMs(bus) } = {}) {
  const fd = openLock(bus, name);
  try {
    await lockAsync(fd, waitMs);
    return await fn();
  } finally {
    closeLock(bus, name, fd);
  }
}

// Без ожидания: функция снятия или null, если блокировка занята.
// Ошибка закрытия не заменяет итог (BUSY, сбой flock, снятие), а снятие второй раз ничего не закрывает.
export function tryLock(bus, name) {
  const fd = openLock(bus, name);
  let r;
  try {
    r = spawnSync('flock', flockArgs(['-n']), { stdio: ['ignore', 'ignore', 'pipe', fd], encoding: 'utf8' });
  } catch (e) {
    closeLock(bus, name, fd);
    throw flockFailure(e.message);
  }
  if (r.status === 0) {
    let open = true;
    return () => { if (open) { open = false; closeLock(bus, name, fd); } };
  }
  closeLock(bus, name, fd);
  if (r.status === BUSY) return null;
  throw flockFailure(r.error ? r.error.message : flockExit(r.status, r.signal, String(r.stderr || '')));
}
