// Доставка и отправка писем. Порядок, блокировки, ack и журнал - здесь, а как передать письмо
// в tool, знает адаптер.
// Порядок захвата: deliver-* -> members -> box-* -> expect. Доставка держит deliver-* всё время
// вызова адаптера (до минуты), а members и box-* на время вызова всегда свободны.
import { randomUUID } from 'node:crypto';
import {
  withLock, journal, checkId, readJson, waiterFile,
} from './store.mjs';
import { sameProcess } from './proc.mjs';
import {
  busStopped, currentMember, getMember, isAlive, MEMBERS_UNREADABLE, prune, resolveMember, servedBy, visibleName,
} from './members.mjs';
import {
  LIMITS, put, peek, firstGroup, ackCopies, findLetter, moveBox,
} from './mailbox.mjs';
import { expectReply, moveExpect, replied } from './expect.mjs';
import { markStarted, markHanded } from './handed.mjs';
import { markExternalMail } from './mail-marks.mjs';
import { recordHistory } from './history.mjs';
import { recordBusDecision } from './bus-decisions.mjs';
import {
  cleanName, errorText, REASON_MAX,
} from './render.mjs';
import { renderFor } from '../from-head.mjs';

// Один вызов адаптера длится до 60 с, поэтому чужую доставку ждём дольше.
const DELIVER_WAIT_MS = 120000;
// Сколько блокировок доставки может взять один вызов. Каждая следующая нужна, только если
// участника тем временем стал обслуживать другой процесс.
const MAX_LOCKS = 5;

// Общие поля строк send, hand и reject. Текста письма здесь нет, только размер.
// У уведомления шины отправителя нет: from остаётся в строке и равно null.
export const aboutLetter = (letter) => ({
  msgId: letter.id,
  ...(letter.replyTo == null ? {} : { replyTo: letter.replyTo }),
  from: letter.from?.id ?? null,
  size: Buffer.byteLength(letter.body, 'utf8'),
});

// Процесс участника, если это тот же процесс, что при записи. Проверка и снимок - одно чтение.
function liveProc(bus, m) {
  let proc = null;
  const same = sameProcess(m, (pid) => { proc = bus.procOf(pid); return proc; });
  return same ? proc : null;
}

// Блокировка одна на процесс получателя, а не на id: у старого и нового id она общая.
const deliverLock = (m) => `deliver-${m.tool}-${m.pid}-${m.pidStarted}`;

// Что уже передавали в этой доставке: адрес вызова и письмо. Одного id письма мало: после смены id чужая
// копия уходит на новый адрес отдельным вызовом. На один адрес письмо второй раз не уходит. В id нет `/`.
const triedKey = (member, letter) => `${member.id}/${letter.id}`;

// Шаг под `members`: кому и что передать сейчас. Итог - одно из трёх:
// {letter, to, member, ...} - передать письмо (to - получатели всех его копий в этом ящике);
// {lock} - сначала взять эту блокировку; {reason?} - конец.
// `held` - имя блокировки доставки, которую вызывающий уже держит (null - никакой).
// Проверка шины - перед каждым письмом и раньше всего: до переноса, записи о передаче и вызова.
// Не прочитать участника уже после неё - то же самое, и здесь тоже ещё ничего не изменилось.
async function nextStep(bus, run, held) {
  if (busStopped(bus)) return { reason: MEMBERS_UNREADABLE };
  let member;
  try { member = currentMember(bus, run.id); } catch { return { reason: MEMBERS_UNREADABLE }; }
  if (!member) return { reason: 'not found' };
  if (member.id !== run.id) {
    // Id сменился: остаток старого ящика и ожидания идут за ним. Дальше те же правила для нового id.
    await moveBox(bus, run.id, member.id);
    await moveExpect(bus, run.id, member.id);
    run.id = member.id;
  }
  const adapter = bus.adapters?.[member.tool];
  if (adapter?.wake !== 'push') return { reason: 'cannot wake' };
  // Копии собираем здесь же, под members: состав группы, запись о передаче и id относятся к одному
  // моменту. Вызов адаптера на всю группу один, и попытка одна.
  const group = firstGroup(bus, member.id);
  if (!group) return {};
  const { letter, to } = group;
  if (!liveProc(bus, member)) return failed(bus, member, letter, 'process gone');
  const state = adapter.hookState?.(bus, member);
  if (state) {
    const token = await adapter.reserveWake(bus, member);
    return {
      reason: 'waiting for mail hook',
      wake: token ? () => adapter.wakeIdle(bus, member, letter, token) : null,
    };
  }
  // Процесс получателя другой (или это первый шаг): работать можно только под его блокировкой.
  const lock = deliverLock(member);
  if (lock !== held) return { lock };
  if (run.tried.has(triedKey(member, letter))) return { reason: 'letter already passed in this call' };
  const tracked = letter.notice !== true && typeof adapter.switchedAt === 'function';
  if (tracked) {
    try { markStarted(bus, member.id, letter); } catch (e) { return failed(bus, member, letter, errorText(e)); }
  }
  return {
    letter, to, member, adapter, tracked,
  };
}

