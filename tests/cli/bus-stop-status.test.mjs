// Шина стоит, пока не прочитать хоть одну запись участника или не перечислить members/.
// Всё сломано по-настоящему: каталог на месте записи (EISDIR), права 000 (EACCES), битая запись (битый JSON,
// не та форма, чужой id), сломанный каталог members/.
// Каждое действие проверяем и после починки: тот же вызов должен сработать.
// Здесь статус после сохранения: поломка во время вызовов (часть bus-stop, общее - bus-stop-world.mjs).
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { send, sendCode, deliver } from '../../cli/lib/bus/core.mjs';
import { put as putLetter, ack } from '../../cli/lib/bus/mailbox.mjs';
import { removeMember } from '../../cli/lib/bus/members.mjs';
import { soon, afterRead } from './bus-fake.mjs';
import {
  STOPPED, A, B, C, D, N, U, ev, calledWith, handedAll, addExpect, letter, boxes, STRANGER_STOPS, each, hold, world, KINDS,
  breakInCall,
} from './bus-stop-world.mjs';

// --- Статус после сохранения ---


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

for (const [what, stop] of STRANGER_STOPS) {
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
