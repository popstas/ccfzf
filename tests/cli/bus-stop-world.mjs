// Общее для bus-stop.test.mjs, bus-stop-status.test.mjs и bus-stop-checks.test.mjs (не тест): участники, поломки
// записей и списка, мир шины.
import './bus-guard.mjs';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { deliver } from '../../cli/lib/bus/core.mjs';
import { register } from '../../cli/lib/bus/members.mjs';
import { withLock, writeJson } from '../../cli/lib/bus/store.mjs';
import { fakeBus, fakeProc, gate, soon, journalLines, breakFile, RECORD_BREAKS, LIST_BREAKS } from './bus-fake.mjs';

export const DAY = 24 * 3600 * 1000;
export const T0 = 1_700_000_000_000;
export const UNREAD = 'members unreadable';
export const STOPPED = { status: 'stored', reason: UNREAD };
export const A = 'aaaaaa01-0000'; // отправитель
export const B = 'bbbbbb02-0000';
export const C = 'cccccc03-0000';
export const D = 'dddddd04-0000';
export const N = 'eeeeee05-0000';
export const U = 'f1f1f101-0000'; // посторонний: ни с кем не связан
export const Z = 'f2f2f202-0000'; // закрыт 8 суток назад, его удалит первая же уборка

export const memberPath = (bus, id) => join(bus.dir, 'members', `${id}.json`);
export const ls = (dir) => { try { return readdirSync(dir).sort(); } catch { return []; } };
export const ev = (bus, kind) => journalLines(bus).filter((l) => l.ev === kind);
export const msgIdOf = (text) => /^\[claude-wt mail ([^\]]+)\]/.exec(text)?.[1];
export const calledWith = (calls) => calls.map((c) => [c.member.id, msgIdOf(c.text)]);
export const handedAll = (...ids) => ids.map((to) => ({ to, status: 'handed' }));
export const readExp = (bus, id) => JSON.parse(readFileSync(join(bus.dir, 'expect', `${id}.json`), 'utf8'));
export const addExpect = (bus, msgId, owner, ids) => writeJson(join(bus.dir, 'expect', `${msgId}.json`), {
  msgId, owner, waiting: [{ ids }], dueAt: T0, minutes: 1,
});
export const letter = (id, to) => ({
  id, from: { id: A, tool: 'fake', name: 'worker' }, to, ts: 0, body: `текст ${id}`,
});
// Что лежит во всех ящиках: id ящика -> пары «id письма, to». Пустых ящиков в ответе нет.
export const boxes = (bus) => Object.fromEntries(ls(join(bus.dir, 'mail')).map((id) => {
  const dir = join(bus.dir, 'mail', id);
  return [id, ls(dir).map((n) => JSON.parse(readFileSync(join(dir, n), 'utf8'))).map((l) => [l.id, l.to]).sort()];
}).filter(([, list]) => list.length > 0));

// Починка, которую можно позвать дважды: в середине проверки и в finally.
export const once = (restore) => {
  let done = false;
  return () => { if (!done) { done = true; restore(); } };
};
// Выполнить fn, пока сломано, и всегда вернуть как было.
export const during = async (restore, fn) => { try { return await fn(); } finally { restore(); } };

