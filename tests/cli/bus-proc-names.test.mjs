// Ошибка чтения /proc не доказывает, что процесса нет. Три ответа (жив, закрыт, не узнали) различают prune,
// выбор имени и поиск по имени. Для остальных «не узнали» - это «не жив».
// Корень /proc свой, его читает настоящая procOf. Ошибки по возможности настоящие, EIO и EMFILE внесены подменой.
// Здесь имена: «не узнали» - это «возможно, жив» (часть bus-proc, общее - bus-proc-world.mjs).
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { procOf, PROC_UNKNOWN } from '../../cli/lib/bus/proc.mjs';
import { send, deliver } from '../../cli/lib/bus/core.mjs';
import { put as putLetter } from '../../cli/lib/bus/mailbox.mjs';
import { getMember, isAlive, register, resolveMember, servedBy } from '../../cli/lib/bus/members.mjs';
import { writeJson } from '../../cli/lib/bus/store.mjs';
import { failRead, fakeBus, fakeProc, treeOf } from './bus-fake.mjs';
import {
  GONE, A, O, U, N, procRoot, during, STAT_BREAKS, ROOT_BREAKS, GLOBAL, memberPath, readRec, letter, about, FORMS,
} from './bus-proc-world.mjs';

// --- Имена: «не узнали» - это «возможно, жив» ---

const B = U; // её процесс (pid 20) не узнают
const C = 'cccccc04-0000';
const WORKER = 'worker';

// Участники вступают через register. Процесс в вызове хук прочитал до ошибки, поэтому он целый.
async function names(t, opts) {
  const f = fakeBus({ switchedAt: () => null, ...opts });
  t.after(f.cleanup);
  const { bus, procs } = f;
  const p = procRoot(10, 20, 30, 40, process.pid);
  bus.procOf = (pid) => procs.get(pid) ?? p.of(pid);
  const join_ = async (id, pid, name, reason = 'startup') => (await register(bus, {
    id, tool: 'fake', cwd: '/w', name, reason, proc: pid === null ? null : fakeProc(pid),
  })).member;
  const a = await join_(A, 10, 'sender');
  const to = (...list) => send(bus, { from: a, to: list, body: 'x' });
  return {
    ...f, p, join: join_, to,
  };
}
const boxOf = (bus, id) => { try { return readdirSync(join(bus.dir, 'mail', id)).length; } catch { return 0; } };
const candidate = (id, name) => ({ id, name, tool: 'fake' });
const ANY = { ...FORMS, ...ROOT_BREAKS };
const ONE = Object.fromEntries(Object.entries(FORMS).filter(([how]) => !(how in GLOBAL)));

for (const [how, spoil] of Object.entries(ANY)) {
  test(`P3 (${how}): имя непрочитанного участника занято, письмо на имя лежит у него и потом уходит ему один раз`, async (t) => {
    // Неполный stat с верным временем запуска для доставки - по-прежнему тот же процесс.
    const {
      bus, p, procs, calls, join: add, to,
    } = await names(t);
    await add(B, 20, WORKER);
    const before = about(bus);
    let r;
    await during(spoil(p, 20, procs), async () => {
      const alive = isAlive(bus, getMember(bus, B));
      assert.equal((await add(N, 30, WORKER)).name, `${WORKER}-2`);
      assert.deepEqual(about(bus), before);
      r = await to(WORKER);
      assert.deepEqual(r.results, [{ to: B, ...(alive ? { status: 'handed' } : GONE) }]);
      assert.deepEqual([calls.length, boxOf(bus, B), boxOf(bus, N)], alive ? [1, 0, 0] : [0, 1, 0]);
    });
    const waiting = calls.length === 0 ? [r.id] : [];
    assert.deepEqual((await deliver(bus, { id: B })).handed, waiting);
    assert.deepEqual(calls.map((c) => c.member.id), [B]);
    assert.equal(resolveMember(bus, WORKER).member.id, B);
    assert.deepEqual((await to(WORKER, `${WORKER}-2`)).results, [B, N].map((id) => ({ to: id, status: 'handed' })));
  });

  test(`поиск по имени (${how}): непрочитанный и живой с одним именем - ambiguous, ничего не сохранено`, async (t) => {
    const {
      bus, p, procs, calls, join: add, to,
    } = await names(t, { liveName: (m) => ([B, N].includes(m.id) ? 'renamed' : null) });
    await add(B, 20, 'one');
    await add(N, 30, 'two');
    const before = treeOf(bus);
    await during(spoil(p, 20, procs), async () => {
      assert.deepEqual((await to('renamed')).results, [{
        to: 'renamed', status: 'rejected', reason: 'ambiguous', candidates: [candidate(B, 'renamed'), candidate(N, 'renamed')],
      }]);
      assert.deepEqual([treeOf(bus), calls.length], [before, 0]);
    });
  });

  test(`полный id и префикс (${how}): тот же ответ, что и при чтении, для себя и для других`, async (t) => {
    const { bus, p, procs, join: add } = await names(t);
    await add('twin-01-0000', 30, 'one');
    await add('twin-02-0000', 40, 'two');
    await add(B, 20, WORKER);
    const args = [B, B.slice(0, 6), A, A.slice(0, 8), 'twin-01-0000', 'twin-01', 'twin-0', 'nobody-here'];
    const answers = () => args.map((arg) => resolveMember(bus, arg));
    const before = answers();
    assert.deepEqual(before.map((r) => r.member?.id ?? r.error), [B, B, A, A, 'twin-01-0000', 'twin-01-0000', 'ambiguous', 'not found']);
    await during(spoil(p, 20, procs), () => assert.deepEqual(answers(), before));
  });
}

