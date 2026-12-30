// Помощник тестов шины (не тест): шина во временном каталоге и полноценный адаптер fake.
// procs - таблица «процессов» для procOf, calls - вызовы deliver.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { removeTree, spawnChild, tempDir } from './bus-guard.mjs';
import fs, {
  readFileSync, readdirSync, readlinkSync, realpathSync, openSync, fstatSync, statSync, chmodSync, mkdirSync, renameSync, rmdirSync,
  writeFileSync, unlinkSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { TEST_TMP } from './tmp.mjs';
import { join, relative } from 'node:path';

// Общее у тестов шины: начало времени fakeBus, сутки, пути и чтение записей участников.
export const T0 = 1_700_000_000_000;
export const DAY = 24 * 3600 * 1000;
export const memberPath = (bus, id) => join(bus.dir, 'members', `${id}.json`);
export const readRec = (bus, id) => JSON.parse(readFileSync(memberPath(bus, id), 'utf8'));
export const ls = (dir) => { try { return readdirSync(dir).sort(); } catch { return []; } };
// Под root права файлов не работают: такие тесты пропускаются.
export const notRoot = (t) => {
  if (process.getuid?.() !== 0) return true;
  t.skip('root обходит права файлов');
  return false;
};

// Процесс с полями из procOf; по умолчанию живой интерактивный процесс fake.
export function fakeProc(pid, over = {}) {
  return {
    pid, ppid: 1, comm: 'fake', argv: ['fake'], exe: '/usr/bin/fake', started: 1000 + pid, boot: 'boot-1', ...over,
  };
}

// wake - режим доставки адаптера; overrides заменяют поля адаптера (в том числе deliver).
// dir - уже созданный каталог: так дочерний процесс работает с шиной проверки.
export function fakeBus({ wake = 'push', dir = tempDir('bus-fake-'), ...overrides } = {}) {
  const procs = new Map();
  const calls = [];
  const adapter = {
    tool: 'fake',
    wake,
    deadlines: wake !== 'none',
    nativePeer: null,
    matchProcess: (proc) => (proc.comm === 'fake' ? 'interactive' : null),
    session: ({ event }) => (event?.id
      ? {
        id: event.id, name: event.name ?? null, cwd: event.cwd ?? null, reason: event.reason ?? 'unknown',
      }
      : null),
    liveName: () => null,
    hold: () => null,
    deliver: (member, text, ctx) => { calls.push({ member, text, ...ctx }); return { ok: true }; },
    hook: async () => ({ code: 0 }),
    ...overrides,
  };
  const bus = {
    dir,
    adapters: { fake: adapter },
    env: { HOME: dir, CCFZF_BUS_DIR: dir, CLAUDE_WT_TELEGRAM_CONFIG: '/dev/null' },
    now: () => T0,
    procOf: (pid) => procs.get(pid) ?? null,
  };
  return { bus, procs, calls, cleanup: () => removeTree(dir) };
}

export async function leaseFile(t, file, releaseMs) {
  // Настоящий Linux write lease. Читающий open(O_NONBLOCK) получает
  // EAGAIN, а ядро отправляет SIGIO владельцу lease.
  const program = `
import fcntl, os, select, signal, sys
signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGIO})
fd = os.open(sys.argv[1], os.O_RDWR)
fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_WRLCK)
print('ready', flush=True)
if sys.argv[2] != 'hold':
    signal.sigwait({signal.SIGIO})
    select.select([sys.stdin], [], [], int(sys.argv[2]) / 1000)
else:
    sys.stdin.buffer.read(1)
os.close(fd)
`;
  const child = spawn('python3', ['-c', program, file, String(releaseMs ?? 'hold')], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exited = once(child, 'close');
  const release = async () => {
    child.kill();
    await exited;
  };
  t.after(release);
  const output = await soon(Promise.race([once(child.stdout, 'data'), exited.then(() => [])]));
  assert.equal(output[0]?.toString().trim(), 'ready');
  return release;
}

export const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

// Окружение шины с коротким сроком withLock: проверки lock timeout не ждут настоящие 10 с.
export const SHORT_LOCK = { CCFZF_BUS_LOCK_WAIT_MS: '1000' };

// Обещание, которое разрешает сама проверка.
export function gate() {
  let open;
  const opened = new Promise((r) => { open = r; });
  return { opened, open };
}

// Ждать не дольше ms: при поломке проверка падает сразу, а не висит на блокировке доставки (до 120 с).
export async function soon(promise, ms = 5000) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('не дождались')), ms); });
  try { return await Promise.race([promise, late]); } finally { clearTimeout(timer); }
}

// Не завершилось ли обещание за ms (оно остаётся ждать дальше).
export async function pendingFor(promise, ms) {
  const late = Symbol('late');
  return (await Promise.race([promise.then(() => null, () => null), sleep(ms).then(() => late)])) === late;
}

