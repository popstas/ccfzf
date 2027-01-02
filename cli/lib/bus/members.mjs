// Участники шины: запись о сессии, процесс, который её обслуживает, и переезд на новый id.
// Все изменения идут под блокировкой `members`. Блокировка не реентерантная, поэтому
// публичные функции только берут её, а работают внутренние (без блокировки).
import { readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { isFullBoot, processState, sameProcess } from './proc.mjs';
import {
  checkId, writeJson, syncDir, journal, withLock, memberFile, mailDir, waiterFile, listRecords,
} from './store.mjs';
import { moveBox, put } from './mailbox.mjs';
import { moveExpect, removeOwned } from './expect.mjs';
import {
  dropHanded, pruneHanded, uncertain, windowStart, handedTime, noticeId, WEEK,
} from './handed.mjs';
import { pruneHistory } from './history.mjs';
import {
  cleanName, cutName, errorMessage, NAME_MAX, renderUncertain,
} from './render.mjs';
// Тот же порог префикса id, что у session-команд.
import { MIN_PREFIX } from '../resolve.mjs';
import { UUID } from '../sources.mjs';

// Писем в одном предупреждении: так оно заведомо меньше предела письма.
const NOTICE_LETTERS = 500;
// Только при этих причинах новый id наследует ящик: при других письмо не должно
// попасть в посторонний разговор.
const MOVING = new Set(['clear', 'compact']);
const NOT_FOUND = { error: 'not found' };
// Причина, по которой шина стоит (правило - у listMembers).
export const MEMBERS_UNREADABLE = 'members unreadable';

// id и reason - для списка участников (msg members): разбирать текст сообщения не нужно.
const unreadable = (id, why) => Object.assign(new Error(`member record unreadable: ${id}: ${why}`), { id, reason: why });

// Запись участника или null, если её нет. «Нет» - это только ENOENT или имя, которое не может быть id.
// Любая другая ошибка чтения, битый JSON, не та форма и чужой id внутри - исключение: «не смогли
// прочитать» не значит «участника нет», и шина стоит (правило - у listMembers). Новая регистрация
// битую запись не заменяет, исправить её может только человек.
// Какая запись нечитаема, решается только здесь. В ошибке id из имени файла и короткая причина, содержимого
// файла нет: сообщение JSON.parse его цитирует, а чужой id взят из него. В журнал не пишем: запись читают часто.
function readMember(bus, id) {
  let file;
  try { file = memberFile(bus, id); } catch { return null; }
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw unreadable(id, e.code ?? 'unknown');
  }
  let m;
  try { m = JSON.parse(text); } catch { throw unreadable(id, 'bad json'); }
  // Для массива и всего, что не объект, эти поля не строки.
  if (typeof m?.id !== 'string' || typeof m.tool !== 'string') throw unreadable(id, 'wrong shape');
  if (m.id !== id) throw unreadable(id, 'other id');
  return m;
}

// Любая запись в members/ идёт только отсюда, удаление - в dropMember. Файл сбрасываем до rename, каталог - после.
function writeMember(bus, m) {
  const file = memberFile(bus, m.id);
  writeJson(file, m, { fsync: true });
  syncDir(bus, dirname(file));
}

export function getMember(bus, id) {
  return readMember(bus, id);
}

// Копия записи без deadSince; порядок остальных полей прежний.
const withoutDeadSince = ({ deadSince, ...rest }) => rest;

const byId = (a, b) => (a.id < b.id ? -1 : 1);

// Один проход по members/ (strict: каталог не перечислить, кроме ENOENT, - исключение): прочитанные записи по id
// и ошибки нечитаемых (readMember) в порядке каталога. Запись, пропавшая между списком и чтением, - не ошибка.
// stopOnBroken - первая нечитаемая запись бросает сразу, дальше каталог не читается.
function scanMembers(bus, { stopOnBroken = false } = {}) {
  const members = [];
  const broken = [];
  const read = stopOnBroken
    ? (id) => ({ m: readMember(bus, id) })
    : (id) => { try { return { m: readMember(bus, id) }; } catch (e) { return { e }; } };
  for (const r of listRecords(bus, join(bus.dir, 'members'), read, { strict: true })) {
    if (r.e) broken.push(r.e);
    else if (r.m) members.push(r.m);
  }
  return { members: members.sort(byId), broken };
}

