// Ошибка чтения /proc не доказывает, что процесса нет. Три ответа (жив, закрыт, не узнали) различают prune,
// выбор имени и поиск по имени. Для остальных «не узнали» - это «не жив».
// Корень /proc свой, его читает настоящая procOf. Ошибки по возможности настоящие, EIO и EMFILE внесены подменой.
// Здесь register, когда процесс не прочитан (часть bus-proc, общее - bus-proc-world.mjs).
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { procOf, PROC_UNKNOWN } from '../../cli/lib/bus/proc.mjs';
import { deliver } from '../../cli/lib/bus/core.mjs';
import { put as putLetter } from '../../cli/lib/bus/mailbox.mjs';
import { prune, register } from '../../cli/lib/bus/members.mjs';
import { withLock, writeJson } from '../../cli/lib/bus/store.mjs';
import {
  breakFile, fakeBus, fakeProc, gate, LIST_BREAKS, lockWaiters, RECORD_BREAKS, SHORT_LOCK, soon, until,
} from './bus-fake.mjs';
import {
  DAY, T0, BOOT, A, U, L, G, E, N, started, procRoot, during, snapshot, UNREADABLE, STAT_BREAKS, BOOT_BREAKS,
  recordOf, memberPath, readRec, letter,
} from './bus-proc-world.mjs';

// --- register: процесс не прочитан (71c) ---
// Процесс с пустой загрузкой или PROC_UNKNOWN - отказ process unreadable до первой записи, без ожидания members.
// Иначе запись без годной загрузки (или без pid) никогда не жива: P1-P4 и P6-P8 из отчёта изменения L.

const AT = T0 + 60_000; // at регистрации, которую повторяют после отказа

// Шина с настоящей procOf на своём корне и своими часами. A (pid 10) уже вступил, сессия - процесс 20.
async function regWorld(t) {
  const f = fakeBus({ switchedAt: () => null });
  t.after(f.cleanup);
  const { bus } = f;
  let now = T0;
  bus.now = () => now;
  const p = procRoot(10, 20, 30, process.pid);
  bus.procOf = p.of;
  const reg = (id, reason, extra = {}) => register(bus, {
    id, tool: 'fake', cwd: '/w', name: `n-${id}`, reason, proc: p.of(20), ...extra,
  });
  await register(bus, {
    id: A, tool: 'fake', cwd: '/w', name: 'sender', reason: 'startup', proc: p.of(10),
  });
  const add = (id, over) => writeJson(memberPath(bus, id), {
    id, tool: 'fake', name: `n-${id}`, cwd: '/w', joinedAt: T0, updatedAt: now, registeredAt: T0, ...over,
  });
  // Работа для prune: живой L с ошибочной отметкой, закрытый G без отметки, закрытый E с отметкой старше 7 суток.
  // Уборка, запущенная регистрацией, изменит все три.
  const chores = async () => {
    add(L, { ...recordOf(30), deadSince: now - 8 * DAY });
    add(G, recordOf(40));
    add(E, { ...recordOf(50), deadSince: now - 8 * DAY });
    await putLetter(bus, letter('letter-e', E));
  };
  return {
    ...f, p, reg, chores, tick: () => { now += 1000; },
  };
}

// U вступил, одно письмо ему передано (запись о передаче: clear предупредит отправителя), второе ждёт в ящике.
async function joinU(w) {
  await w.reg(U, 'startup');
  await putLetter(w.bus, letter('letter-1', U));
  await deliver(w.bus, { id: U });
  await putLetter(w.bus, letter('letter-2', U));
}

// Что было до регистрации и что должно выйти после повтора. P1-P4 и P6-P8 - номера из отчёта изменения L.
const SCENES = {
  'P1 и P6: новый процесс, startup': { setup: async () => {}, id: U, reason: 'startup' },
  'P1b и P6: тот же id, resume': { setup: joinU, id: U, reason: 'resume' },
  'P1b и P6: тот же id, compact': { setup: joinU, id: U, reason: 'compact' },
  'P2 и P7: clear в N': {
    setup: joinU,
    id: N,
    reason: 'clear',
    check: (w, r) => {
      assert.equal(readRec(w.bus, U).movedTo, N);
      assert.deepEqual(r.notified, [A]);
    },
  },
  'P2b и P7: resume в N': { setup: joinU, id: N, reason: 'resume', check: (w) => assert.equal(readRec(w.bus, U).pid, null) },
  'P4 и P8: запоздалый compact после clear в N': {
    setup: async (w) => { await joinU(w); await w.reg(N, 'clear'); },
    id: U,
    reason: 'compact',
    check: (w, r) => {
      assert.deepEqual([r.ignored, r.member.id, readRec(w.bus, U).movedTo], [true, N, N]);
    },
  },
};

