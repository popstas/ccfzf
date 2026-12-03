// Нижний слой шины: процессы, файлы и блокировки.
// Тесты работают только во временных каталогах; дочерние процессы убиваются по точному pid.
import {
  GUARD_ARG, removeTempDirs, spawnChild, tempDir,
} from './bus-guard.mjs';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync, writeFileSync, readFileSync, readdirSync, readlinkSync, symlinkSync, statSync, rmSync, closeSync, fstatSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  closeFdUnder, failClose, openAtFd, journalLines, pendingFor, soon,
} from './bus-fake.mjs';
import { procOf, ancestors, sameProcess } from '../../cli/lib/bus/proc.mjs';
import {
  busDir, checkId, writeJson, readJson, journal, withLock, tryLock, LOCK_WAIT_MS, lockWaitMs,
} from '../../cli/lib/bus/store.mjs';

const STORE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'cli', 'lib', 'bus', 'store.mjs');
const tmp = () => tempDir('bus-store-');
afterEach(removeTempDirs); // и после упавшей проверки: тесты файла идут по одному
const bus = (dir) => ({ dir, now: () => 1234567 });
const mode = (p) => statSync(p).mode & 0o777;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Открытые в этом процессе файлы блокировок. Другие fd (трубы и /dev/null самого node,
// которые он закрывает позже) не считаем: нас интересует только утечка fd блокировки.
const lockFds = (dir) => readdirSync('/proc/self/fd').filter((f) => {
  try { return readlinkSync(`/proc/self/fd/${f}`).startsWith(join(dir, 'locks')); } catch { return false; }
}).length;

// Фальшивый /proc: stat с заданным хвостом, cmdline, ссылка exe, boot_id.
function fakeRoot({ pid = 42, statTail = 'S 7 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 12345 100 5', comm = 'a) b' } = {}) {
  const root = tmp();
  mkdirSync(join(root, String(pid)), { recursive: true });
  mkdirSync(join(root, 'sys', 'kernel', 'random'), { recursive: true });
  mkdirSync(join(root, 'self')); // без него procOf не верит ENOENT: /proc мог быть не смонтирован
  writeFileSync(join(root, String(pid), 'stat'), `${pid} (${comm}) ${statTail}\n`);
  writeFileSync(join(root, String(pid), 'cmdline'), 'node\0--flag\0arg with space\0');
  symlinkSync('/usr/bin/node (deleted)', join(root, String(pid), 'exe'));
  writeFileSync(join(root, 'sys', 'kernel', 'random', 'boot_id'), 'boot-aaa\n');
  return root;
}

// Дочерний процесс держит блокировку и печатает «locked».
function holder(dir, name, holdMs = 60000) {
  const code = `
    import { withLock } from ${JSON.stringify(STORE)};
    await withLock({ dir: ${JSON.stringify(dir)}, now: Date.now }, ${JSON.stringify(name)}, async () => {
      console.log('locked');
      await new Promise((r) => setTimeout(r, ${holdMs}));
    });`;
  const p = spawnChild(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  const ready = new Promise((resolve, reject) => {
    p.stdout.on('data', (d) => { if (String(d).includes('locked')) resolve(); });
    p.on('exit', () => reject(new Error('holder exited before locking')));
  });
  ready.catch(() => {});
  return { p, ready };
}

test('procOf: comm с пробелом и скобкой не ломает started', () => {
  const root = fakeRoot();
  const p = procOf(42, root);
  assert.equal(p.pid, 42);
  assert.equal(p.ppid, 7);
  assert.equal(p.started, 12345);
  assert.equal(p.comm, 'a) b');
  assert.deepEqual(p.argv, ['node', '--flag', 'arg with space']);
  assert.equal(p.exe, '/usr/bin/node (deleted)');
  assert.equal(p.boot, 'boot-aaa');
  assert.equal(procOf(43, root), null);
});

test('procOf: настоящий процесс читается из /proc', () => {
  const p = procOf(process.pid);
  assert.equal(p.pid, process.pid);
  assert.equal(p.ppid, process.ppid);
  assert.ok(p.started > 0);
  assert.ok(p.boot.length > 0);
  assert.ok(p.argv.length > 0);
});

test('procOf: нечитаемая ссылка exe даёт null, а плохой pid - null', () => {
  const root = fakeRoot();
  rmSync(join(root, '42', 'exe'));
  assert.equal(procOf(42, root).exe, null);
  assert.equal(procOf('../42', root), null);
  assert.equal(procOf(null, root), null);
});

test('ancestors: идёт вверх до корня и не зацикливается', () => {
  const table = {
    3: { pid: 3, ppid: 2 }, 2: { pid: 2, ppid: 1 }, 1: { pid: 1, ppid: 0 },
    8: { pid: 8, ppid: 9 }, 9: { pid: 9, ppid: 8 },
  };
  const of = (pid) => table[pid] || null;
  assert.deepEqual(ancestors(3, of).map((p) => p.pid), [3, 2, 1]);
  assert.deepEqual(ancestors(8, of).map((p) => p.pid), [8, 9]);
  assert.deepEqual(ancestors(77, of), []);
});

test('sameProcess: тот же pid с другим started или boot - false, pid null - false', () => {
  const live = { pid: 5, started: 100, boot: 'b1' };
  const of = (pid) => (pid === 5 ? live : null);
  assert.equal(sameProcess({ pid: 5, pidStarted: 100, boot: 'b1' }, of), true);
  assert.equal(sameProcess({ pid: 5, pidStarted: 101, boot: 'b1' }, of), false);
  assert.equal(sameProcess({ pid: 5, pidStarted: 100, boot: 'b2' }, of), false);
  assert.equal(sameProcess({ pid: null, pidStarted: 100, boot: 'b1' }, of), false);
  assert.equal(sameProcess({ pid: 6, pidStarted: 100, boot: 'b1' }, of), false);
});

test('busDir: CCFZF_BUS_DIR или ~/.ccfzf/bus', () => {
  assert.equal(busDir({ CCFZF_BUS_DIR: '/x/bus', HOME: '/h' }), '/x/bus');
  assert.equal(busDir({ HOME: '/h' }), '/h/.ccfzf/bus');
});

test('checkId: ../x, пустой и с переводом строки - ошибка', () => {
  assert.throws(() => checkId('../../etc'), /bad id/);
  assert.throws(() => checkId(''), /bad id/);
  assert.throws(() => checkId('abcdef\n'), /bad id/);
  assert.throws(() => checkId('abc'), /bad id/);
  assert.throws(() => checkId(undefined), /bad id/);
  assert.equal(checkId('abc123-_X'), 'abc123-_X');
});

test('withLock: два процесса не входят одновременно', async () => {
  const dir = tmp();
  const counter = join(dir, 'counter');
  writeFileSync(counter, '0');
  const code = `
    import { withLock } from ${JSON.stringify(STORE)};
    import { readFileSync, writeFileSync } from 'node:fs';
    const bus = { dir: ${JSON.stringify(dir)}, now: Date.now };
    for (let i = 0; i < 50; i++) {
      await withLock(bus, 'counter', async () => {
        const n = Number(readFileSync(${JSON.stringify(counter)}, 'utf8'));
        await new Promise((r) => setTimeout(r, 1));
        writeFileSync(${JSON.stringify(counter)}, String(n + 1));
      });
    }`;
  const run = () => new Promise((resolve, reject) => {
    const p = spawnChild(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'ignore', 'inherit'] });
    p.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`child exited ${c}`))));
  });
  await Promise.all([run(), run()]);
  assert.equal(readFileSync(counter, 'utf8'), '100');
});