// Все участники, и заодно общая проверка шины. Хоть одна запись нечитаема (битая - тоже) или каталог members/
// не перечислить (кроме ENOENT: каталога нет - участников нет) - исключение, и шина стоит.
// Исключений нет ни по причине, ни для полного id, ни для посторонних записей: нечитаемая запись
// могла быть нужным участником, занимать это имя или принадлежать этому процессу.
// Записью считается любой файл `<id>.json` с годным id, даже чужой. Остальные имена (.tmp тоже) - не записи.
// Перед изменением вызывать под той же `members`, что и само изменение: между ними её не отпускают.
export function listMembers(bus) {
  return scanMembers(bus, { stopOnBroken: true }).members;
}

// Та же проверка для тех, кому нужен ответ, а не исключение.
export function busStopped(bus) {
  try { listMembers(bus); return false; } catch { return true; }
}

// Список для людей: прочитанные записи и отдельно нечитаемые ({id, reason}), без содержимого и путей.
// Без блокировки и ничего не меняет. Нечитаема ли запись, решает только readMember. Запись, пропавшая между
// списком и чтением, - не ошибка. Каталог не перечислить (кроме ENOENT) - исключение.
export function memberRecords(bus) {
  const { members, broken } = scanMembers(bus);
  return { members, unreadable: broken.map((e) => ({ id: e.id, reason: e.reason })).sort(byId) };
}

// Жив ли сам процесс участника. Цепочку movedTo смотрит prune, не эта функция.
// Не узнали - не жив. Где ответ «закрыт» отдаёт имя, вместо неё mayBeAlive.
export function isAlive(bus, m) {
  return sameProcess(m, bus.procOf);
}

// Может ли процесс участника быть жив: имя отдаёт только доказанно закрытый. Иначе из-за ошибки чтения
// его занял бы другой, и письма на это имя ушли бы не туда.
export const mayBeAlive = (bus, m) => processState(m, bus.procOf) !== 'gone';

// Тот же ли это процесс: tool, pid, момент запуска и загрузка совпали (пустая загрузка не доказывает ничего).
// proc - {pid, started, boot}, как у procOf.
export function sameServed(m, tool, proc) {
  return m.tool === tool && Number.isInteger(m.pid) && m.pid === proc.pid
    && m.pidStarted === proc.started && Boolean(m.boot) && m.boot === proc.boot;
}