// Как не прочитать процесс 20 при регистрации: загрузка (настоящая ошибка и пустая) и stat (PROC_UNKNOWN).
const REG_BREAKS = {
  'boot_id - каталог (EISDIR)': BOOT_BREAKS['boot_id - каталог (EISDIR)'],
  'boot_id пуст': BOOT_BREAKS['boot_id пуст'],
  'в boot_id только перевод строки': BOOT_BREAKS['в boot_id только перевод строки'],
  'stat - каталог (EISDIR)': STAT_BREAKS['stat - каталог (EISDIR)'],
  'stat пуст': STAT_BREAKS['stat пуст'],
};

const mailIds = (calls) => calls.flatMap((c) => [...c.text.matchAll(/\[claude-wt mail (\S+)\]/g)].map((m) => m[1]));

// После регистрации: письмо на её id (если он не ушёл по movedTo) и доставка U и N.
async function finish(w, id) {
  if (readRec(w.bus, id).movedTo == null) await putLetter(w.bus, letter('letter-3', id));
  for (const to of [U, N]) if (existsSync(memberPath(w.bus, to))) await deliver(w.bus, { id: to });
  const ids = mailIds(w.calls);
  assert.equal(new Set(ids).size, ids.length, `каждое письмо - один раз: ${ids}`);
}

for (const [scene, s] of Object.entries(SCENES)) {
  test(`register, процесс не прочитан (${scene}): process unreadable, на диске ни байта; повтор с тем же at - как без сбоя`, async (t) => {
    // Без сбоя: та же последовательность и те же часы.
    const control = await regWorld(t);
    await s.setup(control);
    await control.chores();
    control.tick();
    control.tick();
    const want = await control.reg(s.id, s.reason, { at: AT });
    s.check?.(control, want);
    await finish(control, s.id);
    const wantAfter = snapshot(control.bus);

    for (const [how, spoil] of Object.entries(REG_BREAKS)) {
      const label = `${scene}, ${how}`;
      const w = await regWorld(t);
      await s.setup(w);
      await w.chores();
      w.tick();
      const before = snapshot(w.bus);
      const calls = w.calls.length;
      await during(spoil(w.p, 20), async () => {
        const proc = w.p.of(20);
        assert.ok(proc === PROC_UNKNOWN || proc.boot === '', label);
        await assert.rejects(w.reg(s.id, s.reason, { at: AT, proc }), UNREADABLE, label);
      });
      assert.deepEqual(snapshot(w.bus), before, label);
      assert.equal(w.calls.length, calls, label);
      // Процесс снова читается: тот же вызов с тем же at и причиной.
      w.tick();
      const got = await w.reg(s.id, s.reason, { at: AT });
      assert.deepEqual(got, want, label);
      await finish(w, s.id);
      assert.deepEqual(snapshot(w.bus), wantAfter, label);
      assert.deepEqual(mailIds(w.calls), mailIds(control.calls), label);
      assert.deepEqual(w.calls.map((c) => c.member.id), control.calls.map((c) => c.member.id), label);
    }
  });
}

const REASONS = ['startup', 'clear', 'resume', 'compact', 'join', 'какая-то другая'];