export const breakRecord = (bus, id, how = 'dir') => once(breakFile(memberPath(bus, id), how));
// Все способы остановить шину: [имя, (bus, id) => починка]. Сломанному списку id не важен.
export const RECORD_STOPS = RECORD_BREAKS.map((how) => [`запись: ${how}`, (bus, id) => breakRecord(bus, id, how)]);
export const LIST_STOPS = Object.entries(LIST_BREAKS).map(([what, spoil]) => [`список: ${what}`, (bus) => once(spoil(join(bus.dir, 'members')))]);
// Посторонняя запись (U) - два вида поломки. Шина её только читает: readMember на любой вид даёт одну и ту же ошибку
// unreadable с разной причиной, а «вид -> ошибка» держат bus-members (dir и mode, BROKEN). Остаются dir (работает
// и под root) и битый JSON (испорченное содержимое: breakFile поймает, если шина его заменит или удалит).
export const STRANGER_BREAKS = ['dir', 'битый JSON'];
const strangerKind = (how) => STRANGER_BREAKS.some((b) => how === `запись: ${b}`);
// Все способы остановить шину посторонней записью или списком: [имя, (bus, id) => починка].
export const STRANGER_STOPS = [...RECORD_STOPS.filter(([how]) => strangerKind(how)), ...LIST_STOPS];
// То же для каждой из записей targets ({описание: id}); сломанный список - по одному разу, посторонняя - STRANGER_BREAKS.
export const each = (targets) => [
  ...RECORD_STOPS.flatMap(([how, stop]) => Object.entries(targets)
    .filter(([, id]) => id !== U || strangerKind(how))
    .map(([who, id]) => [`${who}, ${how}`, (bus) => stop(bus, id), id])),
  ...LIST_STOPS.map(([how, stop]) => [how, stop, null]),
];

// Держит блокировку, пока проверка не отпустит. Возвращает функцию отпускания.
export async function hold(bus, name) {
  const release = gate();
  const taken = gate();
  const done = withLock(bus, name, () => { taken.open(); return release.opened; });
  await soon(taken.opened);
  return async () => { release.open(); await done; };
}

// A (pid 10) - отправитель, U (pid 90) - посторонний. Адаптеры: fake - push, wait - приёмник, still - none.
// У всех есть switchedAt, поэтому перед вызовом шина пишет запись о передаче.
export async function world(t, opts) {
  const f = fakeBus({ switchedAt: () => null, ...opts });
  t.after(f.cleanup);
  const { bus, procs } = f;
  const adapter = bus.adapters.fake;
  bus.adapters.wait = { ...adapter, tool: 'wait', wake: 'waiter' };
  bus.adapters.still = { ...adapter, tool: 'still', wake: 'none' };
  const add = async (id, pid, over = {}) => {
    procs.set(pid, fakeProc(pid));
    const r = await register(bus, {
      tool: 'fake', cwd: '/w', reason: 'startup', name: `n-${id.slice(0, 6)}`, id, proc: fakeProc(pid), ...over,
    });
    return r.member;
  };
  const waiter = (id, pid) => {
    procs.set(pid, fakeProc(pid));
    const { started, boot } = fakeProc(pid);
    writeJson(join(bus.dir, 'waiters', `${id}.json`), { pid, pidStarted: started, boot });
  };
  const a = await add(A, 10);
  await add(U, 90);
  return {
    ...f, adapter, add, waiter, a,
  };
}

// Закрытый участник, которого удалит первая уборка. Писем у него нет, есть ящик с чужим файлом.
export function addExpired(bus) {
  writeJson(memberPath(bus, Z), {
    id: Z, tool: 'fake', name: 'expired', pid: null, joinedAt: T0, updatedAt: T0, deadSince: T0 - 8 * DAY,
  });
  writeJson(join(bus.dir, 'mail', Z, 'note'), {});
}
export const KINDS = {
  push: { tool: 'fake', ok: { status: 'handed' } },
  waiter: { tool: 'wait', ok: { status: 'pending' } },
  none: { tool: 'still', ok: { status: 'stored', reason: 'cannot wake' } },
};
// Сломать в первом вызове адаптера для получателя id; action может поменять что-то до поломки и задать ответ.
export function breakInCall({ calls, adapter }, id, stop, action = () => undefined) {
  const { deliver: original } = adapter;
  const state = { restore: () => {}, broke: false };
  adapter.deliver = async (member, ...rest) => {
    let answer;
    if (member.id === id && !state.broke) {
      answer = await action();
      state.restore = stop();
      state.broke = true;
    }
    const r = await original(member, ...rest);
    return answer ?? r;
  };
  assert.equal(calls.length, 0);
  return state;
}
