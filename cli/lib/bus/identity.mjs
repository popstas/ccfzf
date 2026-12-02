// Кто вызвал CLI: ближайший процесс агента среди родителей и сессия, которую он обслуживает.
// Id сессии называет адаптер этого процесса. Всё, что команда делает от имени сессии, идёт под той же
// блокировкой `members`, что и проверка: запись этого id есть, без movedTo, её обслуживает этот же живой
// процесс, и id, прочитанный снова, тот же. Иначе отказ, и ничего не меняется.
import { PROC_UNKNOWN, processState } from './proc.mjs';
import { checkId, withLock } from './store.mjs';
import {
  joinBus, listMembers, MEMBERS_UNREADABLE, removeMember, sameServed,
} from './members.mjs';
import { errorMessage } from './render.mjs';

export const UNKNOWN_SESSION = 'cannot tell which session this is';
export const SESSION_CHANGED = 'session changed, run the command again';
export const PROCESS_UNREADABLE = 'process unreadable';
const MAX_DEPTH = 256;

// Отказ: команда ничего не изменила, текст - для человека и агента.
export class Refusal extends Error {}

// Ближайший предок (начиная с startPid), у которого matchProcess какого-то адаптера не null. 'other' - отказ,
// и выше не поднимаемся, даже если там окно агента. Процесс, который не прочитать, обрывает поиск отказом:
// это не доказывает, что агента нет. Пропавший родитель и конец цепочки - агента нет, тоже отказ.
export function caller(bus, startPid = process.ppid) {
  const seen = new Set();
  for (let pid = startPid; Number.isInteger(pid) && pid > 0 && !seen.has(pid) && seen.size < MAX_DEPTH;) {
    seen.add(pid);
    const proc = bus.procOf(pid);
    // unreadable - для хука: «не узнали» нельзя путать с «агента нет».
    if (proc === PROC_UNKNOWN) return { error: `${UNKNOWN_SESSION}: a parent process can't be read`, unreadable: true };
    if (!proc) break;
    for (const adapter of Object.values(bus.adapters ?? {})) {
      let kind;
      try { kind = adapter.matchProcess?.(proc, bus.env) ?? null; } catch { return { error: UNKNOWN_SESSION }; }
      if (kind === 'interactive') return { adapter, proc };
      if (kind !== null) return { error: `${UNKNOWN_SESSION}: the nearest agent process is not an interactive session` };
    }
    pid = proc.ppid;
  }
  return { error: `${UNKNOWN_SESSION}: not run from an agent session` };
}

// Id сессии от адаптера: {id, name, cwd} или {error}.
function sessionOf(bus, adapter, proc) {
  let s;
  try { s = adapter.session?.({ env: bus.env, proc }); } catch { return { error: UNKNOWN_SESSION }; }
  if (!s) return { error: UNKNOWN_SESSION };
  if (s.error) return { error: String(s.error) };
  try { checkId(s.id); } catch { return { error: UNKNOWN_SESSION }; }
  return { id: s.id, name: s.name ?? null, cwd: s.cwd ?? null };
}

// Вызывающий до блокировки: {adapter, tool, proc, id, name, cwd} или {error}.
export function whoAmI(bus, startPid = process.ppid) {
  const c = caller(bus, startPid);
  if (c.error) return c;
  const s = sessionOf(bus, c.adapter, c.proc);
  if (s.error) return s;
  return {
    adapter: c.adapter, tool: c.adapter.tool, proc: c.proc, ...s,
  };
}

// Под members: id читаем снова. Пока команда ждала блокировку, разговор мог смениться.
function sameSession(bus, who) {
  const again = sessionOf(bus, who.adapter, who.proc);
  if (again.error) throw new Refusal(again.error);
  if (again.id !== who.id) throw new Refusal(SESSION_CHANGED);
}

const notMember = (who) => who.adapter.notMember ?? 'not a member';
const servesOther = (who, other) => (typeof who.adapter.servesOther === 'function'
  ? who.adapter.servesOther(other, who.id)
  : `this process still serves ${other}`);

// Самая свежая другая запись без movedTo, которую обслуживает этот же процесс.
function otherServed(all, who) {
  return all
    .filter((m) => m.id !== who.id && m.movedTo == null && sameServed(m, who.tool, who.proc))
    .reduce((a, b) => (!a || (Number(b.updatedAt) || 0) > (Number(a.updatedAt) || 0) ? b : a), null);
}

