// Помощник тестов шины (не тест): шина во временном каталоге и полноценный адаптер fake.
// procs - таблица «процессов» для procOf, calls - вызовы deliver.
import { spawn } from 'node:child_process';
import {
  mkdtempSync, rmSync, readFileSync, readdirSync,
} from 'node:fs';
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
export function fakeBus({ wake = 'push', dir = mkdtempSync(join(tmpdir(), 'bus-fake-')), ...overrides } = {}) {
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
  return { bus, procs, calls, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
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
    const p = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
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