// Среди нескольких записей одного процесса текущая - с самым свежим updatedAt.
const newest = (list) => list.reduce((a, b) => {
  if (!a) return b;
  const d = (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
  return d > 0 || (d === 0 && b.id > a.id) ? b : a;
}, null);

// Кого сейчас обслуживает процесс. Записи с movedTo уже отдали адрес, их пропускаем.
// Нечитаемая запись могла оказаться самой свежей, поэтому с ней - исключение, как у listMembers.
export function servedBy(bus, tool, proc) {
  if (!proc) return null;
  return newest(listMembers(bus).filter((m) => m.movedTo == null && sameServed(m, tool, proc)));
}

// Конец цепочки movedTo: участник без movedTo. Цикл и пропавшее звено - null, нечитаемое - исключение.
// read - откуда брать звенья: по умолчанию с диска, у resolveMember - из уже прочитанного списка.
export function chainEnd(bus, m, read = (id) => readMember(bus, id)) {
  const seen = new Set();
  let cur = m;
  while (cur) {
    if (cur.movedTo == null) return cur;
    if (seen.has(cur.id)) return null;
    seen.add(cur.id);
    cur = read(cur.movedTo);
  }
  return null;
}

// Конец цепочки по уже прочитанному списку (снимок под той же members): звенья с диска не перечитываются.
export function chainEndIn(bus, records, m) {
  const byId = new Map(records.map((x) => [x.id, x]));
  return chainEnd(bus, m, (id) => byId.get(id));
}

const defaultName = (tool, id) => cleanName(`${tool}-${id.slice(0, 8)}`);

// Кто сейчас отвечает за id с учётом movedTo. Участника нет, его удалили или цепочка оборвана - null.
// Запись или звено цепочки не прочитать - исключение.
export function currentMember(bus, id) {
  return chainEnd(bus, readMember(bus, id));
}

// Имя, которое видят люди: живое имя от адаптера (его меняет сама сессия) важнее сохранённого.
export function visibleName(bus, m) {
  let live = null;
  try { live = bus.adapters?.[m.tool]?.liveName?.(m, bus.env); } catch { /* адаптер недоступен */ }
  return cleanName(live) || cleanName(m.name) || defaultName(m.tool, m.id);
}

const choose = (list) => {
  if (list.length > 1) return { error: 'ambiguous', candidates: list };
  return list.length === 1 ? { member: list[0] } : null;
};

// Адрес: полный id, уникальный префикс от 6 знаков или имя, в этом порядке. По имени живые и те, чей процесс
// не узнали, важнее закрытых; двое таких - ambiguous. Один живой побеждает сразу. Один, чей процесс не узнали,
// побеждает, только если и прежние имена не ведут к другому живому или непрочитанному: он мог закрыться.
// Шина стоит - members unreadable на любой адрес. Записи и цепочки берём из одного чтения:
// после проверки ничего не читаем.
export function resolveMember(bus, arg) {
  let all;
  try { all = listMembers(bus); } catch { return { error: MEMBERS_UNREADABLE }; }
  if (typeof arg !== 'string' || arg === '') return NOT_FOUND;
  const byId = new Map(all.map((m) => [m.id, m]));
  // Конечные участники для набора записей, без дублей по конечному id.
  const finals = (records) => {
    const ends = records.map((m) => chainEnd(bus, m, (id) => byId.get(id))).filter(Boolean);
    return [...new Map(ends.map((end) => [end.id, end])).values()];
  };
  const exact = byId.get(arg);
  if (exact) return choose(finals([exact])) ?? NOT_FOUND;
  if (arg.length >= MIN_PREFIX) {
    const r = choose(finals(all.filter((m) => m.id.startsWith(arg))));
    if (r) return r;
  }
  // Закрытый имя не занимает: сначала смотрим остальных с таким видимым именем, без перехода по movedTo.
  // Запись с movedTo сюда не попадает только потому, что у неё pid: null (её процесс перешёл к новому id).
  const named = all.filter((m) => visibleName(bus, m) === arg);
  const live = choose(named.filter((m) => mayBeAlive(bus, m)));
  if (live && (live.error || isAlive(bus, live.member))) return live;
  // Таких нет или он один, но не узнали, жив ли он: закрытые с этим именем ведут к своим нынешним id, порядок тот же.
  // Он сам здесь тоже: movedTo у него нет, и конец его цепочки - он сам.
  const ends = finals(named);
  return choose(ends.filter((m) => mayBeAlive(bus, m))) ?? choose(ends) ?? NOT_FOUND;
}

// Имя, которого нет у живых участников и у тех, чей процесс не узнали. Записи из `giving` (их
// процесс отдаёт адрес в этом вызове) и сама запись `id` имя не занимают. extraTaken -
// дополнительные занятые имена (например, живые интерактивные сессии других вендоров).
function freeName(bus, base, id, giving, extraTaken = null) {
  const taken = new Set(listMembers(bus)
    .filter((m) => m.id !== id && !giving.has(m.id) && mayBeAlive(bus, m))
    .map((m) => visibleName(bus, m)));
  if (extraTaken) {
    for (const n of extraTaken) if (n) taken.add(n);
  }
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const name = `${cutName(base, NAME_MAX - suffix.length)}${suffix}`;
    if (!taken.has(name)) return name;
  }
}

