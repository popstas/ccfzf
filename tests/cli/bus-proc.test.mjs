// Ошибка чтения /proc не доказывает, что процесса нет. Три ответа (жив, закрыт, не узнали) различают prune,
// выбор имени и поиск по имени. Для остальных «не узнали» - это «не жив».
// Корень /proc свой, его читает настоящая procOf. Ошибки по возможности настоящие, EIO и EMFILE внесены подменой.
// Здесь procOf, processState, prune и «не узнали = не жив»; имена - bus-proc-names, register - bus-proc-register.
import { spawnChild } from './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { ancestors, processState, procOf, PROC_UNKNOWN, sameProcess } from '../../cli/lib/bus/proc.mjs';
import { send, deliver, waiterAlive } from '../../cli/lib/bus/core.mjs';
import { getMember, isAlive, prune, register, resolveMember, servedBy } from '../../cli/lib/bus/members.mjs';
import { writeJson } from '../../cli/lib/bus/store.mjs';
import { afterRead, failRead, fakeProc, journalLines, onFsync, treeOf } from './bus-fake.mjs';
import {
  DAY, T0, BOOT, GONE, A, O, U, L, G, E, N, started, procRoot, swap, during, snapshot, UNREADABLE, real, STAT_BREAKS,
  DOUBTFUL, BOOT_BREAKS, ROOT_BREAKS, GLOBAL, recordOf, memberPath, readRec, letter, world, about, MARKS, FORMS,
  FORM_CLASSES, ROOT_CLASS,
} from './bus-proc-world.mjs';

// --- procOf и processState ---

test('полный stat и загрузка: жив; другое время запуска или загрузка и нет каталога: закрыт', () => {
  const p = procRoot(20);
  assert.equal(processState(recordOf(20), p.of), 'alive');
  for (const over of [{ pidStarted: started(20) + 1 }, { pidStarted: 10 }, { boot: 'boot-2' }]) {
    assert.equal(processState(recordOf(20, over), p.of), 'gone', JSON.stringify(over));
  }
  p.gone(20);
  assert.equal(p.of(20), null);
  assert.equal(processState(recordOf(20), p.of), 'gone');
  // Каталог есть, а stat уже нет.
  mkdirSync(p.at(20));
  assert.equal(p.of(20), null);
  assert.equal(processState(recordOf(20), p.of), 'gone');
});

