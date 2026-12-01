// Участники шины: запись о сессии, процесс, который её обслуживает, и переезд на новый id.
// Все изменения идут под блокировкой `members`. Блокировка не реентерантная, поэтому
// публичные функции только берут её, а работают внутренние (без блокировки).
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { sameProcess } from './proc.mjs';
import {
  readJson, checkId, writeJson, journal, withLock, memberFile, mailDir,
} from './store.mjs';
import { moveBox, put } from './mailbox.mjs';
import { moveExpect, removeOwned } from './expect.mjs';
import {
  dropHanded, pruneHanded, uncertain, windowStart, handedTime, noticeId,
} from './handed.mjs';
import { cleanName, cutName, renderUncertain } from './render.mjs';

const WEEK = 7 * 24 * 3600 * 1000;
const NAME_MAX = 80;
const MIN_PREFIX = 6;
// Писем в одном предупреждении: так оно заведомо меньше предела письма.
const NOTICE_LETTERS = 500;
// Только при этих причинах новый id наследует ящик: при других письмо не должно
// попасть в посторонний разговор.
const MOVING = new Set(['clear', 'compact']);
const NOT_FOUND = { error: 'not found' };

// Запись читаем только если она целая и лежит под своим именем: чужой или битый файл
// не должен ломать остальных участников.
function readMember(bus, id) {
  let file;
  try { file = memberFile(bus, id); } catch { return null; }
  const m = readJson(file);
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  if (m.id !== id || typeof m.tool !== 'string') return null;
  return m;
}

export function getMember(bus, id) {
  return readMember(bus, id);
}

