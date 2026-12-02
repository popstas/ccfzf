// Шина стоит, пока не прочитать хоть одну запись участника или не перечислить members/.
// Всё сломано по-настоящему: каталог на месте записи (EISDIR), права 000 (EACCES), битая запись (битый JSON,
// не та форма, чужой id), сломанный каталог members/.
// Каждое действие проверяем и после починки: тот же вызов должен сработать.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, readFileSync, readdirSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  send, sendCode, deliver,
} from '../../cli/lib/bus/core.mjs';
import { put as putLetter, ack } from '../../cli/lib/bus/mailbox.mjs';
import {
  register, servedBy, getMember, listMembers, resolveMember, removeMember, prune,
} from '../../cli/lib/bus/members.mjs';
import { withLock, tryLock, writeJson } from '../../cli/lib/bus/store.mjs';
import {
  fakeBus, fakeProc, gate, soon, until, journalLines, breakFile, isRoot, BREAKS, RECORD_BREAKS, LIST_BREAKS, treeOf, lockWaiters,
  afterRead,
} from './bus-fake.mjs';

const DAY = 24 * 3600 * 1000;
const T0 = 1_700_000_000_000;
const UNREAD = 'members unreadable';
const STOPPED = { status: 'stored', reason: UNREAD };
const A = 'aaaaaa01-0000'; // отправитель
const B = 'bbbbbb02-0000';
const C = 'cccccc03-0000';
const D = 'dddddd04-0000';
const N = 'eeeeee05-0000';
const U = 'f1f1f101-0000'; // посторонний: ни с кем не связан
const Z = 'f2f2f202-0000'; // закрыт 8 суток назад, его удалит первая же уборка

const memberPath = (bus, id) => join(bus.dir, 'members', `${id}.json`);
const ls = (dir) => { try { return readdirSync(dir).sort(); } catch { return []; } };
const ev = (bus, kind) => journalLines(bus).filter((l) => l.ev === kind);
const msgIdOf = (text) => /^\[claude-wt mail ([^\]]+)\]/.exec(text)?.[1];
const calledWith = (calls) => calls.map((c) => [c.member.id, msgIdOf(c.text)]);
const handedAll = (...ids) => ids.map((to) => ({ to, status: 'handed' }));
const readExp = (bus, id) => JSON.parse(readFileSync(join(bus.dir, 'expect', `${id}.json`), 'utf8'));
const addExpect = (bus, msgId, owner, ids) => writeJson(join(bus.dir, 'expect', `${msgId}.json`), {
  msgId, owner, waiting: [{ ids }], dueAt: T0, minutes: 1,
});
const letter = (id, to) => ({
  id, from: { id: A, tool: 'fake', name: 'worker' }, to, ts: 0, body: `текст ${id}`,
});
// Что лежит во всех ящиках: id ящика -> пары «id письма, to». Пустых ящиков в ответе нет.
const boxes = (bus) => Object.fromEntries(ls(join(bus.dir, 'mail')).map((id) => {
  const dir = join(bus.dir, 'mail', id);
  return [id, ls(dir).map((n) => JSON.parse(readFileSync(join(dir, n), 'utf8'))).map((l) => [l.id, l.to]).sort()];
}).filter(([, list]) => list.length > 0));

// Починка, которую можно позвать дважды: в середине проверки и в finally.
const once = (restore) => {
  let done = false;
  return () => { if (!done) { done = true; restore(); } };
};
// Выполнить fn, пока сломано, и всегда вернуть как было.
const during = async (restore, fn) => { try { return await fn(); } finally { restore(); } };

const breakRecord = (bus, id, how = 'dir') => once(breakFile(memberPath(bus, id), how));
// Все способы остановить шину: [имя, (bus, id) => починка]. Сломанному списку id не важен.
const RECORD_STOPS = RECORD_BREAKS.map((how) => [`запись: ${how}`, (bus, id) => breakRecord(bus, id, how)]);
const LIST_STOPS = Object.entries(LIST_BREAKS).map(([what, spoil]) => [`список: ${what}`, (bus) => once(spoil(join(bus.dir, 'members')))]);
const STOPS = [...RECORD_STOPS, ...LIST_STOPS];
// То же для каждой из записей targets ({описание: id}); сломанный список - по одному разу.
const each = (targets) => [
  ...RECORD_STOPS.flatMap(([how, stop]) => Object.entries(targets).map(([who, id]) => [`${who}, ${how}`, (bus) => stop(bus, id), id])),
  ...LIST_STOPS.map(([how, stop]) => [how, stop, null]),
];

// Держит блокировку, пока проверка не отпустит. Возвращает функцию отпускания.
async function hold(bus, name) {
  const release = gate();
  const taken = gate();
  const done = withLock(bus, name, () => { taken.open(); return release.opened; });
  await soon(taken.opened);
  return async () => { release.open(); await done; };
}