// Условие по файлам, без жёсткой паузы. Срок - чтобы ошибка не повесила проверку.
export async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('условие не наступило');
    await sleep(10);
  }
}

export function journalLines(bus) {
  let text;
  try { text = readFileSync(join(bus.dir, 'journal.jsonl'), 'utf8'); } catch { return []; }
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// Все обычные файлы под каталогом: для поиска текста письма по всей шине.
export function filesUnder(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath ?? e.path, e.name));
}

// Всё под каталогом шины, кроме журнала и файлов блокировок: путь -> содержимое, у каталога null.
export function treeOf(bus) {
  return Object.fromEntries(readdirSync(bus.dir, { recursive: true, withFileTypes: true })
    .map((e) => [relative(bus.dir, join(e.parentPath ?? e.path, e.name)), e])
    .filter(([path]) => path !== 'journal.jsonl' && path.split('/')[0] !== 'locks')
    .map(([path, e]) => [path, e.isDirectory() ? null : readFileSync(join(bus.dir, path), 'utf8')]));
}

// Сколько захватов ждут эту блокировку: процессы flock с открытым её файлом. Не /proc/locks: в WSL он прячет замок, чей процесс завершился.
export function lockWaiters(bus, name) {
  let lock;
  try { lock = statSync(join(bus.dir, 'locks', `${name}.lock`)); } catch { return 0; }
  return readdirSync('/proc').filter((pid) => {
    try {
      return readFileSync(`/proc/${pid}/comm`, 'utf8') === 'flock\n' && readdirSync(`/proc/${pid}/fd`).some((fd) => {
        const st = statSync(`/proc/${pid}/fd/${fd}`);
        return st.ino === lock.ino && st.dev === lock.dev;
      });
    } catch { return false; } // процесс исчез или чужой
  }).length;
}

// Как испортить содержимое записи участника, меняя как можно меньше: способ -> новый текст из прежнего.
export const BAD_RECORDS = {
  'битый JSON': (text) => text.slice(0, -1),
  'не та форма': (text) => JSON.stringify({ ...JSON.parse(text), tool: 5 }),
  'чужой id': (text) => JSON.stringify({ ...JSON.parse(text), id: 'other-00-0000' }),
};

// Настоящее чтение, снятое до любой подмены: починка и порча не должны попадать в счёт afterRead.
const rawRead = fs.readFileSync;

// Сделать файл нечитаемым по-настоящему. 'dir' - на его месте каталог (EISDIR, работает и у root),
// 'mode' - права 000 (EACCES, у root не работает), способ из BAD_RECORDS - испортить содержимое.
// Возвращает функцию, которая вернёт файл как был; вызывать в finally, второй вызов ничего не делает.
// Испорченный файл, в отличие от каталога, можно заменить или удалить, и возврат прежнего скрыл бы это.
// Поэтому сначала возвращаем прежний, а потом бросаем, если испорченный изменился.
export function breakFile(file, how = 'dir') {
  const saved = `${file}.saved`; // с таким окончанием файл для шины не запись и не письмо
  const bad = BAD_RECORDS[how]?.(rawRead(file, 'utf8'));
  if (how === 'mode') chmodSync(file, 0o000);
  else {
    renameSync(file, saved);
    if (bad === undefined) mkdirSync(file); else writeFileSync(file, bad, { mode: 0o600 });
  }
  let broken = true;
  return () => {
    if (!broken) return;
    broken = false;
    if (how === 'mode') { chmodSync(file, 0o600); return; }
    if (bad === undefined) { rmdirSync(file); renameSync(saved, file); return; }
    let now = null;
    try { now = rawRead(file, 'utf8'); } catch { /* файл удалили */ }
    renameSync(saved, file);
    if (now !== bad) throw new Error(`испорченный файл изменился: ${file}`);
  };
}
export const isRoot = () => process.getuid?.() === 0;
// Способы, которые работают у этого пользователя.
export const BREAKS = isRoot() ? ['dir'] : ['dir', 'mode'];
// Всё, из-за чего запись участника нечитаема.
export const RECORD_BREAKS = [...BREAKS, ...Object.keys(BAD_RECORDS)];

// Сделать нечитаемым весь список участников dir: имя способа -> функция, которая ломает и возвращает починку.
// 0300 - сами записи открываются, нельзя только перечислить каталог. Права у root не работают.
export const LIST_BREAKS = {
  'вместо каталога файл': (dir) => {
    renameSync(dir, `${dir}-saved`);
    writeFileSync(dir, '');
    return () => { unlinkSync(dir); renameSync(`${dir}-saved`, dir); };
  },
  ...(isRoot() ? {} : Object.fromEntries([0o300, 0o000].map((mode) => [`права ${mode.toString(8)}`, (dir) => {
    chmodSync(dir, mode);
    return () => chmodSync(dir, 0o700);
  }]))),
};