test('register: загрузка - только непустая строка без пробелов по краям, иначе process unreadable при любой причине; ни байта на диске', async (t) => {
  const w = await regWorld(t);
  await joinU(w);
  await w.reg(N, 'clear'); // для compact U - запоздалый
  await w.chores();
  w.tick();
  const before = snapshot(w.bus);
  const { boot: _, ...noBoot } = fakeProc(20);
  const bad = [
    ['PROC_UNKNOWN', PROC_UNKNOWN],
    ['без поля boot', noBoot],
    ...[undefined, null, 0, 1, true, {}, [], ['boot-1'], '', ' ', '\n', '\t', ` ${BOOT}`, `${BOOT}\n`, `${BOOT} `]
      .map((boot) => [`boot: ${JSON.stringify(boot) ?? 'undefined'}`, fakeProc(20, { boot })]),
  ];
  for (const [what, proc] of bad) {
    for (const reason of REASONS) {
      for (const id of [U, N, E]) {
        await assert.rejects(w.reg(id, reason, { proc }), UNREADABLE, `${what}, ${id} ${reason}`);
      }
    }
  }
  assert.deepEqual(snapshot(w.bus), before);
  assert.equal(w.calls.length, 1); // только letter-1 в joinU
  // Плохой id проверяется раньше процесса.
  await assert.rejects(w.reg('bad', 'startup', { proc: PROC_UNKNOWN }), /^Error: bad id$/);
  // Годная загрузка проходит при любой причине: и полный объект procOf, и только pid, started и boot.
  for (const reason of REASONS) {
    const r = await w.reg(G, reason, { proc: { pid: 20, started: started(20), boot: BOOT } });
    assert.equal(r.member.boot, BOOT, reason);
  }
});

// Шина стоит: нечитаемая чужая запись или список. Отказ из-за процесса - раньше остановки и без чтения записей.
const STOPS = {
  ...Object.fromEntries(RECORD_BREAKS.map((how) => [`запись A: ${how}`, (bus) => breakFile(memberPath(bus, A), how)])),
  ...Object.fromEntries(Object.entries(LIST_BREAKS).map(([how, spoil]) => [`список: ${how}`, (bus) => spoil(join(bus.dir, 'members'))])),
};

test('register, процесс не прочитан, и шина стоит: process unreadable (а не ошибка записи), ни байта; после починки - как без сбоя', async (t) => {
  for (const [stop, spoilBus] of Object.entries(STOPS)) {
    for (const [how, spoil] of Object.entries(REG_BREAKS)) {
      const label = `${stop}, ${how}`;
      const w = await regWorld(t);
      await joinU(w);
      await w.chores();
      w.tick();
      const before = snapshot(w.bus);
      const fixBus = spoilBus(w.bus);
      try {
        await during(spoil(w.p, 20), async () => {
          await assert.rejects(w.reg(N, 'clear', { at: AT, proc: w.p.of(20) }), UNREADABLE, label);
        });
        // Процесс прочитан - отказ из-за остановки, тоже до первой записи.
        await assert.rejects(w.reg(N, 'clear', { at: AT }), (e) => e.message !== 'process unreadable', label);
      } finally { fixBus(); }
      assert.deepEqual(snapshot(w.bus), before, label);
      const r = await w.reg(N, 'clear', { at: AT });
      assert.deepEqual([r.member.id, r.notified, readRec(w.bus, U).movedTo], [N, [A], N], label);
    }
  }
});

test('register, процесс не прочитан, members занята: отказ сразу, в очередь не встаёт; прочитанный ждёт до lock timeout', async (t) => {
  const w = await regWorld(t);
  w.bus.env = { ...w.bus.env, ...SHORT_LOCK };
  await joinU(w);
  await w.chores();
  w.tick();
  const before = snapshot(w.bus);
  const entered = gate();
  const release = gate();
  const holder = withLock(w.bus, 'members', async () => { entered.open(); await release.opened; });
  await entered.opened;
  try {
    for (const [how, spoil] of Object.entries(REG_BREAKS)) {
      await during(spoil(w.p, 20), async () => {
        await assert.rejects(soon(w.reg(N, 'clear', { at: AT, proc: w.p.of(20) }), 2000), UNREADABLE, how);
      });
      assert.equal(lockWaiters(w.bus, 'members'), 0, how);
    }
    // Настоящее ожидание: прочитанный процесс встаёт в очередь и по сроку (здесь 1 с) получает lock timeout.
    const good = w.reg(N, 'clear', { at: AT }).then(() => 'ok', (e) => e.message);
    await until(() => lockWaiters(w.bus, 'members') === 1);
    assert.equal(await soon(good, 20000), 'lock timeout');
  } finally {
    release.open();
    await holder;
  }
  assert.deepEqual(snapshot(w.bus), before);
  const r = await w.reg(N, 'clear', { at: AT });
  assert.deepEqual([r.member.id, readRec(w.bus, U).movedTo], [N, N]);
});