// A (pid 10) - отправитель, U (pid 90) - посторонний. Адаптеры: fake - push, wait - приёмник, still - none.
// У всех есть switchedAt, поэтому перед вызовом шина пишет запись о передаче.
async function world(t, opts) {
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
function addExpired(bus) {
  writeJson(memberPath(bus, Z), {
    id: Z, tool: 'fake', name: 'expired', pid: null, joinedAt: T0, updatedAt: T0, deadSince: T0 - 8 * DAY,
  });
  writeJson(join(bus.dir, 'mail', Z, 'note'), {});
}

// --- send ---

// Отправитель сменил id (A -> N), получатель C тоже (C -> D). from у send - старая запись отправителя.
async function sendWorld(t) {
  const w = await world(t);
  const { bus, add } = w;
  await add(N, 10, { reason: 'clear' });
  await add(B, 20);
  await add(C, 30);
  await add(D, 30, { reason: 'clear' });
  await putLetter(bus, letter('letter-wait', B)); // ждало в ящике ещё до отправки
  addExpect(bus, 'old-letter', B, [A, N]); // B ждёт ответа: письмо с replyTo снимет этот срок
  addExpired(bus);
  return w;
}

for (const [what, stop] of each({
  посторонняя: U, получателя: B, 'получателя, который ушёл на другой id': C, 'на конце цепочки получателя': D, отправителя: A, 'на конце цепочки отправителя': N,
})) {
  test(`send, нечитаемо (${what}): всем rejected/members unreadable, код 1, на диске ничего не изменилось; после починки тот же send работает`, async (t) => {
    const { bus, calls, a } = await sendWorld(t);
    const addresses = [B, B.slice(0, 8), `n-${B.slice(0, 6)}`, C, D, N, U, Z, 'nobody-here', 'bad/../address', ''];
    const args = {
      from: a, to: [...addresses, B, 'nobody-here'], body: 'СЕКРЕТ', replyTo: 'old-letter', replyWithin: 5,
    };
    const before = treeOf(bus);
    const lines = journalLines(bus).length;
    const r = await during(stop(bus), () => send(bus, args));
    assert.deepEqual(r, { id: r.id, results: addresses.map((to) => ({ to, status: 'rejected', reason: UNREAD })) });
    assert.equal(sendCode(r.results), 1);
    assert.deepEqual(treeOf(bus), before);
    assert.equal(calls.length, 0);
    const [prune_, ...rejects] = journalLines(bus).slice(lines);
    assert.equal(prune_.ev, 'prune-failed');
    assert.deepEqual(rejects, addresses.map((to) => ({
      t: T0, ev: 'reject', msgId: r.id, replyTo: 'old-letter', from: A, size: 12, to, reason: UNREAD,
    })));
    assert.equal(readFileSync(join(bus.dir, 'journal.jsonl'), 'utf8').includes('СЕКРЕТ'), false);

    const ok = await send(bus, { ...args, to: [B, B.slice(0, 8), C] });
    assert.deepEqual(ok, { id: ok.id, results: handedAll(B, D) });
    assert.deepEqual(calledWith(calls), [[B, 'letter-wait'], [B, ok.id], [D, ok.id]]);
    assert.deepEqual(boxes(bus), {});
    assert.deepEqual(ls(join(bus.dir, 'expect')), [`${ok.id}.json`]);
    assert.deepEqual([readExp(bus, ok.id).owner, readExp(bus, ok.id).waiting], [N, [{ ids: [B] }, { ids: [D] }]]);
    assert.equal(existsSync(memberPath(bus, Z)), false);
  });
}

test('шина стоит: обычные проверки входа идут раньше, а неизвестный отправитель тоже получает отказы', async (t) => {
  const { bus, calls, add, a } = await world(t);
  await add(B, 20);
  const good = { from: a, to: [B], body: 'x' };
  const stranger = { ...good, from: { id: 'no-such-sender', tool: 'fake' } };
  const before = treeOf(bus);
  await during(breakRecord(bus, U), async () => {
    const lines = journalLines(bus).length;
    for (const [over, error] of [
      [{ to: [] }, /^Error: no recipients$/], [{ body: '' }, /^Error: empty body$/], [{ body: 'x'.repeat(65537) }, /^Error: body is over/],
      [{ replyTo: '../x' }, /^Error: bad id$/], [{ from: { id: '../x' } }, /^Error: bad id$/], [{ replyWithin: 0 }, /^Error: bad reply-within/],
    ]) await assert.rejects(send(bus, { ...good, ...over }), error);
    assert.equal(journalLines(bus).length, lines);
    assert.deepEqual((await send(bus, stranger)).results, [{ to: B, status: 'rejected', reason: UNREAD }]);
  });
  await assert.rejects(send(bus, stranger), /^Error: sender is not a member of the bus$/);
  assert.deepEqual([treeOf(bus), calls.length], [before, 0]);
});

test('запись перестала читаться уже после проверки в send, посреди поиска адресов: отказ всем, и первому, который нашёлся', async (t) => {
  for (const how of BREAKS) {
    const { bus, calls, add, a, adapter } = await world(t);
    await add(B, 20);
    await add(C, 30);
    const before = treeOf(bus);
    let restore;
    // Имя B ищут по уже прочитанному списку: в этот момент и ломаем. Адрес C ищут по новому чтению.
    adapter.liveName = (m) => { if (m.id === C) restore ??= breakRecord(bus, U, how); return null; };
    let r;
    try { r = await send(bus, { from: a, to: [`n-${B.slice(0, 6)}`, C], body: 'x' }); } finally { restore?.(); }
    assert.equal(typeof restore, 'function');
    assert.deepEqual(r.results, [`n-${B.slice(0, 6)}`, C].map((to) => ({ to, status: 'rejected', reason: UNREAD })));
    assert.deepEqual([treeOf(bus), calls.length], [before, 0]);
  }
});

test('запись отправителя перестала читаться между проверкой и её чтением: отказ всем, а не исключение', async (t) => {
  const { bus, calls, add, a } = await world(t);
  await add(B, 20);
  const before = treeOf(bus);
  let restore;
  // Чтения записи A: уборка, проверка в send и затем сам отправитель.
  const undo = afterRead('readFileSync', memberPath(bus, A), (n) => { if (n === 2) restore = breakRecord(bus, A); });
  let r;
  try { r = await send(bus, { from: a, to: [B], body: 'x' }); } finally { undo(); restore?.(); }
  assert.equal(typeof restore, 'function');
  assert.deepEqual(r.results, [{ to: B, status: 'rejected', reason: UNREAD }]);
  assert.deepEqual([treeOf(bus), calls.length], [before, 0]);
});

// --- Адреса ---

for (const [what, stop] of STOPS) {
  test(`адрес, нечитаема посторонняя запись или список (${what}): любому адресу members unreadable; после починки прежний ответ`, async (t) => {
    const { bus, add } = await world(t);
    await add(B, 20);
    await add(C, 30);
    await add(D, 30, { reason: 'clear' });
    await add('twin-01-0000', 40, { name: 'one' });
    await add('twin-02-0000', 50, { name: 'two' });
    const ids = {
      [B]: B, [B.slice(0, 6)]: B, [`n-${B.slice(0, 6)}`]: B, [C]: D, [C.slice(0, 8)]: D, [D]: D, [U]: U, one: 'twin-01-0000',
    };
    const all = [...Object.keys(ids), 'twin-0', 'nobody-here', '../x', '', null, 5];
    await during(stop(bus, U), () => {
      for (const arg of all) assert.deepEqual(resolveMember(bus, arg), { error: UNREAD }, String(arg));
    });
    for (const [arg, id] of Object.entries(ids)) assert.equal(resolveMember(bus, arg).member?.id, id, arg);
    assert.deepEqual([resolveMember(bus, 'twin-0').error, resolveMember(bus, 'twin-0').candidates.length], ['ambiguous', 2]);
    for (const arg of ['nobody-here', '../x', '', null, 5]) assert.deepEqual(resolveMember(bus, arg), { error: 'not found' }, String(arg));
  });
}

// Строка PREFIX - и начало id участника PA, и имя участника X.
const PREFIX = 'abcdef';
const PA = 'abcdef12-0000';
const PB = 'abcdef34-0000';
for (const how of BREAKS) {
  test(`строка - и префикс id, и чужое имя (${how}): письмо уходит по префиксу, а пока запись с этим именем не прочитать - отказ`, async (t) => {
    const { bus, calls, add, a } = await world(t);
    await add(PA, 20);
    await add(B, 30, { name: PREFIX });
    const sendIt = () => send(bus, { from: a, to: [PREFIX], body: 'x' });
    assert.deepEqual((await sendIt()).results, handedAll(PA));
    const before = treeOf(bus);
    const r = await during(breakRecord(bus, B, how), sendIt);
    assert.deepEqual(r.results, [{ to: PREFIX, status: 'rejected', reason: UNREAD }]);
    assert.deepEqual([treeOf(bus), calls.length], [before, 1]);
    assert.deepEqual((await sendIt()).results, handedAll(PA));
    assert.deepEqual(calls.map((c) => c.member.id), [PA, PA]);
  });

  test(`префикс подходит двоим (${how}): ambiguous, только когда читаются все записи`, async (t) => {
    const { bus, calls, add, a } = await world(t);
    await add(PA, 20);
    await add(PB, 40);
    await add(B, 30, { name: PREFIX });
    await add(C, 50, { name: 'only-name' });
    const whole = await send(bus, { from: a, to: [PREFIX], body: 'x' });
    assert.deepEqual([whole.results[0].reason, whole.results[0].candidates.map((c) => c.id)], ['ambiguous', [PA, PB]]);
    // Нечитаемый id подходит под префикс; подходят двое прочитанных, а не читается посторонняя; имя нашлось бы одно.
    for (const [address, broken] of [[PREFIX, PB], [PREFIX, U], ['only-name', U]]) {
      const before = treeOf(bus);
      const r = await during(breakRecord(bus, broken, how), () => send(bus, { from: a, to: [address], body: 'x' }));
      assert.deepEqual(r.results, [{ to: address, status: 'rejected', reason: UNREAD }], `${address} ${broken}`);
      assert.deepEqual([treeOf(bus), calls.length], [before, 0]);
    }
    assert.equal(resolveMember(bus, 'only-name').member.id, C);
  });
}

// --- deliver ---

for (const [what, stop] of each({ посторонняя: U, получателя: B, 'на конце цепочки получателя': N })) {
  test(`deliver, нечитаемо до первого письма (${what}): вызова нет, ящик не перенесён и ничего не отмечено; после починки письма уходят по разу`, async (t) => {
    const { bus, calls, add } = await world(t);
    const b = await add(B, 20);
    await add(N, 20, { reason: 'clear' });
    // Такое состояние оставляет обрыв между записью письма и переносом: B уже ведёт к N, а письмо в старом ящике.
    for (const id of ['letter-1', 'letter-2']) await putLetter(bus, letter(id, B));
    addExpect(bus, 'letter-1', A, [B]);
    const before = treeOf(bus);
    const lines = journalLines(bus).length;
    const restore = stop(bus);
    await during(restore, async () => {
      for (const id of [B, N]) assert.deepEqual(await deliver(bus, { id }), { handed: [], reason: UNREAD }, id);
    });
    assert.deepEqual([treeOf(bus), calls.length, journalLines(bus).length], [before, 0, lines]);
    assert.deepEqual(await deliver(bus, b), { handed: ['letter-1', 'letter-2'] });
    assert.deepEqual(calledWith(calls), [[N, 'letter-1'], [N, 'letter-2']]);
    assert.deepEqual(readExp(bus, 'letter-1').waiting, [{ ids: [B, N] }]);
    assert.deepEqual(await deliver(bus, b), { handed: [] });
    assert.deepEqual(boxes(bus), {});
  });
}

// Во время первого вызова. Своя запись, конец её цепочки и каталог, в котором не открыть записи, - это сбой confirm
// (ack failed). Иначе confirm проходит целиком, и очередь останавливает проверка перед вторым письмом.
for (const [what, stop, target] of each({ посторонняя: U, получателя: B, 'на конце цепочки получателя': N })) {
  for (const clear of [false, true]) {
    if (!clear && target === N) continue;
    test(`deliver, нечитаемо во время вызова (${what}${clear ? ', после clear в том же вызове' : ''}): отданное подтверждено и больше не уходит, очередь стоит; после починки второе уходит один раз`, async (t) => {
      const { bus, calls, add, adapter } = await world(t);
      const b = await add(B, 20);
      for (const id of ['letter-1', 'letter-2']) await putLetter(bus, letter(id, B));
      const { deliver: original } = adapter;
      let restore;
      adapter.deliver = async (...args) => {
        if (calls.length === 0) {
          if (clear) {
            await add(N, 20, { reason: 'clear' });
            // Предупреждение о письме, которое сейчас уходит, лежит у отправителя: здесь оно ни при чём.
            await ack(bus, A, boxes(bus)[A].map(([id]) => id));
          }
          restore = stop(bus);
        }
        return original(...args);
      };
      const box = clear ? N : B;
      let first;
      let again;
      let left;
      let marks;
      try {
        first = await deliver(bus, b);
        again = await deliver(bus, b);
        left = boxes(bus);
        marks = ls(join(bus.dir, 'handed', box));
      } finally {
        restore?.();
      }
      const own = target === B || (clear && target === N) || what.includes('файл') || what.endsWith('права 0');
      assert.deepEqual(first, { handed: ['letter-1'], reason: own ? 'ack failed' : UNREAD });
      assert.deepEqual(again, { handed: [], reason: UNREAD });
      assert.deepEqual(left, { [box]: [['letter-2', B]] });
      assert.deepEqual(marks, clear ? [] : ['letter-1.json']); // перенос при clear записи о передаче удаляет
      assert.deepEqual(calledWith(calls), [[B, 'letter-1']]);
      assert.deepEqual(ev(bus, 'ack').filter((l) => l.msgId === 'letter-1').map((l) => l.to), [box]);
      assert.equal(ev(bus, 'ack-failed').length, own ? 1 : 0);
      assert.deepEqual(await deliver(bus, b), { handed: ['letter-2'] });
      assert.deepEqual(await deliver(bus, { id: N }), clear ? { handed: [] } : { handed: [], reason: 'not found' });
      assert.deepEqual(calledWith(calls), [[B, 'letter-1'], [box, 'letter-2']]);
      assert.deepEqual(boxes(bus), {});
    });
  }
}

test('deliver: запись получателя перестала читаться между проверкой и её чтением - та же причина, вызова нет', async (t) => {
  const { bus, calls, add } = await world(t);
  const b = await add(B, 20);
  await putLetter(bus, letter('letter-1', B));
  const before = treeOf(bus);
  let restore;
  const undo = afterRead('readFileSync', memberPath(bus, B), (n) => { if (n === 1) restore = breakRecord(bus, B); });
  let r;
  try { r = await deliver(bus, b); } finally { undo(); restore?.(); }
  assert.equal(typeof restore, 'function');
  assert.deepEqual([r, treeOf(bus), calls.length], [{ handed: [], reason: UNREAD }, before, 0]);
  assert.deepEqual(await deliver(bus, b), { handed: ['letter-1'] });
});

// --- Статус после сохранения ---

const KINDS = {
  push: { tool: 'fake', ok: { status: 'handed' } },
  waiter: { tool: 'wait', ok: { status: 'pending' } },
  none: { tool: 'still', ok: { status: 'stored', reason: 'cannot wake' } },
};
// Сломать в первом вызове адаптера для получателя id; action может поменять что-то до поломки и задать ответ.
function breakInCall({ calls, adapter }, id, stop, action = () => undefined) {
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

for (const [wake, { tool, ok }] of Object.entries(KINDS)) {
  for (const [what, stop] of each({ посторонняя: U, 'этого получателя': C, 'на конце его цепочки': N })) {
    test(`нечитаемо, пока идёт вызов другого получателя (${wake}; ${what}): stored/members unreadable, отданное - handed; после починки письма уходят по разу`, async (t) => {
      const w = await world(t);
      const { bus, calls, add } = w;
      await add(B, 20);
      await add(C, 30, { tool });
      await add(D, 40);
      w.waiter(C, 77);
      w.waiter(N, 77);
      await putLetter(bus, letter('letter-wait', D));
      const chain = what.startsWith('на конце');
      const at = chain ? N : C;
      const state = breakInCall(w, B, () => stop(bus), () => (chain ? add(N, 30, { tool, reason: 'clear' }).then(() => undefined) : undefined));
      let r;
      try { r = await send(bus, { from: w.a, to: [B, C, D], body: 'x' }); } finally { state.restore(); }
      assert.equal(state.broke, true);
      assert.deepEqual(r, { id: r.id, results: [...handedAll(B), { to: C, ...STOPPED }, { to: D, ...STOPPED }] });
      assert.equal(sendCode(r.results), 0);
      assert.deepEqual(calledWith(calls), [[B, r.id]]);
      assert.deepEqual(boxes(bus), { [at]: [[r.id, C]], [D]: [[r.id, D], ['letter-wait', D]].sort() });
      assert.deepEqual(ev(bus, 'reject'), []);
      // После починки: каждое письмо один раз, с какого id ни начать.
      for (const id of [C, at, D, D, B]) await deliver(bus, { id });
      assert.deepEqual(calledWith(calls), [
        [B, r.id], ...(wake === 'push' ? [[at, r.id]] : []), [D, 'letter-wait'], [D, r.id],
      ]);
      assert.deepEqual(boxes(bus), wake === 'push' ? {} : { [at]: [[r.id, C]] });
      assert.deepEqual((await send(bus, { from: w.a, to: [C], body: 'y' })).results, [{ to: at, ...ok }]);
    });
  }
}

// Первому (B) письмо уже отдано и подтверждено. Ломаем в вызове второго (C); после него ещё приёмник D и N - none.
// Во время этого вызова B и C получают ещё по письму: они ждут починки.
for (const [what, stop, target] of each({ посторонняя: U, 'первого получателя': B, 'второго получателя': C })) {
  for (const accepted of [true, false]) {
    test(`нечитаемо во время вызова следующего получателя, первому уже отдано (${what}, второй ${accepted ? 'принял' : 'отказал'}): первый handed, после починки каждое ждавшее письмо уходит один раз`, async (t) => {
      const w = await world(t);
      const { bus, calls, add } = w;
      await add(B, 20);
      await add(C, 30);
      await add(D, 40, { tool: 'wait' });
      await add(N, 50, { tool: 'still' });
      w.waiter(D, 77);
      let acked;
      const state = breakInCall(w, C, () => stop(bus), async () => {
        acked = [calledWith(calls).length, ev(bus, 'ack').map((l) => l.to)];
        await putLetter(bus, letter('letter-b', B));
        await putLetter(bus, letter('letter-c', C));
        return accepted ? undefined : { ok: false, reason: 'refused' };
      });
      let r;
      try { r = await send(bus, { from: w.a, to: [B, C, D, N], body: 'x' }); } finally { state.restore(); }
      assert.equal(state.broke, true);
      assert.deepEqual(acked, [1, [B]]); // до поломки первое письмо отдано и подтверждено
      assert.deepEqual(r, {
        id: r.id,
        results: [
          ...handedAll(B), { to: C, ...(accepted ? { status: 'handed' } : STOPPED) }, { to: D, ...STOPPED }, { to: N, ...STOPPED },
        ],
      });
      assert.equal(sendCode(r.results), 0);
      assert.deepEqual(ev(bus, 'reject'), []);
      assert.deepEqual(calledWith(calls), [[B, r.id], [C, r.id]]);
      const rest = accepted ? ['letter-c'] : [r.id, 'letter-c'];
      assert.deepEqual(boxes(bus), {
        [B]: [['letter-b', B]], [C]: rest.map((id) => [id, C]).sort(), [D]: [[r.id, D]], [N]: [[r.id, N]],
      });
      // Запись C (или весь каталог) не открыть: принятое письмо подтверждено, но это сбой confirm.
      const own = accepted && (target === C || what.includes('файл') || what.endsWith('права 0'));
      assert.equal(ev(bus, 'ack-failed').length, own ? 1 : 0);
      for (const id of [B, C, D, N, B, C, D, N]) await deliver(bus, { id });
      assert.deepEqual(calledWith(calls).slice(2), [[B, 'letter-b'], ...rest.map((id) => [C, id])]);
      assert.deepEqual(boxes(bus), { [D]: [[r.id, D]], [N]: [[r.id, N]] });
      assert.deepEqual(ev(bus, 'ack').map((l) => [l.msgId, l.to]).sort(), [
        [r.id, B], [r.id, C], ['letter-b', B], ['letter-c', C],
      ].sort());
    });
  }
}

for (const [what, stop] of STOPS) {
  test(`нечитаемо во время своего вызова (${what}): принято - handed и второй раз не уходит, отказ адаптера - stored/members unreadable`, async (t) => {
    for (const accepted of [true, false]) {
      const w = await world(t);
      const { bus, calls, add } = w;
      await add(B, 20);
      await add(C, 30, { tool: 'wait' });
      w.waiter(C, 77);
      const state = breakInCall(w, B, () => stop(bus, U), () => (accepted ? undefined : { ok: false, reason: 'refused' }));
      let r;
      try { r = await send(bus, { from: w.a, to: [C, B], body: 'x' }); } finally { state.restore(); }
      assert.equal(state.broke, true);
      // Статус C посчитан ещё до поломки.
      assert.deepEqual(r.results, [{ to: C, status: 'pending' }, { to: B, ...(accepted ? { status: 'handed' } : STOPPED) }]);
      assert.deepEqual(boxes(bus), { [C]: [[r.id, C]], ...(accepted ? {} : { [B]: [[r.id, B]] }) });
      assert.deepEqual(await deliver(bus, { id: B }), { handed: accepted ? [] : [r.id] });
      assert.deepEqual(calledWith(calls), Array(accepted ? 1 : 2).fill([B, r.id]));
    }
  });

  test(`нечитаемо сразу после сохранения (${what}): у каждого получателя свой результат stored/members unreadable, вызовов нет, письма на месте`, async (t) => {
    const w = await world(t);
    const { bus, calls, add } = w;
    await add(B, 20);
    await add(C, 30, { tool: 'wait' });
    await add(D, 40, { tool: 'still' });
    w.waiter(C, 77);
    addExpect(bus, 'old-letter', B, [A]);
    let restore;
    // replied - последний шаг под той же members, под которой сохранили письма. Он читает файл срока.
    const undo = afterRead('readFileSync', join(bus.dir, 'expect', 'old-letter.json'), () => { restore ??= stop(bus, U); });
    const tail = [B, C, D].map((to) => ({ to, ...STOPPED }));
    let r;
    try {
      r = await send(bus, {
        from: w.a, to: [B, C, D], body: 'x', replyTo: 'old-letter',
      });
    } finally {
      undo();
      restore?.();
    }
    assert.equal(typeof restore, 'function');
    assert.deepEqual(r, { id: r.id, results: tail });
    assert.deepEqual([sendCode(r.results), calls.length, ev(bus, 'reject')], [0, 0, []]);
    assert.deepEqual(boxes(bus), Object.fromEntries([B, C, D].map((id) => [id, [[r.id, id]]])));
    assert.deepEqual(await deliver(bus, { id: B }), { handed: [r.id] });
    assert.deepEqual(await deliver(bus, { id: B }), { handed: [] });
    assert.deepEqual(calledWith(calls), [[B, r.id]]);
  });

  // Без проверки ответ был бы другим: handed (письма нет), rejected (участника нет) или process gone (нет процесса).
  for (const [case_, change, whole] of [
    ['письмо забрал другой процесс', ({ bus }, id, to) => ack(bus, to, [id]), { push: 'handed', waiter: 'pending', none: 'stored' }],
    ['получателя удалили', ({ bus }, id, to) => removeMember(bus, to), { push: 'rejected', waiter: 'rejected', none: 'rejected' }],
    ['процесс получателя закрыт', ({ procs }) => { procs.delete(30); procs.delete(77); }, { push: 'stored', waiter: 'stored', none: 'stored' }],
  ]) {
    test(`${case_}, и нечитаемо (${what}): stored/members unreadable для push, waiter и none; без поломки - прежний ответ`, async (t) => {
      for (const [wake, { tool }] of Object.entries(KINDS)) {
        for (const broken of [true, false]) {
          const w = await world(t);
          const { bus, add } = w;
          await add(B, 20);
          await add(C, 30, { tool });
          w.waiter(C, 77);
          const state = breakInCall(
            w,
            B,
            () => (broken ? stop(bus, U) : () => {}),
            async () => { await change(w, boxes(bus)[C][0][0], C); },
          );
          let r;
          try { r = await send(bus, { from: w.a, to: [B, C], body: 'x' }); } finally { state.restore(); }
          const label = `${wake} ${broken}`;
          assert.deepEqual(r.results[0], { to: B, status: 'handed' }, label);
          if (broken) assert.deepEqual(r.results[1], { to: C, ...STOPPED }, label);
          else assert.equal(r.results[1].status, whole[wake], label);
          assert.equal(ev(bus, 'reject').length, !broken && whole[wake] === 'rejected' ? 1 : 0, label);
        }
      }
    });
  }

  test(`доставка занята, и нечитаемо (${what}): причина members unreadable, а не delivery busy`, async (t) => {
    for (const broken of [true, false]) {
      const {
        bus, calls, add, a, adapter,
      } = await world(t);
      await add(B, 20);
      // Ломаем внутри первого шага доставки, уже после его проверки: в очереди B сначала спрашивают wake,
      // а процесс B - только в шаге, когда письмо найдено. Срок ожидания доставки от этого не зависит.
      const { procOf } = bus;
      let turn = false;
      let restore = null;
      Object.defineProperty(adapter, 'wake', { get() { turn = true; return 'push'; } });
      bus.procOf = (pid) => {
        if (turn && pid === 20) restore ??= broken ? stop(bus, U) : () => {};
        return procOf(pid);
      };
      const free = await hold(bus, 'deliver-fake-20-1020');
      let r;
      try {
        r = await soon(send(bus, { from: a, to: [B], body: 'x' }, { waitMs: 150 }));
      } finally {
        restore?.();
        await free();
      }
      assert.equal(typeof restore, 'function');
      assert.deepEqual(r.results, [{ to: B, ...(broken ? STOPPED : { status: 'stored', reason: 'delivery busy' }) }]);
      assert.equal(calls.length, 0);
    }
  });
}

// Починить между двумя проверками: первая уже прочитала список и отказала, вторая ещё не началась. Перед каждым
// захватом members открывают файл блокировки, а проверка идёт только под ней. Поэтому первое открытие после
// первого списка - между проверками, как бы ни шло время. lists - сколько раз список читали; undo - в finally.
function repairBetweenChecks(bus, restore) {
  const state = { lists: 0 };
  const undoList = afterRead('readdirSync', join(bus.dir, 'members'), (n) => { state.lists = n; });
  const undoOpen = afterRead('openSync', join(bus.dir, 'locks', 'members.lock'), () => { if (state.lists === 1) restore(); });
  state.undo = () => { undoOpen(); undoList(); };
  return state;
}

// Доставка остановилась из-за нечитаемой записи, а к расчёту статуса всё уже читается.
for (const [what, change, expected] of [
  ['письмо на месте, процесс жив', () => {}, STOPPED],
  ['письмо на месте, процесс закрыт: причина прежняя', ({ procs }) => procs.delete(20), STOPPED],
  ['письмо забрал другой процесс', ({ bus }, id) => ack(bus, B, [id]), { status: 'handed' }],
  ['получателя удалили вместе с письмом', ({ bus }) => removeMember(bus, B), { status: 'rejected', reason: 'not found' }],
  ['письма нет, но поиск неполный', async ({ bus }, id) => {
    await ack(bus, B, [id]);
    writeJson(join(bus.dir, 'mail', D, `5-${id}.json.bad`), {});
  }, STOPPED],
]) {
  test(`доставку остановила нечитаемая запись, к статусу она читается (${what}): ${expected.status}${expected.reason ? `/${expected.reason}` : ''}`, async (t) => {
    for (const how of BREAKS) {
      const w = await world(t);
      const { bus, calls, add } = w;
      await add(B, 20);
      const free = await hold(bus, 'deliver-fake-20-1020');
      let restore;
      let repair;
      let r;
      try {
        const sending = send(bus, { from: w.a, to: [B], body: 'x' });
        await until(() => lockWaiters(bus, 'deliver-fake-20-1020') === 1);
        await change(w, boxes(bus)[B][0][0]);
        restore = breakRecord(bus, U, how);
        repair = repairBetweenChecks(bus, restore);
        await free();
        r = await soon(sending);
      } finally {
        repair?.undo();
        restore?.();
        await free();
      }
      assert.deepEqual([r.results, calls.length], [[{ to: B, ...expected }], 0]);
      assert.equal(repair.lists, 2); // проверка в доставке и проверка для статуса
    }
  });
}

// B, C - push, D - приёмник, N - none. Остановка B не должна решать за остальных: к их очереди всё снова читается.
const AFTER_STOP = [{ to: B, ...STOPPED }, ...handedAll(C), { to: D, ...KINDS.waiter.ok }, { to: N, ...KINDS.none.ok }];
async function mixedWorld(t) {
  const w = await world(t);
  await w.add(B, 20);
  await w.add(C, 30);
  await w.add(D, 40, { tool: 'wait' });
  await w.add(N, 50, { tool: 'still' });
  w.waiter(D, 77);
  return w;
}
async function checkAfterStop({ bus, calls }, r) {
  assert.deepEqual(r, { id: r.id, results: AFTER_STOP });
  assert.deepEqual(calledWith(calls), [[C, r.id]]);
  assert.deepEqual(boxes(bus), { [B]: [[r.id, B]], [D]: [[r.id, D]], [N]: [[r.id, N]] });
  assert.deepEqual([await deliver(bus, { id: B }), await deliver(bus, { id: B })], [{ handed: [r.id] }, { handed: [] }]);
  assert.deepEqual(calledWith(calls), [[C, r.id], [B, r.id]]);
}

for (const how of BREAKS) {
  test(`доставку B остановила нечитаемая запись, дальше всё читается (${how}): остальных получателей шина обрабатывает как обычно`, async (t) => {
    const w = await mixedWorld(t);
    const { bus } = w;
    const free = await hold(bus, 'deliver-fake-20-1020');
    let restore;
    let repair;
    let r;
    try {
      const sending = send(bus, { from: w.a, to: [B, C, D, N], body: 'x' });
      await until(() => lockWaiters(bus, 'deliver-fake-20-1020') === 1);
      restore = breakRecord(bus, U, how);
      repair = repairBetweenChecks(bus, restore);
      await free();
      r = await soon(sending);
    } finally {
      repair?.undo();
      restore?.();
      await free();
    }
    await checkAfterStop(w, r);
  });

  test(`первое чтение B в его очереди не удалось, к очереди C запись читается (${how}): остальных получателей шина обрабатывает как обычно`, async (t) => {
    const w = await mixedWorld(t);
    const { bus } = w;
    addExpect(bus, 'old-letter', B, [A]);
    let restore;
    // Ломаем в конце записи писем (replied читает срок). Следующее чтение записи B - первое в его очереди: оно
    // получает ошибку, и сразу после неё запись возвращается. Прочитайся она, B получил бы вызов раньше C.
    const undoBreak = afterRead('readFileSync', join(bus.dir, 'expect', 'old-letter.json'), () => { restore ??= breakRecord(bus, B, how); });
    const undoRead = afterRead('readFileSync', memberPath(bus, B), () => restore?.());
    let r;
    try {
      r = await send(bus, {
        from: w.a, to: [B, C, D, N], body: 'x', replyTo: 'old-letter',
      });
    } finally {
      undoRead();
      undoBreak();
      restore?.();
    }
    assert.equal(typeof restore, 'function');
    await checkAfterStop(w, r);
  });
}

test('первое чтение получателя в его очереди не удалось: stored/members unreadable без захвата members, результаты остальных на месте', async (t) => {
  for (const [wake, { tool }] of Object.entries(KINDS)) {
    const x = await world(t);
    await x.add(C, 30, { tool });
    addExpect(x.bus, 'old-letter', C, [A]);
    let scans = 0;
    let fix;
    let undoScans;
    const undo = afterRead('readFileSync', join(x.bus.dir, 'expect', 'old-letter.json'), () => {
      fix = breakRecord(x.bus, C);
      undoScans = afterRead('readdirSync', join(x.bus.dir, 'members'), () => { scans += 1; });
    });
    let alone;
    try {
      alone = await send(x.bus, {
        from: x.a, to: [C], body: 'x', replyTo: 'old-letter',
      });
    } finally {
      undoScans?.();
      undo();
      fix?.();
    }
    assert.deepEqual([alone.results, scans], [[{ to: C, ...STOPPED }], 0], wake); // каждый захват начинался бы со списка

    const w = await world(t);
    const { bus, calls, add } = w;
    await add(B, 20);
    await add(C, 30, { tool });
    w.waiter(C, 77);
    const state = breakInCall(w, B, () => breakRecord(bus, C));
    let r;
    try { r = await send(bus, { from: w.a, to: [B, C], body: 'x' }); } finally { state.restore(); }
    assert.deepEqual(r.results, [...handedAll(B), { to: C, ...STOPPED }], wake);
    assert.deepEqual([calls.length, boxes(bus)], [1, { [C]: [[r.id, C]] }]);
  }
});

for (const wake of ['push', 'waiter']) {
  test(`запись получателя перестала читаться между проверкой и чтением для статуса (${wake}): stored/members unreadable`, async (t) => {
    for (const gone of [false, true]) {
      const w = await world(t);
      const { bus, calls, add, adapter } = w;
      await add(B, 20);
      await add(C, 30, { tool: 'wait' });
      w.waiter(C, 77);
      const to = wake === 'push' ? B : C;
      let restore;
      let undo;
      // Считаем с отказа адаптера (push) или с вопроса о wake (waiter): первое чтение после этого - проверка.
      const arm = () => {
        if (undo) return;
        undo = afterRead('readFileSync', memberPath(bus, to), (n) => { if (n === 1) restore = breakRecord(bus, to); });
      };
      if (wake === 'push') {
        adapter.deliver = async (m, text) => {
          calls.push({ member: m, text });
          if (gone) await ack(bus, B, [msgIdOf(text)]);
          arm();
          return { ok: false, reason: 'refused' };
        };
      } else {
        Object.defineProperty(bus.adapters.wait, 'wake', { get() { arm(); return 'waiter'; } });
      }
      let r;
      try { r = await send(bus, { from: w.a, to: [to], body: 'x' }); } finally { undo?.(); restore?.(); }
      assert.equal(typeof restore, 'function');
      assert.deepEqual(r.results, [{ to, ...STOPPED }], String(gone));
      assert.deepEqual([ev(bus, 'reject'), calls.length], [[], wake === 'push' ? 1 : 0]);
    }
  });
}

test('members взять не удалось: статус прежний, даже если запись нечитаема', async (t) => {
  if (isRoot()) { t.skip('root обходит права файлов'); return; }
  for (const [wake, { tool, ok }] of Object.entries(KINDS)) {
    if (wake === 'push') continue;
    for (const broken of [true, false]) {
      const w = await world(t);
      const { bus, add } = w;
      await add(C, 30, { tool });
      w.waiter(C, 77);
      const lock = join(bus.dir, 'locks', 'members.lock');
      let restore = () => {};
      let closed = false;
      // statusOf спрашивает wake после первого чтения и перед своим захватом members.
      Object.defineProperty(bus.adapters[tool], 'wake', {
        get() {
          if (!closed) {
            closed = true;
            chmodSync(lock, 0o000);
            if (broken) restore = breakRecord(bus, U);
          }
          return wake;
        },
      });
      let r;
      try { r = await send(bus, { from: w.a, to: [C], body: 'x' }); } finally { chmodSync(lock, 0o600); restore(); }
      assert.equal(closed, true);
      assert.deepEqual(r.results, [{ to: C, ...ok }], `${wake} ${broken}`);
      assert.deepEqual(boxes(bus), { [C]: [[r.id, C]] });
    }
  }
});

test('при расчёте статуса получатель берёт members один раз, у push доставка берёт её отдельно', async (t) => {
  // Захват открывает файл блокировки. Считаем с первого чтения получателя в его очереди: там спрашивают wake.
  for (const [wake, { tool }] of Object.entries(KINDS)) {
    for (const broken of [true, false]) {
      const w = await world(t);
      const { bus, add, procs } = w;
      await add(C, 30, { tool });
      procs.delete(30); // push: первый шаг сразу отвечает process gone
      let restore = () => {};
      let scans = 0;
      let undo;
      Object.defineProperty(bus.adapters[tool], 'wake', {
        get() {
          if (!undo) {
            if (broken) restore = breakRecord(bus, U);
            undo = afterRead('readdirSync', join(bus.dir, 'members'), () => { scans += 1; });
          }
          return wake;
        },
      });
      let r;
      try { r = await send(bus, { from: w.a, to: [C], body: 'x' }); } finally { undo?.(); restore(); }
      assert.deepEqual([r.results[0].status, r.results[0].reason === UNREAD], ['stored', broken], wake);
      assert.equal(scans, wake === 'push' ? 2 : 1, `${wake} ${broken}`); // одна проверка на захват
    }
  }
});

// --- Проверка и действие под одной members ---

// Занять members, начать действие, и когда оно ждёт, поменять состояние. Решать должно то, что при захвате.
async function whileWaiting(bus, start, change) {
  const free = await hold(bus, 'members');
  let action;
  try {
    action = start();
    action.catch(() => {});
    await until(() => lockWaiters(bus, 'members') === 1);
    await change();
  } finally {
    await free();
  }
  return soon(action.then((value) => ({ value }), (error) => ({ error })));
}

const ACTIONS = {
  register: [({ add }) => add(N, 20, { reason: 'clear' }), ({ error }) => /member record unreadable/.test(error)],
  prune: [({ bus }) => prune(bus), ({ error }) => /member record unreadable/.test(error)],
  removeMember: [({ bus }) => removeMember(bus, B), ({ error }) => /member record unreadable/.test(error)],
  deliver: [({ bus }) => deliver(bus, { id: B }), ({ value }) => value?.reason === UNREAD],
};
for (const [name, [start, stopped]] of Object.entries(ACTIONS)) {
  test(`${name}: решает состояние при захвате members, а не при вызове`, async (t) => {
    for (const late of [true, false]) {
      const w = await world(t);
      const { bus, calls, add } = w;
      await add(B, 20);
      await putLetter(bus, letter('letter-1', B));
      addExpired(bus);
      const before = treeOf(bus);
      let restore = () => {};
      let r;
      try {
        if (!late) restore = breakRecord(bus, U);
        r = await whileWaiting(bus, () => start(w), () => { if (late) restore = breakRecord(bus, U); else restore(); });
      } finally {
        restore();
      }
      assert.equal(stopped(r), late, `${late} ${JSON.stringify(r.value)} ${r.error}`);
      if (late) assert.deepEqual([treeOf(bus), calls.length], [before, 0]);
      else { assert.equal(r.error, undefined); assert.notDeepEqual(treeOf(bus), before); }
    }
  });
}

// Поменять состояние между двумя захватами members внутри send. Встать в очередь за ним нельзя: кому из
// ждущих flock отдаст блокировку, не определено, и новый запрос send может обогнать наш. Поэтому занимаем
// members без очереди (tryLock) там, где send её не держит: это место показывает arm(take). take - истина,
// если заняли; пока members у send, tryLock её не получит. Следующий запрос send ждёт только нас, других
// ждущих нет. at() идёт, когда он уже ждёт: всё, что send делает перед захватом, сделано.
async function inGap(bus, start, { arm, at }) {
  let free = null;
  arm(() => {
    if (free) return false;
    free = tryLock(bus, 'members');
    return free !== null;
  });
  let sending;
  try {
    sending = start();
    sending.catch(() => {});
    await until(() => free && lockWaiters(bus, 'members') === 1);
    await at();
  } finally {
    free?.();
    await Promise.allSettled([sending]);
  }
  return soon(sending);
}

test('send: решает состояние при захвате members перед записью писем, а не после уборки', async (t) => {
  for (const late of [true, false]) {
    const { bus, calls, add, a } = await world(t);
    await add(B, 20);
    const { now } = bus;
    const before = treeOf(bus);
    // Уборка не прошла: send пишет об этом в журнал уже без members и только потом берёт её для записи писем.
    let restore = breakRecord(bus, U);
    let r;
    try {
      r = await inGap(bus, () => send(bus, { from: a, to: [B], body: 'x' }), {
        // Журнал спрашивает время. Внутри уборки время спрашивают тоже, но там members занята, и take не сработает.
        arm: (take) => { bus.now = () => { if (take() && late) restore(); return now(); }; },
        at: () => { if (late) restore = breakRecord(bus, U); else restore(); },
      });
    } finally {
      restore();
    }
    assert.deepEqual(ev(bus, 'prune-failed').length, 1);
    assert.deepEqual(r.results, late ? [{ to: B, status: 'rejected', reason: UNREAD }] : handedAll(B), String(late));
    assert.equal(calls.length, late ? 0 : 1);
    if (late) assert.deepEqual(treeOf(bus), before);
  }
});

test('статус после сохранения: решает состояние при своём захвате members', async (t) => {
  for (const [wake, { tool, ok }] of Object.entries(KINDS)) {
    for (const late of [true, false]) {
      const w = await world(t);
      const { bus, add, adapter } = w;
      await add(C, 30, { tool });
      w.waiter(C, 77);
      let restore = () => {};
      const args = { from: w.a, to: [C], body: 'x' };
      let r;
      try {
        r = await inGap(bus, () => send(bus, args), {
          // Письмо уже сохранено, а статус ещё не брал members. У push это отказ адаптера: во время вызова members
          // свободна, и следующим её берёт расчёт статуса. У остальных - вопрос о wake в начале очереди.
          arm: (take) => {
            const hook = () => { if (take() && !late) restore = breakRecord(bus, U); };
            if (wake === 'push') {
              adapter.deliver = () => { hook(); return { ok: false, reason: 'refused' }; };
            } else {
              Object.defineProperty(bus.adapters[tool], 'wake', { get() { hook(); return wake; } });
            }
          },
          at: () => { if (late) restore = breakRecord(bus, U); else restore(); },
        });
      } finally {
        restore();
      }
      const normal = wake === 'push' ? { status: 'stored', reason: 'refused' } : ok;
      assert.deepEqual(r.results, [{ to: C, ...(late ? STOPPED : normal) }], `${wake} ${late}`);
    }
  }
});

// --- register, prune, removeMember, servedBy ---

for (const [what, stop] of STOPS) {
  test(`нечитаема посторонняя запись или список (${what}): register, prune, removeMember, servedBy и listMembers - ошибка, на диске ничего не изменилось; после починки работают`, async (t) => {
    const { bus, add } = await world(t);
    await add(B, 20);
    await putLetter(bus, letter('letter-1', B));
    addExpect(bus, 'letter-2', B, [A]);
    writeJson(join(bus.dir, 'handed', B, 'letter-3.json'), { msgId: 'letter-3', from: A, startedAt: T0 });
    writeJson(join(bus.dir, 'handed', A, 'letter-4.json'), { msgId: 'letter-4', from: B, startedAt: T0 });
    addExpired(bus);
    const before = treeOf(bus);
    const lines = journalLines(bus).length;
    const error = /member record unreadable|EACCES|ENOTDIR/;
    await during(stop(bus, U), async () => {
      for (const reason of ['startup', 'resume', 'clear', 'compact', 'unknown']) {
        for (const id of [N, B]) await assert.rejects(add(id, 20, { reason }), error, `${reason} ${id}`);
      }
      await assert.rejects(prune(bus), error);
      for (const id of [B, Z, 'nobody-here']) await assert.rejects(removeMember(bus, id), error, id);
      assert.throws(() => servedBy(bus, 'fake', fakeProc(20)), error);
      assert.throws(() => servedBy(bus, 'fake', fakeProc(99)), error);
      assert.throws(() => listMembers(bus), error);
    });
    assert.deepEqual([treeOf(bus), journalLines(bus).length], [before, lines]);
    assert.equal(servedBy(bus, 'fake', fakeProc(20)).id, B);
    assert.deepEqual(await prune(bus), [Z]);
    await removeMember(bus, B);
    assert.deepEqual(Object.keys(treeOf(bus)).filter((path) => path.includes(B) || path.includes(Z) || path.endsWith('letter-4.json')), []);
    assert.equal((await add(N, 20)).id, N);
  });
}

// --- Последовательности, которые раньше проходили, пока запись не читается ---

for (const how of RECORD_BREAKS) {
  const refused = (to) => [{ to, status: 'rejected', reason: UNREAD }];

  test(`B2 (${how}): посторонняя запись не читается, clear не прошёл - письмо на старый id отклонено, вызова нет`, async (t) => {
    const { bus, calls, add, a } = await world(t);
    await add(B, 20);
    const before = treeOf(bus);
    await during(breakRecord(bus, U, how), async () => {
      await assert.rejects(add(N, 20, { reason: 'clear' }), /member record unreadable/);
      for (const to of [B, N]) assert.deepEqual((await send(bus, { from: a, to: [to], body: 'x' })).results, refused(to));
      assert.deepEqual(await deliver(bus, { id: B }), { handed: [], reason: UNREAD });
    });
    assert.deepEqual([treeOf(bus), calls.length], [before, 0]);
  });

  test(`имя живого нечитаемого участника, у которого есть закрытый тёзка (${how}): отказ, оба ящика пусты; после починки письмо у живого`, async (t) => {
    const { bus, calls, procs, add, a } = await world(t);
    await add(C, 30, { name: 'worker' });
    procs.delete(30);
    assert.equal((await add(B, 20, { name: 'worker' })).name, 'worker');
    const before = treeOf(bus);
    const sendIt = () => send(bus, { from: a, to: ['worker'], body: 'x' });
    assert.deepEqual((await during(breakRecord(bus, B, how), sendIt)).results, refused('worker'));
    // Уборка внутри send тоже стояла, поэтому и отметки deadSince у C нет.
    assert.deepEqual([treeOf(bus), boxes(bus), calls.length], [before, {}, 0]);
    assert.deepEqual((await sendIt()).results, handedAll(B));
    assert.deepEqual(calls.map((c) => c.member.id), [B]);
  });

  test(`39 и R2 (${how}): имя занято нечитаемой записью - новый участник не вступает, письмо на имя отклонено; после починки письмо у прежнего, у нового имя с номером`, async (t) => {
    const { bus, calls, add, a } = await world(t);
    await add(B, 20, { name: 'worker' });
    const before = treeOf(bus);
    const sendIt = () => send(bus, { from: a, to: ['worker'], body: 'x' });
    await during(breakRecord(bus, B, how), async () => {
      await assert.rejects(add(N, 30, { name: 'worker' }), /member record unreadable/);
      assert.deepEqual((await sendIt()).results, refused('worker'));
    });
    assert.deepEqual([treeOf(bus), getMember(bus, N), calls.length], [before, null, 0]);
    assert.deepEqual((await sendIt()).results, handedAll(B));
    assert.equal((await add(N, 30, { name: 'worker' })).name, 'worker-2');
    assert.deepEqual((await sendIt()).results, handedAll(B));
    assert.deepEqual(calls.map((c) => c.member.id), [B, B]);
  });

  for (const reason of ['resume', 'startup']) {
    test(`R1 (${how}, ${reason}): запись прежнего id не читается - новый id не вступает, письма прежнего на месте, письмо на него отклонено`, async (t) => {
      const { bus, calls, add, a } = await world(t);
      await add(B, 20);
      await putLetter(bus, letter('letter-1', B));
      const before = treeOf(bus);
      await during(breakRecord(bus, B, how), async () => {
        await assert.rejects(add(N, 20, { reason }), /member record unreadable/);
        for (const to of [B, N]) assert.deepEqual((await send(bus, { from: a, to: [to], body: 'x' })).results, refused(to));
        for (const id of [B, N]) assert.deepEqual(await deliver(bus, { id }), { handed: [], reason: UNREAD });
      });
      assert.deepEqual([treeOf(bus), calls.length], [before, 0]);
    });
  }

  test(`R3 (${how}): запись возобновляемого id не читается - resume не прошёл, servedBy - ошибка, а не прежний id, письма на месте`, async (t) => {
    const { bus, calls, procs, add, a } = await world(t);
    await add(N, 30);
    procs.delete(30);
    await add(B, 20);
    await putLetter(bus, letter('letter-1', B));
    const before = treeOf(bus);
    await during(breakRecord(bus, N, how), async () => {
      await assert.rejects(add(N, 20, { reason: 'resume' }), /member record unreadable/);
      assert.throws(() => servedBy(bus, 'fake', fakeProc(20)), /member record unreadable/);
      for (const to of [B, N]) assert.deepEqual((await send(bus, { from: a, to: [to], body: 'x' })).results, refused(to));
      for (const id of [B, N]) assert.deepEqual(await deliver(bus, { id }), { handed: [], reason: UNREAD });
    });
    assert.deepEqual([treeOf(bus), calls.length], [before, 0]);
  });
}