test('настоящий процесс: жив, после выхода закрыт', async () => {
  const kid = spawnChild(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const { started: pidStarted, boot } = procOf(kid.pid);
  const record = { pid: kid.pid, pidStarted, boot };
  assert.equal(real(kid.pid).endsWith('\n'), true, 'ядро заканчивает stat переводом строки');
  assert.equal(processState(record, procOf), 'alive');
  assert.equal(processState({ ...record, boot: 'other' }, procOf), 'gone');
  kid.kill('SIGKILL');
  await once(kid, 'exit');
  assert.equal(processState(record, procOf), 'gone');
});

test('настоящий ESRCH: процесс закончился между открытием stat и чтением - закрыт', async () => {
  const p = procRoot(20);
  const kid = spawnChild(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const fd = openSync(`/proc/${kid.pid}/stat`, 'r');
  try {
    rmSync(p.at(20, 'stat'));
    symlinkSync(`/proc/self/fd/${fd}`, p.at(20, 'stat'));
    assert.equal(p.of(20).started > 0, true); // пока жив, файл читается
    kid.kill('SIGKILL');
    await once(kid, 'exit');
    assert.throws(() => readFileSync(p.at(20, 'stat')), { code: 'ESRCH' });
    assert.equal(p.of(20), null);
    assert.equal(processState(recordOf(20), p.of), 'gone');
  } finally {
    closeSync(fd);
  }
});

test('каталог пропал после чтения stat: процесс был жив, следующий вопрос - закрыт', () => {
  const p = procRoot(20);
  const undo = afterRead('readFileSync', p.at(20, 'stat'), (n) => { if (n === 1) p.gone(20); });
  try {
    assert.equal(processState(recordOf(20), p.of), 'alive');
    assert.equal(existsSync(p.at(20)), false);
    assert.equal(processState(recordOf(20), p.of), 'gone');
  } finally {
    undo();
  }
});

test('cmdline и exe ничего не решают, comm с пробелами, скобками и переводом строки - тоже', async () => {
  for (const spoil of [
    (p) => { rmSync(p.at(20, 'exe')); rmSync(p.at(20, 'cmdline')); },
    (p) => { rmSync(p.at(20, 'exe')); writeFileSync(p.at(20, 'exe'), ''); swap(p.at(20, 'cmdline'), null); },
    (p) => writeFileSync(p.at(20, 'cmdline'), ''),
  ]) {
    const p = procRoot(20);
    spoil(p);
    assert.equal(processState(recordOf(20), p.of), 'alive');
    assert.equal(processState(recordOf(20, { pidStarted: 5 }), p.of), 'gone');
  }
  for (const comm of ['a) b', ') S 1 (', '((', 'a\nb) c', ' ']) {
    const p = procRoot();
    p.add(20, { comm });
    assert.equal(p.of(20).comm, comm);
    assert.equal(processState(recordOf(20), p.of), 'alive', comm);
    assert.equal(processState(recordOf(20, { pidStarted: 5 }), p.of), 'gone', comm);
  }
  const p = procRoot(20);
  for (const code of ['EACCES', 'EIO']) {
    await during(failRead(p.at(20, 'cmdline'), code), () => assert.equal(processState(recordOf(20), p.of), 'alive', code));
  }
});

for (const [how, spoil] of Object.entries(STAT_BREAKS)) {
  test(`${how}: procOf - PROC_UNKNOWN, состояние неизвестно; закрыт, только если прочитана другая загрузка`, async () => {
    const p = procRoot(20);
    await during(spoil(p, 20), () => {
      assert.equal(p.of(20), PROC_UNKNOWN);
      assert.equal(sameProcess(recordOf(20), p.of), false);
      assert.equal(processState(recordOf(20), p.of), 'unknown');
      // Своего процесса в этом корне нет, поэтому загрузку узнать не у кого.
      assert.equal(processState(recordOf(20, { boot: 'boot-2' }), p.of), 'unknown');
      p.add(process.pid);
      assert.equal(processState(recordOf(20), p.of), 'unknown');
      assert.equal(processState(recordOf(20, { pidStarted: 5 }), p.of), 'unknown'); // время запуска не прочитано
      assert.equal(processState(recordOf(20, { boot: 'boot-2' }), p.of), 'gone');
      writeFileSync(p.boot, '\n');
      assert.equal(processState(recordOf(20, { boot: 'boot-2' }), p.of), 'unknown');
    });
    writeFileSync(p.boot, `${BOOT}\n`);
    assert.equal(processState(recordOf(20), p.of), 'alive');
  });
}

for (const [how, spoil] of Object.entries(DOUBTFUL)) {
  test(`${how}: procOf отвечает объектом, как раньше, но состояние неизвестно; закрыт, только если загрузка другая`, async () => {
    const p = procRoot(20);
    await during(spoil(p, 20), () => {
      const { pid, ppid, comm, argv, exe, boot, started: time, ...rest } = p.of(20);
      assert.deepEqual({ pid, ppid, comm, argv, exe, boot, ...rest }, {
        pid: 20, ppid: 1, comm: 'fake', argv: ['fake'], exe: '/usr/bin/fake', boot: BOOT,
      });
      assert.equal(Number.isFinite(time), true);
      // Для остальных всё по-прежнему решает сравнение полей.
      assert.equal(sameProcess(recordOf(20), p.of), time === started(20));
      assert.equal(processState(recordOf(20), p.of), 'unknown');
      assert.equal(processState(recordOf(20, { pidStarted: 5 }), p.of), 'unknown');
      assert.equal(processState(recordOf(20, { boot: 'boot-2' }), p.of), 'gone');
      writeFileSync(p.boot, '\n');
      assert.equal(processState(recordOf(20, { boot: 'boot-2' }), p.of), 'unknown');
    });
  });
}

for (const [how, spoil] of Object.entries(BOOT_BREAKS)) {
  test(`${how}: procOf отвечает объектом с пустым boot, как раньше; состояние неизвестно, а другое время запуска - закрыт`, async () => {
    const p = procRoot(20);
    await during(spoil(p), () => {
      assert.deepEqual(p.of(20), fakeProc(20, { boot: '' }));
      assert.equal(sameProcess(recordOf(20), p.of), false);
      for (const boot of [BOOT, 'boot-2']) assert.equal(processState(recordOf(20, { boot }), p.of), 'unknown');
      assert.equal(processState(recordOf(20, { pidStarted: 5 }), p.of), 'gone');
    });
    assert.equal(processState(recordOf(20), p.of), 'alive');
  });
}

for (const [how, spoil] of Object.entries(ROOT_BREAKS)) {
  test(`${how}: процесс не узнать, даже закрытый; корень вернулся - закрыт`, async () => {
    const p = procRoot(20, process.pid);
    await during(spoil(p), () => {
      for (const pid of [20, 40]) {
        assert.equal(p.of(pid), PROC_UNKNOWN);
        for (const boot of [BOOT, 'boot-2']) assert.equal(processState(recordOf(pid, { boot }), p.of), 'unknown');
      }
    });
    assert.deepEqual([20, 40].map((pid) => processState(recordOf(pid), p.of)), ['alive', 'gone']);
    assert.equal(p.of(40), null);
  });
}

test('ENOENT и ESRCH: корень на месте, но boot_id не прочитать - закрыт; нет self - неизвестно', async () => {
  for (const code of ['ENOENT', 'ESRCH']) {
    const p = procRoot(20);
    await during(failRead(p.at(20, 'stat'), code), async () => {
      assert.equal(processState(recordOf(20), p.of), 'gone', code);
      for (const [how, spoil] of Object.entries(BOOT_BREAKS)) {
        await during(spoil(p), () => assert.equal(processState(recordOf(20), p.of), 'gone', `${code} ${how}`));
      }
      rmSync(p.at('self'), { recursive: true });
      assert.deepEqual([p.of(20), processState(recordOf(20), p.of)], [PROC_UNKNOWN, 'unknown'], code);
      // Ссылка self, которая никуда не ведёт: так выглядит /proc чужого пространства pid, где нас не видно.
      symlinkSync('missing', p.at('self'));
      assert.deepEqual([p.of(20), processState(recordOf(20), p.of)], [PROC_UNKNOWN, 'unknown'], code);
    });
  }
});

// Как /proc с subset=pid: есть self и каталоги процессов, нет sys, а значит и boot_id.
function pidOnly(p) {
  const sys = join(p.root, 'sys');
  renameSync(sys, `${sys}-saved`);
  return () => renameSync(`${sys}-saved`, sys);
}

test('/proc с subset=pid: пропавший процесс закрыт, живой - неизвестно, по загрузке ничего не решается', async () => {
  const p = procRoot(20, process.pid);
  await during(pidOnly(p), () => {
    assert.deepEqual(p.of(20), fakeProc(20, { boot: '' }));
    assert.equal(p.of(40), null);
    assert.deepEqual([20, 40].map((pid) => processState(recordOf(pid), p.of)), ['unknown', 'gone']);
    assert.equal(processState(recordOf(20, { pidStarted: 5 }), p.of), 'gone');
    assert.equal(processState(recordOf(20, { boot: 'boot-2' }), p.of), 'unknown');
  });
});

test('prune и имена на /proc с subset=pid: закрытый размечен и отдаёт имя, живой не тронут и держит его', async (t) => {
  const { bus, p } = await world(t, T0 - 8 * DAY);
  const restore = pidOnly(p);
  try {
    // L (жив, с отметкой) и U (жив) не узнать; G и E закрыты.
    assert.deepEqual(await prune(bus), [E]);
    assert.deepEqual([U, L, G].map((id) => readRec(bus, id).deadSince), [T0 - 8 * DAY, T0 - 8 * DAY, T0]);
    const free = (name) => register(bus, {
      id: N, tool: 'fake', cwd: '/w', name, reason: 'startup', proc: fakeProc(70),
    }).then((r) => r.member.name);
    assert.deepEqual([await free(`n-${U}`), await free(`n-${G}`)], [`n-${U}-2`, `n-${G}`]);
    assert.equal(resolveMember(bus, `n-${U}`).member.id, U);
  } finally {
    restore();
  }
});

test('обрезанный boot_id не доказывает другую загрузку, даже если stat не прочитать', async () => {
  const p = procRoot(20, process.pid);
  await during(swap(p.boot, BOOT.slice(0, 4)), async () => {
    assert.equal(processState(recordOf(20), p.of), 'unknown');
    assert.equal(processState(recordOf(20, { pidStarted: 5 }), p.of), 'gone');
    assert.equal(processState(recordOf(20, { boot: 'other-boot' }), p.of), 'gone');
    await during(swap(p.at(20, 'stat'), null), () => {
      assert.equal(processState(recordOf(20), p.of), 'unknown');
      assert.equal(processState(recordOf(20, { boot: 'other-boot' }), p.of), 'gone');
    });
  });
});

test('processState спрашивает загрузку у своего процесса только после PROC_UNKNOWN; нет его, не узнали или boot пуст - неизвестно', () => {
  const ask = (record, table) => {
    const asked = [];
    const state = processState(record, (pid) => { asked.push(pid); return table[pid] ?? null; });
    return [state, asked];
  };
  const me = process.pid;
  const own = (boot) => ({ 20: PROC_UNKNOWN, [me]: fakeProc(me, { boot }) });
  assert.deepEqual(ask(recordOf(20), { 20: fakeProc(20) }), ['alive', [20]]);
  assert.deepEqual(ask(recordOf(20), {}), ['gone', [20]]);
  assert.deepEqual(ask(recordOf(20), { 20: fakeProc(20, { boot: 'boot-2' }) }), ['gone', [20]]);
  assert.deepEqual(ask(recordOf(20), { 20: fakeProc(20, { boot: '' }), [me]: fakeProc(me, { boot: 'boot-2' }) }), ['unknown', [20]]);
  assert.deepEqual(ask(recordOf(20), own('boot-2')), ['gone', [20, me]]);
  assert.deepEqual(ask(recordOf(20), own(BOOT)), ['unknown', [20, me]]);
  assert.deepEqual(ask(recordOf(20), own('')), ['unknown', [20, me]]);
  assert.deepEqual(ask(recordOf(20), { 20: PROC_UNKNOWN }), ['unknown', [20, me]]);
  assert.deepEqual(ask(recordOf(20), { 20: PROC_UNKNOWN, [me]: PROC_UNKNOWN }), ['unknown', [20, me]]);
  assert.equal(processState(recordOf(20), () => undefined), 'gone'); // как null
});

test('запись без годного pid или pidStarted: закрыт, что бы ни ответила procOf, и без чтения', () => {
  const never = () => assert.fail('читать нечего');
  for (const over of [
    ...[null, undefined, '20', 20.5].map((pid) => ({ pid })),
    ...[null, undefined, '1020'].map((pidStarted) => ({ pidStarted })),
  ]) assert.equal(processState(recordOf(20, over), never), 'gone', JSON.stringify(over));
  for (const pid of [0, -20]) assert.equal(processState(recordOf(20, { pid }), procRoot().of), 'gone', String(pid));
});

test('если stat прочитан целиком, «жив» у processState и sameProcess совпадают', () => {
  for (const proc of [null, PROC_UNKNOWN, fakeProc(20), fakeProc(20, { started: 5 }), fakeProc(20, { boot: '' }), fakeProc(20, { boot: 'boot-2' })]) {
    for (const over of [{}, { pid: null }, { pidStarted: 5 }, { pidStarted: null }, { boot: 'boot-2' }]) {
      const record = recordOf(20, over);
      const of = (pid) => (pid === 20 ? proc : null);
      assert.equal(processState(record, of) === 'alive', sameProcess(record, of), JSON.stringify([proc, over]));
    }
  }
});

// --- prune ---


// По форме на класс ответа procOf (FORM_CLASSES): остальные формы для prune неразличимы.
for (const [how, spoil] of Object.entries(FORM_CLASSES)) {
  test(`prune, не узнали процесс (${how}): участник и старый id на него не тронуты, остальные обработаны; затем обычные правила`, async (t) => {
    for (const [what, mark] of Object.entries(MARKS)) {
      for (const after of ['alive', 'gone']) {
        const {
          bus, p, procs,
        } = await world(t, mark);
        const label = `${what}, ${after}`;
        const before = about(bus);
        const lines = journalLines(bus).length;
        const synced = [];
        const restore = spoil(p, 20, procs);
        const undo = onFsync(bus.dir, (path) => { synced.push(path); });
        let removed;
        try { removed = await prune(bus); } finally { undo(); restore(); }
        assert.deepEqual(removed, [E], label);
        assert.deepEqual(about(bus), before, label);
        assert.deepEqual(synced.filter((path) => path.includes(U) || path.includes(O)), [], label);
        assert.equal(journalLines(bus).length, lines, label);
        // Остальные в том же проходе. Без загрузки не узнать и живого L: его отметка на месте.
        assert.deepEqual([existsSync(memberPath(bus, E)), existsSync(join(bus.dir, 'mail', E))], [false, false], label);
        assert.equal(readRec(bus, G).deadSince, T0, label);
        assert.equal(readRec(bus, L).deadSince, how in BOOT_BREAKS ? T0 - 8 * DAY : undefined, label);
        assert.equal(readdirSync(join(bus.dir, 'mail', L)).length, 1, label);

        if (after === 'alive') {
          assert.deepEqual(await prune(bus), [], label);
          for (const id of [O, U]) assert.equal('deadSince' in readRec(bus, id), false, label);
          if (mark === undefined) assert.deepEqual(about(bus), before, label);
        } else {
          p.gone(20);
          // Файлы и каталоги, кроме относящихся к O и U (как в about): ничего не удалено и не появилось. Содержимое
          // может меняться законно: живой L, которого не узнали в прошлом проходе, теперь снимает отметку.
          const others = () => Object.keys(treeOf(bus))
            .filter((path) => !path.includes(U) && !path.includes(O) && !path.startsWith('expect')).sort();
          const rest = others();
          const removed = await prune(bus);
          if (mark === T0 - 8 * DAY) {
            // Старая отметка: это оставшийся случай 41, известное ограничение. Что станет с O и U, здесь не
            // проверяем, только то, что больше никого не задело.
            assert.deepEqual(removed.filter((id) => ![O, U].includes(id)), [], label);
          } else {
            assert.deepEqual(removed, [], label);
            for (const id of [O, U]) assert.equal(readRec(bus, id).deadSince, mark ?? T0, label);
          }
          assert.deepEqual(others(), rest, label);
        }
      }
    }
  });
}

for (const [how, spoil] of Object.entries(ROOT_CLASS)) {
  test(`prune, ${how}: на диске ничего не изменилось, ни у живых, ни у закрытых; корень вернулся - обычные правила`, async (t) => {
    for (const [what, mark] of Object.entries(MARKS)) {
      const { bus, p } = await world(t, mark);
      const before = treeOf(bus);
      const synced = [];
      const restore = spoil(p);
      const undo = onFsync(bus.dir, (path) => { synced.push(path); });
      try { assert.deepEqual(await prune(bus), [], what); } finally { undo(); restore(); }
      assert.deepEqual([treeOf(bus), synced, journalLines(bus).filter((l) => l.ev === 'prune-failed')], [before, [], []], what);
      assert.deepEqual(await prune(bus), [E], what);
      assert.deepEqual([O, U, L, G].map((id) => readRec(bus, id).deadSince), [undefined, undefined, undefined, T0], what);
    }
  });
}

test('prune: процесс не прочитать, но загрузка другая или другое время запуска - закрыт, как раньше', async (t) => {
  for (const [spoil, over] of [
    [(p) => swap(p.at(20, 'stat'), null), { boot: 'boot-0' }],
    [(p) => swap(p.boot, ''), { pidStarted: 5 }],
  ]) {
    const { bus, p, add } = await world(t);
    add(U, { ...recordOf(20), ...over });
    await during(spoil(p), () => prune(bus));
    for (const id of [O, U]) assert.equal(readRec(bus, id).deadSince, T0);
  }
});

test('prune: конец цепочки пропал или цикл - закрыт, даже если процессы не прочитать', async (t) => {
  const { bus, procs, add } = await world(t);
  procs.set(20, PROC_UNKNOWN);
  add(O, { movedTo: 'no-such-id', ...recordOf(20) });
  add(N, { movedTo: N, ...recordOf(20) });
  const before = readRec(bus, U);
  await prune(bus);
  for (const id of [O, N]) assert.equal(readRec(bus, id).deadSince, T0, id);
  assert.deepEqual(readRec(bus, U), before);
});

test('prune: решает процесс конца цепочки, а не самой записи', async (t) => {
  for (const [own, end, marked] of [[PROC_UNKNOWN, null, true], [null, PROC_UNKNOWN, false], [PROC_UNKNOWN, fakeProc(20), false]]) {
    const { bus, p, procs, add } = await world(t);
    add(O, { movedTo: U, ...recordOf(60) });
    p.gone(20);
    procs.set(60, own);
    procs.set(20, end);
    await prune(bus);
    assert.deepEqual([O, U].map((id) => 'deadSince' in readRec(bus, id)), [marked, marked], JSON.stringify([own, end]));
  }
});

// Уборка внутри других действий. Чужое действие не должно удалить ящик работающей сессии.
for (const [what, act] of Object.entries({
  register: ({ bus }) => register(bus, {
    id: N, tool: 'fake', cwd: '/w', name: 'next', reason: 'startup', proc: fakeProc(70),
  }),
  send: ({ bus }) => send(bus, { from: getMember(bus, A), to: [L], body: 'x' }),
})) {
  test(`уборка внутри ${what}: участник, чей процесс не узнали, не тронут, просроченный удалён`, async (t) => {
    for (const how of ['stat - каталог (EISDIR)', 'boot_id пуст']) { // по форме на класс ответа procOf
      for (const [mark, at] of Object.entries(MARKS)) {
        const w = await world(t, at);
        const { bus, p, procs } = w;
        const before = about(bus);
        await during(FORMS[how](p, 20, procs), () => act(w));
        assert.deepEqual(about(bus), before, `${how} ${mark}`);
        assert.deepEqual([existsSync(memberPath(bus, E)), readRec(bus, G).deadSince], [false, T0], `${how} ${mark}`);
        assert.equal(journalLines(bus).some((l) => l.ev === 'prune-failed'), false);
      }
    }
  });
}

test('процесс не прочитали в одной уборке, потом он закончился: ящик живёт 7 суток от настоящей отметки', async (t) => {
  for (const how of ['stat - каталог (EISDIR)', 'boot_id пуст']) {
    for (const between of [true, false]) { // была ли уборка, пока процесс снова читался
      const { bus, p } = await world(t);
      let now = T0;
      bus.now = () => now;
      const letterOf = () => readdirSync(join(bus.dir, 'mail', U)).length;
      await during(FORMS[how](p, 20), () => prune(bus));
      now = T0 + 7 * DAY;
      if (between) await prune(bus);
      assert.equal('deadSince' in readRec(bus, U), false);
      p.gone(20);
      const closed = T0 + 8 * DAY;
      now = closed;
      assert.deepEqual((await prune(bus)).includes(U), false, `${how} ${between}`);
      assert.deepEqual([readRec(bus, U).deadSince, letterOf()], [closed, 1], `${how} ${between}`);
      now = closed + 7 * DAY;
      assert.equal((await prune(bus)).includes(U), false);
      assert.equal(letterOf(), 1);
      now += 1;
      assert.equal((await prune(bus)).includes(U), true);
      assert.equal(existsSync(join(bus.dir, 'mail', U)), false);
    }
  }
});

// --- Остальные: «не узнали» - это «не жив», как и null ---

test('ancestors: PROC_UNKNOWN обрывает цепочку, как null, и в неё не попадает; пустой boot не мешает', async () => {
  const table = { 3: { pid: 3, ppid: 2 }, 2: PROC_UNKNOWN, 1: { pid: 1, ppid: 0 } };
  assert.deepEqual(ancestors(3, (pid) => table[pid]), [{ pid: 3, ppid: 2 }]);
  assert.deepEqual(ancestors(2, (pid) => table[pid]), []);
  const p = procRoot(1, 20);
  assert.deepEqual(ancestors(20, p.of).map((x) => x.pid), [20, 1]);
  await during(swap(p.at(1, 'stat'), null), () => assert.deepEqual(ancestors(20, p.of).map((x) => x.pid), [20]));
  await during(swap(p.boot, ''), () => assert.deepEqual(ancestors(20, p.of).map((x) => [x.pid, x.boot]), [[20, ''], [1, '']]));
});

// null - для сравнения: у всех способов итог должен быть таким же. Неполный stat с верным временем запуска сюда
// не входит: для остальных это по-прежнему тот же процесс. По форме на класс ответа procOf (FORM_CLASSES).
const NOT_ALIVE = {
  'подставная procOf: null': (p, pid, procs) => {
    const was = p.of(pid);
    p.gone(pid);
    return () => { assert.ok(was); p.add(pid); procs.delete(pid); };
  },
  'stat - каталог (EISDIR)': FORM_CLASSES['stat - каталог (EISDIR)'],
  'stat обрезан внутри времени запуска': FORM_CLASSES['stat обрезан внутри времени запуска'],
  'boot_id - каталог (EISDIR)': FORM_CLASSES['boot_id - каталог (EISDIR)'],
  ...ROOT_CLASS,
};

for (const [how, spoil] of Object.entries(NOT_ALIVE)) {
  test(`push (${how}): stored/process gone, вызова и записи о передаче нет, письмо на месте; потом уходит один раз`, async (t) => {
    const { bus, p, procs, calls } = await world(t);
    const from = getMember(bus, A);
    let r;
    await during(spoil(p, 20, procs), async () => {
      assert.equal(isAlive(bus, getMember(bus, U)), false);
      assert.equal(resolveMember(bus, U).member.id, U);
      r = await send(bus, { from, to: [U], body: 'x' });
      assert.deepEqual(r.results, [{ to: U, ...GONE }]);
      assert.deepEqual(await deliver(bus, { id: U }), { handed: [], reason: 'process gone' });
    });
    assert.deepEqual(calls, []);
    assert.deepEqual(journalLines(bus).filter((l) => l.ev === 'hand').map((l) => [l.msgId, l.result, l.reason]), [
      [`letter-${U}`, 'failed', 'process gone'], [`letter-${U}`, 'failed', 'process gone'],
    ]);
    assert.equal(readdirSync(join(bus.dir, 'mail', U)).length, 2);
    assert.deepEqual(readdirSync(join(bus.dir, 'handed', U)), ['letter-y.json']);
    const done = await deliver(bus, { id: U });
    assert.deepEqual(done, { handed: [`letter-${U}`, r.id] });
    assert.equal(calls.length, 2);
  });

  test(`waiter (${how}): приёмник не жив - stored/no receiver, процесс тоже - stored/process gone; письма на месте`, async (t) => {
    const { bus, p, procs, calls } = await world(t);
    bus.adapters.fake.wake = 'waiter';
    const from = getMember(bus, A);
    const sendIt = async () => (await send(bus, { from, to: [L], body: 'x' })).results;
    writeJson(join(bus.dir, 'waiters', `${L}.json`), recordOf(20));
    assert.equal(waiterAlive(bus, getMember(bus, L)), true);
    assert.deepEqual(await sendIt(), [{ to: L, status: 'pending' }]);
    await during(spoil(p, 20, procs), async () => {
      assert.equal(waiterAlive(bus, getMember(bus, L)), false);
      // Без загрузки и без корня не узнать и сам процесс L.
      assert.deepEqual(await sendIt(), [{ to: L, ...(how in GLOBAL ? GONE : { status: 'stored', reason: 'no receiver' }) }]);
      await during(how in GLOBAL ? () => {} : spoil(p, 30, procs), async () => {
        assert.deepEqual(await sendIt(), [{ to: L, ...GONE }]);
      });
    });
    assert.deepEqual([readdirSync(join(bus.dir, 'mail', L)).length, calls.length], [4, 0]);
  });
}

test('PROC_UNKNOWN между двумя проверками доставки: адаптер не вызван, письмо на месте, причина process gone', async (t) => {
  for (const second of [null, PROC_UNKNOWN, fakeProc(20, { boot: '' })]) {
    const { bus, calls } = await world(t);
    let asked = 0;
    // Первый шаг, затем он же под блокировкой доставки, затем проверка перед самым вызовом.
    bus.procOf = (pid) => {
      assert.equal(pid, 20);
      asked += 1;
      return asked < 3 ? fakeProc(20) : second;
    };
    assert.deepEqual(await deliver(bus, { id: U }), { handed: [], reason: 'process gone' });
    assert.deepEqual([asked, calls.length, readdirSync(join(bus.dir, 'mail', U)).length], [3, 0, 1]);
  }
});

test('PROC_UNKNOWN вместо процесса: servedBy - null, register - process unreadable и ничего на диске; null - запись без процесса', async (t) => {
  for (const [id, reason] of [[N, 'startup'], [N, 'clear'], [U, 'resume'], [U, 'compact'], [O, 'compact']]) {
    const label = `${id} ${reason}`;
    const { bus } = await world(t, T0 - DAY);
    assert.equal(servedBy(bus, 'fake', PROC_UNKNOWN), null);
    const before = snapshot(bus);
    await assert.rejects(register(bus, {
      id, tool: 'fake', cwd: '/w', name: 'next', reason, proc: PROC_UNKNOWN,
    }), UNREADABLE, label);
    assert.deepEqual(snapshot(bus), before, label);
    // Без процесса (null или не передан) - как раньше: запись без pid.
    const run = async (args) => {
      const { bus: b } = await world(t, T0 - DAY);
      const r = await register(b, {
        id, tool: 'fake', cwd: '/w', name: 'next', reason, ...args,
      });
      return { r, tree: treeOf(b), journal: journalLines(b) };
    };
    const got = await run({ proc: null });
    assert.deepEqual(await run({}), got, label);
    const { pid, pidStarted, boot } = JSON.parse(got.tree[`members/${id}.json`]);
    assert.deepEqual([pid, pidStarted, boot], [null, null, null], label);
  }
});
