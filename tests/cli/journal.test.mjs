// Запись в журнал статистики (cli/lib/journal.mjs): flock на <журнал>.lock, разделитель и строка одним write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEST_TMP } from './tmp.mjs';
import { appendJsonl } from '../../cli/lib/journal.mjs';

const MODULE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'cli', 'lib', 'journal.mjs');

function withDir(fn) {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-journal-'));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}
const lines = (f) => readFileSync(f, 'utf8').split('\n').filter(Boolean);

test('appendJsonl: строка в конец, каталог создаётся, итог ok', () => withDir(async (dir) => {
  const f = join(dir, 'a', 'b', 'j.jsonl');
  assert.deepEqual(await appendJsonl(f, { n: 1 }), { ok: true });
  assert.deepEqual(await appendJsonl(f, [{ n: 2 }, { n: 3 }]), { ok: true });
  assert.deepEqual(lines(f).map((l) => JSON.parse(l).n), [1, 2, 3]);
}));

test('appendJsonl: оборванный хвост (нет \\n) - строка не склеивается с обрывком', () => withDir(async (dir) => {
  const f = join(dir, 'j.jsonl');
  writeFileSync(f, '{"n":1}\n{"n":2,"half":');
  await appendJsonl(f, { n: 3 });
  const ls = lines(f);
  assert.equal(ls.length, 3);
  assert.equal(JSON.parse(ls[0]).n, 1);
  assert.throws(() => JSON.parse(ls[1]));
  assert.equal(JSON.parse(ls[2]).n, 3);
  // Файл кончается \n - лишней пустой строки нет.
  await appendJsonl(f, { n: 4 });
  assert.equal(readFileSync(f, 'utf8').includes('\n\n'), false);
}));

test('appendJsonl: два писателя-процесса по 40 строк - все 80 целы и не перемешаны', () => withDir(async (dir) => {
  const f = join(dir, 'j.jsonl');
  const code = `import(${JSON.stringify(MODULE)}).then(async ({ appendJsonl }) => { for (let i = 0; i < 40; i++) await appendJsonl(process.argv[1], { w: process.argv[2], i, pad: 'x'.repeat(3000) }); });`;
  const run = (w) => new Promise((resolve) => { spawn(process.execPath, ['-e', code, f, w], { stdio: 'ignore' }).on('close', resolve); });
  await Promise.all([run('a'), run('b')]);
  const rows = lines(f).map((l) => JSON.parse(l));
  assert.equal(rows.length, 80);
  for (const w of ['a', 'b']) assert.deepEqual(rows.filter((r) => r.w === w).map((r) => r.i), [...Array(40).keys()]);
}));

test('appendJsonl: блокировка занята дольше срока - строки нет, предупреждение, не зависает', () => withDir(async (dir) => {
  const f = join(dir, 'j.jsonl');
  writeFileSync(f, '{"n":1}\n');
  // Чужой писатель держит <журнал>.lock.
  const holder = spawn('flock', ['-x', `${f}.lock`, 'sleep', '5'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 300));
  try {
    const t0 = Date.now();
    const r = await appendJsonl(f, { n: 2 }, { waitMs: 300 });
    assert.equal(r.ok, false);
    assert.match(r.warning, /lock busy/);
    assert.ok(Date.now() - t0 < 3000);
    assert.deepEqual(lines(f), ['{"n":1}']);
  } finally { holder.kill('SIGKILL'); }
}));

test('appendJsonl: нельзя записать (каталог - файл) - предупреждение, без исключения; пустой путь - выключен', () => withDir(async (dir) => {
  const blocker = join(dir, 'f');
  writeFileSync(blocker, 'x');
  const r = await appendJsonl(join(blocker, 'j.jsonl'), { n: 1 });
  assert.equal(r.ok, false);
  assert.match(r.warning, /journal not written/);
  const off = await appendJsonl('', { n: 1 });
  assert.equal(off.ok, false);
  assert.equal(existsSync(join(dir, '.lock')), false);
}));

test('appendJsonl: большая строка (несколько МБ) пишется целиком', () => withDir(async (dir) => {
  const f = join(dir, 'j.jsonl');
  const big = 'x'.repeat(6 * 1024 * 1024);
  assert.deepEqual(await appendJsonl(f, { n: 1, big }), { ok: true });
  const rows = lines(f).map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].big.length, big.length);
}));

test('appendJsonl: FIFO на месте журнала или блокировки - предупреждение сразу, не зависает', () => withDir(async (dir) => {
  for (const name of ['j.jsonl', 'k.jsonl.lock']) {
    assert.equal(spawnSync('mkfifo', [join(dir, name)]).status, 0);
  }
  const t0 = Date.now();
  const a = await appendJsonl(join(dir, 'j.jsonl'), { n: 1 });
  const b = await appendJsonl(join(dir, 'k.jsonl'), { n: 1 });
  assert.deepEqual([a.ok, b.ok], [false, false]);
  assert.match(a.warning, /journal not written/);
  assert.ok(Date.now() - t0 < 3000);
}));
