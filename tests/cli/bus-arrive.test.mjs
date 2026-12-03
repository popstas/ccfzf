// arrive: SessionStart в разговор, который не вступал в шину, снимает процесс с участника, которого он
// обслуживал (A1). Решение и действие под одной members. register при этом не меняется.
// Функции шины настоящие, блокировки настоящие, процессы - таблица procOf, часы свои.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as members from '../../cli/lib/bus/members.mjs';
import { send, deliver } from '../../cli/lib/bus/core.mjs';
import { put as putLetter } from '../../cli/lib/bus/mailbox.mjs';
import { PROC_UNKNOWN } from '../../cli/lib/bus/proc.mjs';
import { withLock, writeJson } from '../../cli/lib/bus/store.mjs';
import {
  breakFile, fakeBus, fakeProc, gate, LIST_BREAKS, lockWaiters, onFsync, RECORD_BREAKS, SHORT_LOCK, soon, treeOf, until,
} from './bus-fake.mjs';

const {
  register, servedBy, resolveMember, prune,
} = members;
const arrive = (...args) => members.arrive(...args);

const DAY = 24 * 3600 * 1000;
const T0 = 1_700_000_000_000;
const AT = T0 + 60_000;
const P = 20; // процесс проверяемой сессии
const A = 'aaaaaa01-0000'; // отправитель, процесс 10
const Y = 'bbbbbb02-0000'; // участник, которого обслуживает процесс P
const X = 'cccccc03-0000'; // разговор, который не вступал
const Z = 'dddddd04-0000'; // новый id после clear
const O = '0000000a-0000'; // старая запись того же процесса
const L = 'eeeeee05-0000'; // жив (процесс 30), отметка ошибочная и старая
const G = 'eeeeee06-0000'; // закрыт (процесс 40), отметки нет
const E = 'eeeeee07-0000'; // закрыт больше 7 суток, с письмом
const D1 = 'ffffff01-0000'; // приманка: тот же pid, другой tool
const D2 = 'ffffff02-0000'; // приманка: тот же pid, другой запуск
const D3 = 'ffffff03-0000'; // приманка: тот же pid, другая загрузка
const GONE = { status: 'stored', reason: 'process gone' };
const UNREADABLE = (e) => e instanceof Error && e.message === 'process unreadable';

const memberPath = (bus, id) => join(bus.dir, 'members', `${id}.json`);
const readRec = (bus, id) => JSON.parse(readFileSync(memberPath(bus, id), 'utf8'));
const has = (bus, id) => existsSync(memberPath(bus, id));
const letter = (id, to) => ({
  id, from: { id: A, tool: 'fake', name: 'sender' }, to, ts: 0, body: `текст ${id}`,
});
const box = (bus, id) => {
  try { return readdirSync(join(bus.dir, 'mail', id)).map((n) => JSON.parse(readFileSync(join(bus.dir, 'mail', id, n), 'utf8')).id).sort(); } catch { return []; }
};
const mailIds = (calls) => calls.map((c) => [c.member.id, /^\[claude-wt mail (\S+)\]/.exec(c.text)?.[1]]);
const served = (pid, over = {}) => ({
  pid, pidStarted: 1000 + pid, boot: 'boot-1', ...over,
});

// Весь каталог шины, кроме блокировок, и журнал побайтно.
const snapshot = (bus) => {
  let journalText = null;
  try { journalText = readFileSync(join(bus.dir, 'journal.jsonl'), 'utf8'); } catch { /* журнала ещё нет */ }
  return { tree: treeOf(bus), journal: journalText };
};
// Записи участников разобраны: порядок полей в JSON сравнению не мешает.
const norm = ({ tree, journal }) => ({
  tree: Object.fromEntries(Object.entries(tree).map(([path, text]) => [path, path.startsWith('members/') && text !== null ? JSON.parse(text) : text])),
  journal,
});
// Каким должен стать снимок после снятия процесса с записей ids в момент now: только pid, deadSince и updatedAt.
function releasedFrom(before, ids, now) {
  const want = norm(before);
  for (const id of ids) {
    const m = { ...want.tree[`members/${id}.json`], pid: null, updatedAt: now };
    delete m.deadSince;
    want.tree[`members/${id}.json`] = m;
  }
  return want;
}
const during = async (restore, fn) => { try { return await fn(); } finally { restore(); } };

