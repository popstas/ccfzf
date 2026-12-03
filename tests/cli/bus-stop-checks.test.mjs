// Шина стоит, пока не прочитать хоть одну запись участника или не перечислить members/.
// Всё сломано по-настоящему: каталог на месте записи (EISDIR), права 000 (EACCES), битая запись (битый JSON,
// не та форма, чужой id), сломанный каталог members/.
// Каждое действие проверяем и после починки: тот же вызов должен сработать.
// Здесь починка между проверками, проверка и действие под одной members, register и prune, последовательности
// (часть bus-stop, общее - bus-stop-world.mjs).
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { send, deliver } from '../../cli/lib/bus/core.mjs';
import { put as putLetter, ack } from '../../cli/lib/bus/mailbox.mjs';
import { register, servedBy, getMember, listMembers, removeMember, prune } from '../../cli/lib/bus/members.mjs';
import { tryLock, writeJson } from '../../cli/lib/bus/store.mjs';
import {
  fakeProc, soon, until, journalLines, isRoot, BREAKS, RECORD_BREAKS, treeOf, lockWaiters, afterRead,
} from './bus-fake.mjs';
import {
  T0, UNREAD, STOPPED, A, B, C, D, N, U, Z, memberPath, ev, msgIdOf, calledWith, handedAll, addExpect, letter, boxes,
  during, breakRecord, STRANGER_STOPS, STRANGER_BREAKS, hold, world, addExpired, KINDS, breakInCall,
} from './bus-stop-world.mjs';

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

for (const [what, stop] of STRANGER_STOPS) {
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

  // Посторонняя запись - только STRANGER_BREAKS (см. bus-stop-world.mjs).
  if (STRANGER_BREAKS.includes(how)) test(`B2 (${how}): посторонняя запись не читается, clear не прошёл - письмо на старый id отклонено, вызова нет`, async (t) => {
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