test('withLock: два вызова одного имени в одном процессе не пересекаются', async () => {
  const dir = tmp();
  let inside = 0;
  let overlap = false;
  const body = async () => {
    inside++;
    if (inside > 1) overlap = true;
    await sleep(60);
    inside--;
    return 'ok';
  };
  const res = await Promise.all([withLock(bus(dir), 'same', body), withLock(bus(dir), 'same', body)]);
  assert.deepEqual(res, ['ok', 'ok']);
  assert.equal(overlap, false);
});

test('блокировка снимается после SIGKILL владельца', async () => {
  const dir = tmp();
  const { p, ready } = holder(dir, 'victim');
  try {
    await ready;
    assert.equal(tryLock(bus(dir), 'victim'), null, 'пока владелец жив, блокировка занята');
    p.kill('SIGKILL');
    const deadline = Date.now() + 2000;
    let release = null;
    while (!release && Date.now() < deadline) {
      release = tryLock(bus(dir), 'victim');
      if (!release) await sleep(20);
    }
    assert.ok(release, 'блокировка не снялась за 2 с');
    release();
  } finally {
    p.kill('SIGKILL');
  }
});

test('withLock: срок ожидания вышел - ошибка lock timeout', async () => {
  const dir = tmp();
  const release = tryLock(bus(dir), 'busy');
  assert.equal(typeof release, 'function');
  try {
    const t0 = Date.now();
    await assert.rejects(withLock(bus(dir), 'busy', () => 'never', { waitMs: 300 }), /^Error: lock timeout$/);
    assert.ok(Date.now() - t0 >= 250, 'ждал меньше срока');
  } finally {
    release();
  }
  // После снятия блокировка берётся снова.
  assert.equal(await withLock(bus(dir), 'busy', () => 'again'), 'again');
});