for (const [how, spoil] of Object.entries(ONE)) {
  test(`поиск по имени (${how}): двое непрочитанных - ambiguous; непрочитанный важнее закрытого и записи без процесса`, async (t) => {
    const {
      bus, p, procs, calls, join: add, to,
    } = await names(t, { liveName: (m) => (m.id === A ? null : WORKER) });
    await add(B, 20, 'one');
    await add(N, 30, 'two');
    await during(spoil(p, 20, procs), async () => {
      await during(spoil(p, 30, procs), () => {
        const r = resolveMember(bus, WORKER);
        assert.deepEqual([r.error, r.candidates.map((m) => m.id)], ['ambiguous', [B, N]]);
      });
      p.gone(30);
      assert.equal(resolveMember(bus, WORKER).member.id, B);
      await add(C, null, 'three');
      assert.equal(resolveMember(bus, WORKER).member.id, B);
      // Письмо ждёт у непрочитанного: если он на самом деле закрыт, это не тот закрытый (74a).
      const alive = isAlive(bus, getMember(bus, B));
      assert.deepEqual((await to(WORKER)).results, [{ to: B, ...(alive ? { status: 'handed' } : GONE) }]);
      assert.deepEqual([calls.map((x) => x.member.id), boxOf(bus, B), boxOf(bus, C), boxOf(bus, N)], alive ? [[B], 0, 0, 0] : [[], 1, 0, 0]);
    });
    // Все доказанно закрыты - как раньше.
    p.gone(20);
    assert.deepEqual(resolveMember(bus, WORKER).candidates.map((m) => m.id), [B, C, N]);
  });

  test(`поиск по имени через movedTo (${how}): непрочитанный конец цепочки важнее закрытого тёзки, закрытый - нет`, async (t) => {
    const {
      bus, p, procs, join: add,
    } = await names(t);
    await add(C, 30, WORKER);
    p.gone(30);
    await add(O, 20, WORKER);
    await add(B, 20, 'other-name', 'clear'); // O (worker) -> B
    assert.equal(readRec(bus, O).movedTo, B);
    await during(spoil(p, 20, procs), () => assert.equal(resolveMember(bus, WORKER).member.id, B));
    p.gone(20);
    assert.deepEqual(resolveMember(bus, WORKER).candidates.map((m) => m.id).sort(), [B, C].sort());
  });

  test(`выбор имени (${how}): закрытый и запись без процесса имя отдают, непрочитанный тёзка и имя из liveName его держат`, async (t) => {
    for (const closed of [30, null]) {
      const {
        bus, p, procs, join: add,
      } = await names(t);
      await add(B, 20, WORKER);
      // Тёзку с тем же именем register не создаёт, поэтому имя в записи меняем сами.
      await add(C, closed, 'other');
      writeJson(memberPath(bus, C), { ...getMember(bus, C), name: WORKER });
      if (closed !== null) p.gone(closed);
      const held = await during(spoil(p, 20, procs), () => add(N, 40, WORKER));
      assert.equal(held.name, `${WORKER}-2`, String(closed));
      assert.equal(readRec(bus, B).name, WORKER);
      // Оба закрыты: имя свободно.
      p.gone(20);
      assert.equal((await add(N, 40, WORKER)).name, WORKER, String(closed));
    }
    // Имя есть только у liveName.
    const {
      p, procs, join: add,
    } = await names(t, { liveName: (m) => (m.id === B ? 'live-name' : null) });
    await add(B, 20, 'saved-name');
    await during(spoil(p, 20, procs), async () => {
      assert.equal((await add(N, 40, 'live-name')).name, 'live-name-2');
      assert.equal((await add(N, 40, 'saved-name')).name, 'saved-name');
    });
    p.gone(20);
    assert.equal((await add(N, 40, 'live-name')).name, 'live-name');
  });

  test(`несколько адресов (${how}): по имени - ambiguous, остальным письмо ушло, непрочитанному по id сохранено`, async (t) => {
    const {
      bus, p, procs, calls, join: add, to,
    } = await names(t, { liveName: (m) => ([B, N].includes(m.id) ? 'renamed' : null) });
    await add(B, 20, 'one');
    await add(N, 30, 'two');
    await add(C, 40, 'third');
    await during(spoil(p, 20, procs), async () => {
      const alive = isAlive(bus, getMember(bus, B));
      const r = await to('renamed', C, B.slice(0, 8), N);
      assert.deepEqual(r.results.map((x) => [x.to, x.status, x.reason]), [
        ['renamed', 'rejected', 'ambiguous'], [C, 'handed', undefined],
        alive ? [B, 'handed', undefined] : [B, 'stored', 'process gone'], [N, 'handed', undefined],
      ]);
      assert.deepEqual(calls.map((c) => c.member.id), alive ? [C, B, N] : [C, N]);
      assert.equal(boxOf(bus, B), alive ? 0 : 1);
    });
  });
}