// Шина: A (процесс 10) - отправитель, Y обслуживает процесс P. Одно письмо Y уже отдано (есть запись о передаче),
// второе ждёт в ящике. Сроки: Y ждёт ответа от A, A ждёт ответа от Y. Работа для prune: L, G, E.
// Приманки D1-D3 с тем же pid: снимать их нельзя.
async function world(t) {
  const f = fakeBus({ switchedAt: () => null });
  t.after(f.cleanup);
  const { bus, procs } = f;
  let now = T0;
  bus.now = () => now;
  for (const pid of [10, P, 30]) procs.set(pid, fakeProc(pid));
  const proc = fakeProc(P);
  const args = (id, reason, extra = {}) => ({
    id, tool: 'fake', cwd: '/w', name: `n-${id.slice(0, 6)}`, reason, proc, ...extra,
  });
  const reg = (id, reason, extra) => register(bus, args(id, reason, extra));
  const arr = (id, reason, extra) => arrive(bus, args(id, reason, extra));
  const write = (id, over = {}) => writeJson(memberPath(bus, id), {
    id, tool: 'fake', name: `n-${id.slice(0, 6)}`, cwd: '/w', pid: null, pidStarted: null, boot: null,
    joinedAt: T0, updatedAt: now, registeredAt: T0, ...over,
  });
  const a = (await register(bus, args(A, 'startup', { name: 'sender', proc: fakeProc(10) }))).member;
  await reg(Y, 'startup');
  await putLetter(bus, letter('letter-1', Y));
  await deliver(bus, { id: Y });
  await putLetter(bus, letter('letter-2', Y));
  writeJson(join(bus.dir, 'expect', 'exp-y.json'), {
    msgId: 'exp-y', owner: Y, waiting: [{ ids: [A] }], dueAt: T0 + DAY, minutes: 60,
  });
  writeJson(join(bus.dir, 'expect', 'exp-a.json'), {
    msgId: 'exp-a', owner: A, waiting: [{ ids: [Y] }], dueAt: T0 + DAY, minutes: 60,
  });
  write(L, { ...served(30), deadSince: now - 8 * DAY });
  write(G, served(40));
  write(E, { ...served(40), deadSince: now - 8 * DAY });
  await putLetter(bus, letter('letter-e', E));
  write(D1, { ...served(P), tool: 'other' });
  write(D2, served(P, { pidStarted: 999 }));
  write(D3, served(P, { boot: 'boot-2' }));
  const tick = () => { now += 1000; return now; };
  tick();
  return {
    ...f, a, proc, reg, arr, write, tick, now: () => now,
  };
}

// Условия, по которым приёмник (Task 5, правило 28a) решает, что запись всё ещё его: запись id есть и без
// movedTo, её обслуживает этот процесс, joinedAt и registeredAt прежние, других записей этого процесса без movedTo нет.
function waiterChecks(bus, id, proc, start) {
  const m = members.getMember(bus, id);
  return {
    record: Boolean(m) && m.movedTo == null,
    process: Boolean(m) && m.tool === 'fake' && m.pid === proc.pid && m.pidStarted === proc.started && m.boot === proc.boot,
    joinedAt: m?.joinedAt === start.joinedAt,
    registeredAt: m?.registeredAt === start.registeredAt,
    only: servedBy(bus, 'fake', proc)?.id === id,
  };
}

// --- Порядки из «Почему», с исправлением ---