test('срок withLock по умолчанию - 10 с; CCFZF_BUS_LOCK_WAIT_MS из env шины заменяет его, мусор - нет', () => {
  assert.equal(LOCK_WAIT_MS, 10000);
  assert.equal(lockWaitMs({}), 10000);
  assert.equal(lockWaitMs({ env: {} }), 10000);
  assert.equal(lockWaitMs({ env: { CCFZF_BUS_LOCK_WAIT_MS: '300' } }), 300);
  for (const bad of ['', '0', '-5', '1.5', 'abc', ' 300', '300ms', '99999999999999999999', 300]) {
    assert.equal(lockWaitMs({ env: { CCFZF_BUS_LOCK_WAIT_MS: bad } }), 10000, JSON.stringify(bad));
  }
});

test('withLock без waitMs: срок из CCFZF_BUS_LOCK_WAIT_MS, а без него ждёт дольше секунды', async () => {
  const dir = tmp();
  const release = tryLock(bus(dir), 'busy');
  try {
    const t0 = Date.now();
    const short = { ...bus(dir), env: { CCFZF_BUS_LOCK_WAIT_MS: '300' } };
    await assert.rejects(soon(withLock(short, 'busy', () => 'never'), 5000), /^Error: lock timeout$/);
    assert.ok(Date.now() - t0 >= 250, 'ждал меньше срока');
    // Без ручки - настоящий срок: за секунду отказа нет, после снятия блокировка берётся.
    const plain = withLock(bus(dir), 'busy', () => 'got');
    assert.equal(await pendingFor(plain, 1000), true);
    release();
    assert.equal(await soon(plain, 5000), 'got');
  } finally {
    release();
  }
});

test('withLock и tryLock: fd закрывается на любом пути', async () => {
  const dir = tmp();
  await withLock(bus(dir), 'fds', () => 1);
  await assert.rejects(withLock(bus(dir), 'fds', () => { throw new Error('boom'); }), /boom/);
  const release = tryLock(bus(dir), 'fds');
  await assert.rejects(withLock(bus(dir), 'fds', () => 1, { waitMs: 100 }), /lock timeout/);
  assert.equal(tryLock(bus(dir), 'fds'), null);
  release();
  release(); // повторный вызов безвреден
  assert.equal(lockFds(dir), 0, 'fd блокировки не закрыт');
});

test('withLock: flock не запустился - ошибка с причиной, а не lock timeout', async () => {
  const dir = tmp();
  const savedPath = process.env.PATH;
  process.env.PATH = join(dir, 'нет-такого');
  try {
    await assert.rejects(withLock(bus(dir), 'nobin', () => 1), (e) => {
      assert.doesNotMatch(e.message, /lock timeout/);
      assert.match(e.message, /flock/);
      return true;
    });
    assert.throws(() => tryLock(bus(dir), 'nobin'), (e) => !/lock timeout/.test(e.message) && /flock/.test(e.message));
  } finally {
    process.env.PATH = savedPath;
  }
  assert.equal(lockFds(dir), 0, 'fd блокировки не закрыт');
});

test('имя блокировки не выводит за каталог locks', async () => {
  const dir = tmp();
  for (const name of ['../x', 'a/b', '', '.hidden', 'a\0b']) {
    await assert.rejects(withLock(bus(dir), name, () => 1), /bad lock name/, name);
    assert.throws(() => tryLock(bus(dir), name), /bad lock name/, name);
  }
  await withLock(bus(dir), 'box-abc123_X.y', () => 1);
});

