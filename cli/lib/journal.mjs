// Запись строки JSONL в журнал статистики (~/.ccfzf/stats/*.jsonl) под flock на `<журнал>.lock` - тем же файлом
// блокировки, что берёт Python-хук (hooks/decisions.py: Lock). Строка и разделитель - одним O_APPEND-write:
// если предыдущий писатель оборвался на полстроке (нет `\n` в конце), перед строкой идёт `\n`, и новая строка не
// склеивается с обрывком. Проверка последнего байта и запись - внутри блокировки: между ними другой писатель не
// успеет дописать свою строку. Не бросает: возвращает { ok: true } или { ok: false, warning }.
import { spawn } from 'node:child_process';
import { closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

export const JOURNAL_LOCK_WAIT_MS = 5000;

// flock(1) держит блокировку на открытом fd файла `.lock`; сняется закрытием fd. Ждём не блокируя event loop.
export function flockFd(fd, waitMs) {
  const sec = (Math.max(waitMs, 1) / 1000).toFixed(3);
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn('flock', ['-x', '-E', '200', '-w', sec, '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
    } catch (e) { reject(new Error(`flock failed: ${e.message}`)); return; }
    let err = '';
    // Нет flock(1) в PATH (не Linux, урезанный PATH) - пишем без блокировки: журнал дедуплицируется на чтении,
    // а потеря строки хуже редкого дубля. Прочие сбои flock и занятая блокировка - предупреждение, строки нет.
    child.on('error', (e) => (e.code === 'ENOENT' ? resolve() : reject(new Error(`flock failed: ${e.message}`))));
    child.stderr?.on('data', (d) => { if (err.length < 512) err += d; });
    child.on('close', (code, signal) => {
      if (code === 0) resolve();
      else if (code === 200) reject(new Error('lock busy'));
      else reject(new Error(`flock failed: ${signal ? `killed by ${signal}` : `exit ${code}`}${err.trim() ? `: ${err.trim()}` : ''}`));
    });
  });
}

// Файл журнала и блокировки - обычные файлы (или ещё не существуют): open() на FIFO вешает вызывающего до появления
// читателя, а ревью уже закончено и ждёт только запись строки.
function regularOrMissing(path) {
  try {
    if (!lstatSync(path).isFile()) throw Object.assign(new Error('not a regular file'), { code: 'ENOTREG' });
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

export async function appendJsonl(file, rows, { waitMs = JOURNAL_LOCK_WAIT_MS } = {}) {
  if (!file) return { ok: false, warning: 'journal is off (the path is empty)' };
  const list = Array.isArray(rows) ? rows : [rows];
  let lockFd;
  let fd;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    regularOrMissing(file);
    regularOrMissing(`${file}.lock`);
    lockFd = openSync(`${file}.lock`, 'a', 0o600);
    try { fchmodSync(lockFd, 0o600); } catch { /* чужой файл блокировки: открыт - значит, блокировка работает */ }
    await flockFd(lockFd, waitMs);
    fd = openSync(file, 'a+', 0o600);
    const size = fstatSync(fd).size;
    let lead = '';
    if (size > 0) {
      const b = Buffer.alloc(1);
      readSync(fd, b, 0, 1, size - 1);
      if (b[0] !== 0x0a) lead = '\n';
    }
    // Короткая запись (write вернул меньше байт) - дописываем остаток под той же блокировкой; 0 байт - сбой.
    const buf = Buffer.from(lead + list.map((r) => `${JSON.stringify(r)}\n`).join(''));
    let off = 0;
    while (off < buf.length) {
      const n = writeSync(fd, buf, off, buf.length - off);
      if (!(n > 0)) throw new Error(`short write: ${off} of ${buf.length} bytes`);
      off += n;
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, warning: `journal not written (${file}): ${e.code ?? e.message}` };
  } finally {
    for (const f of [fd, lockFd]) if (f !== undefined) try { closeSync(f); } catch { /* запись уже ушла или не ушла - итог выше */ }
  }
}