test('resume X, потом clear Z: процесс снят с Y, clear ничего не переносит, новое письмо Y - stored/process gone, адаптер не звали', async (t) => {
  const w = await world(t);
  const { bus, calls } = w;
  const before = snapshot(bus);
  const at = w.tick();
  const r = await w.arr(X, 'resume', { at: AT });
  assert.deepEqual(r, { member: null, released: [Y] });
  assert.deepEqual(norm(snapshot(bus)), releasedFrom(before, [Y], at));
  assert.equal(servedBy(bus, 'fake', w.proc), null);

  const mid = snapshot(bus);
  w.tick();
  assert.deepEqual(await w.arr(Z, 'clear'), { member: null, released: [] });
  assert.deepEqual(snapshot(bus), mid);
  assert.equal(has(bus, Z), false);
  assert.equal(has(bus, X), false);

  const sent = await send(bus, { from: w.a, to: [Y], body: 'новое' });
  assert.deepEqual(sent.results, [{ to: Y, ...GONE }]);
  assert.deepEqual(mailIds(calls), [[Y, 'letter-1']]); // только письмо из подготовки
  assert.deepEqual(box(bus, Y), ['letter-2', sent.id].sort());
  assert.deepEqual(box(bus, Z), []);
  assert.equal(resolveMember(bus, Y).member.id, Y);
  assert.equal('movedTo' in readRec(bus, Y), false);
  // Сроки и запись о передаче на месте.
  for (const path of ['expect/exp-y.json', 'expect/exp-a.json', `handed/${Y}`]) {
    assert.deepEqual(Object.keys(treeOf(bus)).filter((p) => p.startsWith(path)), Object.keys(before.tree).filter((p) => p.startsWith(path)), path);
  }
});

test('resume X, потом compact X: ничего не переносится, X не участник, на диске ни байта', async (t) => {
  const w = await world(t);
  const { bus } = w;
  await w.arr(X, 'resume');
  const mid = snapshot(bus);
  w.tick();
  assert.deepEqual(await w.arr(X, 'compact'), { member: null, released: [] });
  assert.deepEqual(snapshot(bus), mid);
  assert.equal(has(bus, X), false);
  assert.deepEqual(box(bus, Y), ['letter-2']);
  assert.deepEqual(box(bus, X), []);
});

test('resume X, X вступает (с письмом), clear Z: Z получает только письма X, у Y всё своё', async (t) => {
  const w = await world(t);
  const { bus } = w;
  await w.arr(X, 'resume');
  w.tick();
  await w.reg(X, 'join');
  await putLetter(bus, letter('letter-x', X));
  w.tick();
  const r = await w.arr(Z, 'clear');
  assert.equal(r.member.id, Z);
  assert.equal(r.ignored, false);
  assert.deepEqual(box(bus, Z), ['letter-x']);
  assert.deepEqual(box(bus, Y), ['letter-2']);
  assert.equal(readRec(bus, X).movedTo, Z);
  assert.equal('movedTo' in readRec(bus, Y), false);
  assert.equal(readRec(bus, Y).pid, null);
  assert.equal(resolveMember(bus, Y).member.id, Y);
  assert.equal(resolveMember(bus, X).member.id, Z);
  assert.ok(existsSync(join(bus.dir, 'expect', 'exp-y.json')));
  assert.equal(readFileSync(join(bus.dir, 'expect', 'exp-y.json'), 'utf8').includes(Z), false);
});

test('resume X, потом снова resume Y: Y получает процесс обратно, его письмо отдаётся ему', async (t) => {
  const w = await world(t);
  const { bus, calls } = w;
  await w.arr(X, 'resume');
  w.tick();
  const r = await w.arr(Y, 'resume', { at: AT });
  assert.equal(r.member.id, Y);
  assert.equal(r.ignored, false);
  assert.deepEqual([readRec(bus, Y).pid, readRec(bus, Y).registeredAt], [P, AT]);
  assert.equal(servedBy(bus, 'fake', w.proc).id, Y);
  await deliver(bus, { id: Y });
  assert.deepEqual(mailIds(calls), [[Y, 'letter-1'], [Y, 'letter-2']]);
  assert.deepEqual(box(bus, Y), []);
  assert.equal(has(bus, X), false);
});

test('startup и неизвестная причина в невступивший разговор: тоже снятие', async (t) => {
  for (const reason of ['startup', 'unknown', 'какая-то другая', 'join']) {
    const w = await world(t);
    const before = snapshot(w.bus);
    const at = w.tick();
    assert.deepEqual(await w.arr(X, reason), { member: null, released: [Y] }, reason);
    assert.deepEqual(norm(snapshot(w.bus)), releasedFrom(before, [Y], at), reason);
  }
});