// Позвать fn(n) сразу после n-го настоящего обращения к path функцией call ('readFileSync', 'readdirSync', 'openSync').
// Подмена только ради момента: работает настоящая функция, и её ошибка остаётся ошибкой.
// Возвращает функцию, которая снимает подмену; вызывать в finally.
export function afterRead(call, path, fn) {
  ownDir(join(path, '..'));
  const orig = fs[call];
  let n = 0;
  fs[call] = (target_, ...rest) => {
    if (target_ !== path) return orig(target_, ...rest);
    try {
      return orig(target_, ...rest);
    } finally {
      n += 1;
      fn(n);
    }
  };
  syncBuiltinESMExports();
  return () => { fs[call] = orig; syncBuiltinESMExports(); };
}

// Ошибка чтения, которую не устроить по-настоящему (EIO, EMFILE): вместо чтения path бросаем её.
// Остальные файлы читает настоящая функция. Возвращает функцию, которая снимает подмену; вызывать в finally.
export function failRead(path, code) {
  ownDir(join(path, '..'));
  const orig = fs.readFileSync;
  fs.readFileSync = (target_, ...rest) => {
    if (target_ === path) throw Object.assign(new Error(`${code}: внесённая ошибка чтения`), { code });
    return orig(target_, ...rest);
  };
  syncBuiltinESMExports();
  return () => { fs.readFileSync = orig; syncBuiltinESMExports(); };
}

// Позвать fn(path) перед каждым fsync файла или каталога внутри dir; path - относительно dir. Ошибка из fn -
// это внесённая ошибка fsync, настоящий тогда не вызывается. Иначе вызывается настоящий.
// Возвращает функцию, которая снимает подмену; вызывать в finally.
export function onFsync(dir, fn) {
  const real = ownDir(dir);
  const orig = { fsyncSync: fs.fsyncSync, fdatasyncSync: fs.fdatasyncSync };
  for (const [call, raw] of Object.entries(orig)) {
    fs[call] = (fd) => {
      const path = target(fd);
      if (path.startsWith(`${real}/`)) fn(relative(real, path));
      return raw(fd);
    };
  }
  syncBuiltinESMExports();
  return () => { Object.assign(fs, orig); syncBuiltinESMExports(); };
}

// Считать чтения каталога dir (list - сколько было) и после первого отнять право его перечислять: 0300,
// файлы в нём по-прежнему открываются. Второе чтение получает настоящий EACCES (у root - нет).
// readdirSync подменён только ради момента: сам список читает настоящий. close: false - только считать.
// restore() возвращает и подмену, и права; вызывать в finally и до своих чтений этого каталога.
export function watchListing(dir, { close = true } = {}) {
  ownDir(dir);
  const orig = fs.readdirSync;
  const seen = { list: 0 };
  fs.readdirSync = (path, ...rest) => {
    if (path !== dir) return orig(path, ...rest);
    seen.list += 1;
    const names = orig(path, ...rest);
    if (close && seen.list === 1) chmodSync(dir, 0o300);
    return names;
  };
  syncBuiltinESMExports();
  seen.restore = () => {
    fs.readdirSync = orig;
    syncBuiltinESMExports();
    chmodSync(dir, 0o700);
  };
  return seen;
}

// Дочерние node. Каждый со сроком; в конце (и при сбое проверки) они убиваются по точному pid,
// и мы ждём их закрытия, чтобы каталог не удалился под живым процессом.
export async function withKids(fn) {
  const list = [];
  const run = (code) => {
    const p = spawnChild(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), 15000);
    const done = new Promise((resolve) => {
      const finish = (r) => { clearTimeout(timer); resolve({ ...r, out, err }); };
      p.on('error', (e) => finish({ code: null, signal: null, error: e }));
      p.on('close', (code_, signal) => finish({ code: code_, signal }));
    });
    const kid = { p, done };
    list.push(kid);
    return kid;
  };
  try {
    return await fn(run);
  } finally {
    for (const k of list) k.p.kill('SIGKILL');
    await Promise.all(list.map((k) => k.done));
  }
}

// Настоящий путь каталога проверки. Закрывать и подменять чужие дескрипторы нельзя, поэтому
// каталог обязан лежать во временном.
function ownDir(dir) {
  const real = realpathSync(dir);
  const root = realpathSync(TEST_TMP);
  if (!real.startsWith(`${root}/`)) throw new Error(`не временный каталог: ${dir}`);
  return real;
}

const target = (fd) => { try { return readlinkSync(`/proc/self/fd/${fd}`); } catch { return ''; } };

