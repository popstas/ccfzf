// Общее для bus-proc.test.mjs, bus-proc-names.test.mjs и bus-proc-register.test.mjs (не тест): свой корень /proc,
// его поломки и мир шины для prune и имён.
import { tempDir } from './bus-guard.mjs';
import {
  chmodSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { procOf, PROC_UNKNOWN } from '../../cli/lib/bus/proc.mjs';
import { put as putLetter } from '../../cli/lib/bus/mailbox.mjs';
import { register } from '../../cli/lib/bus/members.mjs';
import { writeJson } from '../../cli/lib/bus/store.mjs';
import { failRead, fakeBus, fakeProc, isRoot, treeOf } from './bus-fake.mjs';

export const DAY = 24 * 3600 * 1000;
export const T0 = 1_700_000_000_000;
export const BOOT = 'boot-1';
export const GONE = { status: 'stored', reason: 'process gone' };
export const A = 'aaaaaa01-0000'; // id проверяемого участника U меньше остальных, кроме старого id: он в проходе раньше
export const O = '000000a0-0000'; // старый id с movedTo на U
export const U = '111111b1-0000';
export const L = 'bbbbbb02-0000'; // жив, с ошибочной отметкой
export const G = 'cccccc03-0000'; // закрыт, отметки нет
export const E = 'dddddd04-0000'; // закрыт больше 7 суток
export const N = 'eeeeee05-0000';

export const started = (pid) => 1000 + pid; // как у fakeProc
export const tail = (pid) => `S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${started(pid)} 100 5\n`;

// Свой корень /proc с одной загрузкой. add - появился процесс, gone - закончился. self в настоящем /proc - ссылка
// на свой pid, здесь - каталог: шине важно только, что он есть.
export function procRoot(...pids) {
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
export function swap(file, text) {
  const saved = readFileSync(file);
  if (text === null) { unlinkSync(file); mkdirSync(file); } else writeFileSync(file, text);
  return () => { rmSync(file, { recursive: true }); writeFileSync(file, saved); };
}
export const during = async (restore, fn) => { try { return await fn(); } finally { restore(); } };

// Весь каталог шины, кроме файлов блокировок, и журнал побайтно.
export const snapshot = (bus) => {
  let journalText = null;
  try { journalText = readFileSync(join(bus.dir, 'journal.jsonl'), 'utf8'); } catch { /* журнала ещё нет */ }
  return { tree: treeOf(bus), journal: journalText };
};
// Отказ register, когда процесс не прочитан: ровно этот текст.
export const UNREADABLE = (e) => e instanceof Error && e.message === 'process unreadable';

export const real = (pid) => readFileSync(`/proc/${pid}/stat`, 'utf8');
// Обрезать на строке text (сама она остаётся). Число во время запуска 1020 можно обрезать до 10.
export const cutAfter = (full, text) => full.slice(0, full.indexOf(text) + text.length);
export const full = (pid) => `${pid} (fake) ${tail(pid)}`;

// Как не прочитать stat процесса: имя -> (p, pid) => починка. procOf отвечает PROC_UNKNOWN.
export const STAT_BREAKS = {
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
export const DOUBTFUL = {
  'stat обрезан внутри времени запуска': (p, pid) => swap(p.at(pid, 'stat'), cutAfter(full(pid), ' 10')),
  'stat обрезан сразу после времени запуска': (p, pid) => swap(p.at(pid, 'stat'), cutAfter(full(pid), String(started(pid)))),
  'stat обрезан после времени запуска': (p, pid) => swap(p.at(pid, 'stat'), cutAfter(full(pid), `${started(pid)} 1`)),
  'время запуска в stat отрицательное': (p, pid) => swap(p.at(pid, 'stat'), full(pid).replace(String(started(pid)), '-5')),
};
// Как не узнать загрузку. Она общая, поэтому так не узнать ни один живой процесс.
export const BOOT_BREAKS = {
  'boot_id - каталог (EISDIR)': (p) => swap(p.boot, null),
  'boot_id нет (ENOENT)': (p) => { unlinkSync(p.boot); return () => writeFileSync(p.boot, `${BOOT}\n`); },
  ...(isRoot() ? {} : {
    'boot_id с правами 000 (EACCES)': (p) => { chmodSync(p.boot, 0o000); return () => chmodSync(p.boot, 0o600); },
  }),
  'чтение boot_id: EMFILE (подмена)': (p) => failRead(p.boot, 'EMFILE'),
  'boot_id пуст': (p) => swap(p.boot, ''),
  'в boot_id только перевод строки': (p) => swap(p.boot, '\n'),
};
export const UNKNOWN = { ...STAT_BREAKS, ...DOUBTFUL, ...BOOT_BREAKS };

// Корень /proc не на месте: ENOENT от stat ничего не доказывает ни про один процесс.
export const moveRoot = (p, put = () => {}) => {
  renameSync(p.root, `${p.root}-saved`);
  put();
  return () => { rmSync(p.root, { recursive: true, force: true }); renameSync(`${p.root}-saved`, p.root); };
};
export const ROOT_BREAKS = {
  'корня /proc нет': (p) => moveRoot(p),
  'корень /proc пуст (не смонтирован)': (p) => moveRoot(p, () => mkdirSync(p.root)),
  'корень /proc - файл': (p) => moveRoot(p, () => writeFileSync(p.root, '')),
  ...(isRoot() ? {} : {
    'корень /proc с правами 000': (p) => { chmodSync(p.root, 0o000); return () => chmodSync(p.root, 0o700); },
  }),
};
// Эти ошибки мешают узнать все процессы сразу, остальные - только один.
export const GLOBAL = { ...BOOT_BREAKS, ...ROOT_BREAKS };

export const recordOf = (pid, over = {}) => ({
  pid, pidStarted: started(pid), boot: BOOT, ...over,
});
export const memberPath = (bus, id) => join(bus.dir, 'members', `${id}.json`);
export const readRec = (bus, id) => JSON.parse(readFileSync(memberPath(bus, id), 'utf8'));
export const letter = (id, to) => ({
  id, from: { id: A, tool: 'fake', name: 'sender' }, to, ts: 0, body: `текст ${id}`,
});

// Записи пишем сами. A (pid 10), U (20) и L (30) работают, G и E закрыты. O - старый id, его цепочка ведёт к U.
// Отметка mark стоит и у O, и у U. procs - ответы вместо чтения корня.
export async function world(t, mark) {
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
export const about = (bus) => Object.fromEntries(Object.entries(treeOf(bus))
  .filter(([path]) => path.includes(U) || path.includes(O) || path.startsWith('expect')));

// По одной форме на класс ответа procOf для верхних циклов. Класс - одинаковая сигнатура: ответ procOf и
// processState/sameProcess для сломанного pid, соседа, закрытого и своего процесса. Выше proc.mjs шина видит
// процесс только через них, поэтому формы одного класса для неё неразличимы. Каждую форму по отдельности
// держат нижние циклы bus-proc.test.mjs (форма -> ответ procOf и processState).
export const FORM_CLASSES = {
  'stat - каталог (EISDIR)': STAT_BREAKS['stat - каталог (EISDIR)'], // PROC_UNKNOWN; так же все STAT_BREAKS и подставная
  'stat обрезан внутри времени запуска': DOUBTFUL['stat обрезан внутри времени запуска'], // сомнительный, время другое
  'stat обрезан сразу после времени запуска': DOUBTFUL['stat обрезан сразу после времени запуска'], // сомнительный, время то же
  'время запуска в stat отрицательное': DOUBTFUL['время запуска в stat отрицательное'], // сомнительный, время меньше нуля
  'boot_id - каталог (EISDIR)': BOOT_BREAKS['boot_id - каталог (EISDIR)'], // пустая загрузка у всех процессов
};
// Все ROOT_BREAKS - один класс: PROC_UNKNOWN для любого pid.
export const ROOT_CLASS = { 'корня /proc нет': ROOT_BREAKS['корня /proc нет'] };

export const MARKS = { 'без отметки': undefined, 'с недавней отметкой': T0 - DAY, 'с отметкой старше 7 суток': T0 - 8 * DAY };
// Плюс ответ самой подставной procOf.
export const FORMS = {
  ...UNKNOWN,
  'подставная procOf: PROC_UNKNOWN': (p, pid, procs) => {
    procs.set(pid, PROC_UNKNOWN);
    return () => procs.delete(pid);
  },
};