// Имя, которое получит регистрация с этим именем, если до неё ничего не изменится: без блокировки, только
// чтение. Нужен тому, кто должен знать итоговое имя заранее (заголовок окна до запуска агента). id (может быть
// null) - запись, которая своё имя не занимает. Бросает, если записи не прочитать.
export function predictName(bus, base, id = null, extraTaken = null) {
  return freeName(bus, base, id, new Set(), extraTaken);
}

// Запоздалый compact: id уже ушёл по movedTo, а конец цепочки (запись без movedTo)
// закреплён за процессом, приславшим событие: tool, pid, pidStarted и boot те же.
// Жив ли процесс сейчас, не проверяем: он мог выйти, пока хук ждал блокировку.
// Текущим считаем запись из servedBy: перенос мог оборваться после записи следующего id,
// тогда она новее конца цепочки.
function lateCompact(bus, tool, id, existing, proc) {
  if (!existing || existing.movedTo == null || !proc) return null;
  const end = chainEnd(bus, existing);
  if (!end || !sameServed(end, tool, proc)) return null;
  return servedBy(bus, tool, proc);
}

// Письма по участнику, который сейчас отвечает за отправителя; '' - его в шине нет, null - его запись
// не прочитать. Сам старый id и другие записи этого процесса сейчас перейдут к новому id, поэтому
// считаем их новым.
function bySender(bus, records, member, giving) {
  const groups = new Map();
  const senderOf = (rec) => {
    let end;
    try { end = currentMember(bus, rec.from); } catch { return null; }
    return giving.some((m) => m.id === end?.id) ? member.id : end?.id ?? '';
  };
  for (const rec of records) {
    const id = senderOf(rec);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(rec);
  }
  return groups;
}

// Одно предупреждение: строка для журнала. Любой сбой - 'failed', переноса он не отменяет.
// put отвечает ok и тогда, когда это предупреждение уже лежит с прошлой попытки.
// Неверное время в ящике (bad timestamp) - такой же сбой, как исключение: письма отправитель не получит.
async function putNotice(bus, id, to, records) {
  try {
    const body = renderUncertain(records.map((rec) => ({ msgId: rec.msgId, at: handedTime(rec) })));
    const r = await put(bus, {
      id, from: null, to, ts: 0, notice: true, body,
    });
    if (r.ok) return 'warned';
    return r.reason === 'bad timestamp' ? 'failed' : r.reason;
  } catch {
    return 'failed';
  }
}

const byTime = (a, b) => (handedTime(a) - handedTime(b)) || (a.msgId < b.msgId ? -1 : 1);

// Предупреждения отправителям писем, которые могли уйти в невидимый тред старого id. Только кладём
// их в ящики: будит отправителей хук по списку notified. Вызывать до переноса: если шина упадёт
// между ними, записи останутся, и повтор того же clear начнёт заново: для тех же писем - с теми же id
// предупреждений, для нового списка - с другими.
// false - записи не удалось перечислить или чьего-то отправителя не прочитать: удалять их нельзя.
async function warnSenders(bus, {
  old, member, at, giving, notified,
}) {
  const adapter = bus.adapters?.[member.tool];
  if (typeof adapter?.switchedAt !== 'function') return true;
  let switchedAt = null;
  try { switchedAt = adapter.switchedAt(member.id); } catch { /* запасное правило окна */ }
  const { since, basis } = windowStart({
    switchedAt, registeredAt: old.registeredAt, at, now: bus.now(),
  });
  let groups;
  try {
    groups = bySender(bus, uncertain(bus, old.id, since), member, giving);
  } catch (e) {
    journal(bus, { ev: 'uncertain-failed', id: old.id, error: errorMessage(e) });
    return false;
  }
  for (const [sender, records] of groups) {
    records.sort(byTime);
    for (let n = 0; n * NOTICE_LETTERS < records.length; n += 1) {
      const part = records.slice(n * NOTICE_LETTERS, (n + 1) * NOTICE_LETTERS);
      const result = sender === null ? 'failed' : sender === '' ? 'not found'
        : await putNotice(bus, noticeId(old.id, member.id, sender, n + 1, part.map((rec) => rec.msgId)), sender, part);
      if (result === 'warned') notified.add(sender);
      for (const rec of part) {
        journal(bus, {
          ev: 'uncertain',
          msgId: rec.msgId,
          from: rec.from,
          to: old.id,
          since: Number.isFinite(since) ? since : null, // бесконечности в JSON нет
          basis,
          result,
        });
      }
    }
  }
  return !groups.has(null);
}

