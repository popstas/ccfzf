// Участники шины: запись о сессии, процесс, который её обслуживает, и переезд на новый id.
// Все изменения идут под блокировкой `members`. Блокировка не реентерантная, поэтому
// публичные функции только берут её, а работают внутренние (без блокировки).
import {
  readdirSync, renameSync, rmSync, rmdirSync, existsSync, linkSync, unlinkSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { sameProcess } from './proc.mjs';
import {
  readJson, checkId, ensureDir, writeJson, journal, withLock,
} from './store.mjs';

const WEEK = 7 * 24 * 3600 * 1000;
const NAME_MAX = 80;
const MIN_PREFIX = 6;
// Только при этих причинах новый id наследует ящик: при других письмо не должно
// попасть в посторонний разговор.
const MOVING = new Set(['clear', 'compact']);
// Управляющие символы: C0, DEL, C1 и разделители строк/абзацев Unicode.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const NOT_FOUND = { error: 'not found' };

// id попадает в путь, поэтому каждый проходит checkId (в том числе movedTo из записей).
const memberFile = (bus, id) => join(bus.dir, 'members', `${checkId(id)}.json`);
const mailDir = (bus, id) => join(bus.dir, 'mail', checkId(id));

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

// Имя без управляющих символов, до 80 знаков. Пара суррогатов на границе не рвётся.
function cleanName(s) {
  if (typeof s !== 'string') return '';
  return cutName(s.replace(CONTROL, ' ').trim(), NAME_MAX);
}

function cutName(s, max) {
  if (s.length <= max) return s;
  let end = max;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1; // верхняя половина пары осталась бы без нижней
  return s.slice(0, end).trimEnd();
}

const defaultName = (tool, id) => cleanName(`${tool}-${id.slice(0, 8)}`);

// Имя, которое видят люди: живое имя от адаптера (его меняет сама сессия) важнее сохранённого.
function visibleName(bus, m) {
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

// Ящик старого id переходит к новому. Пока без блокировок ящиков и ожиданий: их добавит moveBox.
// Нового ящика нет - переименовываем каталог. Есть - письма переносятся по одному
// и ничего не перезаписывается (письмо с занятым именем остаётся на месте).
function moveMail(bus, from, to) {
  const src = mailDir(bus, from);
  const dst = mailDir(bus, to);
  if (!existsSync(src)) return;
  if (!existsSync(dst)) {
    ensureDir(dirname(dst));
    renameSync(src, dst);
    return;
  }
  for (const f of readdirSync(src)) {
    try {
      linkSync(join(src, f), join(dst, f)); // EEXIST, если имя занято: rename затёр бы чужое письмо
      unlinkSync(join(src, f));
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
  try { rmdirSync(src); } catch { /* остались письма с занятыми именами */ }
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

function registerLocked(bus, {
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

  // Порядок важен: запись нового id, затем ящик, затем movedTo в старой. Так повтор после
  // сбоя посередине (обе записи за процессом, ящик не перенесён) заканчивает перенос.
  writeJson(memberFile(bus, id), member);
  for (const old of giving) {
    const move = MOVING.has(reason) && old.movedTo == null;
    if (move) moveMail(bus, old.id, id);
    writeJson(memberFile(bus, old.id), {
      ...old, ...(move ? { movedTo: id } : {}), pid: null, updatedAt: bus.now(),
    });
  }
  // Уборка строго после записи: вернувшийся участник уже без deadSince и не попадёт под неё.
  // Сбой уборки не отменяет регистрацию.
  try { pruneLocked(bus); } catch (e) { journal(bus, { ev: 'prune-failed', error: String(e?.message ?? e) }); }
  return { member, notified: [], ignored: false };
}

export async function register(bus, args) {
  checkId(args.id);
  // Время по умолчанию - момент вызова, а не выхода из очереди на блокировку.
  const at = args.at ?? bus.now();
  return withLock(bus, 'members', () => registerLocked(bus, { ...args, at }));
}

// Ящик первым, запись последней: при сбое или обрыве запись остаётся, и следующий проход
// (или повтор removeMember) найдёт ящик. Наоборот ящик с письмами осиротел бы навсегда.
function dropMember(bus, id) {
  rmSync(mailDir(bus, id), { recursive: true, force: true });
  rmSync(memberFile(bus, id), { force: true });
}

export async function removeMember(bus, id) {
  checkId(id);
  return withLock(bus, 'members', () => dropMember(bus, id));
}

// Запись жива, пока жив её процесс. Старый id (с movedTo) жив, пока жив конец цепочки:
// иначе его забыли бы через 7 дней при работающем процессе, и запоздалый compact
// выглядел бы как compact с неизвестным id и перенёс ящик обратно.
function pruneLocked(bus) {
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
        dropMember(bus, m.id);
        removed.push(m.id);
      }
    } catch (e) {
      journal(bus, { ev: 'prune-failed', error: String(e?.message ?? e) });
    }
  }
  return removed;
}

export async function prune(bus) {
  return withLock(bus, 'members', () => pruneLocked(bus));
}
