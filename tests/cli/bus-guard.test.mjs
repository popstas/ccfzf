// Сторож тестов шины: тесты и их процессы не переживают того, кто их запустил, и убирают каталоги.
// Процесс узнаём по pid и времени запуска: имя у node бывает и MainThread, а pid используют повторно.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync, existsSync, readFileSync, readdirSync, writeFileSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GUARD_ARG, hasEnded, procStat, removeTree, spawnChild, tempDir,
} from './bus-guard.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const GUARD = JSON.stringify(join(HERE, 'bus-guard.mjs'));
const STORE = JSON.stringify(join(HERE, '..', '..', 'cli', 'lib', 'bus', 'store.mjs'));
const LIMIT = 5000; // за столько всё должно закончиться само
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

async function until(check, what, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`не дождались: ${what}`);
    await sleep(20);
  }
}

const isAlive = (p) => !hasEnded(p);

// Все живые потомки процесса с временем запуска, в том числе flock, который запускает сама шина.
function descendants(pid) {
  const all = readdirSync('/proc').filter((n) => /^\d+$/.test(n))
    .map((n) => ({ pid: Number(n), ...procStat(Number(n)) })).filter((p) => p.started !== undefined);
  const out = [];
  for (const queue = [pid]; queue.length > 0;) {
    const parent = queue.shift();
    for (const p of all) if (p.ppid === parent) { out.push(p); queue.push(p.pid); }
  }
  return out;
}

// Файл теста: каталог с закрытым подкаталогом, дочерний node, который держит блокировку, и ожидание этой
// блокировки (её ждёт процесс flock, до 120 с). Затем тест ждёт вечно: на таймере или только на обещании.
const hanging = (report, wait) => `
  import { tempDir, spawnChild } from ${GUARD};
  import { withLock } from ${STORE};
  import test from 'node:test';
  import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
  test('ждёт вечно', async () => {
    const dir = tempDir('bus-guard-work-');
    mkdirSync(dir + '/closed');
    writeFileSync(dir + '/closed/file', 'x');
    chmodSync(dir + '/closed', 0);
    const bus = { dir, now: Date.now };
    const child = spawnChild(process.execPath, ['--input-type=module', '-e', \`
      import { withLock } from ${STORE.replaceAll('\\', '\\\\')};
      await withLock({ dir: \${JSON.stringify(dir)}, now: Date.now }, 'held', () => {
        console.log('locked');
        return new Promise(() => { setInterval(() => {}, 1000); });
      });\`], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((r) => { child.stdout.once('data', r); });
    const waiting = withLock(bus, 'held', () => {}, { waitMs: 120000 });
    waiting.catch(() => {});
    writeFileSync(${JSON.stringify(`${report}.tmp`)}, JSON.stringify({ worker: process.pid, child: child.pid, dir }));
    renameSync(${JSON.stringify(`${report}.tmp`)}, ${JSON.stringify(report)});
    ${wait}
  });
`;
const WAITS = {
  таймер: 'await new Promise(() => { setInterval(() => {}, 1000); });',
  обещание: 'await new Promise(() => {});',
};