// После переноса записи старого id не нужны. Не удалились - доживут до срока, регистрация уже прошла.
function dropMoved(bus, id) {
  try {
    dropHanded(bus, id, { sender: false });
  } catch (e) {
    journal(bus, { ev: 'handed-failed', id, error: errorMessage(e) });
  }
}

// Подтверждаем завершение работы адаптера только для той же записи.
// Пока шёл запрос, процесс мог получить другое задание или сменить id.
export async function acknowledgeRegistration(bus, id, token, waitMs) {
  return withLock(bus, 'members', () => {
    const member = getMember(bus, id);
    if (!token || member?.pendingRegistration?.token !== token) return false;
    delete member.pendingRegistration;
    writeMember(bus, member);
    return true;
  }, { waitMs });
}

async function registerLocked(bus, {
  id, tool, name, cwd, proc: procArg, reason, at, spawnId,
}) {
  const proc = procArg ?? null;
  // Общая проверка до первой записи на диск. Нечитаемую запись мог обслуживать этот же процесс: тогда
  // её ящик не перешёл бы, а письма шли бы на старый id. Или это более новая запись процесса, и
  // запоздалый compact не узнать. Имя тоже могло быть занято ею.
  const records = listMembers(bus);
  const existing = records.find((m) => m.id === id) ?? null;

  const current = reason === 'compact' ? lateCompact(bus, tool, id, existing, proc) : null;
  if (current) {
    journal(bus, { ev: 'compact-ignored', tool, id, current: current.id });
    return { member: current, notified: [], ignored: true };
  }

  // Остальные записи этого же процесса: он больше их не обслуживает.
  const giving = proc ? records.filter((m) => m.id !== id && sameServed(m, tool, proc)) : [];
  const given = name == null ? existing?.name : String(name);
  const base = cleanName(given) || defaultName(tool, id);
  const member = {
    ...existing,
    id,
    tool,
    name: freeName(bus, base, id, new Set(giving.map((m) => m.id))),
    cwd: cwd ?? existing?.cwd ?? null,
    pid: proc?.pid ?? null,
    pidStarted: proc?.started ?? null,
    boot: proc?.boot ?? null,
    joinedAt: existing?.joinedAt ?? at,
    updatedAt: bus.now(),
  };
  // compact с тем же id не двигает начало окна и не заполняет отсутствующее поле.
  if (!(reason === 'compact' && existing)) member.registeredAt = at;
  if (typeof spawnId === 'string' && UUID.test(spawnId)) member.spawnId = spawnId;
  else if (spawnId !== undefined) delete member.spawnId;
  bus.adapters?.[tool]?.onRegisterLocked?.(bus, member, {
    existing, giving, moving: MOVING.has(reason), at,
    continuing: reason === 'compact' && existing && proc && sameServed(existing, tool, proc),
  });
  delete member.movedTo;
  delete member.deadSince;

  // Порядок важен: запись нового id, предупреждения (только clear), ящик и ожидания, movedTo
  // в старой, удаление записей о передаче. Предупреждения, ящик и ожидания повторяемы, так что
  // повтор после сбоя посередине (обе записи за процессом, перенос не закончен) его заканчивает.
  // Предупреждения после такого сбоя восстанавливает только повтор того же clear. Другой clear или
  // compact закончит перенос и удалит записи старого id, и о части писем отправители могут не узнать.
  // Сам незаконченный перенос нигде не записан.
  // Блокировки box-* и expect берём под members, как велит порядок захвата.
  writeMember(bus, member);
  const notified = new Set();
  for (const old of giving) {
    const move = MOVING.has(reason) && old.movedTo == null;
    let listed = true;
    if (move) {
      if (reason === 'clear') {
        listed = await warnSenders(bus, {
          old, member, at, giving, notified,
        });
      }
      await moveBox(bus, old.id, id);
      await moveExpect(bus, old.id, id);
    }
    // Процесс у записи забрали: прежняя отметка deadSince к ней больше не относится, иначе уборка
    // в конце этого же вызова удалила бы участника с ящиком сразу. Семь суток пойдут от новой отметки.
    writeMember(bus, {
      ...withoutDeadSince(old), ...(move ? { movedTo: id } : {}), pid: null, updatedAt: bus.now(),
    });
    if (move && listed) dropMoved(bus, old.id);
  }
  // Уборка строго после записи: вернувшийся участник уже без deadSince и не попадёт под неё.
  // Сбой уборки не отменяет регистрацию.
  try { await pruneLocked(bus); } catch (e) { journal(bus, { ev: 'prune-failed', error: errorMessage(e) }); }
  return { member, notified: [...notified], ignored: false };
}