export function listMembers(bus) {
  let files;
  try { files = readdirSync(join(bus.dir, 'members')); } catch { return []; }
  return files
    .filter((f) => f.endsWith('.json'))
    .map((f) => readMember(bus, f.slice(0, -5)))
    .filter(Boolean)
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

// Жив ли сам процесс участника. Цепочку movedTo смотрит prune, не эта функция.
export function isAlive(bus, m) {
  return sameProcess(m, bus.procOf);
}

// Тот же ли это процесс: tool, pid, момент запуска и загрузка совпали (пустая загрузка не доказывает ничего).
function sameServed(m, tool, proc) {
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
export function servedBy(bus, tool, proc) {
  if (!proc) return null;
  return newest(listMembers(bus).filter((m) => m.movedTo == null && sameServed(m, tool, proc)));
}

// Конец цепочки movedTo: участник без movedTo. Цикл и пропавшее звено - null.
function chainEnd(bus, m) {
  const seen = new Set();
  let cur = m;
  while (cur) {
    if (cur.movedTo == null) return cur;
    if (seen.has(cur.id)) return null;
    seen.add(cur.id);
    cur = readMember(bus, cur.movedTo);
  }
  return null;
}

const defaultName = (tool, id) => cleanName(`${tool}-${id.slice(0, 8)}`);

// Кто сейчас отвечает за id с учётом movedTo. Участника нет, его удалили или цепочка оборвана - null.
export function currentMember(bus, id) {
  return chainEnd(bus, readMember(bus, id));
}

// Имя, которое видят люди: живое имя от адаптера (его меняет сама сессия) важнее сохранённого.
export function visibleName(bus, m) {
  let live = null;
  try { live = bus.adapters?.[m.tool]?.liveName?.(m, bus.env); } catch { /* адаптер недоступен */ }
  return cleanName(live) || cleanName(m.name) || defaultName(m.tool, m.id);
}

// Конечные участники для набора записей, без дублей по конечному id.
function finals(bus, records) {
  const out = new Map();
  for (const m of records) {
    const end = chainEnd(bus, m);
    if (end && !out.has(end.id)) out.set(end.id, end);
  }
  return [...out.values()];
}

const choose = (list) => {
  if (list.length === 1) return { member: list[0] };
  if (list.length > 1) return { error: 'ambiguous', candidates: list };
  return null;
};

// Адрес: полный id, уникальный префикс от 6 знаков или имя. Живые по имени важнее закрытых.
export function resolveMember(bus, arg) {
  if (typeof arg !== 'string' || arg === '') return NOT_FOUND;
  const all = listMembers(bus);
  const exact = all.find((m) => m.id === arg);
  if (exact) {
    const end = chainEnd(bus, exact);
    return end ? { member: end } : NOT_FOUND;
  }
  if (arg.length >= MIN_PREFIX) {
    const r = choose(finals(bus, all.filter((m) => m.id.startsWith(arg))));
    if (r) return r;
  }
  // Имя занимает только живой: сначала смотрим живых с таким видимым именем, без movedTo.
  const named = all.filter((m) => visibleName(bus, m) === arg);
  const live = choose(named.filter((m) => isAlive(bus, m)));
  if (live) return live;
  // Живых нет: закрытые с этим именем ведут к своим нынешним id; среди них живые важнее.
  const ends = finals(bus, named);
  const aliveEnds = ends.filter((m) => isAlive(bus, m));
  return choose(aliveEnds.length ? aliveEnds : ends) ?? NOT_FOUND;
}

// Имя, свободное среди живых участников. Записи из `giving` (их процесс отдаёт адрес
// в этом вызове) и сама запись `id` имя не занимают.
function freeName(bus, base, id, giving) {
  const taken = new Set(listMembers(bus)
    .filter((m) => m.id !== id && !giving.has(m.id) && isAlive(bus, m))
    .map((m) => visibleName(bus, m)));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const name = `${cutName(base, NAME_MAX - suffix.length)}${suffix}`;
    if (!taken.has(name)) return name;
  }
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

const errorText = (e) => String(e?.message ?? e);

// Письма по участнику, который сейчас отвечает за отправителя; '' - его в шине нет. Сам старый id
// и другие записи этого процесса сейчас перейдут к новому id, поэтому считаем их новым.
function bySender(bus, records, member, giving) {
  const groups = new Map();
  for (const rec of records) {
    const end = currentMember(bus, rec.from);
    const id = giving.some((m) => m.id === end?.id) ? member.id : end?.id ?? '';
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
// false - записи не удалось перечислить, удалять их нельзя.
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
    journal(bus, { ev: 'uncertain-failed', id: old.id, error: errorText(e) });
    return false;
  }
  for (const [sender, records] of groups) {
    records.sort(byTime);
    for (let n = 0; n * NOTICE_LETTERS < records.length; n += 1) {
      const part = records.slice(n * NOTICE_LETTERS, (n + 1) * NOTICE_LETTERS);
      const result = sender === '' ? 'not found'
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
  return true;
}

// После переноса записи старого id не нужны. Не удалились - доживут до срока, регистрация уже прошла.
function dropMoved(bus, id) {
  try {
    dropHanded(bus, id, { sender: false });
  } catch (e) {
    journal(bus, { ev: 'handed-failed', id, error: errorText(e) });
  }
}

async function registerLocked(bus, {
  id, tool, name, cwd, proc: procArg, reason, at,
}) {
  const proc = procArg ?? null;
  const existing = readMember(bus, id);

  const current = reason === 'compact' ? lateCompact(bus, tool, id, existing, proc) : null;
  if (current) {
    journal(bus, { ev: 'compact-ignored', tool, id, current: current.id });
    return { member: current, notified: [], ignored: true };
  }

  // Остальные записи этого же процесса: он больше их не обслуживает.
  const giving = proc ? listMembers(bus).filter((m) => m.id !== id && sameServed(m, tool, proc)) : [];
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
  delete member.movedTo;
  delete member.deadSince;

  // Порядок важен: запись нового id, предупреждения (только clear), ящик и ожидания, movedTo
  // в старой, удаление записей о передаче. Предупреждения, ящик и ожидания повторяемы, так что
  // повтор после сбоя посередине (обе записи за процессом, перенос не закончен) его заканчивает.
  // Предупреждения после такого сбоя восстанавливает только повтор того же clear. Другой clear или
  // compact закончит перенос и удалит записи старого id, и о части писем отправители могут не узнать.
  // Сам незаконченный перенос нигде не записан.
  // Блокировки box-* и expect берём под members, как велит порядок захвата.
  writeJson(memberFile(bus, id), member);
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
    const kept = { ...old };
    delete kept.deadSince;
    writeJson(memberFile(bus, old.id), {
      ...kept, ...(move ? { movedTo: id } : {}), pid: null, updatedAt: bus.now(),
    });
    if (move && listed) dropMoved(bus, old.id);
  }
  // Уборка строго после записи: вернувшийся участник уже без deadSince и не попадёт под неё.
  // Сбой уборки не отменяет регистрацию.
  try { await pruneLocked(bus); } catch (e) { journal(bus, { ev: 'prune-failed', error: errorText(e) }); }
  return { member, notified: [...notified], ignored: false };
}

export async function register(bus, args) {
  checkId(args.id);
  // Время по умолчанию - момент вызова, а не выхода из очереди на блокировку.
  const at = args.at ?? bus.now();
  return withLock(bus, 'members', () => registerLocked(bus, { ...args, at }));
}

// Сначала ожидания участника и записи о передаче, затем ящик, запись последней: при сбое запись
// остаётся, и следующий проход (или повтор removeMember) найдёт остальное. Наоборот ящик с письмами осиротел бы навсегда.
// Ящик и запись удаляются под box-<id>: параллельный put проверяет запись под той же блокировкой
// и не оставит ящик без записи.
async function dropMember(bus, id) {
  await removeOwned(bus, id);
  dropHanded(bus, id);
  await withLock(bus, `box-${checkId(id)}`, () => {
    rmSync(mailDir(bus, id), { recursive: true, force: true });
    rmSync(memberFile(bus, id), { force: true });
  });
}

export async function removeMember(bus, id) {
  checkId(id);
  return withLock(bus, 'members', () => dropMember(bus, id));
}

// Запись жива, пока жив её процесс. Старый id (с movedTo) жив, пока жив конец цепочки:
// иначе его забыли бы через 7 дней при работающем процессе, и запоздалый compact
// выглядел бы как compact с неизвестным id и перенёс ящик обратно.
async function pruneLocked(bus) {
  const now = bus.now();
  const removed = [];
  const records = listMembers(bus);
  // Решения принимаем по снимку до удаления: цепочка не должна меняться по ходу прохода.
  const verdict = records.map((m) => {
    const end = m.movedTo == null ? m : chainEnd(bus, m);
    return [m, Boolean(end) && isAlive(bus, end)];
  });
  for (const [m, alive] of verdict) {
    // Сбой одного участника не должен останавливать проход: иначе застрявший ящик
    // блокировал бы уборку остальных при каждом проходе.
    try {
      if (alive) {
        if ('deadSince' in m) {
          const revived = { ...m, updatedAt: now };
          delete revived.deadSince;
          writeJson(memberFile(bus, m.id), revived);
        }
      } else if (!Number.isFinite(m.deadSince)) {
        writeJson(memberFile(bus, m.id), { ...m, deadSince: now, updatedAt: now });
      } else if (now - m.deadSince > WEEK) {
        await dropMember(bus, m.id);
        removed.push(m.id);
      }
    } catch (e) {
      journal(bus, { ev: 'prune-failed', error: errorText(e) });
    }
  }
  try { pruneHanded(bus); } catch (e) { journal(bus, { ev: 'prune-failed', error: errorText(e) }); }
  return removed;
}

export async function prune(bus) {
  return withLock(bus, 'members', () => pruneLocked(bus));
}