function failed(bus, member, letter, reason) {
  journal(bus, {
    ev: 'hand', ...aboutLetter(letter), to: member.id, result: 'failed', reason,
  });
  return { reason };
}

// Вызов адаптера без members и box-*. Ответ, который не говорит ok: true, и исключение - это отказ.
// В сообщении об ошибке запуска бывает вся команда вместе с письмом, а причина идёт в журнал,
// поэтому текст письма из неё вырезаем.
async function callAdapter(bus, { adapter, member, letter }, render) {
  const proc = liveProc(bus, member);
  if (!proc) return { ok: false, reason: 'process gone' };
  const text = render(letter);
  let reason;
  try {
    const r = await adapter.deliver(member, text, { env: bus.env, proc, bus, letter });
    if (r?.ok === true) return { ok: true };
    reason = r?.reason;
  } catch (e) {
    reason = e?.message ?? e;
  }
  const safe = typeof reason === 'string' ? reason.replaceAll(text, '[letter]') : '';
  return { ok: false, reason: cleanName(safe, REASON_MAX) || 'delivery failed' };
}

// Подтвердить письмо, которое отдали на адрес id. Вызывать под `members`. to - получатели копий группы:
// её собрали до передачи и после не пересчитываем, потому что перенос мог смешать её с чужими копиями.
// - Ящик самого id: подтверждаем все копии, даже если нынешний id уже другой. Передавали на этот адрес,
//   поэтому получатели копий, которые пришли сюда во время передачи, тоже handed.
// - Все остальные ящики (нынешнего id и те, что нашёл поиск, например после настоящего resume):
//   подтверждаем только копии группы. Для остальных получателей этой передачи не было.
// По всем ящикам ищем, только если копии кого-то из группы нет в первых двух.
// Проверки шины здесь нет: письмо уже отдано, и без подтверждения оно ушло бы ещё раз. Дальше очередь
// остановит проверка перед следующим письмом. Нынешний id не прочитать - ящик самого id всё равно
// подтверждаем. Но копия могла остаться у нынешнего id, поэтому это сбой.
// Возвращает: handed - получатели копий из ящика id; deleted - удалённые на самом деле копии ({box, to});
// failures - сбои ack и неполный поиск ({box, error}): копия могла остаться.
async function ackHandedOver(bus, { id, letter, to }) {
  const deleted = [];
  const failures = [];
  const found = new Set();
  const ackIn = async (box, match) => {
    try {
      const r = await ackCopies(bus, box, letter, match);
      for (const recipient of r.to) found.add(recipient);
      for (const recipient of r.deleted) deleted.push({ box, to: recipient });
      if (r.error) failures.push({ box, error: r.error });
      return r.to;
    } catch (error) {
      failures.push({ box, error });
      return [];
    }
  };
  const inGroup = (recipient) => to.includes(recipient);
  let current = id;
  try { current = currentMember(bus, id)?.id ?? id; } catch (error) { failures.push({ box: id, error }); }
  const handed = await ackIn(id, () => true);
  if (current !== id) await ackIn(current, inGroup);
  const first = [id, current];
  for (const recipient of to.filter((x) => !found.has(x))) {
    const { boxes, unknown } = findLetter(bus, { id: letter.id, to: recipient }, first);
    if (unknown) failures.push({ box: id, error: new Error('mailbox search incomplete') });
    for (const box of boxes.filter((x) => !first.includes(x))) await ackIn(box, inGroup);
  }
  return { handed, deleted, failures };
}