// Запускает зависающий тест и отдаёт в fn всё, что он запустил. Что бы ни случилось, в конце добиваем
// по pid и времени запуска только свои процессы и убираем каталог теста.
// via - кого убивают вместо node --test (если via нет, он запущен прямо отсюда):
// - direct: обычный процесс, который запустил node <файл>;
// - starter: процесс, который запустил node --test через spawnChild. Сам node --test никто не убивает.
async function withHanging(t, { wait = WAITS.таймер, via = null }, fn) {
  const work = tempDir('bus-guard-test-');
  t.after(() => removeTree(work));
  const file = join(work, 'hang.test.mjs');
  const report = join(work, 'report.json');
  writeFileSync(file, hanging(report, wait));
  // Запускающий процесс и сам под сторожем: GUARD_ARG добавит spawnChild, и дальше он не передаётся.
  const args = {
    direct: ['-e', `require('node:child_process').spawn(process.execPath, [${JSON.stringify(file)}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`],
    starter: ['--input-type=module', '-e', `
      import { spawnChild } from ${GUARD};
      spawnChild(process.execPath, ['--test', ${JSON.stringify(file)}], { stdio: 'ignore' });
      setInterval(() => {}, 1000);`],
  }[via] ?? ['--test', file];
  // Внутри теста node --test не запускает файлы, пока видит этот признак.
  const p = spawnChild(process.execPath, args, {
    stdio: 'ignore', env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
  const exited = new Promise((r) => { p.once('exit', r); });
  const runner = { pid: p.pid, started: procStat(p.pid).started };
  let all = [runner];
  let dir = null;
  try {
    await until(() => existsSync(report), 'отчёт зависшего теста');
    const r = JSON.parse(readFileSync(report, 'utf8'));
    dir = r.dir;
    const below = await until(() => {
      const list = descendants(runner.pid);
      // worker, его дочерний node и flock, который ждёт блокировку
      return list.length >= 3 && list;
    }, 'все процессы теста');
    all = [runner, ...below];
    const find = (pid) => below.find((x) => x.pid === pid);
    const group = {
      runner, worker: find(r.worker), child: find(r.child), others: below.filter((x) => x.pid !== r.worker), dir, exited,
    };
    assert.ok(group.worker && group.child, 'worker и его процесс найдены среди потомков');
    await fn(group);
  } finally {
    for (const x of all) if (isAlive(x)) process.kill(x.pid, 'SIGKILL');
    await until(() => !all.some(isAlive), 'конец добитых процессов');
    await exited;
    if (dir !== null && existsSync(dir)) {
      chmodSync(join(dir, 'closed'), 0o700);
      removeTree(dir);
    }
  }
}

// Что осталось через LIMIT, словами: так сбой сразу показывает, кто пережил запуск.
async function leftAfter(list, dir) {
  const left = () => [
    ...Object.entries(list).filter(([, x]) => isAlive(x)).map(([name]) => name),
    ...(dir !== null && existsSync(dir) ? ['каталог'] : []),
  ];
  const end = Date.now() + LIMIT;
  while (left().length > 0 && Date.now() < end) await sleep(50);
  return left();
}

const named = ({ worker, child, others }) => ({
  worker, child, ...Object.fromEntries(others.filter((x) => x.pid !== child.pid).map((x, i) => [`потомок-${i + 1}`, x])),
});

for (const [what, wait] of Object.entries(WAITS)) {
  test(`убит только node --test, тест ждёт вечно (${what}): worker, его процессы и каталог не остаются`, async (t) => {
    await withHanging(t, { wait }, async (g) => {
      process.kill(g.runner.pid, 'SIGKILL');
      assert.deepEqual(await leftAfter(named(g), g.dir), []);
    });
  });
}

test('файл запущен напрямую (node <файл>), родитель убит: процессов и каталога не остаётся', async (t) => {
  await withHanging(t, { via: 'direct' }, async (g) => {
    process.kill(g.runner.pid, 'SIGKILL');
    assert.deepEqual(await leftAfter(named(g), g.dir), []);
  });
});

test('убит тот, кто запустил node --test: сам node --test, worker, его процессы и каталог не остаются', async (t) => {
  await withHanging(t, { via: 'starter' }, async (g) => {
    process.kill(g.runner.pid, 'SIGKILL');
    assert.deepEqual(await leftAfter(named(g), g.dir), []);
  });
});

test('метка с тем же pid, но другим временем запуска: запустившего уже нет, процесс сразу заканчивается', async () => {
  const p = spawn(process.execPath, [GUARD_ARG, '-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore', env: { ...process.env, BUS_GUARD_STARTER: `${process.pid}:1` },
  });
  const me = { pid: p.pid, started: procStat(p.pid).started };
  const exited = new Promise((r) => { p.once('exit', (code, signal) => r(signal)); });
  const late = new Promise((r) => { setTimeout(() => r('не закончился'), LIMIT).unref(); });
  try {
    assert.equal(await Promise.race([exited, late]), 'SIGKILL');
  } finally {
    if (isAlive(me)) process.kill(me.pid, 'SIGKILL');
    await exited;
  }
});

test('убит сам worker (SIGKILL): его процессы заканчиваются сами', async (t) => {
  await withHanging(t, {}, async (g) => {
    process.kill(g.worker.pid, 'SIGKILL');
    // Убитый worker свой каталог убрать не может, поэтому каталог здесь не проверяем.
    assert.deepEqual(await leftAfter(named(g), null), []);
  });
});

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  test(`worker получил ${signal}: процессы закончились, каталог убран`, async (t) => {
    await withHanging(t, {}, async (g) => {
      process.kill(g.worker.pid, signal);
      assert.deepEqual(await leftAfter(named(g), g.dir), []);
    });
  });
}

// Пишет ли ещё этот процесс в каталог. Командная строка показывает, что pid не отдали другому.
function writes(pid, dir) {
  try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(dir); } catch { return false; }
}