test('регистрация другого участника, пока процесс не узнали: запись, имя, ящик и процесс прежнего не изменились', async (t) => {
  for (const [how, spoil] of Object.entries(ANY)) {
    for (const reason of ['startup', 'resume', 'clear', 'compact', 'unknown']) {
      const {
        bus, p, procs, join: add,
      } = await names(t);
      await add(B, 20, WORKER);
      await putLetter(bus, letter('letter-1', B));
      const before = about(bus);
      await during(spoil(p, 20, procs), () => add(N, 30, WORKER, reason));
      assert.deepEqual(about(bus), before, `${how} ${reason}`);
      assert.equal(servedBy(bus, 'fake', fakeProc(20)).id, B, `${how} ${reason}`);
    }
  }
});

// P9: C сейчас называется worker, а прежнее имя worker у O ведёт к живому X. Процесс C не прочитать.
// Жив ли C, шина не знает, поэтому письмо не уходит никому из них.
const X = N;
async function p9(t) {
  const w = await names(t);
  await w.join(O, 20, WORKER);
  await w.join(X, 20, 'renamed', 'clear'); // O (worker) -> X
  await w.join(C, 30, WORKER);
  assert.equal(readRec(w.bus, O).movedTo, X);
  return w;
}
// C на самом деле закрыт: каталога нет, а чтение не удалось ещё до поиска пути (так бывает с EMFILE).
const P9_CLOSED = {
  ...Object.fromEntries(['EMFILE', 'EIO', 'ENOMEM'].map((code) => [`чтение stat: ${code} (подмена)`, (p) => {
    rmSync(p.at(30, 'stat'));
    return failRead(p.at(30, 'stat'), code);
  }])),
  'подставная procOf: PROC_UNKNOWN': (p, procs) => {
    p.gone(30);
    procs.set(30, PROC_UNKNOWN);
    return () => procs.delete(30);
  },
};
const P9_ALIVE = {
  ...Object.fromEntries(Object.entries(STAT_BREAKS).map(([how, spoil]) => [how, (p) => spoil(p, 30)])),
  'подставная procOf: PROC_UNKNOWN': (p, procs) => { procs.set(30, PROC_UNKNOWN); return () => procs.delete(30); },
};

for (const [really, forms] of [['закрыт', P9_CLOSED], ['жив', P9_ALIVE]]) {
  for (const [how, spoil] of Object.entries(forms)) {
    test(`P9, C на самом деле ${really} (${how}): прежнее имя ведёт к живому - ambiguous, ни в один ящик ничего`, async (t) => {
      const {
        bus, p, procs, calls, to,
      } = await p9(t);
      const before = treeOf(bus);
      await during(spoil(p, procs), async () => {
        assert.deepEqual((await to(WORKER)).results, [{
          to: WORKER, status: 'rejected', reason: 'ambiguous', candidates: [candidate(X, 'renamed'), candidate(C, WORKER)],
        }]);
        assert.deepEqual([calls.length, treeOf(bus)], [0, before]);
      });
    });
  }
}

test('P9, всё читается: C жив - письмо ему; C закрыт - живому X по прежнему имени; непрочитанный один - ему', async (t) => {
  for (const [what, change, expected] of [
    ['C жив', () => {}, C],
    ['C закрыт', (p) => p.gone(30), X],
  ]) {
    const { p, calls, to } = await p9(t);
    change(p);
    assert.deepEqual((await to(WORKER)).results, [{ to: expected, status: 'handed' }], what);
    assert.deepEqual(calls.map((c) => c.member.id), [expected], what);
  }
  // Прежнее имя ведёт к закрытому: непрочитанный C остаётся один и получает письмо.
  const { bus, p, procs, to } = await p9(t);
  p.gone(20);
  procs.set(30, PROC_UNKNOWN);
  assert.deepEqual((await to(WORKER)).results, [{ to: C, ...GONE }]);
  assert.equal(boxOf(bus, C), 1);
});