// После успеха, под `members`. Получатели группы уже считаются handed, и сбой здесь этого не отменяет.
// Сбой записи о передаче не отменяет ack. Возвращает, удалось ли подтвердить.
async function confirm(bus, run, {
  member, letter, to, tracked,
}) {
  const fail = (kind, where, e) => journal(bus, {
    ev: kind, msgId: letter.id, to: where, error: errorText(e),
  });
  if (tracked) {
    try { markHanded(bus, member.id, letter.id); } catch (e) { fail('mark-failed', member.id, e); }
  }
  const { handed, failures } = await ackHandedOver(bus, { id: member.id, letter, to });
  addDelivered(run, letter.id, handed);
  for (const { box, error } of failures) fail('ack-failed', box, error);
  return failures.length === 0;
}

// Письма для send - это пары id и to: у копий всех получателей один id.
function addDelivered(run, id, to) {
  for (const recipient of to) run.delivered.push({ id, to: recipient });
}

// members могли не получить: письмо уже отдано, но осталось в ящике и придёт ещё раз с тем же id.
async function confirmLocked(bus, run, done, membersHeld = false) {
  try {
    if (membersHeld) return await confirm(bus, run, done);
    return await withLock(bus, 'members', () => confirm(bus, run, done));
  } catch (e) {
    journal(bus, {
      ev: 'ack-failed', msgId: done.letter.id, to: done.member.id, error: errorText(e),
    });
    return false;
  }
}

// Захват тот же, что у push. От снимка ящика до записи ответа и ack не отпускаем
// members: ни переезд копий, ни resume, ни send между пустым Stop и idle невозможны.
export async function claimHookMail(bus, member, select, emit) {
  const empty = { letters: [], idle: false };
  return withLock(bus, deliverLock(member), () => withLock(bus, 'members', async () => {
    if (busStopped(bus)) return empty;
    const proc = liveProc(bus, member);
    const current = proc && servedBy(bus, member.tool, proc);
    if (current?.id !== member.id) return empty;
    const result = select(current, () => peek(bus, current.id, LIMITS.batch, { strict: true }).letters);
    if (!result?.letters.length) return result ?? empty;
    const { letters } = result;
    for (const letter of letters) {
      if (!letter.notice) markStarted(bus, current.id, letter);
    }
    if (emit) await emit(letters);
    result.accept?.();
    const run = { delivered: [] };
    for (const letter of letters) {
      journal(bus, { ev: 'hand', ...aboutLetter(letter), to: current.id, result: 'ok' });
      await confirmLocked(bus, run, {
        member: current, letter, to: [letter.to], tracked: !letter.notice,
      }, true);
    }
    return result;
  }));
}

// Любой сбой шага - это причина, а не исключение: письма уже сохранены, и отправитель должен
// узнать их статус. К тому же таймаут members не должен выглядеть как занятая доставка.
async function step(bus, run, held) {
  try {
    return await withLock(bus, 'members', () => nextStep(bus, run, held));
  } catch (e) {
    return { reason: errorText(e) };
  }
}

// Под блокировкой доставки: письма по одному, старые первыми, до пустого ящика или первой ошибки.
// Перед каждым письмом участника читаем заново. Итог {lock} - нужна блокировка другого процесса.
async function drain(bus, run, held) {
  for (;;) {
    const next = await step(bus, run, held);
    if (!next.letter) return next;
    const { letter, member } = next;
    run.tried.add(triedKey(member, letter));
    const r = await callAdapter(bus, next, run.render);
    if (!r.ok) return failed(bus, member, letter, r.reason);
    run.handed.push(letter.id);
    addDelivered(run, letter.id, next.to); // ещё до ack: его сбой не отменяет передачу
    journal(bus, {
      ev: 'hand', ...aboutLetter(letter), to: member.id, result: 'ok',
    });
    if (!await confirmLocked(bus, run, next)) return { reason: 'ack failed' };
  }
}

