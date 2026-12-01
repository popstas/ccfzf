// Помощник тестов шины (не тест): шина во временном каталоге и полноценный адаптер fake.
// procs - таблица «процессов» для procOf, calls - вызовы deliver.
import { removeTree, spawnChild, tempDir } from './bus-guard.mjs';
import fs, {
  readFileSync, readdirSync, readlinkSync, realpathSync, openSync, fstatSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
    env: { CCFZF_BUS_DIR: dir },
    now: () => 1_700_000_000_000,
    procOf: (pid) => procs.get(pid) ?? null,
  };
  return { bus, procs, calls, cleanup: () => removeTree(dir) };
}

export const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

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
  const root = realpathSync(tmpdir());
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
    for (const x of fillers) fs.closeSync(x);
  }
  if (fd !== n) { fs.closeSync(fd); throw new Error(`номер ${n} не достался (получен ${fd})`); }
  return { fd, path };
}

// Ошибка закрытия там, где снаружи её не вызвать: между open и close нет места для вмешательства
// (после spawnSync, после записи файла). Подмена closeSync для файлов внутри dir с именем на suffix:
// дескриптор закрывается по-настоящему (как делает Linux даже при EIO), затем бросается EIO, а
// освободившийся номер сразу занимает другой файл. Второй close по тому же номеру закрыл бы его:
// reuse показывает, остался ли он открытым. С chmod заодно ломается fchmodSync (EPERM) на этих файлах.
// Подмена не заменяет настоящую ошибку закрытия: это внесённый EIO, и в отчёте так и сказано.
export function failClose(dir, suffix, { chmod = false } = {}) {
  const real = ownDir(dir);
  const orig = { close: fs.closeSync, chmod: fs.fchmodSync };
  const hits = [];
  const reuse = [];
  const mine = (fd) => { const p = target(fd); return p.startsWith(`${real}/`) && p.endsWith(suffix); };
  fs.closeSync = (fd) => {
    if (!mine(fd)) return orig.close(fd);
    hits.push(fd);
    orig.close(fd);
    const other = openAtFd(real, `reuse-${hits.length}`, fd);
    reuse.push({ ...other, number: fd });
    throw Object.assign(new Error('EIO: i/o error, close'), { code: 'EIO', syscall: 'close', errno: -5 });
  };
  if (chmod) {
    fs.fchmodSync = (fd, mode) => {
      if (!mine(fd)) return orig.chmod(fd, mode);
      throw Object.assign(new Error('EPERM: operation not permitted, fchmod'), { code: 'EPERM', syscall: 'fchmod', errno: -1 });
    };
  }
  syncBuiltinESMExports();
  let frozen = null;
  const intact = () => reuse.length > 0 && reuse.every((r) => {
    if (r.fd !== r.number) return false;
    try { return fstatSync(r.fd).isFile() && target(r.fd) === r.path; } catch { return false; }
  });
  return {
    hits,
    reuse,
    // Каждый занявший освободившийся номер файл получил именно его и остался открытым.
    // После restore ответ - тот, что был перед ним: restore сам закрывает эти файлы.
    reuseIntact: () => frozen ?? intact(),
    restore() {
      frozen = intact();
      fs.closeSync = orig.close;
      fs.fchmodSync = orig.chmod;
      syncBuiltinESMExports();
      for (const r of reuse) if (target(r.fd) === r.path) orig.close(r.fd);
    },
  };
}