test('journal и writeJson: файлы 0600, каталоги 0700, .tmp не остаётся', async () => {
  for (const mask of [0o000, 0o277, 0o022]) {
    const base = tmp(); // mkdtemp тоже подчиняется umask, поэтому до его смены
    const old = process.umask(mask);
    try {
      const dir = join(base, 'a', 'bus');
      const file = join(dir, 'members', 'one', 'meta.json');
      writeJson(file, { x: 1 });
      writeJson(file, { x: 2 });
      journal(bus(dir), { ev: 'send', to: 'abcdef' });
      journal(bus(dir), { ev: 'read' });
      await withLock(bus(dir), 'm', () => 1);

      assert.deepEqual(readJson(file), { x: 2 });
      assert.equal(mode(file), 0o600, `meta, umask ${mask.toString(8)}`);
      assert.equal(mode(join(dir, 'journal.jsonl')), 0o600);
      assert.equal(mode(join(dir, 'locks', 'm.lock')), 0o600);
      for (const d of [dir, join(dir, 'members'), join(dir, 'members', 'one'), join(dir, 'locks')]) {
        assert.equal(mode(d), 0o700, `${d}, umask ${mask.toString(8)}`);
      }
      assert.deepEqual(readdirSync(join(dir, 'members', 'one')), ['meta.json']);

      const lines = readFileSync(join(dir, 'journal.jsonl'), 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
      assert.deepEqual(lines, [
        { t: 1234567, ev: 'send', to: 'abcdef' },
        { t: 1234567, ev: 'read' },
      ]);
    } finally {
      process.umask(old);
    }
  }
});

test('journal: ошибка записи не бросает исключение', () => {
  const dir = tmp();
  writeFileSync(join(dir, 'file'), 'x');
  // Каталог шины лежит «внутри файла» - писать некуда.
  assert.doesNotThrow(() => journal(bus(join(dir, 'file', 'bus')), { ev: 'x' }));
  // Циклический объект не сериализуется - тоже не должно ломать доставку.
  const loop = {}; loop.self = loop;
  assert.doesNotThrow(() => journal(bus(dir), loop));
});

test('journal: строки параллельных писателей не перемешиваются', async () => {
  const dir = tmp();
  const code = `
    import { journal } from ${JSON.stringify(STORE)};
    for (let i = 0; i < 100; i++) journal({ dir: ${JSON.stringify(dir)}, now: Date.now }, { ev: 'w', pad: 'x'.repeat(2000) });`;
  const run = () => new Promise((resolve, reject) => {
    const p = spawnChild(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'ignore', 'inherit'] });
    p.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`child exited ${c}`))));
  });
  await Promise.all([run(), run(), run()]);
  const lines = readFileSync(join(dir, 'journal.jsonl'), 'utf8').trimEnd().split('\n');
  assert.equal(lines.length, 300);
  for (const l of lines) assert.equal(JSON.parse(l).pad.length, 2000);
});

// Запускает код в дочернем node с урезанным лимитом (ulimit действует только на него),
// возвращает {status, out}. Ребёнок убивается по точному pid и при зависании, и при сбое проверки.
function limited(ulimit, code, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const p = spawnChild('sh', ['-c', `ulimit ${ulimit} && exec "$0" "$2" --input-type=module -e "$1"`, process.execPath, code, GUARD_ARG], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('close', (status, signal) => { clearTimeout(timer); resolve({ status, signal, out, err }); });
  });
}

test('withLock: нехватка дескрипторов (EMFILE) - отказ с причиной, процесс не падает', async () => {
  const code = `
    import { withLock } from ${JSON.stringify(STORE)};
    import { openSync, closeSync } from 'node:fs';
    const dir = ${JSON.stringify(tempDir('bus-emfile-'))};
    const results = [];
    for (const free of [1, 2, 3, 5]) {
      const held = [];
      for (;;) { try { held.push(openSync('/dev/null', 'r')); } catch { break; } }
      for (let i = 0; i < free; i++) closeSync(held.pop());
      try {
        await withLock({ dir, now: Date.now }, 'emfile', () => 'ok');
        results.push('ok');
      } catch (e) {
        results.push(e.message);
      }
      for (const fd of held) closeSync(fd);
    }
    console.log(JSON.stringify(results));`;
  const r = await limited('-n 64', code);
  assert.equal(r.status, 0, `ребёнок упал: ${r.err}`);
  const results = JSON.parse(r.out.trim().split('\n').pop());
  assert.equal(results.length, 4);
  for (const m of results) assert.ok(m === 'ok' || /EMFILE/.test(m), m);
  assert.ok(results.some((m) => /^flock failed: .*EMFILE/.test(m)), `ни разу не дошли до запуска flock: ${results}`);
});