// Отдать накопленное участнику id. Первый шаг без блокировки доставки узнаёт, какая нужна: саму её
// под members брать нельзя. Итог: handed - id отданных писем, delivered - пары id и to всех
// копий, которые считаются отданными, reason - почему остановились.
async function deliverAll(bus, id, waitMs) {
  const run = {
    id, handed: [], delivered: [], tried: new Set(), render: renderFor(bus, id),
  };
  let next = await step(bus, run, null);
  for (let taken = 0; next.lock; taken += 1) {
    if (taken === MAX_LOCKS) {
      next = { reason: 'process keeps changing' };
      break;
    }
    const { lock } = next;
    try {
      next = await withLock(bus, lock, () => drain(bus, run, lock), { waitMs });
    } catch (e) {
      // drain сам не бросает, значит не получили именно блокировку доставки.
      next = { reason: e?.message === 'lock timeout' ? 'delivery busy' : errorText(e) };
    }
  }
  // В том числе при смене маршрута внутри drain: queue не должна
  // удерживать ни members, ни блокировку доставки, нужную самому хуку.
  if (next.wake) await next.wake();
  return { handed: run.handed, delivered: run.delivered, reason: next.reason };
}

// То же для вызывающих снаружи, без delivered. waitMs меняют только тесты.
export async function deliver(bus, member, { waitMs = DELIVER_WAIT_MS } = {}) {
  const { handed, reason } = await deliverAll(bus, member.id, waitMs);
  return { handed, ...(reason ? { reason } : {}) };
}

// Жив ли приёмник участника: процесс из waiters/<id>.json тот же, что при записи.
export function waiterAlive(bus, member) {
  return sameProcess(readJson(waiterFile(bus, member.id)), bus.procOf);
}

// Срок ответа в минутах: положительное конечное число, и в миллисекундах тоже конечное (так он хранится).
export const positiveMinutes = (n) => Number.isFinite(n) && n > 0 && Number.isFinite(n * 60000);

// Всё, что можно проверить до записи. Ошибка здесь значит, что на диске ничего не изменилось.
function checkInput(bus, {
  from, to, body, replyTo, replyWithin,
}) {
  checkId(from?.id);
  if (!Array.isArray(to) || to.length === 0) throw new Error('no recipients');
  if (typeof body !== 'string' || body === '') throw new Error('empty body');
  if (Buffer.byteLength(body, 'utf8') > LIMITS.body) throw new Error(`body is over ${LIMITS.body} bytes`);
  if (replyTo != null) checkId(replyTo);
  if (replyWithin == null) return;
  if (!positiveMinutes(replyWithin)) {
    throw new Error('bad reply-within: a positive number of minutes is required');
  }
  if (bus.adapters?.[from.tool]?.deadlines !== true) throw new Error(`${from.tool} cannot track reply deadlines`);
}

const rejected = (to, reason, extra = {}) => ({
  to, status: 'rejected', reason, ...extra,
});

// Один адрес: {member} или {result} с отказом. Порядок проверок: ошибка поиска (not found, ambiguous,
// members unreadable), self, nativePeer.
function lookUp(bus, sender, arg) {
  const r = resolveMember(bus, arg);
  if (r.error === 'ambiguous') {
    const candidates = r.candidates.map((m) => ({ id: m.id, name: visibleName(bus, m), tool: m.tool }));
    return { result: rejected(arg, 'ambiguous', { candidates }) };
  }
  if (r.error) return { result: rejected(arg, r.error) };
  const { member } = r;
  if (member.id === sender.id) return { member, result: rejected(member.id, 'self') };
  const channel = bus.adapters?.[member.tool]?.nativePeer;
  if (channel && member.tool === sender.tool) return { member, result: rejected(member.id, `use ${channel}`) };
  return { member };
}

// Адреса по порядку, один участник - одна запись, даже если его назвали дважды по-разному.
function lookUpAll(bus, sender, to) {
  const seen = new Set();
  return to.map((arg) => lookUp(bus, sender, arg)).filter(({ member }) => {
    if (!member) return true;
    if (seen.has(member.id)) return false;
    seen.add(member.id);
    return true;
  });
}