// --- Несколько записей, deadSince, никого не обслуживает, нет процесса ---

test('процесс в двух записях (одна с movedTo): сняты обе, приманки с тем же pid не тронуты, ничего не перенесено', async (t) => {
  const w = await world(t);
  const { bus } = w;
  w.write(O, { ...served(P), movedTo: Y });
  const before = snapshot(bus);
  const at = w.tick();
  const r = await w.arr(X, 'resume');
  assert.deepEqual(r, { member: null, released: [Y, O] });
  assert.deepEqual(norm(snapshot(bus)), releasedFrom(before, [Y, O], at));
  assert.equal(readRec(bus, O).movedTo, Y);
});

test('процесс в двух записях без movedTo (прерванный clear): сняты обе, сначала самая свежая', async (t) => {
  const w = await world(t);
  const { bus } = w;
  w.write(Z, { ...served(P), updatedAt: w.now() + 5 }); // новая запись clear записана, старая ещё без movedTo
  assert.equal(servedBy(bus, 'fake', w.proc).id, Z);
  const before = snapshot(bus);
  const at = w.tick();
  assert.deepEqual(await w.arr(X, 'resume'), { member: null, released: [Z, Y] });
  assert.deepEqual(norm(snapshot(bus)), releasedFrom(before, [Z, Y], at));
});

test('снятие убирает deadSince: запись и ящик живут 7 суток от новой отметки', async (t) => {
  const w = await world(t);
  const { bus } = w;
  w.write(Y, { ...readRec(bus, Y), deadSince: T0 - 8 * DAY });
  await w.arr(X, 'resume');
  assert.equal('deadSince' in readRec(bus, Y), false);
  const at = w.tick();
  await prune(bus);
  assert.equal(readRec(bus, Y).deadSince, at);
  assert.deepEqual(box(bus, Y), ['letter-2']);
});

test('процесс никого не обслуживает: resume, startup, clear и compact ничего не пишут', async (t) => {
  const w = await world(t);
  const { bus } = w;
  const fresh = fakeProc(30); // процесс L: его запись есть, но обслуживает L другой tool
  w.write(L, { ...readRec(bus, L), tool: 'other' });
  for (const [proc, label] of [[fakeProc(50), 'новый процесс'], [fresh, 'запись того же pid у другого tool']]) {
    w.procs.set(proc.pid, proc);
    for (const reason of ['resume', 'startup', 'unknown', 'clear', 'compact']) {
      const before = snapshot(bus);
      w.tick();
      assert.deepEqual(await w.arr(X, reason, { proc }), { member: null, released: [] }, `${label} ${reason}`);
      assert.deepEqual(snapshot(bus), before, `${label} ${reason}`);
    }
  }
  // После снятия процесс никого не обслуживает: повтор снятия ничего не пишет.
  await w.arr(X, 'resume');
  const before = snapshot(bus);
  w.tick();
  assert.deepEqual(await w.arr(X, 'resume'), { member: null, released: [] });
  assert.deepEqual(snapshot(bus), before);
});

test('без процесса (proc null): снятия нет, clear и compact в невступивший разговор - ничего; своя запись - как register', async (t) => {
  for (const reason of ['resume', 'startup', 'unknown', 'clear', 'compact']) {
    const w = await world(t);
    const before = snapshot(w.bus);
    w.tick();
    assert.deepEqual(await w.arr(X, reason, { proc: null }), { member: null, released: [] }, reason);
    assert.deepEqual(snapshot(w.bus), before, reason);
    assert.equal(readRec(w.bus, Y).pid, P, reason);
  }
  for (const reason of ['resume', 'startup', 'compact']) {
    const control = await world(t);
    const w = await world(t);
    control.tick();
    w.tick();
    const want = await control.reg(Y, reason, { proc: null, at: AT });
    const got = await w.arr(Y, reason, { proc: null, at: AT });
    assert.deepEqual(got, want, reason);
    assert.deepEqual(snapshot(w.bus), snapshot(control.bus), reason);
  }
});