test('writeJson: неполная запись бросает ошибку, старый файл цел, .tmp не остаётся', async () => {
  const dir = tmp();
  const code = `
    import { writeJson, readJson } from ${JSON.stringify(STORE)};
    import { readdirSync } from 'node:fs';
    process.on('SIGXFSZ', () => {}); // иначе лимит размера убьёт процесс, а не вернёт EFBIG
    const file = ${JSON.stringify(join(dir, 'm.json'))};
    writeJson(file, { v: 1 });
    let threw = false;
    try { writeJson(file, { text: 'x'.repeat(5000) }); } catch { threw = true; }
    console.log(JSON.stringify({ threw, old: readJson(file), files: readdirSync(${JSON.stringify(dir)}) }));`;
  const r = await limited('-f 2', code);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(JSON.parse(r.out.trim()), { threw: true, old: { v: 1 }, files: ['m.json'] });
});

// --- ошибка закрытия блокировки не заменяет итог (изменение H) ---
// Дескриптор блокировки закрывает сам тест, поэтому настоящий closeSync в шине получает EBADF.
// Блокировка при этом уже снята: ошибку закрытия при удержанной блокировке так не вызвать.
const lockEnd = (name) => `/locks/${name}.lock`;
const closeLines = (b) => journalLines(b).filter((l) => l.ev === 'lock-failed');
const oneCloseLine = (b, name) => {
  const lines = closeLines(b);
  assert.equal(lines.length, 1, 'строка журнала об ошибке закрытия одна');
  const [line] = lines;
  assert.deepEqual(Object.keys(line).sort(), ['error', 'ev', 'op', 'path', 't']);
  assert.equal(line.op, 'close');
  assert.equal(line.path, `locks/${name}.lock`);
  assert.match(line.error, /EBADF/);
};

test('withLock: ошибка закрытия после fn не заменяет результат, в журнале одна строка без текста', async () => {
  const dir = tmp();
  const b = bus(dir);
  const secret = 'секретный текст письма';
  let broke = null;
  const r = await withLock(b, 'x', async () => {
    broke = closeFdUnder(dir, lockEnd('x'));
    return { text: secret };
  });
  assert.notEqual(broke, null, 'дескриптор блокировки найден и закрыт');
  assert.deepEqual(r, { text: secret });
  oneCloseLine(b, 'x');
  assert.equal(readFileSync(join(dir, 'journal.jsonl'), 'utf8').includes(secret), false);
  assert.equal(lockFds(dir), 0);
  assert.equal(await withLock(b, 'x', () => 'again', { waitMs: 1000 }), 'again', 'блокировка свободна');
});

test('withLock: ошибка закрытия после ошибки fn - наружу та же ошибка fn', async () => {
  const dir = tmp();
  const b = bus(dir);
  const boom = new Error('boom');
  await assert.rejects(
    withLock(b, 'x', async () => { closeFdUnder(dir, lockEnd('x')); throw boom; }),
    (e) => e === boom,
  );
  oneCloseLine(b, 'x');
});

test('withLock: срок ожидания и ошибка закрытия - наружу lock timeout, fn не запускалась', async () => {
  const dir = tmp();
  const b = bus(dir);
  const { p, ready } = holder(dir, 'x');
  try {
    await soon(ready);
    let ran = false;
    // Дескриптор закрываем сразу: flock-ребёнок уже получил свой, но ждёт блокировку.
    const pending = withLock(b, 'x', () => { ran = true; }, { waitMs: 300 });
    assert.notEqual(closeFdUnder(dir, lockEnd('x')), null, 'дескриптор найден');
    await assert.rejects(soon(pending), /lock timeout/);
    assert.equal(ran, false);
    oneCloseLine(b, 'x');
  } finally {
    p.kill('SIGKILL');
  }
});

test('withLock: журнал не пишется - итог тот же, ничего не бросается', async () => {
  const dir = tmp();
  const b = bus(dir);
  mkdirSync(join(dir, 'journal.jsonl'));
  assert.equal(await withLock(b, 'x', async () => { closeFdUnder(dir, lockEnd('x')); return 7; }), 7);
  const boom = new Error('boom');
  await assert.rejects(withLock(b, 'x', async () => { closeFdUnder(dir, lockEnd('x')); throw boom; }), (e) => e === boom);
  assert.equal(lockFds(dir), 0);
});

test('withLock: после неудачного close дескриптор не закрывается второй раз', async () => {
  const dir = tmp();
  const b = bus(dir);
  const inject = failClose(dir, lockEnd('x'));
  try {
    assert.equal(await withLock(b, 'x', () => 'ok'), 'ok');
    const boom = new Error('boom');
    await assert.rejects(withLock(b, 'x', () => { throw boom; }), (e) => e === boom);
  } finally {
    inject.restore();
  }
  assert.equal(inject.hits.length, 2, 'каждый вызов закрывал дескриптор один раз');
  inject.assertReuse();
  assert.equal(closeLines(b).length, 2);
});