// В отказе to - адрес, который набрал пользователь, поэтому в журнал он идёт одной короткой строкой.
function journalReject(bus, letter, { to, reason }) {
  journal(bus, {
    ev: 'reject', ...aboutLetter(letter), to: cleanName(String(to), REASON_MAX), reason,
  });
}

// Сбой одного ящика - отказ только его владельцу.
async function putOne(bus, letter) {
  try {
    const r = await put(bus, letter, { withTs: true });
    return r.ok ? { reason: null, ts: r.ts } : { reason: r.reason, ts: null };
  } catch (e) {
    return { reason: errorText(e), ts: null };
  }
}

// Отправитель и адреса: {sender, entries}, или null, если шина стоит. Сначала проверка. Если что-то не
// прочитать уже после неё, тоже null: ещё ничего не записано, и письмо не должно уйти части получателей.
// check() - проверка вызывающего (необязательная), сразу после общей проверки шины: её исключение - отказ
// всей отправке, ничего не сохранено.
function readParties(bus, from, to, check) {
  if (busStopped(bus)) return null;
  check?.();
  let sender;
  // Вызывающий мог прочитать свою запись до смены id, а подпись и срок нужны нынешнему.
  try { sender = currentMember(bus, from.id); } catch { return null; }
  if (!sender) throw new Error('sender is not a member of the bus');
  const entries = lookUpAll(bus, sender, to);
  return entries.some(({ result }) => result?.reason === MEMBERS_UNREADABLE) ? null : { sender, entries };
}

// Шина стоит: отказ каждому адресу так, как его набрали, повтор адреса - один раз. Ничего не сохраняем
// и не меняем, в журнале обычные строки reject. Кто сейчас отвечает за отправителя, тоже могло быть
// не узнать, поэтому from в них - id из вызова.
function rejectAll(bus, { from, to, body, replyTo }) {
  const letter = {
    id: randomUUID(), from: { id: from.id }, replyTo, body,
  };
  const entries = [...new Set(to)].map((arg) => ({ result: rejected(arg, MEMBERS_UNREADABLE) }));
  for (const { result } of entries) journalReject(bus, letter, result);
  return { letter, entries, warnings: [] };
}

// Под одной блокировкой `members` от проверки шины и поиска адресов до снятия срока: между ними id
// не сменится, и письмо со сроком не останутся у старого.
async function storeLocked(bus, args, check) {
  const {
    from, to, body, replyTo, replyWithin,
  } = args;
  const parties = readParties(bus, from, to, check);
  if (!parties) return rejectAll(bus, args);
  const { sender, entries } = parties;
  const letter = {
    id: randomUUID(),
    from: { id: sender.id, tool: sender.tool, name: visibleName(bus, sender) },
    ts: 0, // время ставит ящик
    ...(replyTo == null ? {} : { replyTo }),
    body,
  };
  for (const entry of entries) {
    let storedTs = null;
    if (!entry.result) {
      const { reason, ts } = await putOne(bus, { ...letter, to: entry.member.id });
      if (reason !== null) entry.result = rejected(entry.member.id, reason);
      else storedTs = ts;
    }
    if (entry.result) {
      journalReject(bus, letter, entry.result);
    } else {
      journal(bus, { ev: 'send', ...aboutLetter(letter), to: entry.member.id });
      if (storedTs != null) {
        recordHistory(bus, letter, entry.member.id, visibleName(bus, entry.member), storedTs);
      }
      if (bus.env && storedTs != null) {
        markExternalMail(entry.member.id, [{ ...letter, ts: storedTs }], bus.env, false);
      }
    }
  }
  const stored = entries.filter((e) => !e.result).map((e) => e.member.id);
  const warnings = stored.length ? await settleDeadlines(bus, letter, stored, replyWithin) : [];
  return { letter, entries, warnings, sender };
}