// --- Процесс не прочитан (71c) ---

const BAD_PROCS = {
  PROC_UNKNOWN,
  'boot пуст': fakeProc(P, { boot: '' }),
  'без boot': (() => { const { boot: _, ...p } = fakeProc(P); return p; })(),
};
// Ветки arrive: своя запись, clear при обслуживании другого id, снятие, «ничего».
const BRANCHES = [[Y, 'resume'], [Y, 'compact'], [Z, 'clear'], [X, 'compact'], [X, 'resume'], [X, 'startup'], [X, 'unknown']];

test('процесс не прочитан: process unreadable в каждой ветке, на диске ни байта, адаптер не звали; потом - как без сбоя', async (t) => {
  const w = await world(t);
  const { bus, calls } = w;
  const before = snapshot(bus);
  for (const [what, proc] of Object.entries(BAD_PROCS)) {
    for (const [id, reason] of BRANCHES) {
      await assert.rejects(w.arr(id, reason, { proc }), UNREADABLE, `${what} ${id} ${reason}`);
    }
  }
  assert.deepEqual(snapshot(bus), before);
  assert.equal(calls.length, 1);
  await assert.rejects(w.arr('bad', 'resume', { proc: PROC_UNKNOWN }), /^Error: bad id$/);
  assert.deepEqual(await w.arr(X, 'resume'), { member: null, released: [Y] });
});

test('процесс не прочитан, и шина стоит или members занята: process unreadable сразу, в очередь не встаёт', async (t) => {
  const w = await world(t);
  const { bus } = w;
  const before = snapshot(bus);
  for (const how of RECORD_BREAKS) {
    await during(breakFile(memberPath(bus, L), how), async () => {
      for (const [id, reason] of BRANCHES) await assert.rejects(w.arr(id, reason, { proc: PROC_UNKNOWN }), UNREADABLE, how);
    });
  }
  for (const [how, spoil] of Object.entries(LIST_BREAKS)) {
    await during(spoil(join(bus.dir, 'members')), async () => {
      for (const [id, reason] of BRANCHES) await assert.rejects(w.arr(id, reason, { proc: PROC_UNKNOWN }), UNREADABLE, how);
    });
  }
  const entered = gate();
  const release = gate();
  const holder = withLock(bus, 'members', async () => { entered.open(); await release.opened; });
  await entered.opened;
  try {
    for (const [what, proc] of Object.entries(BAD_PROCS)) {
      for (const [id, reason] of BRANCHES) await assert.rejects(soon(w.arr(id, reason, { proc }), 2000), UNREADABLE, what);
      assert.equal(lockWaiters(bus, 'members'), 0, what);
    }
  } finally {
    release.open();
    await holder;
  }
  assert.deepEqual(snapshot(bus), before);
});

// --- Своя запись: то же, что register ---

const SAME = {
  'resume своего id': { id: Y, reason: 'resume' },
  'startup своего id': { id: Y, reason: 'startup' },
  'compact своего id': { id: Y, reason: 'compact' },
  'clear своего id': { id: Y, reason: 'clear' },
  'запись другого процесса': { setup: (w) => w.write(X, served(30)), id: X, reason: 'resume' },
  'запись другого процесса, clear': { setup: (w) => w.write(X, served(30)), id: X, reason: 'clear' },
  'закрытая запись с отметкой': { setup: (w) => w.write(X, { ...served(40), deadSince: T0 - DAY }), id: X, reason: 'startup' },
  'возврат по resume к id с movedTo': { setup: async (w) => { await w.reg(Z, 'clear'); }, id: Y, reason: 'resume' },
  'запоздалый compact (ignored)': { setup: async (w) => { await w.reg(Z, 'clear'); }, id: Y, reason: 'compact' },
  'clear в новый id, процесс обслуживает Y': { id: Z, reason: 'clear' },
  'compact в новый id, процесс обслуживает Y': { id: Z, reason: 'compact' },
};