// Проверка вызывающего под members, раньше действия. Ответ - его запись; отказ - Refusal. Один список участников
// на всю проверку: он же общая проверка шины.
export function standing(bus, who) {
  let all;
  try { all = listMembers(bus); } catch { throw new Refusal(MEMBERS_UNREADABLE); }
  sameSession(bus, who);
  const other = otherServed(all, who);
  if (other) throw new Refusal(servesOther(who, other.id));
  const rec = all.find((m) => m.id === who.id);
  if (!rec) throw new Refusal(notMember(who));
  if (rec.movedTo != null) throw new Refusal(`session ${who.id} has moved to ${chainEnd(all, rec) ?? 'a session that is gone'}`);
  if (!sameServed(rec, who.tool, who.proc)) {
    // Процесс снят или закрыт: вступить снова можно. Живой или непрочитанный другой процесс адрес не отдаёт.
    if (rec.pid == null || processState(rec, bus.procOf) === 'gone') throw new Refusal(notMember(who));
    throw new Refusal(`session ${who.id} is served by another process`);
  }
  const state = processState(rec, bus.procOf);
  if (state === 'unknown') throw new Refusal(PROCESS_UNREADABLE);
  if (state === 'gone') throw new Refusal(UNKNOWN_SESSION);
  return rec;
}

// Нынешний id по цепочке movedTo из уже прочитанного списка; цикл или пропавшее звено - null (как в joinBus).
function chainEnd(all, rec) {
  const byId = new Map(all.map((m) => [m.id, m]));
  const seen = new Set();
  for (let cur = rec; cur; cur = byId.get(cur.movedTo)) {
    if (cur.movedTo == null) return cur.id;
    if (seen.has(cur.id)) return null;
    seen.add(cur.id);
  }
  return null;
}

// fn(member) под той же members, что и проверка. {value} или {error}. Ошибка действия - текст (errorMessage): отказ
// как есть (его сообщение - уже строка), остальное (таймаут блокировки, сбой чтения) - его сообщение.
export async function asSelf(bus, who, fn) {
  try {
    return { value: await withLock(bus, 'members', async () => fn(standing(bus, who))) };
  } catch (e) {
    return { error: errorMessage(e) };
  }
}

// Выйти из шины: проверка и удаление под одной members.
export async function leaveSelf(bus, who) {
  try {
    await removeMember(bus, who.id, { check: () => standing(bus, who) });
    return { value: who.id };
  } catch (e) {
    return { error: errorMessage(e) };
  }
}

// Вступить (msg join и первый msg send). Адаптер без joinsByCommand вступает только через свой хук: тут
// только проверка, и имя не меняется. Ответ: {member, joined} или {error}; stopped - шина стоит.
export async function joinSelf(bus, who, { name } = {}) {
  if (!who.adapter.joinsByCommand) {
    if (name != null) return { error: `a ${who.tool} session gets its name when it starts` };
    const r = await asSelf(bus, who, (member) => member);
    if (r.error) return { error: r.error, ...(r.error === MEMBERS_UNREADABLE ? { stopped: true } : {}) };
    return { member: r.value, joined: false };
  }
  let r;
  try {
    r = await joinBus(bus, {
      id: who.id,
      tool: who.tool,
      name: name ?? null,
      cwd: who.cwd,
      proc: who.proc,
      newName: who.name,
      check: () => sameSession(bus, who),
    });
  } catch (e) {
    return { error: errorMessage(e) };
  }
  if (r.refused === 'stopped') return { error: MEMBERS_UNREADABLE, stopped: true };
  if (r.refused === 'other') return { error: servesOther(who, r.other) };
  if (r.refused === 'moved') return { error: `session ${who.id} has moved to ${r.current ?? 'a session that is gone'}` };
  if (r.refused === 'taken') return { error: `session ${who.id} is served by another process` };
  return { member: r.member, joined: r.registered };
}

// Интерфейс плана: кто я, с вступлением или без. {member} или {error}.
export async function self(bus, { join = false, name } = {}, { startPid = process.ppid } = {}) {
  const who = whoAmI(bus, startPid);
  if (who.error) return { error: who.error };
  if (join) {
    const r = await joinSelf(bus, who, { name });
    return r.error ? { error: r.error } : { member: r.member };
  }
  const r = await asSelf(bus, who, (member) => member);
  return r.error ? { error: r.error } : { member: r.value };
}
