// Ошибка чтения /proc не доказывает, что процесса нет. Три ответа (жив, закрыт, не узнали) различают prune,
// выбор имени и поиск по имени. Для остальных «не узнали» - это «не жив».
// Корень /proc свой, его читает настоящая procOf. Ошибки по возможности настоящие, EIO и EMFILE внесены подменой.
import { spawnChild, tempDir } from './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  ancestors, processState, procOf, PROC_UNKNOWN, sameProcess,
} from '../../cli/lib/bus/proc.mjs';
import { send, deliver, waiterAlive } from '../../cli/lib/bus/core.mjs';
import { put as putLetter } from '../../cli/lib/bus/mailbox.mjs';
import {
  getMember, isAlive, prune, register, resolveMember, servedBy,
} from '../../cli/lib/bus/members.mjs';
import { withLock, writeJson } from '../../cli/lib/bus/store.mjs';
import {
  afterRead, breakFile, failRead, fakeBus, fakeProc, gate, isRoot, journalLines, LIST_BREAKS, lockWaiters, onFsync, RECORD_BREAKS, SHORT_LOCK, soon,
  treeOf, until,
} from './bus-fake.mjs';

const DAY = 24 * 3600 * 1000;
const T0 = 1_700_000_000_000;
const BOOT = 'boot-1';
const GONE = { status: 'stored', reason: 'process gone' };
const A = 'aaaaaa01-0000'; // id проверяемого участника U меньше остальных, кроме старого id: он в проходе раньше
const O = '000000a0-0000'; // старый id с movedTo на U
const U = '111111b1-0000';
const L = 'bbbbbb02-0000'; // жив, с ошибочной отметкой
const G = 'cccccc03-0000'; // закрыт, отметки нет
const E = 'dddddd04-0000'; // закрыт больше 7 суток
const N = 'eeeeee05-0000';

const started = (pid) => 1000 + pid; // как у fakeProc
const tail = (pid) => `S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${started(pid)} 100 5\n`;

// Свой корень /proc с одной загрузкой. add - появился процесс, gone - закончился. self в настоящем /proc - ссылка
// на свой pid, здесь - каталог: шине важно только, что он есть.
function procRoot(...pids) {
  const root = join(tempDir('bus-proc-'), 'proc'); // каталог выше нужен, чтобы убирать сам корень
  const at = (pid, file = '') => join(root, String(pid), file);
  const boot = join(root, 'sys', 'kernel', 'random', 'boot_id');
  mkdirSync(join(boot, '..'), { recursive: true });
  writeFileSync(boot, `${BOOT}\n`);
  mkdirSync(join(root, 'self'));
  const add = (pid, { comm = 'fake' } = {}) => {
    mkdirSync(at(pid));
    writeFileSync(at(pid, 'stat'), `${pid} (${comm}) ${tail(pid)}`);
    writeFileSync(at(pid, 'cmdline'), 'fake\0');
    symlinkSync('/usr/bin/fake', at(pid, 'exe'));
  };
  for (const pid of pids) add(pid);
  return {
    root, at, boot, add, gone: (pid) => rmSync(at(pid), { recursive: true }), of: (pid) => procOf(pid, root),
  };
}

// Заменить содержимое файла (null - каталог на его месте) и вернуть как было.
function swap(file, text) {
  const saved = readFileSync(file);
  if (text === null) { unlinkSync(file); mkdirSync(file); } else writeFileSync(file, text);
  return () => { rmSync(file, { recursive: true }); writeFileSync(file, saved); };
}
const during = async (restore, fn) => { try { return await fn(); } finally { restore(); } };

// Весь каталог шины, кроме файлов блокировок, и журнал побайтно.
const snapshot = (bus) => {
  let journalText = null;
  try { journalText = readFileSync(join(bus.dir, 'journal.jsonl'), 'utf8'); } catch { /* журнала ещё нет */ }
  return { tree: treeOf(bus), journal: journalText };
};
// Отказ register, когда процесс не прочитан: ровно этот текст.
const UNREADABLE = (e) => e instanceof Error && e.message === 'process unreadable';