for (const [name, s] of Object.entries(SAME)) {
  test(`arrive = register (${name}): тот же ответ, тот же диск и журнал, те же вызовы адаптера`, async (t) => {
    const control = await world(t);
    const w = await world(t);
    for (const x of [control, w]) { await s.setup?.(x); x.tick(); }
    const want = await control.reg(s.id, s.reason, { at: AT });
    const got = await w.arr(s.id, s.reason, { at: AT });
    assert.deepEqual(got, want);
    assert.deepEqual(snapshot(w.bus), snapshot(control.bus));
    for (const x of [control, w]) { x.tick(); await deliver(x.bus, { id: want.member.id }); }
    assert.deepEqual(mailIds(w.calls), mailIds(control.calls));
    assert.deepEqual(snapshot(w.bus), snapshot(control.bus));
  });
}

test('register не изменился: resume, startup и неизвестная причина в новый id по-прежнему регистрируют', async (t) => {
  for (const reason of ['resume', 'startup', 'unknown']) {
    const w = await world(t);
    const r = await w.reg(X, reason);
    assert.equal(r.member.id, X, reason);
    assert.deepEqual([readRec(w.bus, X).pid, readRec(w.bus, Y).pid], [P, null], reason);
  }
});

// --- Условия приёмника ---

test('условия приёмника (28a): до снятия выполнены все, после - не выполнены process и only, остальное прежнее', async (t) => {
  const w = await world(t);
  const { bus } = w;
  const start = readRec(bus, Y);
  assert.deepEqual(waiterChecks(bus, Y, w.proc, start), {
    record: true, process: true, joinedAt: true, registeredAt: true, only: true,
  });
  await w.arr(X, 'resume');
  assert.deepEqual(waiterChecks(bus, Y, w.proc, start), {
    record: true, process: false, joinedAt: true, registeredAt: true, only: false,
  });
});

// --- Полная остановка и занятая members ---

test('шина стоит перед снятием (запись Y, чужая запись, список): ошибка, на диске ни байта; после починки снятие проходит', async (t) => {
  const stops = [
    ...RECORD_BREAKS.flatMap((how) => [Y, L].map((id) => [`${id} ${how}`, (bus) => breakFile(memberPath(bus, id), how)])),
    ...Object.entries(LIST_BREAKS).map(([how, spoil]) => [`список ${how}`, (bus) => spoil(join(bus.dir, 'members'))]),
  ];
  for (const [label, stop] of stops) {
    const w = await world(t);
    const before = snapshot(w.bus);
    w.tick();
    await during(stop(w.bus), async () => {
      await assert.rejects(w.arr(X, 'resume'), (e) => e instanceof Error && e.message !== 'process unreadable', label);
      await assert.rejects(w.arr(X, 'clear'), (e) => e instanceof Error && e.message !== 'process unreadable', label);
    });
    assert.deepEqual(snapshot(w.bus), before, label);
    const at = w.tick();
    assert.deepEqual(await w.arr(X, 'resume'), { member: null, released: [Y] }, label);
    assert.deepEqual(norm(snapshot(w.bus)), releasedFrom(before, [Y], at), label);
  }
});

test('members занята: снятие ждёт до lock timeout, на диске ни байта; повтор снимает', async (t) => {
  const w = await world(t);
  w.bus.env = { ...w.bus.env, ...SHORT_LOCK };
  const { bus } = w;
  const before = snapshot(bus);
  const entered = gate();
  const release = gate();
  const holder = withLock(bus, 'members', async () => { entered.open(); await release.opened; });
  await entered.opened;
  try {
    const pending = w.arr(X, 'resume').then(() => 'ok', (e) => e.message);
    await until(() => lockWaiters(bus, 'members') === 1);
    assert.equal(await soon(pending, 20000), 'lock timeout');
  } finally {
    release.open();
    await holder;
  }
  assert.deepEqual(snapshot(bus), before);
  const at = w.tick();
  assert.deepEqual(await w.arr(X, 'resume'), { member: null, released: [Y] });
  assert.deepEqual(norm(snapshot(bus)), releasedFrom(before, [Y], at));
});

// --- Решение под той же members, что и действие ---