test('tryLock: ошибка закрытия при снятии не бросается, повторное снятие ничего не закрывает', () => {
  const dir = tmp();
  const b = bus(dir);
  const release = tryLock(b, 'y');
  assert.equal(typeof release, 'function');
  const n = closeFdUnder(dir, lockEnd('y'));
  assert.notEqual(n, null);
  assert.doesNotThrow(() => release());
  oneCloseLine(b, 'y');
  // Освободившийся номер получает другой файл: второй close по нему закрыл бы чужой.
  const other = openAtFd(dir, 'other', n);
  try {
    assert.doesNotThrow(() => release());
    assert.equal(fstatSync(other.fd).isFile(), true, 'чужой файл остался открытым');
    assert.equal(readlinkSync(`/proc/self/fd/${other.fd}`).endsWith('/other'), true);
    assert.equal(closeLines(b).length, 1);
  } finally {
    closeSync(other.fd);
  }
});

test('tryLock: блокировка занята и ошибка закрытия - null, дескриптор закрыт один раз', () => {
  const dir = tmp();
  const b = bus(dir);
  const held = tryLock(b, 'y');
  assert.equal(typeof held, 'function');
  const inject = failClose(dir, lockEnd('y'));
  try {
    assert.equal(tryLock(b, 'y'), null);
  } finally {
    inject.restore();
  }
  assert.equal(inject.hits.length, 1);
  inject.assertReuse();
  assert.equal(closeLines(b).length, 1);
  held();
});

test('tryLock: сбой flock и ошибка закрытия - наружу сбой flock', () => {
  const dir = tmp();
  const b = bus(dir);
  const inject = failClose(dir, lockEnd('y'));
  const saved = process.env.PATH;
  try {
    process.env.PATH = '/nonexistent-dir';
    assert.throws(() => tryLock(b, 'y'), (e) => /^flock failed: /.test(e.message) && !/EIO/.test(e.message));
  } finally {
    process.env.PATH = saved;
    inject.restore();
  }
  assert.equal(inject.hits.length, 1);
  inject.assertReuse();
  assert.equal(closeLines(b).length, 1);
});

test('tryLock: spawnSync бросил и ошибка закрытия - наружу сбой flock', () => {
  const dir = tmp();
  const b = bus(dir);
  const inject = failClose(dir, lockEnd('y'));
  // spawnSync бросает только при неверных аргументах, снаружи это не вызвать: подмена на время вызова.
  const orig = cp.spawnSync;
  cp.spawnSync = () => { throw new Error('spawn exploded'); };
  syncBuiltinESMExports();
  try {
    assert.throws(() => tryLock(b, 'y'), (e) => e.message === 'flock failed: spawn exploded');
  } finally {
    cp.spawnSync = orig;
    syncBuiltinESMExports();
    inject.restore();
  }
  assert.equal(inject.hits.length, 1);
  inject.assertReuse();
  assert.equal(closeLines(b).length, 1);
});

test('openLock: сбой fchmod и ошибка закрытия - наружу ошибка fchmod', async () => {
  const dir = tmp();
  const b = bus(dir);
  const inject = failClose(dir, lockEnd('y'), { chmod: true });
  try {
    assert.throws(() => tryLock(b, 'y'), (e) => e.code === 'EPERM');
    await assert.rejects(withLock(b, 'y', () => 'never'), (e) => e.code === 'EPERM');
  } finally {
    inject.restore();
  }
  assert.equal(inject.hits.length, 2);
  inject.assertReuse();
});

test('writeJson: ошибка закрытия - это ошибка, цель не заменена, .tmp убран, close один', () => {
  const dir = tmp();
  const file = join(dir, 'm.json');
  writeJson(file, { v: 1 });
  const inject = failClose(dir, '.tmp');
  try {
    assert.throws(() => writeJson(file, { v: 2 }), (e) => e.code === 'EIO');
    assert.throws(() => writeJson(join(dir, 'new.json'), { v: 3 }), (e) => e.code === 'EIO');
  } finally {
    inject.restore();
  }
  assert.equal(inject.hits.length, 2, 'каждый вызов закрывал дескриптор один раз');
  inject.assertReuse();
  assert.deepEqual(readJson(file), { v: 1 });
  assert.deepEqual(readdirSync(dir).filter((f) => !f.startsWith('reuse-')).sort(), ['m.json']);
});