const real = (pid) => readFileSync(`/proc/${pid}/stat`, 'utf8');
// Обрезать на строке text (сама она остаётся). Число во время запуска 1020 можно обрезать до 10.
const cutAfter = (full, text) => full.slice(0, full.indexOf(text) + text.length);
const full = (pid) => `${pid} (fake) ${tail(pid)}`;

// Как не прочитать stat процесса: имя -> (p, pid) => починка. procOf отвечает PROC_UNKNOWN.
const STAT_BREAKS = {
  'stat - каталог (EISDIR)': (p, pid) => swap(p.at(pid, 'stat'), null),
  ...(isRoot() ? {} : {
    'stat с правами 000 (EACCES)': (p, pid) => {
      chmodSync(p.at(pid, 'stat'), 0o000);
      return () => chmodSync(p.at(pid, 'stat'), 0o600);
    },
    'каталог процесса закрыт (EACCES)': (p, pid) => {
      chmodSync(p.at(pid), 0o000);
      return () => chmodSync(p.at(pid), 0o700);
    },
  }),
  ...Object.fromEntries(['EACCES', 'EPERM', 'EIO', 'EMFILE', 'ENFILE', 'ENOMEM', 'ENOTDIR']
    .map((code) => [`чтение stat: ${code} (подмена)`, (p, pid) => failRead(p.at(pid, 'stat'), code)])),
  'stat пуст': (p, pid) => swap(p.at(pid, 'stat'), ''),
  'stat обрезан в имени': (p, pid) => swap(p.at(pid, 'stat'), cutAfter(full(pid), '(fa')),
  'stat обрезан до времени запуска': (p, pid) => swap(p.at(pid, 'stat'), cutAfter(full(pid), ') S 1')),
  'в stat нет скобок': (p, pid) => swap(p.at(pid, 'stat'), `${pid} fake ${tail(pid)}`),
  'скобки в stat наоборот': (p, pid) => swap(p.at(pid, 'stat'), `${pid} )fake( ${tail(pid)}`),
  'время запуска в stat - не число': (p, pid) => swap(p.at(pid, 'stat'), full(pid).replace(String(started(pid)), 'x')),
};
// Объект есть (как и раньше), но stat неполный или время запуска в нём не такое, как пишет ядро: ему нельзя верить.
const DOUBTFUL = {
  'stat обрезан внутри времени запуска': (p, pid) => swap(p.at(pid, 'stat'), cutAfter(full(pid), ' 10')),
  'stat обрезан сразу после времени запуска': (p, pid) => swap(p.at(pid, 'stat'), cutAfter(full(pid), String(started(pid)))),
  'stat обрезан после времени запуска': (p, pid) => swap(p.at(pid, 'stat'), cutAfter(full(pid), `${started(pid)} 1`)),
  'время запуска в stat отрицательное': (p, pid) => swap(p.at(pid, 'stat'), full(pid).replace(String(started(pid)), '-5')),
};
// Как не узнать загрузку. Она общая, поэтому так не узнать ни один живой процесс.
const BOOT_BREAKS = {
  'boot_id - каталог (EISDIR)': (p) => swap(p.boot, null),
  'boot_id нет (ENOENT)': (p) => { unlinkSync(p.boot); return () => writeFileSync(p.boot, `${BOOT}\n`); },
  ...(isRoot() ? {} : {
    'boot_id с правами 000 (EACCES)': (p) => { chmodSync(p.boot, 0o000); return () => chmodSync(p.boot, 0o600); },
  }),
  'чтение boot_id: EMFILE (подмена)': (p) => failRead(p.boot, 'EMFILE'),
  'boot_id пуст': (p) => swap(p.boot, ''),
  'в boot_id только перевод строки': (p) => swap(p.boot, '\n'),
};
const UNKNOWN = { ...STAT_BREAKS, ...DOUBTFUL, ...BOOT_BREAKS };

// Корень /proc не на месте: ENOENT от stat ничего не доказывает ни про один процесс.
const moveRoot = (p, put = () => {}) => {
  renameSync(p.root, `${p.root}-saved`);
  put();
  return () => { rmSync(p.root, { recursive: true, force: true }); renameSync(`${p.root}-saved`, p.root); };
};
const ROOT_BREAKS = {
  'корня /proc нет': (p) => moveRoot(p),
  'корень /proc пуст (не смонтирован)': (p) => moveRoot(p, () => mkdirSync(p.root)),
  'корень /proc - файл': (p) => moveRoot(p, () => writeFileSync(p.root, '')),
  ...(isRoot() ? {} : {
    'корень /proc с правами 000': (p) => { chmodSync(p.root, 0o000); return () => chmodSync(p.root, 0o700); },
  }),
};
// Эти ошибки мешают узнать все процессы сразу, остальные - только один.
const GLOBAL = { ...BOOT_BREAKS, ...ROOT_BREAKS };