// Занять members, начать arrive, когда оно ждёт - поменять записи, отпустить. Ждёт один arrive: блокировка его.
async function whileWaiting(bus, start, change) {
  const entered = gate();
  const release = gate();
  const holder = withLock(bus, 'members', async () => { entered.open(); await release.opened; });
  await entered.opened;
  let action;
  try {
    action = start();
    action.catch(() => {});
    await until(() => lockWaiters(bus, 'members') === 1);
    await change();
  } finally {
    release.open();
    await holder;
  }
  return soon(action);
}

test('решает состояние при захвате members: X появился, пока arrive ждал - регистрация, а не снятие', async (t) => {
  const w = await world(t);
  const { bus } = w;
  const r = await whileWaiting(bus, () => w.arr(X, 'resume'), () => w.write(X, served(30)));
  assert.equal(r.member?.id, X);
  assert.equal(readRec(bus, X).pid, P);
  assert.equal(readRec(bus, Y).pid, null);
});

test('решает состояние при захвате members: процесс никого не обслуживал, Y появился, пока arrive ждал - снятие', async (t) => {
  const w = await world(t);
  const { bus } = w;
  await w.arr(X, 'resume'); // процесс никого не обслуживает
  w.tick();
  const r = await whileWaiting(bus, () => w.arr(X, 'resume'), () => w.write(Y, { ...readRec(bus, Y), ...served(P) }));
  assert.deepEqual(r, { member: null, released: [Y] });
  assert.equal(readRec(bus, Y).pid, null);
});

test('решает состояние при захвате members: clear, процесс никого не обслуживал, Y появился - перенос в Z', async (t) => {
  const w = await world(t);
  const { bus } = w;
  await w.arr(X, 'resume');
  w.tick();
  const r = await whileWaiting(bus, () => w.arr(Z, 'clear'), () => w.write(Y, { ...readRec(bus, Y), ...served(P) }));
  assert.equal(r.member?.id, Z);
  assert.equal(readRec(bus, Y).movedTo, Z);
  assert.deepEqual(box(bus, Z), ['letter-2']);
});

// --- Запись снятия и прерванное снятие ---

test('снятие пишет запись тем же способом, что и регистрация: fsync файла, затем каталога', async (t) => {
  const w = await world(t);
  const { bus } = w;
  const seen = [];
  const restore = onFsync(bus.dir, (path) => { seen.push(path.startsWith(`members/${Y}.json.`) ? 'Y' : path); });
  try { await w.arr(X, 'resume'); } finally { restore(); }
  assert.deepEqual(seen, ['Y', 'members']);
});

// Ошибка записи одной записи процесса: остальное уже снято или ещё нет, повтор с теми же аргументами доделывает.
// Порядок: записи без movedTo (свежая первой), потом с movedTo.
test('прерванное снятие: ошибка записи второй записи, первая уже снята; повтор доделывает, итог как без сбоя', async (t) => {
  for (const failing of [Y, O]) {
    const control = await world(t);
    const w = await world(t);
    for (const x of [control, w]) x.write(O, { ...served(P), movedTo: Y });
    const before = snapshot(w.bus);
    control.tick();
    const at = w.tick();
    await control.arr(X, 'resume', { at: AT });
    const restore = onFsync(w.bus.dir, (path) => {
      if (path.startsWith(`members/${failing}.json.`)) throw Object.assign(new Error('EIO: внесённая ошибка fsync'), { code: 'EIO' });
    });
    try {
      await assert.rejects(w.arr(X, 'resume', { at: AT }), /EIO/, failing);
    } finally { restore(); }
    // Промежуточное состояние: снято то, что успели записать до ошибки.
    const done = failing === Y ? [] : [Y];
    assert.deepEqual(norm(snapshot(w.bus)), releasedFrom(before, done, at), failing);
    assert.equal(servedBy(w.bus, 'fake', w.proc)?.id ?? null, failing === Y ? Y : null, failing);
    // Повтор с теми же аргументами в тот же момент: как без сбоя.
    assert.deepEqual(await w.arr(X, 'resume', { at: AT }), { member: null, released: failing === Y ? [Y, O] : [O] }, failing);
    assert.deepEqual(snapshot(w.bus), snapshot(control.bus), failing);
  }
});