// Процесс, который не удалось прочитать (PROC_UNKNOWN или загрузка пустая, не строка, с пробелами по краям), -
// ошибка до блокировки и до любой записи. Запись с такой загрузкой никогда не жива: уборка в том же вызове
// поставила бы ей deadSince, а сравнение процессов (перенос ящика, запоздалый compact) её бы не узнало.
// procOf загрузку обрезает, поэтому с пробелами она не совпала бы ни с одним чтением. null - без процесса, как раньше.
function checkProc(proc) {
  if (proc == null) return;
  if (!isFullBoot(proc?.boot)) throw new Error('process unreadable');
}

// waitMs - ожидание members (меняют только тесты хука; по умолчанию как у withLock).
export async function register(bus, args, { waitMs } = {}) {
  checkId(args.id);
  // От блокировки и записей не зависит: отказ не ждёт members и не прячется за остановкой шины.
  checkProc(args.proc);
  // Время по умолчанию - момент вызова, а не выхода из очереди на блокировку.
  const at = args.at ?? bus.now();
  return withLock(bus, 'members', () => registerLocked(bus, { ...args, at }), { waitMs });
}

// Вступление по команде: решение и действие под одной members. Порядок проверок:
// 1. процесс обслуживает другой id (запись без movedTo) - отказ {refused: 'other', other};
// 2. записи id нет - регистрация с причиной join;
// 3. у записи movedTo - отказ {refused: 'moved', current} (current - конец цепочки или null);
// 4. запись обслуживает этот же процесс - ничего не теряем: имя меняется только по name, registeredAt
//    не меняется (приёмник сверяет его после write);
// 5. процесс записи доказанно закрыт или снят (pid null) - регистрация с причиной join, как resume;
// 6. иначе (другой живой процесс или неизвестно, жив ли он) - отказ {refused: 'taken'}.
// name - имя по просьбе вызывающего, newName - имя только для новой записи.
// Шина стоит - {refused: 'stopped'}, ничего не меняем. check() зовётся под той же members после общей
// проверки и до решения; его исключение - отказ без изменений. Ответ без отказа: {member, registered}.
async function joinLocked(bus, args) {
  const { id, tool, proc } = args;
  let records;
  try { records = listMembers(bus); } catch { return { refused: 'stopped' }; }
  args.check?.();
  const other = newest(records.filter((m) => m.id !== id && m.movedTo == null && sameServed(m, tool, proc)));
  if (other) return { refused: 'other', other: other.id };
  const existing = records.find((m) => m.id === id) ?? null;
  const enroll = async (name) => {
    const r = await registerLocked(bus, { ...args, name, reason: 'join' });
    return { member: r.member, registered: true };
  };
  // Новая запись берёт имя из name, иначе newName (имя сессии у адаптера). Прежняя без name сохраняет своё.
  if (!existing) return enroll(args.name ?? args.newName);
  if (existing.movedTo != null) {
    return { refused: 'moved', current: chainEndIn(bus, records, existing)?.id ?? null };
  }
  if (sameServed(existing, tool, proc)) {
    if (args.name == null) return { member: existing, registered: false };
    const renamed = {
      ...existing, name: freeName(bus, cleanName(String(args.name)) || defaultName(tool, id), id, new Set()), updatedAt: bus.now(),
    };
    writeMember(bus, renamed);
    return { member: renamed, registered: false };
  }
  if (existing.pid == null || processState(existing, bus.procOf) === 'gone') return enroll(args.name);
  return { refused: 'taken' };
}

