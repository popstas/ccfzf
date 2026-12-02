// Записи о передаче: когда письмо отдавали получателю. Файл handed/<id получателя>/<id письма>.json,
// текста письма в нём нет. По ним шина после поздней смены id понимает, о каких письмах предупредить.
// Вызывающий уже держит `members`: сами функции её не берут, а других блокировок здесь не нужно.
import { createHash } from 'node:crypto';
import { rmSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkId, writeJson, journal, readChecked, listDir, HELD, isObject,
} from './store.mjs';
import { errorMessage } from './render.mjs';

// Запас к времени нового id: tool начинает ход не сразу после того, как принял письмо.
export const SLACK_MS = 30000;
const WEEK = 7 * 24 * 3600 * 1000;
// Предел времени, которое умеет Date: иначе текст предупреждения не собрать.
const DATE_MAX = 8.64e15;

const rootOf = (bus) => join(bus.dir, 'handed');
const dirOf = (bus, to) => join(rootOf(bus), checkId(to));
const fileOf = (bus, to, msgId) => join(dirOf(bus, to), `${checkId(msgId)}.json`);

const isTime = (v) => Number.isFinite(v) && Math.abs(v) <= DATE_MAX;

// Форма записи. msgId обязан совпасть с именем файла, иначе отправителю назвали бы чужое письмо.
function isHanded(v, msgId) {
  return isObject(v) && v.msgId === msgId
    && typeof v.from === 'string' && isTime(v.startedAt) && (v.handedAt === undefined || isTime(v.handedAt));
}

const readRecord = (bus, to, msgId) => readChecked(bus, fileOf(bus, to, msgId), (v) => isHanded(v, msgId), HELD);

// Целые записи одного получателя. Нечитаемая или битая запись уже в журнале и пропускается:
// она не должна мешать остальным. strict - нельзя перечислить каталог: исключение, а не «пусто».
function listRecords(bus, to, { strict }) {
  const out = [];
  for (const name of listDir(bus, dirOf(bus, to), { strict })) {
    if (!name.endsWith('.json')) continue;
    let msgId;
    try { msgId = checkId(name.slice(0, -5)); } catch { continue; }
    const r = readRecord(bus, to, msgId);
    if (r.ok) out.push(r.value);
  }
  return out;
}

// Перед каждым вызовом адаптера, в том числе повторным. Запись пишем заново, из прежней ничего не берём:
// - startedAt - время этой попытки. Срок хранения идёт от него, и с временем первой попытки
//   очистка удалила бы запись о недавней передаче;
// - handedAt прежней попытки убираем: новая могла уйти в невидимый тред, и старое время
//   вывело бы письмо из окна.
export function markStarted(bus, to, letter) {
  writeJson(fileOf(bus, to, letter.id), {
    msgId: letter.id, from: letter.from.id, startedAt: bus.now(),
  });
}

// После успеха. Записи нет - её удалил перенос, отправитель уже предупреждён: заново не создаём.
export function markHanded(bus, to, msgId) {
  const r = readRecord(bus, to, msgId);
  if (r.why === 'error') throw new Error(`handed record unreadable: ${r.code}`);
  if (r.ok) writeJson(fileOf(bus, to, msgId), { ...r.value, handedAt: bus.now() });
}

// Удаляет записи чужих получателей, которые выбрал `match`, и опустевший каталог. Сбой на одной записи
// или каталоге только в журнале: сломанный каталог одного участника не должен мешать остальным.
function sweep(bus, to, match) {
  for (const rec of listRecords(bus, to, { strict: false })) {
    if (!match(rec)) continue;
    try {
      rmSync(fileOf(bus, to, rec.msgId), { force: true });
    } catch (e) {
      journal(bus, { ev: 'handed-failed', id: to, error: errorMessage(e) });
    }
  }
  try { rmdirSync(dirOf(bus, to)); } catch { /* не пуст или уже удалён */ }
}

function sweepAll(bus, match) {
  for (const to of listDir(bus, rootOf(bus), { strict: true })) {
    try { checkId(to); } catch { continue; }
    sweep(bus, to, match);
  }
}

// Записи, где id - получатель, а при sender ещё и те, где он отправитель.
export function dropHanded(bus, id, { sender = true } = {}) {
  rmSync(dirOf(bus, id), { recursive: true, force: true });
  if (sender) sweepAll(bus, (rec) => rec.from === id);
}

// Запись живёт ровно 7 суток от startedAt, то есть от последней попытки, и удаляется, когда она старше.
export function pruneHanded(bus) {
  const now = bus.now();
  sweepAll(bus, (rec) => now - rec.startedAt > WEEK);
}

// Начало окна. Время нового id годится, только если оно между последней регистрацией старого id
// и началом хука и не в будущем. Иначе окно шире: лишнее предупреждение лучше пропущенного.
// Сравниваем только конечные числа: с NaN и undefined сравнения ложны, а строки JavaScript привёл бы к числу.
export function windowStart({
  switchedAt, registeredAt, at, now,
}) {
  const known = Number.isFinite(registeredAt) && Number.isFinite(at) && registeredAt <= at;
  if (!known) return { since: -Infinity, basis: 'all' };
  if (Number.isFinite(switchedAt) && Number.isFinite(now) && registeredAt <= switchedAt && switchedAt <= at && switchedAt <= now) {
    return { since: Math.max(registeredAt, switchedAt - SLACK_MS), basis: 'id' };
  }
  return { since: registeredAt, basis: 'registered' };
}

// Письма, о которых нельзя сказать, в какой тред они попали. Без handedAt - тоже в окне:
// после ошибки или сбоя неясно, принял ли tool письмо. Каталог не перечислить - исключение.
export function uncertain(bus, oldId, since) {
  return listRecords(bus, oldId, { strict: true })
    .filter((rec) => rec.handedAt === undefined || rec.handedAt >= since);
}

// Время письма в предупреждении: когда его приняли, а если это неизвестно - когда начали передавать.
export const handedTime = (rec) => rec.handedAt ?? rec.startedAt;

const sha256 = (lines) => createHash('sha256').update(lines.join('\n'));

// Id предупреждения: UUID из хеша. Письма те же - id тот же, и повтор регистрации после сбоя второго
// предупреждения не положит. Письма другие - id другой: иначе put оставил бы прежнее предупреждение,
// где новых писем нет. Список сортируем по кодам символов, на копии: время писем и порядок в тексте
// между попытками могут поменяться, а id не должен.
// Версия 5 и стандартный вариант - как у любого UUID, построенного из хеша.
export function noticeId(oldId, newId, sender, part, msgIds) {
  const list = sha256([...msgIds].sort()).digest('hex');
  const h = sha256([oldId, newId, sender, part, list]).digest().subarray(0, 16);
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.toString('hex');
  return [x.slice(0, 8), x.slice(8, 12), x.slice(12, 16), x.slice(16, 20), x.slice(20)].join('-');
}
