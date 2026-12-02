// Сроки ответа: отправитель ждёт ответа на письмо до срока. Запись - файл expect/<id письма>.json.
// Все изменения идут под блокировкой `expect` (последней в порядке захвата). Читает dueExpects
// без блокировки: запись пишется атомарно, поэтому он видит либо старую, либо новую.
import { rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkId, writeJson, withLock, readChecked, listDir, HELD,
} from './store.mjs';

const dirOf = (bus) => join(bus.dir, 'expect');
const fileOf = (bus, msgId) => join(dirOf(bus), `${checkId(msgId)}.json`);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Форма записи. msgId обязан совпасть с именем файла.
function isExpect(v, msgId) {
  return isObject(v) && v.msgId === msgId && typeof v.owner === 'string'
    && Number.isFinite(v.dueAt) && Number.isFinite(v.minutes)
    && Array.isArray(v.waiting)
    && v.waiting.every((w) => isObject(w) && Array.isArray(w.ids) && w.ids.every((i) => typeof i === 'string'));
}

// lock: HELD (блокировка expect уже взята) или 'expect' (читатель без блокировки).
function readExpect(bus, msgId, lock) {
  return readChecked(bus, fileOf(bus, msgId), (v) => isExpect(v, msgId), lock);
}

// Все файлы `<id>.json` каталога с результатом чтения каждого (остальное: .tmp, .bad, чужое - не запись).
// Нельзя перечислить каталог: меняющий состояние (HELD) получает исключение, читатель - пусто и строку в журнале.
function scan(bus, lock) {
  const out = [];
  for (const name of listDir(bus, dirOf(bus), { strict: lock === HELD })) {
    if (!name.endsWith('.json')) continue;
    let msgId;
    try { msgId = checkId(name.slice(0, -5)); } catch { continue; }
    out.push({ msgId, r: readExpect(bus, msgId, lock) });
  }
  return out;
}

const listExpects = (bus, lock) => scan(bus, lock).filter(({ r }) => r.ok).map(({ r }) => r.value);

// Ошибки чтения, после которых запись пропускаем: это про сам файл (права, ввод-вывод, не файл, петля),
// и один такой файл не должен останавливать перенос и удаление остальных. Всё прочее (например,
// нехватка дескрипторов) может пройти при повторе: остальное доделываем и сообщаем вызывающему.
const SKIPPABLE = new Set(['EACCES', 'EPERM', 'EIO', 'EISDIR', 'ELOOP']);

// Записи под блокировкой, по одной. Пропускаемые ошибки уже в журнале (readChecked); прочие
// собираем и бросаем после обработки всех остальных.
function eachOwned(bus, fn) {
  let failed = null;
  for (const { msgId, r } of scan(bus, HELD)) {
    if (r.ok) fn(r.value);
    else if (r.why === 'error' && !SKIPPABLE.has(r.code)) failed ??= `${msgId}: ${r.code}`;
  }
  if (failed) throw new Error(`expect read failed: ${failed}`);
}

// Один получатель - одна запись в waiting: снять ответ можно с каждого отдельно.
export async function expectReply(bus, {
  msgId, owner, recipients, minutes,
}) {
  checkId(msgId);
  checkId(owner);
  if (!Array.isArray(recipients) || recipients.length === 0) throw new Error('no recipients');
  const ids = [...new Set(recipients.map((r) => checkId(r)))];
  if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('bad minutes');
  return withLock(bus, 'expect', () => {
    writeJson(fileOf(bus, msgId), {
      msgId, owner, waiting: ids.map((id) => ({ ids: [id] })), dueAt: bus.now() + minutes * 60000, minutes,
    });
  });
}

// Ответ снимает автора письма из ожидания по replyTo. `to` не смотрим: после смены id ответ
// может прийти на любой из двух адресов, и срок снимается в обоих случаях.
// Уведомление шины (from === null) и письмо без replyTo ничего не снимают.
export async function replied(bus, letter) {
  let msgId;
  let author;
  try {
    if (!letter || letter.from == null) return false;
    msgId = checkId(letter.replyTo);
    author = checkId(letter.from.id);
  } catch { return false; }
  return withLock(bus, 'expect', () => {
    const r = readExpect(bus, msgId, HELD); // нечитаемую запись оставляем: ошибка уже в журнале
    if (!r.ok) return false;
    const e = r.value;
    const waiting = e.waiting.filter((w) => !w.ids.includes(author));
    if (waiting.length === e.waiting.length) return false;
    if (waiting.length === 0) rmSync(fileOf(bus, msgId), { force: true });
    else writeJson(fileOf(bus, msgId), { ...e, waiting });
    return true;
  });
}

// Наступившие сроки владельца, самый ранний первым. Без блокировки.
export function dueExpects(bus, owner) {
  const now = bus.now();
  return listExpects(bus, 'expect')
    .filter((e) => e.owner === owner && e.dueAt <= now)
    .sort((a, b) => (a.dueAt - b.dueAt) || (a.msgId < b.msgId ? -1 : 1));
}

// Удалить записи сроков, о которых уже сообщили: [{msgId, owner, dueAt}] - какими они были при чтении.
// Под одним захватом expect. Удаляем, только если запись та же (msgId, owner и dueAt): ответ мог её снять,
// перенос - поменять владельца, новая отправка с тем же id - срок. Пропавший файл удалённым не считается.
// Сбой одной записи не мешает остальным. Все id проверяются до первого удаления. Итог - что удалено на
// самом деле и какие были сбои: {deleted: [msgId], errors: [{msgId, error}]}.
export async function dropExpects(bus, expects, { waitMs } = {}) {
  if (!Array.isArray(expects)) throw new Error('bad id');
  const files = expects.map((e) => ({ ...e, file: fileOf(bus, e?.msgId) }));
  return withLock(bus, 'expect', () => {
    const deleted = [];
    const errors = [];
    for (const { msgId, owner, dueAt, file } of files) {
      try {
        const r = readExpect(bus, msgId, HELD);
        if (r.why === 'error') throw new Error(`expect unreadable: ${msgId}: ${r.code}`);
        if (!r.ok || r.value.owner !== owner || r.value.dueAt !== dueAt) continue;
        unlinkSync(file);
        deleted.push(msgId);
      } catch (error) {
        if (error.code !== 'ENOENT') errors.push({ msgId, error });
      }
    }
    return { deleted, errors };
  }, { waitMs });
}

// Id сменился: ожидания переходят к новому владельцу, а если старый id ждали как получателя,
// к нему добавляется новый: ответ придёт уже с нового адреса. Повтор безопасен.
export async function moveExpect(bus, oldId, newId) {
  checkId(oldId);
  checkId(newId);
  if (oldId === newId) return;
  return withLock(bus, 'expect', () => {
    eachOwned(bus, (e) => {
      const owned = e.owner === oldId;
      let touched = owned;
      const waiting = e.waiting.map((w) => {
        if (!w.ids.includes(oldId) || w.ids.includes(newId)) return w;
        touched = true;
        return { ...w, ids: [...w.ids, newId] };
      });
      if (touched) writeJson(fileOf(bus, e.msgId), { ...e, owner: owned ? newId : e.owner, waiting });
    });
  });
}

// Только ожидания самого участника. Чужие ожидания ответа от него остаются: их владелец
// сам увидит срок.
export async function removeOwned(bus, owner) {
  checkId(owner);
  return withLock(bus, 'expect', () => {
    eachOwned(bus, (e) => { if (e.owner === owner) rmSync(fileOf(bus, e.msgId), { force: true }); });
  });
}