export async function joinBus(bus, args) {
  checkId(args.id);
  // Вступает только процесс, который удалось прочитать: без процесса команда не вступает.
  if (args.proc == null) throw new Error('process unreadable');
  checkProc(args.proc);
  const at = args.at ?? bus.now();
  return withLock(bus, 'members', () => joinLocked(bus, { ...args, at }));
}

// Порядок снятия: сначала записи без movedTo, самая свежая первой, потом записи с movedTo. Если запись
// оборвётся на середине, процесс уже не обслуживает текущую запись: приёмник её не признает, а clear или
// compact не унесут её письма. Повтор того же вызова находит оставшиеся записи этого процесса и доделывает.
const releaseOrder = (list) => [...list].sort((a, b) => {
  if ((a.movedTo == null) !== (b.movedTo == null)) return a.movedTo == null ? -1 : 1;
  return newest([a, b]) === a ? -1 : 1;
});

async function arriveLocked(bus, args) {
  const { id, tool, reason } = args;
  const proc = args.proc ?? null;
  // Общая проверка до первого изменения, и для снятия тоже. Решение - по этому же чтению под этой же members.
  const records = listMembers(bus);
  if (records.some((m) => m.id === id)) return registerLocked(bus, args);
  const mine = proc ? records.filter((m) => sameServed(m, tool, proc)) : [];
  if (MOVING.has(reason)) {
    // Процесс обслуживает другой id - обычная смена id с переносом. Никого не обслуживает - переносить нечего.
    if (mine.some((m) => m.movedTo == null)) return registerLocked(bus, args);
    return { member: null, released: [] };
  }
  // Сессия ушла в разговор, который не вступал: процесс снимаем со всех его записей. Ящики, ожидания,
  // записи о передаче, movedTo и время регистрации не трогаем, запись id не создаём, уборку не запускаем.
  // deadSince снимаем, как у записи, отдавшей процесс при регистрации: семь суток пойдут от новой отметки.
  const released = [];
  for (const m of releaseOrder(mine)) {
    writeMember(bus, { ...withoutDeadSince(m), pid: null, updatedAt: bus.now() });
    released.push(m.id);
  }
  return { member: null, released };
}

// SessionStart: решение и действие под одной members. Своя запись есть - обычная регистрация. Её нет: clear
// или compact - регистрация, если процесс обслуживает другой id, иначе ничего; любая другая причина - снятие
// процесса с его записей. Ответ регистрации - как у register; иначе {member: null, released: [id...]}.
// waitMs - ожидание members (меняют только тесты; по умолчанию как у withLock).
export async function arrive(bus, args, { waitMs } = {}) {
  checkId(args.id);
  checkProc(args.proc);
  const at = args.at ?? bus.now();
  return withLock(bus, 'members', () => arriveLocked(bus, { ...args, at }), { waitMs });
}