// Закрыть дескриптор файла блокировки, чтобы настоящий closeSync в коде шины получил EBADF
// (значит, и блокировка уже снята). Только файлы внутри dir, путь оканчивается на suffix.
// Возвращает номер закрытого дескриптора или null, если такого нет.
export function closeFdUnder(dir, suffix) {
  const real = ownDir(dir);
  for (const name of readdirSync('/proc/self/fd')) {
    const path = target(name);
    if (path.startsWith(`${real}/`) && path.endsWith(suffix)) {
      fs.closeSync(Number(name));
      return Number(name);
    }
  }
  return null;
}

// Настоящий closeSync, снятый до любой подмены: помощники ниже закрывают только им.
const rawClose = fs.closeSync;

// Открыть файл name в dir так, чтобы он получил именно номер n (свободный): свободные номера ниже
// n временно занимаются. Нужен, чтобы второй close по n закрыл этот файл, а не соседний номер.
// Номер не достался (занят или слишком далеко) - исключение: проверка без этого ничего не показывает.
export function openAtFd(dir, name, n) {
  const path = join(ownDir(dir), name);
  const fillers = [];
  let fd;
  try {
    for (;;) {
      fd = openSync(path, 'w');
      if (fd >= n || fillers.length >= 4096) break;
      fillers.push(fd);
    }
  } finally {
    for (const x of fillers) rawClose(x);
  }
  if (fd !== n) { rawClose(fd); throw new Error(`номер ${n} не достался (получен ${fd})`); }
  return { fd, path };
}

// Ошибка закрытия там, где снаружи её не вызвать: между open и close нет места для вмешательства
// (после spawnSync, после записи файла). Подмена closeSync для файлов внутри dir с именем на suffix:
// дескриптор закрывается по-настоящему (как делает Linux даже при EIO), затем бросается EIO, а
// освободившийся номер сразу занимает другой файл. Второй close по тому же номеру закрыл бы его:
// assertReuse() проверяет, что каждый сломанный close получил свой файл на том же номере и тот остался открытым.
// Ошибка занять номер (openAtFd) не прячется внутри подменённого close, где её приняли бы за ошибку кода шины:
// она сохраняется и assertReuse() бросает её. С chmod заодно ломается fchmodSync (EPERM) на этих файлах.
// Подмена не заменяет настоящую ошибку закрытия: это внесённый EIO, и в отчёте так и сказано.
// С error: false закрытие удаётся, а номер всё равно сразу занят: так виден второй close без ошибки первого.
export function failClose(dir, suffix, { chmod = false, error = true } = {}) {
  const real = ownDir(dir);
  const orig = { close: fs.closeSync, chmod: fs.fchmodSync };
  const hits = [];
  const reuse = [];
  const failures = [];
  const mine = (fd) => { const p = target(fd); return p.startsWith(`${real}/`) && p.endsWith(suffix); };
  fs.closeSync = (fd) => {
    if (!mine(fd)) return orig.close(fd);
    hits.push(fd);
    orig.close(fd);
    try {
      reuse.push({ ...openAtFd(real, `reuse-${hits.length}`, fd), number: fd });
    } catch (e) {
      failures.push(e);
    }
    if (error) throw Object.assign(new Error('EIO: i/o error, close'), { code: 'EIO', syscall: 'close', errno: -5 });
  };
  if (chmod) {
    fs.fchmodSync = (fd, mode) => {
      if (!mine(fd)) return orig.chmod(fd, mode);
      throw Object.assign(new Error('EPERM: operation not permitted, fchmod'), { code: 'EPERM', syscall: 'fchmod', errno: -1 });
    };
  }
  syncBuiltinESMExports();
  let frozen = null;
  const stays = (r) => {
    if (r.fd !== r.number) return false;
    try { return fstatSync(r.fd).isFile() && target(r.fd) === r.path; } catch { return false; }
  };
  // Ошибка занять номер, затем число сломанных close и занятых номеров, затем сами файлы.
  const problem = () => {
    if (failures.length > 0) return failures[0];
    if (hits.length === 0) return new Error('close не ломался: проверка ничего не показывает');
    if (reuse.length !== hits.length) return new Error(`номер получили ${reuse.length} из ${hits.length} сломанных close`);
    if (!reuse.every(stays)) return new Error('файл на освободившемся номере закрыт не был: второй close по тому же номеру');
    return null;
  };
  return {
    hits,
    reuse,
    failures,
    // Бросает, если какой-то сломанный close не получил свой номер или файл на нём закрыт.
    // После restore ответ - тот, что был перед ним: restore сам закрывает эти файлы.
    assertReuse() {
      const e = frozen === null ? problem() : frozen.problem;
      if (e) throw e;
    },
    restore() {
      frozen ??= { problem: problem() };
      fs.closeSync = orig.close;
      fs.fchmodSync = orig.chmod;
      syncBuiltinESMExports();
      for (const r of reuse) if (target(r.fd) === r.path) { try { rawClose(r.fd); } catch { /* уже закрыт */ } }
    },
  };
}