// Письма уже сохранены, и отправку их сбой сроков не отменяет: иначе отправитель повторил бы письмо.
// О неустановленном сроке он узнаёт из warnings, иначе ждал бы напоминания, которого не будет.
async function settleDeadlines(bus, letter, recipients, minutes) {
  const warnings = [];
  if (minutes != null) {
    try {
      await expectReply(bus, {
        msgId: letter.id, owner: letter.from.id, recipients, minutes,
      });
    } catch (e) {
      warnings.push(`deadline not set: ${errorText(e)}`);
    }
  }
  if (letter.replyTo != null) {
    try {
      await replied(bus, letter);
    } catch (e) {
      journal(bus, {
        ev: 'replied-failed', msgId: letter.id, replyTo: letter.replyTo, error: errorText(e),
      });
    }
  }
  return warnings;
}

// Поиск письма для статуса, под `members`: иначе перенос увёл бы его по ходу поиска. nowhere - поиск
// полный, а письма нет нигде. Испорченный файл с этим id мог быть этим письмом, с ним поиск неполный.
function searchForStatus(bus, copy) {
  const member = currentMember(bus, copy.to);
  const { boxes, unknown } = findLetter(bus, copy, [copy.to, member?.id ?? copy.to], { damaged: true });
  return { member, boxes, nowhere: boxes.length === 0 && !unknown };
}

// Получателя удалили после записи письма, и он вступил заново под тем же id: письмо пропало вместе
// с прежним ящиком. joinedAt меняется только так: обычная регистрация его сохраняет, а битую запись
// не заменяет. Читаем запись самого to: у участника на конце movedTo joinedAt свой. Нет числа с любой
// стороны - сравнивать нечего. Решает это, только если письма нет нигде и эта отправка его не отдавала.
// Вызывать под `members`.
function rejoined(bus, { to, joinedAt }) {
  const now = getMember(bus, to)?.joinedAt;
  return Number.isFinite(joinedAt) && Number.isFinite(now) && now !== joinedAt;
}

const NOT_FOUND = { status: 'rejected', reason: 'not found' };
const CANNOT_WAKE = { status: 'stored', reason: 'cannot wake' };
// Письмо сохранено, эта отправка его не отдала, а что с ним, не узнать: шина стоит.
const STOPPED = { status: 'stored', reason: MEMBERS_UNREADABLE };

// Решить статус под `members`: один захват и общая проверка на любой вид доставки. Шина стоит или decide
// не прочитал участника - STOPPED. Не смогли взять `members` - otherwise. Никогда не бросает.
async function underMembers(bus, decide, otherwise) {
  let taken = false;
  try {
    return await withLock(bus, 'members', () => {
      taken = true;
      return busStopped(bus) ? STOPPED : decide();
    });
  } catch {
    return taken ? STOPPED : otherwise;
  }
}

// Где письмо copy ({id, to, joinedAt}), если этот вызов его не передал. handed и rejected - только когда
// поиск удался и письма нет нигде: иначе отправитель поверил бы в передачу или отказ, а письмо ещё лежит.
// Если найти письмо не удалось, считаем, что оно у самого получателя.
// deliver мог не найти получателя, а письмо лежит у другого id: рядом со stored «нет такого
// участника» сбило бы с толку, поэтому причина тогда - просто «не доставлено».
// Доставку остановила нечитаемая запись, а сейчас всё читается: правила те же, но у stored остаётся
// причина доставки, а не process gone.
async function leftover(bus, copy, why) {
  const reason = why === 'not found' ? 'not delivered' : why;
  return underMembers(bus, () => {
    const { member, boxes, nowhere } = searchForStatus(bus, copy);
    if (nowhere) return member && !rejoined(bus, copy) ? { status: 'handed' } : NOT_FOUND;
    const holders = boxes.length > 0 ? boxes : [copy.to];
    const served = holders.some((box) => isAlive(bus, currentMember(bus, box)));
    return { status: 'stored', reason: served || reason === MEMBERS_UNREADABLE ? reason : 'process gone' };
  }, { status: 'stored', reason });
}

// Отдано ли именно это письмо. Сверяем и to: у копий всех получателей одной отправки один id.
const wasHanded = (delivered, { id, to }) => delivered.some((letter) => letter.id === id && letter.to === to);