// Сначала ожидания участника и записи о передаче, затем ящик и запись приёмника, запись последней: при сбое запись
// остаётся, и следующий проход (или повтор removeMember) найдёт остальное. Наоборот ящик с письмами осиротел бы навсегда.
// Ящик и запись удаляются под box-<id>: параллельный put проверяет запись под той же блокировкой
// и не оставит ящик без записи.
// Шина стоит, даже из-за чужой записи, - ошибка до первого удаления. Свою запись читаем первой только
// ради сообщения: если не прочитать её или каталог, ошибка называет этого участника.
async function dropMember(bus, id) {
  readMember(bus, id);
  listMembers(bus);
  await removeOwned(bus, id);
  dropHanded(bus, id);
  await withLock(bus, `box-${checkId(id)}`, () => {
    rmSync(mailDir(bus, id), { recursive: true, force: true });
    rmSync(waiterFile(bus, id), { force: true });
    const file = memberFile(bus, id);
    rmSync(file, { force: true });
    // Даже если записи уже не было: прошлое удаление могло прерваться до этого места.
    syncDir(bus, dirname(file));
  });
}

// check() (необязательный) - проверка вызывающего под той же members, до первого удаления: её исключение
// ничего не удаляет.
export async function removeMember(bus, id, { check } = {}) {
  checkId(id);
  return withLock(bus, 'members', () => { check?.(); return dropMember(bus, id); });
}

// Запись жива, пока жив её процесс. Старый id (с movedTo) жив, пока жив конец цепочки:
// иначе его забыли бы через 7 дней при работающем процессе, и запоздалый compact
// выглядел бы как compact с неизвестным id и перенёс ящик обратно.
// Не узнали, что с процессом (ошибка чтения /proc), - запись не трогаем: ни отметки, ни удаления. Строки в
// журнале тоже нет, иначе она появлялась бы при каждом send, пока ошибка не пройдёт. Прежняя отметка остаётся.
// Шина стоит - ошибка до первого изменения. register тогда тоже не работает, и вернувшийся участник
// не может снять свой deadSince: уборка удалила бы его ящик при живой сессии.
async function pruneLocked(bus) {
  const now = bus.now();
  const removed = [];
  const records = listMembers(bus);
  // Решения принимаем по снимку до удаления: цепочка не должна меняться по ходу прохода.
  // Звенья цепочки читаем с диска, а не из снимка: запись, вернувшаяся после прохода по каталогу
  // (её восстановили мимо блокировки), должна сохранить старый адрес, а не потерять его.
  const verdict = records.map((m) => {
    const end = m.movedTo == null ? m : chainEnd(bus, m);
    return [m, end ? processState(end, bus.procOf) : 'gone'];
  });
  for (const [m, state] of verdict) {
    if (state === 'unknown') continue;
    // Сбой одного участника не должен останавливать проход: иначе застрявший ящик
    // блокировал бы уборку остальных при каждом проходе.
    try {
      if (state === 'alive') {
        if ('deadSince' in m) {
          writeMember(bus, { ...withoutDeadSince(m), updatedAt: now });
        }
      } else if (!Number.isFinite(m.deadSince)) {
        writeMember(bus, { ...m, deadSince: now, updatedAt: now });
      } else if (now - m.deadSince > WEEK) {
        await dropMember(bus, m.id);
        removed.push(m.id);
      }
    } catch (e) {
      journal(bus, { ev: 'prune-failed', error: errorMessage(e) });
    }
  }
  try { pruneHanded(bus); } catch (e) { journal(bus, { ev: 'prune-failed', error: errorMessage(e) }); }
  try { pruneHistory(bus); } catch (e) { journal(bus, { ev: 'prune-failed', error: errorMessage(e) }); }
  return removed;
}

export async function prune(bus) {
  return withLock(bus, 'members', () => pruneLocked(bus));
}

export async function renameMember(bus, tool, id, name, persist) {
  return withLock(bus, 'members', async () => {
    const m = readMember(bus, id);
    if (m?.tool !== tool || m.movedTo || processState(m, bus.procOf) !== 'alive') return 'session is not live';
    if (cleanName(name) !== name) return 'invalid bus name';
    if (freeName(bus, name, id, new Set()) !== name) return 'name is taken';
    writeMember(bus, { ...m, name, updatedAt: bus.now() });
    try {
      await persist(m);
    } catch (error) {
      writeMember(bus, m);
      return error.message;
    }
    return null;
  });
}