const recordOf = (pid, over = {}) => ({
  pid, pidStarted: started(pid), boot: BOOT, ...over,
});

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

const memberPath = (bus, id) => join(bus.dir, 'members', `${id}.json`);
const readRec = (bus, id) => JSON.parse(readFileSync(memberPath(bus, id), 'utf8'));
const letter = (id, to) => ({
  id, from: { id: A, tool: 'fake', name: 'sender' }, to, ts: 0, body: `текст ${id}`,
});

// Записи пишем сами. A (pid 10), U (20) и L (30) работают, G и E закрыты. O - старый id, его цепочка ведёт к U.
// Отметка mark стоит и у O, и у U. procs - ответы вместо чтения корня.
async function world(t, mark) {
  const f = fakeBus({ switchedAt: () => null });
  t.after(f.cleanup);
  const { bus, procs } = f;
  const p = procRoot(10, 20, 30, process.pid);
  bus.procOf = (pid) => procs.get(pid) ?? p.of(pid);
  const add = (id, over = {}) => writeJson(memberPath(bus, id), {
    id, tool: 'fake', name: `n-${id}`, cwd: '/w', pid: null, pidStarted: null, boot: null, joinedAt: T0, updatedAt: T0, registeredAt: T0, ...over,
  });
  const marked = mark === undefined ? {} : { deadSince: mark };
  add(O, { movedTo: U, ...marked });
  add(U, { ...recordOf(20), ...marked });
  add(A, recordOf(10));
  add(L, { ...recordOf(30), deadSince: T0 - 8 * DAY });
  add(G, recordOf(40));
  add(E, { ...recordOf(50), deadSince: T0 - 8 * DAY });
  for (const id of [O, U, L, E]) await putLetter(bus, letter(`letter-${id}`, id));
  writeJson(join(bus.dir, 'expect', 'letter-x.json'), {
    msgId: 'letter-x', owner: U, waiting: [{ ids: [A] }], dueAt: T0, minutes: 1,
  });
  for (const id of [O, U]) writeJson(join(bus.dir, 'handed', id, 'letter-y.json'), { msgId: 'letter-y', from: A, startedAt: T0 });
  return { ...f, p, add };
}

// Всё, что относится к O и U: записи, ящики, ожидание и записи о передаче.
const about = (bus) => Object.fromEntries(Object.entries(treeOf(bus))
  .filter(([path]) => path.includes(U) || path.includes(O) || path.startsWith('expect')));

const MARKS = { 'без отметки': undefined, 'с недавней отметкой': T0 - DAY, 'с отметкой старше 7 суток': T0 - 8 * DAY };
// Плюс ответ самой подставной procOf.
const FORMS = {
  ...UNKNOWN,
  'подставная procOf: PROC_UNKNOWN': (p, pid, procs) => {
    procs.set(pid, PROC_UNKNOWN);
    return () => procs.delete(pid);
  },
};

for (const [how, spoil] of Object.entries(FORMS)) {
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

for (const [how, spoil] of Object.entries(ROOT_BREAKS)) {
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
    for (const how of ['stat - каталог (EISDIR)', 'stat пуст', 'boot_id пуст', 'подставная procOf: PROC_UNKNOWN']) {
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
// не входит: для остальных это по-прежнему тот же процесс.
const NOT_ALIVE = {
  'подставная procOf: null': (p, pid, procs) => {
    const was = p.of(pid);
    p.gone(pid);
    return () => { assert.ok(was); p.add(pid); procs.delete(pid); };
  },
  ...STAT_BREAKS,
  'stat обрезан внутри времени запуска': DOUBTFUL['stat обрезан внутри времени запуска'],
  ...GLOBAL,
  'подставная procOf: PROC_UNKNOWN': FORMS['подставная procOf: PROC_UNKNOWN'],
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