// Что стало с сохранённым письмом copy: id письма, to и joinedAt получателя, каким он был при записи.
// joinedAt живёт только в памяти этой отправки. Получателя читаем заново: он мог сменить id или уйти из шины.
// Всё, что отдали в эту очередь, добавляем в delivered: там может быть и копия другого получателя.
// Первое чтение идёт без `members`. Не удалось - исключение, send превращает его в STOPPED без захвата:
// неизвестно, какой у получателя вид доставки, а правила leftover годятся только для push.
// У waiter - ещё и проверка, не пропало ли письмо при новом вступлении. Сначала дешёвое сравнение:
// обычно на нём всё и кончается.
async function statusOf(bus, copy, delivered, waitMs) {
  const member = currentMember(bus, copy.to);
  if (!member) return leftover(bus, copy, 'not delivered');
  const wake = bus.adapters?.[member.tool]?.wake;
  if (wake === 'push') {
    const r = await deliverAll(bus, copy.to, waitMs);
    delivered.push(...r.delivered);
    if (wasHanded(delivered, copy)) return { status: 'handed' };
    return leftover(bus, copy, r.reason ?? 'not delivered');
  }
  if (wake !== 'waiter') return underMembers(bus, () => CANNOT_WAKE, CANNOT_WAKE);
  const status = waiterStatus(bus, member);
  return underMembers(bus, () => (rejoined(bus, copy) && searchForStatus(bus, copy).nowhere ? NOT_FOUND : status), status);
}

function waiterStatus(bus, member) {
  if (waiterAlive(bus, member)) return { status: 'pending' };
  return { status: 'stored', reason: isAlive(bus, member) ? 'no receiver' : 'process gone' };
}

// Отправить письмо. Итог - отдельный для каждого получателя: {id, results, warnings?}.
// Доставляем по очереди и только после того, как сняли `members`. waitMs меняют только тесты.
// check - проверка вызывающего под той же `members`, под которой сохраняются письма (см. readParties).
// Письмо одного получателя могла отдать очередь другого, в том числе более поздняя. Поэтому сначала
// считаем все статусы, потом отмечаем всё, что отдала эта отправка, и только после этого пишем
// в журнал поздние отказы: у отданного письма отказа быть не должно.
export async function send(bus, args, { waitMs = DELIVER_WAIT_MS, check } = {}) {
  checkInput(bus, args);
  try { await prune(bus); } catch (e) { journal(bus, { ev: 'prune-failed', error: errorText(e) }); }
  const { letter, entries, warnings, sender } = await withLock(bus, 'members', () => storeLocked(bus, args, check));
  const accepted = entries.filter((e) => !e.result && e.member).map((e) => e.member);
  if (bus.env && sender && accepted.length) {
    recordBusDecision(bus, sender, accepted, args.body);
  }
  const delivered = [];
  const statuses = [];
  for (const { member, result } of entries) {
    // Запись получателя прочитана под той же `members`, под которой сохранили письмо.
    const copy = { id: letter.id, to: member?.id, joinedAt: member?.joinedAt };
    // Письма уже сохранены. Сбой чтения у одного получателя - это STOPPED, а не отказ и не исключение:
    // иначе пропали бы результаты остальных, и отправитель повторил бы письмо.
    statuses.push(result ?? await statusOf(bus, copy, delivered, waitMs).catch(() => STOPPED));
  }
  const results = entries.map(({ member, result }, i) => {
    if (result) return result; // письмо не сохранено, строка об отказе уже в журнале
    const status = wasHanded(delivered, { id: letter.id, to: member.id }) ? { status: 'handed' } : statuses[i];
    const done = { to: member.id, ...status };
    if (done.status === 'rejected') journalReject(bus, letter, done); // получателя удалили уже после записи
    return done;
  });
  return { id: letter.id, results, ...(warnings.length ? { warnings } : {}) };
}

// Код выхода: 0 - письма приняты все, 2 - среди отказов только «нет такого участника», иначе 1.
export function sendCode(results) {
  const refused = results.filter((r) => r.status === 'rejected');
  if (refused.length === 0) return 0;
  return refused.every((r) => r.reason === 'not found') ? 2 : 1;
}