// Уборка самой проверки: на сторожа она не полагается, он может быть сломан.
async function reclaim({ dir, writer }) {
  if (writes(writer, dir)) process.kill(writer, 'SIGKILL');
  await until(() => !writes(writer, dir), 'конец процесса, который создаёт каталог');
  for (const closed of ['closed', 'closed/deep']) {
    if (existsSync(join(dir, closed))) chmodSync(join(dir, closed), 0o700);
  }
  removeTree(dir);
}

// Дочерний процесс всё время создаёт каталог заново: уборка должна сначала закончить его.
test('обычный конец и упавшая проверка: файл не держится сторожем, каталоги убраны, код выхода верный', async (t) => {
  const work = tempDir('bus-guard-test-');
  t.after(() => removeTree(work));
  for (const [ok, code] of [[true, 0], [false, 1]]) {
    const file = join(work, `quick-${code}.test.mjs`);
    const report = join(work, `report-${code}.json`);
    writeFileSync(file, `
      import { tempDir, spawnChild } from ${GUARD};
      import test from 'node:test';
      import assert from 'node:assert/strict';
      import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
      test('быстрый', async () => {
        const dir = tempDir('bus-guard-work-');
        const writer = spawnChild(process.execPath, ['-e',
          'setInterval(() => require("node:fs").mkdirSync(process.argv[1], { recursive: true }), 1)', dir + '/back',
        ], { stdio: 'ignore' });
        writer.unref();
        while (!existsSync(dir + '/back')) await new Promise((r) => { setTimeout(r, 10); });
        writeFileSync(${JSON.stringify(report)}, JSON.stringify({ dir, writer: writer.pid }));
        mkdirSync(dir + '/closed/deep', { recursive: true });
        writeFileSync(dir + '/closed/deep/file', 'x');
        chmodSync(dir + '/closed/deep', 0);
        chmodSync(dir + '/closed', 0);
        assert.equal(${ok}, true);
      });`);
    const p = spawnChild(process.execPath, [file], { stdio: 'ignore', env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
    const me = { pid: p.pid, started: procStat(p.pid).started };
    const exited = new Promise((r) => { p.once('exit', (c) => r(c)); });
    try {
      const late = new Promise((r) => { setTimeout(() => r('не закончился'), LIMIT).unref(); });
      assert.equal(await Promise.race([exited, late]), code);
      const { dir, writer } = JSON.parse(readFileSync(report, 'utf8'));
      const stop = Date.now() + LIMIT;
      while (writes(writer, dir) && Date.now() < stop) await sleep(20);
      assert.equal(writes(writer, dir), false, 'дочерний процесс остался');
      assert.equal(existsSync(dir), false, 'каталог остался');
    } finally {
      if (isAlive(me)) process.kill(me.pid, 'SIGKILL');
      await exited;
      if (existsSync(report)) await reclaim(JSON.parse(readFileSync(report, 'utf8')));
    }
  }
});
