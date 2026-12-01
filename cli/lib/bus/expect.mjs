// Сроки ответа: отправитель ждёт ответа на письмо до срока. Запись - файл expect/<id письма>.json.
// Все изменения идут под блокировкой `expect` (последней в порядке захвата). Читает dueExpects
// без блокировки: запись пишется атомарно, поэтому он видит либо старую, либо новую.
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkId, writeJson, withLock, readChecked,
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

function readExpect(bus, msgId) {
  const r = readChecked(bus, fileOf(bus, msgId), (v) => isExpect(v, msgId));
  return r.ok ? r.value : null;
}

// Все целые записи. Файлы вида `<id>.json` - остальное (.tmp, .bad, чужое) не запись.
function listExpects(bus) {
  let names;
  try { names = readdirSync(dirOf(bus)); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let msgId;
    try { msgId = checkId(name.slice(0, -5)); } catch { continue; }
    const e = readExpect(bus, msgId);
    if (e) out.push(e);
  }
  return out;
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
    const e = readExpect(bus, msgId);
    if (!e) return false;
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
  return listExpects(bus)
    .filter((e) => e.owner === owner && e.dueAt <= now)
    .sort((a, b) => (a.dueAt - b.dueAt) || (a.msgId < b.msgId ? -1 : 1));
}

export async function dropExpects(bus, msgIds) {
  if (!Array.isArray(msgIds)) throw new Error('bad id');
  const files = msgIds.map((m) => fileOf(bus, m)); // все id проверены до первого удаления
  return withLock(bus, 'expect', () => { for (const f of files) rmSync(f, { force: true }); });
}

// Id сменился: ожидания переходят к новому владельцу, а если старый id ждали как получателя,
// к нему добавляется новый: ответ придёт уже с нового адреса. Повтор безопасен.
export async function moveExpect(bus, oldId, newId) {
  checkId(oldId);
  checkId(newId);
  if (oldId === newId) return;
  return withLock(bus, 'expect', () => {
    for (const e of listExpects(bus)) {
      const owned = e.owner === oldId;
      let touched = owned;
      const waiting = e.waiting.map((w) => {
        if (!w.ids.includes(oldId) || w.ids.includes(newId)) return w;
        touched = true;
        return { ...w, ids: [...w.ids, newId] };
      });
      if (touched) writeJson(fileOf(bus, e.msgId), { ...e, owner: owned ? newId : e.owner, waiting });
    }
  });
}

// Только ожидания самого участника. Чужие ожидания ответа от него остаются: их владелец
// сам увидит срок.
export async function removeOwned(bus, owner) {
  checkId(owner);
  return withLock(bus, 'expect', () => {
    for (const e of listExpects(bus)) if (e.owner === owner) rmSync(fileOf(bus, e.msgId), { force: true });
  });
}
