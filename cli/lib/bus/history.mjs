// Дневной архив принятых пир-писем шины для `ccfzf --messages`.
// Формат строки: {id, src, dst, at, srcName, dstName, body}, права каталога 0700, файлов 0600.
// Запись строго fail-open: сбой архива не должен ломать отправку или доставку писем.
import {
  openSync, fchmodSync, writeSync, closeSync, unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { ensureDir, journal, listDir } from './store.mjs';
import { errorMessage } from './render.mjs';

export const HISTORY_DAYS = 15;
const DAY_MS = 86400 * 1000;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

export const historyDir = (bus) => join(bus.dir, 'history');

// Записать одно принятое пир-письмо в <bus.dir>/history/<UTC YYYY-MM-DD>.jsonl.
// Уведомления шины (notice: true, from: null) в историю не попадают.
export function recordHistory(bus, letter, recipientId, recipientName, tsMs) {
  if (letter?.notice === true) return;
  if (typeof letter?.id !== 'string' || !letter.id) return;
  if (typeof letter?.from?.id !== 'string' || !letter.from.id) return;
  if (typeof recipientId !== 'string' || !recipientId) return;
  if (typeof letter?.body !== 'string') return;
  if (!Number.isFinite(tsMs)) return;

  let fd = null;
  try {
    const day = new Date(tsMs).toISOString().slice(0, 10);
    const entry = {
      id: letter.id,
      src: letter.from.id,
      dst: recipientId,
      at: tsMs / 1000,
      srcName: typeof letter.from.name === 'string' ? letter.from.name : '',
      dstName: typeof recipientName === 'string' ? recipientName : '',
      body: letter.body,
    };
    const dir = historyDir(bus);
    ensureDir(dir);
    fd = openSync(join(dir, `${day}.jsonl`), 'a', 0o600);
    fchmodSync(fd, 0o600);
    // Один writeSync в режиме append: параллельные отправители не перемешивают строки.
    writeSync(fd, Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8'));
  } catch (e) {
    journal(bus, { ev: 'history-failed', error: errorMessage(e) });
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* уже закрыт */ } }
  }
}

// Удалить дневные файлы истории строго старше HISTORY_DAYS дней от bus.now().
export function pruneHistory(bus) {
  const cutoff = new Date(bus.now() - HISTORY_DAYS * DAY_MS).toISOString().slice(0, 10);
  const dir = historyDir(bus);
  let removed = 0;
  for (const name of listDir(bus, dir, { strict: false })) {
    const m = DAY_FILE.exec(name);
    if (!m || m[1] >= cutoff) continue;
    try {
      unlinkSync(join(dir, name));
      removed += 1;
    } catch (e) {
      if (e.code !== 'ENOENT') journal(bus, { ev: 'history-failed', error: errorMessage(e) });
    }
  }
  return removed;
}
