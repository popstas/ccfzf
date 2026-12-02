// Ящики и сроки ответа: лимиты, порядок, перенос, ожидания.
// Тесты работают только во временных каталогах; дочерние процессы убиваются по точному pid.
import { spawnChild } from './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, chmodSync, linkSync, statSync, lstatSync, rmSync, symlinkSync, unlinkSync,
} from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LIMITS, put, peek, ack, take, moveBox, findLetter, ackCopies,
} from '../../cli/lib/bus/mailbox.mjs';
import {
  expectReply, replied, dueExpects, dropExpects, moveExpect, removeOwned,
} from '../../cli/lib/bus/expect.mjs';
import { register, removeMember, prune } from '../../cli/lib/bus/members.mjs';
import {
  writeJson, withLock, readChecked, journal, HELD,
} from '../../cli/lib/bus/store.mjs';
import {
  fakeBus, fakeProc, closeFdUnder, soon, watchListing,
} from './bus-fake.mjs';

const LIB = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'cli', 'lib', 'bus');
const MAILBOX = JSON.stringify(join(LIB, 'mailbox.mjs'));
const STORE = JSON.stringify(join(LIB, 'store.mjs'));
const T0 = 1_700_000_000_000;
const DAY = 24 * 3600 * 1000;
const OLD = 'aaaaaa01-0000';
const NEW = 'bbbbbb02-0000';
const THIRD = 'cccccc03-0000';
const SENDER = { id: 'dddddd04-0000', tool: 'fake', name: 'sender' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Шина с одним живым процессом pid 10 (его обслуживает «сессия» fake).
function setup(t) {
  const f = fakeBus();
  t.after(f.cleanup);
  const proc = fakeProc(10);
  f.procs.set(10, proc);
  return { ...f, proc };
}

const memberPath = (bus, id) => join(bus.dir, 'members', `${id}.json`);
const boxPath = (bus, id, f = '') => join(bus.dir, 'mail', id, f);
const expectPath = (bus, msgId) => join(bus.dir, 'expect', `${msgId}.json`);
const readExp = (bus, msgId) => JSON.parse(readFileSync(expectPath(bus, msgId), 'utf8'));
const files = (bus, id) => { try { return readdirSync(boxPath(bus, id)).sort(); } catch { return []; } };
const journalLines = (bus) => {
  try { return readFileSync(join(bus.dir, 'journal.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};
const rec = (id, over = {}) => ({
  id, tool: 'fake', name: id, cwd: '/w', pid: null, pidStarted: null, boot: null, joinedAt: T0, updatedAt: T0, registeredAt: T0, ...over,
});
const addMember = (bus, id, over) => writeJson(memberPath(bus, id), rec(id, over));
const reg = (bus, o) => register(bus, { tool: 'fake', cwd: '/w', reason: 'startup', ...o });
const lid = (n) => `letter-${String(n).padStart(4, '0')}`;
const letter = (id, to, over = {}) => ({
  id, from: SENDER, to, ts: 0, body: 'текст', ...over,
});
// Файл письма прямо на диске: для состояний, которые put сам не создаёт.
const writeLetter = (bus, box, ts, id, over = {}) => {
  writeJson(boxPath(bus, box, `${ts}-${id}.json`), { ...letter(id, box, over), ts });
};
const readLetter = (bus, box, name) => JSON.parse(readFileSync(boxPath(bus, box, name), 'utf8'));
const writeRaw = (bus, box, name, text) => {
  mkdirSync(boxPath(bus, box), { recursive: true });
  writeFileSync(boxPath(bus, box, name), text);
};
const notRoot = (t) => {
  if (process.getuid?.() !== 0) return true;
  t.skip('root обходит права файлов');
  return false;
};
const inode = (p) => { const s = lstatSync(p); return `${s.dev}:${s.ino}`; };

// Дочерний node с ожиданием результата. Убивается по точному pid и при зависании,
// и при сбое проверки (see withKids).
function child(code, { stdin = false, cwd } = {}) {
  const p = spawnChild(process.execPath, ['--input-type=module', '-e', code], {
    cwd,
    stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'inherit'],
  });
  let out = '';
  let lines = 0;
  const waiters = [];
  p.stdout.on('data', (d) => {
    out += d;
    lines = out.split('\n').length - 1;
    for (const w of waiters.splice(0)) w();
  });
  const timer = setTimeout(() => p.kill('SIGKILL'), 30000);
  let closed = false;
  const done = new Promise((resolve) => {
    p.on('close', (status, signal) => {
      clearTimeout(timer);
      closed = true;
      resolve({ status, signal, out });
      for (const w of waiters.splice(0)) w(); // разбудить тех, кто ждёт строку
    });
  });
  // Ждём, пока ребёнок напечатает n строк. Закрылся раньше - сразу ошибка: и выход, и убийство
  // сигналом считаются (у убитого exitCode остаётся null).
  const line = async (n = 1) => {
    while (lines < n) {
      if (closed) throw new Error(`ребёнок вышел раньше строки ${n}: ${out}`);
      await new Promise((r) => { waiters.push(r); });
    }
  };
  return { p, done, line };
}

// Дети убиваются по точному pid и после проверки, и при её сбое; ждём их закрытия до выхода,
// иначе каталог проверки удалился бы под живым процессом.
async function withKids(fn) {
  const list = [];
  try {
    return await fn((code, o) => { const k = child(code, o); list.push(k); return k; });
  } finally {
    for (const k of list) k.p.kill('SIGKILL');
    await Promise.all(list.map((k) => k.done));
  }
}

// Ребёнок держит блокировку и печатает «locked».
async function holdLock(kids, dir, name) {
  const k = kids(`
    import { withLock } from ${STORE};
    await withLock({ dir: ${JSON.stringify(dir)}, now: Date.now }, ${JSON.stringify(name)}, async () => {
      console.log('locked');
      await new Promise((r) => setTimeout(r, 60000));
    });`);
  await k.line(1);
  return k;
}

// Не завершилась ли за ms (promise остаётся ждать).
const pendingFor = async (promise, ms) => {
  const SENT = Symbol('pending');
  return (await Promise.race([promise.then(() => 'done', () => 'done'), sleep(ms).then(() => SENT)])) === SENT;
};

// ---------- лимиты и порядок ----------

test('лимит считается в байтах: 16 писем по 65536 байт помещаются ровно, +1 - mailbox full', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  assert.deepEqual(LIMITS, {
    body: 65536, count: 256, bytes: 1048576, batch: 32,
  });
  for (let i = 0; i < 16; i += 1) {
    // Половина писем - двухбайтовые символы: 32768 знаков дают те же 65536 байт.
    const body = i % 2 ? 'я'.repeat(32768) : 'x'.repeat(65536);
    assert.deepEqual(await put(bus, letter(lid(i), OLD, { body })), { ok: true });
  }
  assert.equal(files(bus, OLD).length, 16);
  assert.deepEqual(await put(bus, letter(lid(99), OLD, { body: 'x' })), { ok: false, reason: 'mailbox full' });
  assert.deepEqual(await put(bus, letter(lid(98), OLD, { body: '', notice: true, from: null })), { ok: true });
  assert.equal(files(bus, OLD).length, 17);
  // На одну букву меньше предела: хватает ещё одного письма, а на 2 байта уже нет.
  const { bus: b2 } = setup(t);
  addMember(b2, OLD);
  for (let i = 0; i < 15; i += 1) await put(b2, letter(lid(i), OLD, { body: 'x'.repeat(65536) }));
  assert.deepEqual(await put(b2, letter(lid(50), OLD, { body: 'x'.repeat(65535) })), { ok: true });
  assert.deepEqual(await put(b2, letter(lid(51), OLD, { body: 'xx' })), { ok: false, reason: 'mailbox full' });
  assert.deepEqual(await put(b2, letter(lid(52), OLD, { body: 'x' })), { ok: true });
  assert.equal(files(b2, OLD).length, 17);
});

test('лимит по числу: 256 писем, 257-е и уведомление - mailbox full, файла не появляется', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  for (let i = 0; i < 256; i += 1) assert.deepEqual(await put(bus, letter(lid(i), OLD)), { ok: true });
  assert.equal(files(bus, OLD).length, 256);
  assert.deepEqual(await put(bus, letter(lid(300), OLD)), { ok: false, reason: 'mailbox full' });
  assert.deepEqual(await put(bus, letter(lid(301), OLD, { from: null, notice: true })), { ok: false, reason: 'mailbox full' });
  assert.equal(files(bus, OLD).length, 256);
  // Переполненный ящик отказывает только своему получателю.
  addMember(bus, NEW);
  assert.deepEqual(await put(bus, letter(lid(300), NEW)), { ok: true });
});

test('8 процессов по 40 писем: ровно 256 сохранено, 64 отказа, id без повторов', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  const results = await withKids(async (kids) => {
    const run = (k) => kids(`
      import { put } from ${MAILBOX};
      const bus = { dir: ${JSON.stringify(bus.dir)}, now: Date.now };
      const out = [];
      for (let i = 0; i < 40; i++) {
        const id = 'letter-${k}-' + String(i).padStart(3, '0');
        const r = await put(bus, { id, from: null, notice: true, to: ${JSON.stringify(OLD)}, ts: 0, body: 'x' });
        out.push([id, r.ok, r.reason ?? null]);
      }
      console.log(JSON.stringify(out));`).done;
    return Promise.all([0, 1, 2, 3, 4, 5, 6, 7].map(run));
  });
  const all = results.flatMap((r) => { assert.equal(r.status, 0); return JSON.parse(r.out); });
  assert.equal(all.length, 320);
  const saved = all.filter(([, ok]) => ok);
  const refused = all.filter(([, ok]) => !ok);
  assert.equal(saved.length, 256);
  assert.equal(refused.length, 64);
  assert.ok(refused.every(([, , why]) => why === 'mailbox full'));
  const names = files(bus, OLD);
  assert.equal(names.length, 256);
  const ids = names.map((n) => n.replace(/^\d+-/, '').replace(/\.json$/, ''));
  assert.equal(new Set(ids).size, 256);
  assert.deepEqual([...ids].sort(), saved.map(([id]) => id).sort());
  // ts строго растут: общий порядок однозначен, а имена не расходятся с содержимым
  const stamps = names.map((n) => Number(n.split('-')[0]));
  assert.equal(new Set(stamps).size, 256);
  for (const n of names) assert.equal(JSON.parse(readFileSync(boxPath(bus, OLD, n), 'utf8')).ts, Number(n.split('-')[0]));
  assert.deepEqual(readdirSync(join(bus.dir, 'mail', OLD)).filter((n) => !n.endsWith('.json')), []);
});

test('порядок: одно время и часы назад - ts растёт, имя файла и поле ts совпадают, письмо вызывающего не меняется', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  bus.now = () => T0;
  const mine = Object.freeze(letter(lid(1), OLD, { ts: 5 }));
  const copy = JSON.parse(JSON.stringify(mine));
  await put(bus, mine);
  assert.deepEqual(JSON.parse(JSON.stringify(mine)), copy);
  await put(bus, letter(lid(2), OLD));
  await put(bus, letter(lid(3), OLD));
  assert.deepEqual(files(bus, OLD), [`${T0}-${lid(1)}.json`, `${T0 + 1}-${lid(2)}.json`, `${T0 + 2}-${lid(3)}.json`]);
  bus.now = () => T0 - 60_000; // часы ушли назад
  await put(bus, letter(lid(4), OLD, { ts: 1 }));
  bus.now = () => T0 + 10_000; // и вперёд
  await put(bus, letter(lid(5), OLD));
  assert.deepEqual(files(bus, OLD).map((n) => Number(n.split('-')[0])), [T0, T0 + 1, T0 + 2, T0 + 3, T0 + 10_000]);
  for (const n of files(bus, OLD)) assert.equal(JSON.parse(readFileSync(boxPath(bus, OLD, n), 'utf8')).ts, Number(n.split('-')[0]));
  assert.deepEqual(peek(bus, OLD).letters.map((l) => l.id), [1, 2, 3, 4, 5].map(lid));
});

test('порядок чтения: по числу ts, а не по строке, при равном ts - по id', (t) => {
  const { bus } = setup(t);
  writeLetter(bus, OLD, 10, lid(3));
  writeLetter(bus, OLD, 9, lid(2));
  writeLetter(bus, OLD, 100, lid(5));
  writeLetter(bus, OLD, 100, lid(4));
  assert.deepEqual(peek(bus, OLD).letters.map((l) => l.id), [lid(2), lid(3), lid(4), lid(5)]);
});

test('put: повтор с тем же id не создаёт второй файл, даже с другим ts и в полном ящике', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  bus.now = () => T0;
  await put(bus, letter(lid(1), OLD, { body: 'первое' }));
  bus.now = () => T0 + 5000;
  assert.deepEqual(await put(bus, letter(lid(1), OLD, { body: 'второе' })), { ok: true });
  assert.deepEqual(files(bus, OLD), [`${T0}-${lid(1)}.json`]);
  assert.equal(peek(bus, OLD).letters[0].body, 'первое');
  // Ящик полон, письмо уже лежит: итог ok, а не mailbox full.
  const { bus: b2 } = setup(t);
  addMember(b2, OLD);
  for (let i = 0; i < 256; i += 1) await put(b2, letter(lid(i), OLD));
  assert.deepEqual(await put(b2, letter(lid(7), OLD)), { ok: true });
  assert.equal(files(b2, OLD).length, 256);
});

test('put: у получателя нет записи - not found, каталог ящика не появляется', async (t) => {
  const { bus } = setup(t);
  assert.deepEqual(await put(bus, letter(lid(1), OLD)), { ok: false, reason: 'not found' });
  assert.equal(existsSync(join(bus.dir, 'mail')), false);
  addMember(bus, OLD);
  assert.deepEqual(await put(bus, letter(lid(1), OLD, { from: null, notice: true })), { ok: true });
  await removeMember(bus, OLD);
  assert.deepEqual(await put(bus, letter(lid(2), OLD)), { ok: false, reason: 'not found' });
  assert.equal(existsSync(boxPath(bus, OLD)), false);
  await assert.rejects(put(bus, letter(lid(3), '../x')), /bad id/);
  await assert.rejects(put(bus, letter('../y', OLD)), /bad id/);
});

// Письмо с ts на самой границе: имя файла пишем строкой, число могло бы напечататься иначе.
const SAFE_MAX = Number.MAX_SAFE_INTEGER;
const writeAt = (bus, box, tsText, id) => writeRaw(bus, box, `${tsText}-${id}.json`, JSON.stringify({ ...letter(id, box), ts: Number(tsText) }));

test('put: в ящике ts 2^53-2 - новое письмо получает 2^53-1, и peek его видит', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  bus.now = () => T0;
  writeAt(bus, OLD, String(SAFE_MAX - 1), lid(1));
  assert.deepEqual(await put(bus, letter(lid(2), OLD)), { ok: true });
  assert.deepEqual(files(bus, OLD), [`${SAFE_MAX - 1}-${lid(1)}.json`, `${SAFE_MAX}-${lid(2)}.json`]);
  assert.deepEqual(peek(bus, OLD).letters.map((l) => l.id), [lid(1), lid(2)]);
});

test('put: в ящике ts 2^53-1 или 9999999999999999 - bad timestamp, нового файла нет, повтор уже лежащего письма ok', async (t) => {
  for (const tsText of [String(SAFE_MAX), '9999999999999999']) {
    const { bus } = setup(t);
    addMember(bus, OLD);
    bus.now = () => T0;
    writeAt(bus, OLD, tsText, lid(1));
    const before = files(bus, OLD);
    assert.deepEqual(await put(bus, letter(lid(2), OLD)), { ok: false, reason: 'bad timestamp' }, tsText);
    assert.deepEqual(files(bus, OLD), before, tsText);
    assert.deepEqual(peek(bus, OLD).letters.map((l) => l.id), [lid(1)], tsText);
    // Письмо, которое уже лежит, по-прежнему принимается как повтор.
    assert.deepEqual(await put(bus, letter(lid(1), OLD)), { ok: true }, tsText);
    assert.deepEqual(files(bus, OLD), before, tsText);
  }
});

test('put: часы дали не безопасное неотрицательное целое - bad timestamp, каталога ящика нет', async (t) => {
  for (const clock of [SAFE_MAX + 1, 1e17, Infinity, NaN, 1.5, 0.5, -1, -0.5, -Infinity]) {
    const { bus } = setup(t);
    addMember(bus, OLD);
    bus.now = () => clock;
    assert.deepEqual(await put(bus, letter(lid(1), OLD)), { ok: false, reason: 'bad timestamp' }, String(clock));
    assert.equal(existsSync(boxPath(bus, OLD)), false, String(clock));
    assert.deepEqual(files(bus, OLD), [], String(clock));
  }
  // Граница годится: 0 и 2^53-1.
  for (const clock of [0, SAFE_MAX]) {
    const { bus } = setup(t);
    addMember(bus, OLD);
    bus.now = () => clock;
    assert.deepEqual(await put(bus, letter(lid(1), OLD)), { ok: true }, String(clock));
    assert.deepEqual(files(bus, OLD), [`${clock}-${lid(1)}.json`], String(clock));
  }
});

test('peek можно повторять, take забирает 32 и сообщает remaining', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  for (let i = 0; i < 40; i += 1) await put(bus, letter(lid(i), OLD));
  const a = peek(bus, OLD);
  const b = peek(bus, OLD);
  assert.deepEqual(a, b);
  assert.equal(a.letters.length, 32);
  assert.equal(a.remaining, 8);
  assert.deepEqual(a.letters.map((l) => l.id), Array.from({ length: 32 }, (_, i) => lid(i)));
  assert.equal(peek(bus, OLD, 100).letters.length, 32);
  assert.deepEqual(peek(bus, OLD, 5).remaining, 35);
  assert.equal(files(bus, OLD).length, 40);

  const first = await take(bus, OLD);
  assert.equal(first.letters.length, 32);
  assert.equal(first.remaining, 8);
  assert.deepEqual(first.letters.map((l) => l.id), a.letters.map((l) => l.id));
  assert.equal(files(bus, OLD).length, 8);
  const second = await take(bus, OLD, 1000);
  assert.deepEqual(second.letters.map((l) => l.id), Array.from({ length: 8 }, (_, i) => lid(32 + i)));
  assert.equal(second.remaining, 0);
  assert.equal(files(bus, OLD).length, 0);
  assert.deepEqual(await take(bus, OLD), { letters: [], remaining: 0 });
  assert.deepEqual(peek(bus, NEW), { letters: [], remaining: 0 });
});

test('ack: только названные и только из своего ящика, кривой id - ошибка и ничего не удалено', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  addMember(bus, NEW);
  await put(bus, letter(lid(1), OLD));
  await put(bus, letter(lid(2), OLD));
  await put(bus, letter(lid(3), NEW));
  assert.deepEqual(await ack(bus, OLD, [lid(1), lid(3), lid(9)]), [lid(1)]);
  assert.deepEqual(files(bus, OLD).map((n) => n.replace(/^\d+-/, '')), [`${lid(2)}.json`]);
  assert.equal(files(bus, NEW).length, 1, 'чужой ящик цел');
  await assert.rejects(ack(bus, OLD, [lid(2), '../x']), /bad id/);
  await assert.rejects(ack(bus, OLD, [lid(2), 5]), /bad id/);
  await assert.rejects(ack(bus, '../x', [lid(2)]), /bad id/);
  assert.equal(files(bus, OLD).length, 1, 'кривой id среди прочих: ничего не удалено');
  assert.deepEqual(await ack(bus, OLD, [lid(2), lid(2)]), [lid(2)]);
  assert.deepEqual(await ack(bus, OLD, [lid(2)]), []);
  assert.deepEqual(await ack(bus, OLD, []), []);
  assert.deepEqual(await ack(bus, THIRD, [lid(3)]), [], 'ящика нет - пусто, каталог не создан');
  assert.equal(existsSync(boxPath(bus, THIRD)), false);
});

// ---------- битые и чужие файлы ----------

test('битый файл письма не мешает остальным, переименован в .bad, в журнале одна строка без текста', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  await put(bus, letter(lid(1), OLD));
  await put(bus, letter(lid(2), OLD));
  writeRaw(bus, OLD, `${T0 + 50}-${lid(3)}.json`, '{"body": "СЕКРЕТНЫЙ ТЕКСТ", обрыв');
  for (let i = 0; i < 3; i += 1) {
    const r = peek(bus, OLD);
    assert.deepEqual(r.letters.map((l) => l.id), [lid(1), lid(2)]);
    assert.equal(r.remaining, 0);
  }
  const bad = journalLines(bus).filter((l) => l.ev === 'bad-file');
  assert.equal(bad.length, 1);
  assert.equal(bad[0].path, join('mail', OLD, `${T0 + 50}-${lid(3)}.json`));
  assert.equal(readFileSync(join(bus.dir, 'journal.jsonl'), 'utf8').includes('СЕКРЕТНЫЙ'), false);
  assert.equal(existsSync(boxPath(bus, OLD, `${T0 + 50}-${lid(3)}.json`)), false);
  assert.equal(readFileSync(boxPath(bus, OLD, `${T0 + 50}-${lid(3)}.json.bad`), 'utf8'), '{"body": "СЕКРЕТНЫЙ ТЕКСТ", обрыв');
  // .bad не письмо: не отдаётся, не входит в take и не считается в put
  assert.equal((await take(bus, OLD)).letters.length, 2);
  assert.equal(files(bus, OLD).length, 1);
});

test('файл с неверной формой тоже уходит в .bad: чужой id, нет body, не объект, пустой', (t) => {
  const { bus } = setup(t);
  writeLetter(bus, OLD, 1, lid(1));
  writeRaw(bus, OLD, `2-${lid(2)}.json`, JSON.stringify({ ...letter(lid(9), OLD), ts: 2 })); // id не совпал с именем
  writeRaw(bus, OLD, `3-${lid(3)}.json`, JSON.stringify({ id: lid(3), to: OLD, ts: 3 }));
  writeRaw(bus, OLD, `4-${lid(4)}.json`, JSON.stringify([1, 2]));
  writeRaw(bus, OLD, `5-${lid(5)}.json`, 'null');
  writeRaw(bus, OLD, `6-${lid(6)}.json`, '');
  writeRaw(bus, OLD, `7-${lid(7)}.json`, JSON.stringify({ ...letter(lid(7), OLD), ts: 7, from: 'я' }));
  assert.deepEqual(peek(bus, OLD).letters.map((l) => l.id), [lid(1)]);
  assert.equal(journalLines(bus).filter((l) => l.ev === 'bad-file').length, 6);
  assert.deepEqual(files(bus, OLD).filter((n) => n.endsWith('.bad')).length, 6);
  peek(bus, OLD);
  assert.equal(journalLines(bus).filter((l) => l.ev === 'bad-file').length, 6, 'второй проход ничего не добавил');
});

test('ошибка чтения не переименовывает файл: письмо возвращается, когда права вернулись', async (t) => {
  if (!notRoot(t)) return;
  const { bus } = setup(t);
  addMember(bus, OLD);
  await put(bus, letter(lid(1), OLD));
  await put(bus, letter(lid(2), OLD));
  const name = files(bus, OLD)[0];
  const file = boxPath(bus, OLD, name);
  try {
    chmodSync(file, 0o000);
    assert.deepEqual(peek(bus, OLD).letters.map((l) => l.id), [lid(2)]);
    assert.equal(existsSync(file), true);
    assert.equal(files(bus, OLD).some((n) => n.endsWith('.bad')), false);
    const failed = journalLines(bus).filter((l) => l.ev === 'read-failed');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].path, join('mail', OLD, name));
    assert.equal(journalLines(bus).some((l) => l.ev === 'bad-file'), false);
  } finally {
    chmodSync(file, 0o600);
  }
  assert.deepEqual(peek(bus, OLD).letters.map((l) => l.id), [lid(1), lid(2)]);
});

test('временные и чужие файлы в ящике игнорируются: не письма, не считаются, журнал чист', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  await put(bus, letter(lid(1), OLD));
  const real = files(bus, OLD)[0];
  writeRaw(bus, OLD, `${real}.123.abcd.tmp`, '{"половина');
  writeRaw(bus, OLD, 'README', 'не письмо');
  writeRaw(bus, OLD, `x-${lid(5)}.json`, '{}');
  writeRaw(bus, OLD, '12-.json', '{}');
  writeRaw(bus, OLD, '12-a.json', '{}');
  writeRaw(bus, OLD, `12-${lid(6)}.json.bad`, 'старый брак');
  for (let i = 0; i < 300; i += 1) writeRaw(bus, OLD, `${i}-${lid(i)}.json.${i}.bad`, 'x');
  assert.deepEqual(peek(bus, OLD).letters.map((l) => l.id), [lid(1)]);
  assert.deepEqual(await put(bus, letter(lid(2), OLD)), { ok: true });
  assert.deepEqual((await take(bus, OLD)).letters.map((l) => l.id), [lid(1), lid(2)]);
  // В журнале только ack двух писем, о чужих файлах ни строки.
  assert.deepEqual(journalLines(bus).map((l) => [l.ev, l.msgId]), [['ack', lid(1)], ['ack', lid(2)]]);
  assert.equal(readFileSync(boxPath(bus, OLD, 'README'), 'utf8'), 'не письмо');
});

// ---------- поиск письма по ящикам ----------

test('findLetter: сверяет и id, и to; остальные ящики смотрит, только если в ожидаемых письма нет', (t) => {
  const { bus } = setup(t);
  const want = { id: lid(1), to: OLD };
  assert.deepEqual(findLetter(bus, want, [OLD]), { boxes: [], unknown: false }, 'каталога mail ещё нет');
  for (let i = 0; i < 40; i += 1) writeLetter(bus, NEW, i, lid(100 + i));
  writeLetter(bus, NEW, 500, lid(1)); // копия другого получателя, дальше 32-го письма
  writeLetter(bus, OLD, 500, lid(1));
  writeLetter(bus, THIRD, 500, lid(1), { to: OLD }); // moveBox поле to не меняет
  assert.deepEqual(findLetter(bus, want, [OLD]), { boxes: [OLD], unknown: false });
  assert.deepEqual(findLetter(bus, want, [OLD, OLD, THIRD]), { boxes: [OLD, THIRD], unknown: false });
  assert.deepEqual(findLetter(bus, want, [NEW]), { boxes: [OLD, THIRD], unknown: false }, 'чужая копия в ожидаемом ящике');
  assert.deepEqual(findLetter(bus, { id: lid(1), to: NEW }, [OLD]), { boxes: [NEW], unknown: false });
  assert.deepEqual(findLetter(bus, { id: lid(1), to: SENDER.id }, [OLD]), { boxes: [], unknown: false });
  assert.deepEqual(findLetter(bus, { id: lid(2), to: OLD }, [OLD]), { boxes: [], unknown: false });
  // Своя и чужая копия в одном ящике: своя найдена, чужая ей не мешает.
  writeLetter(bus, OLD, 501, lid(1), { to: NEW });
  assert.deepEqual(findLetter(bus, want, [OLD]), { boxes: [OLD], unknown: false });
  assert.deepEqual(findLetter(bus, { id: lid(1), to: NEW }, [OLD]), { boxes: [OLD], unknown: false });
  assert.throws(() => findLetter(bus, { id: '../x', to: OLD }, [OLD]), /bad id/);
  assert.throws(() => findLetter(bus, want, ['../x']), /bad id/);
});

test('findLetter ничего не меняет и читает только файлы с нужным id: битый кандидат - «неизвестно», а не «нет»', (t) => {
  const { bus } = setup(t);
  writeRaw(bus, NEW, `1-${lid(1)}.json`, '{битый');
  writeRaw(bus, NEW, `2-${lid(2)}.json`, '{чужой битый');
  writeRaw(bus, THIRD, `1-${lid(3)}.json`, JSON.stringify({ id: lid(3), to: OLD })); // не та форма
  const before = [files(bus, NEW), files(bus, THIRD)];
  assert.deepEqual(findLetter(bus, { id: lid(1), to: OLD }, [OLD]), { boxes: [], unknown: true });
  assert.deepEqual(findLetter(bus, { id: lid(3), to: OLD }, [THIRD]), { boxes: [], unknown: true });
  assert.deepEqual(findLetter(bus, { id: lid(4), to: OLD }, [OLD]), { boxes: [], unknown: false });
  assert.deepEqual([files(bus, NEW), files(bus, THIRD)], before);
  assert.deepEqual(journalLines(bus), []);
});

test('findLetter: файл, ящик или весь mail нельзя прочитать - «неизвестно»; найденное всё равно в ответе', (t) => {
  if (!notRoot(t)) return;
  const { bus } = setup(t);
  writeLetter(bus, OLD, 1, lid(1));
  writeLetter(bus, NEW, 1, lid(2));
  const want = { id: lid(1), to: OLD };
  const locked = (path, mode, fn, as = 0o000) => { chmodSync(path, as); try { fn(); } finally { chmodSync(path, mode); } };
  locked(boxPath(bus, OLD, `1-${lid(1)}.json`), 0o600, () => {
    assert.deepEqual(findLetter(bus, want, [OLD]), { boxes: [], unknown: true });
  });
  locked(boxPath(bus, OLD), 0o700, () => {
    assert.deepEqual(findLetter(bus, want, [OLD]), { boxes: [], unknown: true });
    assert.deepEqual(findLetter(bus, want, [NEW]), { boxes: [], unknown: true });
  });
  locked(boxPath(bus, NEW), 0o700, () => {
    assert.deepEqual(findLetter(bus, want, [OLD]), { boxes: [OLD], unknown: false }, 'чужой ящик не понадобился');
    assert.deepEqual(findLetter(bus, want, [THIRD]), { boxes: [OLD], unknown: true });
  });
  locked(join(bus.dir, 'mail'), 0o700, () => {
    assert.deepEqual(findLetter(bus, want, [OLD]), { boxes: [], unknown: true });
  });
  // Сами ящики открываются, нельзя только перечислить mail.
  locked(join(bus.dir, 'mail'), 0o700, () => {
    assert.deepEqual(findLetter(bus, want, [OLD]), { boxes: [OLD], unknown: false });
    assert.deepEqual(findLetter(bus, want, [THIRD]), { boxes: [], unknown: true });
  }, 0o300);
});

const mailPath = (bus, name) => join(bus.dir, 'mail', name);
const NOWHERE = { boxes: [], unknown: false };
const INCOMPLETE = { boxes: [], unknown: true };

test('findLetter: обычный файл в mail/ пропускается только при общем обходе, а на месте ожидаемого ящика поиск неполный', (t) => {
  const { bus } = setup(t);
  const want = { id: lid(1), to: OLD };
  writeLetter(bus, NEW, 1, lid(2));
  writeFileSync(mailPath(bus, 'zzzzzz-file'), '{"id":"letter-0001"}');
  for (const options of [undefined, { damaged: true }]) {
    assert.deepEqual(findLetter(bus, want, [OLD, NEW], options), NOWHERE);
    assert.deepEqual(findLetter(bus, want, [], options), NOWHERE);
    for (const expected of [['zzzzzz-file'], [OLD, 'zzzzzz-file'], ['zzzzzz-file', OLD]]) {
      assert.deepEqual(findLetter(bus, want, expected, options), INCOMPLETE, expected.join());
    }
  }
  // Файл не мешает найти письмо в следующем по порядку ящике и в ожидаемом.
  writeFileSync(mailPath(bus, 'aaaaaa-file'), '');
  writeLetter(bus, THIRD, 1, lid(1), { to: OLD });
  assert.deepEqual(findLetter(bus, want, [OLD]), { boxes: [THIRD], unknown: false });
  assert.deepEqual(findLetter(bus, want, ['zzzzzz-file', THIRD]).boxes, [THIRD]);
  assert.equal(readFileSync(mailPath(bus, 'zzzzzz-file'), 'utf8'), '{"id":"letter-0001"}');
  assert.deepEqual(journalLines(bus), []);
});

test('findLetter: ссылка в mail/ (на файл, на каталог, в никуда) - поиск неполный, но письмо за ссылкой на каталог находится', (t) => {
  for (const what of ['файл', 'каталог', 'никуда']) {
    const { bus } = setup(t);
    const want = { id: lid(1), to: OLD };
    writeLetter(bus, NEW, 1, lid(2));
    const target = join(bus.dir, 'elsewhere');
    if (what === 'файл') writeFileSync(target, '');
    if (what === 'каталог') mkdirSync(target);
    symlinkSync(target, mailPath(bus, 'zzzzzz-link'));
    assert.deepEqual(findLetter(bus, want, [OLD, NEW]), INCOMPLETE, what);
    if (what === 'каталог') {
      writeJson(join(target, `1-${lid(1)}.json`), { ...letter(lid(1), OLD), ts: 1 });
      assert.deepEqual(findLetter(bus, want, [NEW]), { boxes: ['zzzzzz-link'], unknown: true });
    }
  }
});

test('findLetter: lstat не удался - поиск неполный, даже если это обычный файл', (t) => {
  if (!notRoot(t)) return;
  const { bus } = setup(t);
  mkdirSync(join(bus.dir, 'mail'));
  writeFileSync(mailPath(bus, 'zzzzzz-file'), '');
  // 0400: имена в mail видны, а узнать что-то о самих файлах нельзя. Ожидаемых ящиков нет:
  // они бы тоже не открылись и скрыли бы ответ общего обхода.
  chmodSync(join(bus.dir, 'mail'), 0o400);
  try {
    assert.deepEqual(readdirSync(join(bus.dir, 'mail')), ['zzzzzz-file']);
    assert.throws(() => lstatSync(mailPath(bus, 'zzzzzz-file')), { code: 'EACCES' });
    assert.deepEqual(findLetter(bus, { id: lid(1), to: OLD }, []), INCOMPLETE);
  } finally {
    chmodSync(join(bus.dir, 'mail'), 0o700);
  }
  assert.deepEqual(findLetter(bus, { id: lid(1), to: OLD }, []), NOWHERE);
});

test('findLetter: файл или ящик пропал между списком mail и lstat - как пропавший ящик, поиск полный', (t) => {
  for (const make of [(path) => writeFileSync(path, ''), (path) => mkdirSync(path)]) {
    const { bus } = setup(t);
    writeLetter(bus, NEW, 1, lid(2));
    const path = mailPath(bus, 'zzzzzz-gone');
    make(path);
    // Первое обращение к bus.dir - ради списка mail, второе - уже после него: тогда и убираем.
    const { dir } = bus;
    let asked = 0;
    let gone = false;
    Object.defineProperty(bus, 'dir', {
      get() {
        asked += 1;
        if (asked === 2) { rmSync(path, { recursive: true }); gone = true; }
        return dir;
      },
    });
    assert.deepEqual(findLetter(bus, { id: lid(1), to: OLD }, []), NOWHERE);
    assert.equal(gone, true);
  }
});

// findLetter, пока каталог ящика THIRD считает свои чтения: [ответ, число чтений]. close - второе не удаётся.
function findWatched(bus, want, expected, options, close) {
  const seen = watchListing(join(bus.dir, 'mail', THIRD), { close });
  try { return [findLetter(bus, want, expected, options), seen.list]; } finally { seen.restore(); }
}
const DAMAGED = { damaged: true };
const FOUND = { boxes: [THIRD], unknown: false };
// Что лежит в ящике THIRD, если письма {lid(1), OLD} там нет.
const NOT_HERE = {
  'ящик пуст': (bus) => mkdirSync(boxPath(bus, THIRD), { recursive: true }),
  'другое письмо': (bus) => writeLetter(bus, THIRD, 1, lid(2), { to: OLD }),
  'копия другого получателя': (bus) => writeLetter(bus, THIRD, 1, lid(1), { to: NEW }),
};

test('findLetter с damaged: письмо нашлось - каталог второй раз не читается, и его ошибка находку не скрывает', (t) => {
  const want = { id: lid(1), to: OLD };
  for (const expected of [[THIRD], [OLD, THIRD], [OLD]]) { // ожидаемый ящик и общий обход
    for (const other of [false, true]) {
      for (const close of [true, false]) {
        const { bus } = setup(t);
        writeLetter(bus, THIRD, 2, lid(1), { to: OLD });
        if (other) writeLetter(bus, THIRD, 1, lid(1), { to: NEW });
        assert.deepEqual(findWatched(bus, want, expected, DAMAGED, close), [FOUND, 1], `${expected} ${other} ${close}`);
        assert.deepEqual(journalLines(bus), []);
      }
    }
  }
});

for (const [what, make] of Object.entries(NOT_HERE)) {
  test(`findLetter с damaged: письма нет (${what}), второе чтение каталога не удалось - поиск неполный`, (t) => {
    for (const expected of [[THIRD], [OLD]]) {
      const { bus } = setup(t);
      make(bus);
      const want = { id: lid(1), to: OLD };
      assert.deepEqual(findWatched(bus, want, expected, DAMAGED, false), [NOWHERE, 2]);
      writeRaw(bus, THIRD, `5-${lid(1)}.json.bad`, '{');
      assert.deepEqual(findWatched(bus, want, expected, DAMAGED, false), [INCOMPLETE, 2], '.bad при ненайденном письме');
      unlinkSync(boxPath(bus, THIRD, `5-${lid(1)}.json.bad`));
      if (process.getuid?.() !== 0) assert.deepEqual(findWatched(bus, want, expected, DAMAGED, true), [INCOMPLETE, 2]);
    }
  });
}

test('findLetter: .bad рядом с найденной копией ничего не меняет, нечитаемая копия рядом - по-прежнему unknown', (t) => {
  const { bus } = setup(t);
  const want = { id: lid(1), to: OLD };
  writeLetter(bus, THIRD, 2, lid(1), { to: OLD });
  writeRaw(bus, THIRD, `5-${lid(1)}.json.bad`, '{');
  for (const expected of [[THIRD], [OLD]]) {
    for (const options of [undefined, DAMAGED]) assert.deepEqual(findWatched(bus, want, expected, options, true), [FOUND, 1]);
  }
  mkdirSync(boxPath(bus, THIRD, `3-${lid(1)}.json`)); // каталог вместо файла: EISDIR
  for (const options of [undefined, DAMAGED]) {
    assert.deepEqual(findWatched(bus, want, [THIRD], options, true), [{ boxes: [THIRD], unknown: true }, 1]);
  }
});

test('findLetter без damaged (так ищет confirm): каталог читается один раз, .bad не считается', (t) => {
  for (const make of [...Object.values(NOT_HERE), null]) {
    const { bus } = setup(t);
    if (make) make(bus); else writeLetter(bus, THIRD, 1, lid(1), { to: OLD });
    writeRaw(bus, THIRD, `5-${lid(1)}.json.bad`, '{');
    for (const expected of [[THIRD], [OLD]]) {
      assert.deepEqual(findWatched(bus, { id: lid(1), to: OLD }, expected, undefined, true), [make ? NOWHERE : FOUND, 1]);
    }
  }
});

// ---------- блокировка ящика и удаление участника ----------

test('put и removeMember ждут блокировку ящика и не обгоняют друг друга', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  await put(bus, letter(lid(1), OLD));
  await withKids(async (kids) => {
    const holder = await holdLock(kids, bus.dir, `box-${OLD}`);
    const slowPut = put(bus, letter(lid(2), OLD));
    assert.equal(await pendingFor(slowPut, 400), true, 'put не должен проходить при занятой box-*');
    assert.equal(files(bus, OLD).length, 1);
    holder.p.kill('SIGKILL');
    assert.deepEqual(await slowPut, { ok: true });
    assert.equal(files(bus, OLD).length, 2);

    const holder2 = await holdLock(kids, bus.dir, `box-${OLD}`);
    const slowRm = removeMember(bus, OLD);
    assert.equal(await pendingFor(slowRm, 400), true, 'removeMember не должен удалять при занятой box-*');
    assert.equal(existsSync(memberPath(bus, OLD)), true);
    assert.equal(files(bus, OLD).length, 2);
    holder2.p.kill('SIGKILL');
    await slowRm;
  });
  assert.equal(existsSync(memberPath(bus, OLD)), false);
  assert.equal(existsSync(boxPath(bus, OLD)), false);
});

test('удаление участника и put из разных процессов: ящика без записи не остаётся', async (t) => {
  const rounds = 12;
  const { bus } = setup(t);
  for (let round = 0; round < rounds; round += 1) {
    const id = `racer-${String(round).padStart(3, '0')}`;
    addMember(bus, id);
    await put(bus, letter(lid(round * 100), id));
    await withKids(async (kids) => {
      const runs = [0, 1, 2].map((k) => kids(`
        import { put } from ${MAILBOX};
        const bus = { dir: ${JSON.stringify(bus.dir)}, now: Date.now };
        console.log('go');
        for (let i = 0; i < 40; i++) {
          await put(bus, { id: 'racer-${round}-${k}-' + i, from: null, notice: true, to: ${JSON.stringify(id)}, ts: 0, body: 'x' });
        }`));
      for (const r of runs) await r.line(1);
      await removeMember(bus, id);
      for (const r of runs) assert.equal((await r.done).status, 0);
    });
    assert.equal(existsSync(memberPath(bus, id)), false, `круг ${round}: запись удалена`);
    assert.equal(existsSync(boxPath(bus, id)), false, `круг ${round}: ящик остался без записи`);
  }
});

test('put и ack из нескольких процессов: письмо либо в ящике, либо подтверждено ровно один раз', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  const stop = join(bus.dir, 'stop');
  const { puts, acks } = await withKids(async (kids) => {
    const putters = [0, 1, 2, 3].map((k) => kids(`
      import { put } from ${MAILBOX};
      const bus = { dir: ${JSON.stringify(bus.dir)}, now: Date.now };
      const ok = [];
      for (let i = 0; i < 40; i++) {
        const id = 'letter-${k}-' + String(i).padStart(3, '0');
        const r = await put(bus, { id, from: null, notice: true, to: ${JSON.stringify(OLD)}, ts: 0, body: 'x' });
        if (r.ok) ok.push(id);
      }
      console.log(JSON.stringify(ok));`));
    const ackers = [0, 1].map(() => kids(`
      import { peek, ack } from ${MAILBOX};
      import { existsSync } from 'node:fs';
      const bus = { dir: ${JSON.stringify(bus.dir)}, now: Date.now };
      const mine = [];
      for (;;) {
        const finish = existsSync(${JSON.stringify(stop)});
        const ids = peek(bus, ${JSON.stringify(OLD)}, 7).letters.map((l) => l.id);
        mine.push(...await ack(bus, ${JSON.stringify(OLD)}, ids));
        if (finish && ids.length === 0) break;
      }
      console.log(JSON.stringify(mine));`));
    const puts2 = (await Promise.all(putters.map((p) => p.done))).flatMap((r) => { assert.equal(r.status, 0); return JSON.parse(r.out); });
    writeFileSync(stop, '1');
    const acks2 = (await Promise.all(ackers.map((p) => p.done))).map((r) => { assert.equal(r.status, 0); return JSON.parse(r.out); });
    return { puts: puts2, acks: acks2 };
  });
  assert.equal(puts.length, 160);
  const acked = acks.flat();
  assert.equal(new Set(acked).size, acked.length, 'одно письмо подтверждено дважды');
  const left = peek(bus, OLD, 32).letters.map((l) => l.id);
  assert.deepEqual([...acked, ...left].sort(), [...puts].sort());
  assert.equal(files(bus, OLD).length, left.length);
});

// ---------- перенос ящика ----------

test('moveBox: у нового ящика есть письма - общий порядок по ts, ничего не потеряно', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  addMember(bus, NEW);
  const at = (ms, id, box) => { bus.now = () => T0 + ms; return put(bus, letter(id, box)); };
  await at(10, lid(1), OLD);
  await at(30, lid(3), OLD);
  await at(20, lid(2), NEW);
  await at(40, lid(4), NEW);
  const before = new Map([...files(bus, OLD), ...files(bus, NEW)].map((n) => [n, true]));
  await moveBox(bus, OLD, NEW);
  assert.equal(existsSync(boxPath(bus, OLD)), false);
  assert.deepEqual(peek(bus, NEW).letters.map((l) => l.id), [1, 2, 3, 4].map(lid));
  assert.deepEqual(peek(bus, NEW).letters.map((l) => l.ts), [10, 20, 30, 40].map((x) => T0 + x));
  assert.deepEqual(files(bus, NEW), [...before.keys()].sort());
  // новое письмо после переноса идёт после всех
  bus.now = () => T0;
  await put(bus, letter(lid(5), NEW));
  assert.equal(peek(bus, NEW).letters.at(-1).id, lid(5));
});

test('moveBox: нового ящика нет - каталог переименован целиком, вместе с .bad', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  await put(bus, letter(lid(1), OLD));
  writeRaw(bus, OLD, `5-${lid(2)}.json.bad`, 'брак');
  const names = files(bus, OLD);
  await moveBox(bus, OLD, NEW);
  assert.equal(existsSync(boxPath(bus, OLD)), false);
  assert.deepEqual(files(bus, NEW), names);
  assert.equal(readFileSync(boxPath(bus, NEW, `5-${lid(2)}.json.bad`), 'utf8'), 'брак');
});

test('moveBox: старого ящика нет, ids равны - ничего не происходит', async (t) => {
  const { bus } = setup(t);
  addMember(bus, NEW);
  await put(bus, letter(lid(1), NEW));
  const before = files(bus, NEW);
  await moveBox(bus, OLD, NEW);
  await moveBox(bus, NEW, NEW);
  assert.deepEqual(files(bus, NEW), before);
  assert.equal(existsSync(boxPath(bus, OLD)), false);
  await assert.rejects(moveBox(bus, '../x', NEW), /bad id/);
});

test('moveBox: повтор после сбоя между link и unlink - один и тот же файл в обоих ящиках, источник убран', async (t) => {
  const { bus } = setup(t);
  writeLetter(bus, OLD, 10, lid(1));
  writeLetter(bus, OLD, 20, lid(2));
  writeLetter(bus, NEW, 5, lid(3));
  linkSync(boxPath(bus, OLD, `10-${lid(1)}.json`), boxPath(bus, NEW, `10-${lid(1)}.json`)); // сбой после link
  assert.equal(inode(boxPath(bus, OLD, `10-${lid(1)}.json`)), inode(boxPath(bus, NEW, `10-${lid(1)}.json`)));
  await moveBox(bus, OLD, NEW);
  assert.equal(existsSync(boxPath(bus, OLD)), false);
  assert.deepEqual(peek(bus, NEW).letters.map((l) => l.id), [lid(3), lid(1), lid(2)]);
  assert.equal(files(bus, NEW).length, 3);
});

test('moveBox: то же письмо с другим ts в обоих ящиках - остаётся копия нового ящика', async (t) => {
  const { bus } = setup(t);
  writeLetter(bus, OLD, 10, lid(1));
  writeLetter(bus, OLD, 30, lid(2));
  writeLetter(bus, NEW, 20, lid(1), { to: OLD });
  await moveBox(bus, OLD, NEW);
  assert.equal(existsSync(boxPath(bus, OLD)), false);
  assert.deepEqual(files(bus, NEW), [`20-${lid(1)}.json`, `30-${lid(2)}.json`]);
  assert.equal(readLetter(bus, NEW, `20-${lid(1)}.json`).ts, 20);
});

test('moveBox: совпадение id с повреждённой копией в новом ящике не губит целое письмо', async (t) => {
  const { bus } = setup(t);
  writeLetter(bus, OLD, 10, lid(1), { body: 'целое' });
  writeRaw(bus, NEW, `20-${lid(1)}.json`, '{обрыв');
  await moveBox(bus, OLD, NEW);
  assert.deepEqual(peek(bus, NEW).letters.map((l) => l.body), ['целое']);
  assert.equal(files(bus, NEW).filter((n) => n.endsWith('.bad')).length, 1);
});

test('moveBox: не письмо с занятым именем получает свободное, ничего не теряется, временные файлы удалены', async (t) => {
  const { bus } = setup(t);
  writeRaw(bus, OLD, `5-${lid(1)}.json.bad`, 'брак старого');
  writeRaw(bus, OLD, 'заметка', 'старая заметка');
  writeRaw(bus, OLD, `9-${lid(2)}.json.123.abcd.tmp`, '{"половина');
  writeRaw(bus, NEW, `5-${lid(1)}.json.bad`, 'брак нового');
  writeRaw(bus, NEW, 'заметка', 'новая заметка');
  writeLetter(bus, NEW, 1, lid(3));
  await moveBox(bus, OLD, NEW);
  assert.equal(existsSync(boxPath(bus, OLD)), false);
  const texts = files(bus, NEW).map((n) => readFileSync(boxPath(bus, NEW, n), 'utf8'));
  for (const want of ['брак старого', 'брак нового', 'старая заметка', 'новая заметка']) assert.ok(texts.includes(want), want);
  assert.equal(readFileSync(boxPath(bus, NEW, `5-${lid(1)}.json.bad`), 'utf8'), 'брак нового');
  assert.equal(readFileSync(boxPath(bus, NEW, 'заметка'), 'utf8'), 'новая заметка');
  // .bad остаётся .bad и не стал письмом
  assert.ok(files(bus, NEW).filter((n) => n.includes('.bad')).every((n) => n.endsWith('.bad')));
  assert.equal(files(bus, NEW).some((n) => n.endsWith('.tmp')), false, 'временный файл удалён');
  assert.deepEqual(peek(bus, NEW).letters.map((l) => l.id), [lid(3)]);
});

test('moveBox: сбой после link под свободным именем - повтор убирает источник и не делает ещё копию', async (t) => {
  const { bus } = setup(t);
  writeRaw(bus, NEW, `5-${lid(1)}.json.bad`, 'брак нового');
  writeRaw(bus, OLD, `5-${lid(1)}.json.bad`, 'брак старого');
  // Первый проход: определяем, какое имя выбрано.
  await moveBox(bus, OLD, NEW);
  const chosen = files(bus, NEW).filter((n) => n !== `5-${lid(1)}.json.bad`);
  assert.equal(chosen.length, 1);
  // Возвращаем состояние «после link, до unlink»: источник снова есть, и он тот же файл.
  mkdirSync(boxPath(bus, OLD), { recursive: true });
  linkSync(boxPath(bus, NEW, chosen[0]), boxPath(bus, OLD, `5-${lid(1)}.json.bad`));
  await moveBox(bus, OLD, NEW);
  assert.deepEqual(files(bus, NEW), [...chosen, `5-${lid(1)}.json.bad`].sort());
  assert.equal(existsSync(boxPath(bus, OLD)), false);
});

test('два moveBox навстречу друг другу из разных процессов: без взаимной блокировки, письма не потеряны и не двоятся', async (t) => {
  for (let round = 0; round < 4; round += 1) {
    const { bus } = setup(t);
    for (let i = 0; i < 6; i += 1) {
      writeLetter(bus, OLD, 10 + i * 2, lid(i));
      writeLetter(bus, NEW, 11 + i * 2, lid(100 + i));
    }
    writeLetter(bus, OLD, 99, lid(50)); // одно и то же письмо с разным ts в обоих ящиках
    writeLetter(bus, NEW, 98, lid(50), { to: OLD });
    const results = await withKids(async (kids) => {
      const run = (a, b) => kids(`
        import { moveBox } from ${MAILBOX};
        const bus = { dir: ${JSON.stringify(bus.dir)}, now: Date.now };
        process.stdin.once('data', async () => {
          await moveBox(bus, ${JSON.stringify(a)}, ${JSON.stringify(b)});
          console.log('moved');
          process.stdin.destroy();
        });
        console.log('ready');`, { stdin: true });
      const ks = [run(OLD, NEW), run(NEW, OLD)];
      for (const k of ks) await k.line(1);
      for (const k of ks) k.p.stdin.write('go\n');
      return Promise.all(ks.map((k) => k.done));
    });
    for (const r of results) { assert.equal(r.status, 0, `круг ${round}`); assert.ok(r.out.includes('moved')); }
    const ids = [...files(bus, OLD), ...files(bus, NEW)].map((n) => n.replace(/^\d+-/, '').replace(/\.json$/, ''));
    const want = [...Array.from({ length: 6 }, (_, i) => lid(i)), ...Array.from({ length: 6 }, (_, i) => lid(100 + i)), lid(50)];
    assert.deepEqual(ids.sort(), want.sort(), `круг ${round}`);
  }
});

// ---------- сроки ответа ----------

test('expectReply и dueExpects: срок, по одной записи на получателя, только свои и только наступившие', async (t) => {
  const { bus } = setup(t);
  bus.now = () => T0;
  await expectReply(bus, {
    msgId: lid(1), owner: OLD, recipients: [NEW, THIRD, NEW], minutes: 30,
  });
  await expectReply(bus, {
    msgId: lid(2), owner: OLD, recipients: [NEW], minutes: 5,
  });
  await expectReply(bus, {
    msgId: lid(3), owner: THIRD, recipients: [NEW], minutes: 1,
  });
  assert.deepEqual(readExp(bus, lid(1)), {
    msgId: lid(1), owner: OLD, waiting: [{ ids: [NEW] }, { ids: [THIRD] }], dueAt: T0 + 30 * 60000, minutes: 30,
  });
  assert.deepEqual(dueExpects(bus, OLD), []);
  bus.now = () => T0 + 5 * 60000;
  assert.deepEqual(dueExpects(bus, OLD).map((e) => e.msgId), [lid(2)]); // dueAt == now уже срок
  bus.now = () => T0 + 31 * 60000;
  assert.deepEqual(dueExpects(bus, OLD).map((e) => e.msgId), [lid(2), lid(1)]); // раньше - первым
  assert.deepEqual(dueExpects(bus, THIRD).map((e) => e.msgId), [lid(3)]);
  assert.deepEqual(dueExpects(bus, NEW), []);
  const due = Object.fromEntries(dueExpects(bus, OLD).map((e) => [e.msgId, e]));
  assert.deepEqual(await dropExpects(bus, [due[lid(2)], { msgId: lid(9), owner: OLD, dueAt: T0 }]), { deleted: [lid(2)], errors: [] });
  assert.deepEqual(dueExpects(bus, OLD).map((e) => e.msgId), [lid(1)]);
  assert.equal(existsSync(expectPath(bus, lid(2))), false);
  await assert.rejects(dropExpects(bus, [due[lid(1)], { msgId: '../x', owner: OLD, dueAt: T0 }]), /bad id/);
  assert.equal(existsSync(expectPath(bus, lid(1))), true, 'кривой id среди прочих: ничего не удалено');
  await assert.rejects(expectReply(bus, {
    msgId: '../x', owner: OLD, recipients: [NEW], minutes: 1,
  }), /bad id/);
});

test('replied: снимает только нужный получатель, второй остаётся в waiting, пустую запись удаляет', async (t) => {
  const { bus } = setup(t);
  await expectReply(bus, {
    msgId: lid(1), owner: OLD, recipients: [NEW, THIRD], minutes: 10,
  });
  await replied(bus, letter(lid(20), OLD, { from: { id: 'zzzzzz99-0000', tool: 'fake', name: 'x' }, replyTo: lid(1) }));
  assert.deepEqual(readExp(bus, lid(1)).waiting, [{ ids: [NEW] }, { ids: [THIRD] }], 'чужой ответ ничего не снял');
  await replied(bus, letter(lid(21), OLD, { from: { ...SENDER, id: NEW }, replyTo: lid(1) }));
  assert.deepEqual(readExp(bus, lid(1)).waiting, [{ ids: [THIRD] }]);
  assert.equal(readExp(bus, lid(1)).dueAt, T0 + 10 * 60000);
  await replied(bus, letter(lid(22), OLD, { from: { ...SENDER, id: THIRD }, replyTo: lid(1) }));
  assert.equal(existsSync(expectPath(bus, lid(1))), false);
});

test('replied: from === null, кривой или отсутствующий replyTo, нет ожидания - не падает и ничего не снимает', async (t) => {
  const { bus } = setup(t);
  await expectReply(bus, {
    msgId: lid(1), owner: OLD, recipients: [NEW], minutes: 10,
  });
  const before = readFileSync(expectPath(bus, lid(1)), 'utf8');
  await replied(bus, { ...letter(lid(20), OLD), from: null, notice: true });
  await replied(bus, { ...letter(lid(21), OLD), from: null, notice: true, replyTo: lid(1) });
  await replied(bus, letter(lid(22), OLD, { from: { ...SENDER, id: NEW } }));
  await replied(bus, letter(lid(23), OLD, { from: { ...SENDER, id: NEW }, replyTo: '../expect/x' }));
  await replied(bus, letter(lid(24), OLD, { from: { ...SENDER, id: NEW }, replyTo: 42 }));
  await replied(bus, letter(lid(25), OLD, { from: { ...SENDER, id: NEW }, replyTo: lid(77) }));
  await replied(bus, letter(lid(26), OLD, { from: { ...SENDER, id: '../x' }, replyTo: lid(1) }));
  await replied(bus, {});
  assert.equal(readFileSync(expectPath(bus, lid(1)), 'utf8'), before);
  assert.equal(existsSync(join(bus.dir, 'expect', `${lid(77)}.json`)), false, 'файл не создан');
});

test('replied: ответ с нового id получателя после clear засчитан, и по любому адресу в to', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: NEW, proc }); // получатель, его id сменится
  await expectReply(bus, {
    msgId: lid(1), owner: THIRD, recipients: [NEW], minutes: 10,
  });
  await expectReply(bus, {
    msgId: lid(2), owner: THIRD, recipients: [NEW], minutes: 10,
  });
  await reg(bus, { id: OLD, proc, reason: 'clear' });
  assert.deepEqual(readExp(bus, lid(1)).waiting, [{ ids: [NEW, OLD] }]);
  assert.equal(readExp(bus, lid(1)).owner, THIRD, 'чужое ожидание: владелец прежний');
  await replied(bus, letter(lid(20), THIRD, { from: { ...SENDER, id: OLD }, replyTo: lid(1) }));
  assert.equal(existsSync(expectPath(bus, lid(1))), false);
  // Ответ со старого адреса тоже засчитан: после возврата id по resume процесс мог отвечать с любого из двух.
  await replied(bus, letter(lid(21), OLD, { from: { ...SENDER, id: NEW }, replyTo: lid(2) }));
  assert.equal(existsSync(expectPath(bus, lid(2))), false);
});

test('replied: ответ на старый адрес снимает срок, перешедший к новому владельцу', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc });
  bus.now = () => T0;
  await expectReply(bus, {
    msgId: lid(1), owner: OLD, recipients: [THIRD], minutes: 1,
  });
  await expectReply(bus, {
    msgId: lid(2), owner: OLD, recipients: [THIRD], minutes: 1,
  });
  await reg(bus, { id: NEW, proc, reason: 'clear' });
  assert.equal(readExp(bus, lid(1)).owner, NEW);
  assert.deepEqual(dueExpects({ ...bus, now: () => T0 + 61_000 }, OLD), []);
  assert.deepEqual(dueExpects({ ...bus, now: () => T0 + 61_000 }, NEW).map((e) => e.msgId), [lid(1), lid(2)]);
  const from = { ...SENDER, id: THIRD };
  await replied(bus, letter(lid(20), OLD, { from, replyTo: lid(1) })); // адресовано старому id
  await replied(bus, letter(lid(21), NEW, { from, replyTo: lid(2) })); // и новому
  assert.equal(existsSync(expectPath(bus, lid(1))), false);
  assert.equal(existsSync(expectPath(bus, lid(2))), false);
});

test('битая запись ожидания уходит в .bad с одной строкой журнала и не мешает остальным', async (t) => {
  const { bus } = setup(t);
  await expectReply(bus, {
    msgId: lid(1), owner: OLD, recipients: [NEW], minutes: 1,
  });
  bus.now = () => T0 + 99 * 60000;
  const dir = join(bus.dir, 'expect');
  writeFileSync(join(dir, `${lid(2)}.json`), '{"owner": "СЕКРЕТ", обрыв');
  writeFileSync(join(dir, `${lid(3)}.json`), JSON.stringify({ msgId: lid(3), owner: OLD, waiting: 'нет', dueAt: 1, minutes: 1 }));
  writeFileSync(join(dir, `${lid(4)}.json`), JSON.stringify({ msgId: lid(9), owner: OLD, waiting: [], dueAt: 1, minutes: 1 }));
  writeFileSync(join(dir, `${lid(5)}.json.123.abcd.tmp`), '{');
  writeFileSync(join(dir, 'README'), 'x');
  for (let i = 0; i < 3; i += 1) assert.deepEqual(dueExpects(bus, OLD).map((e) => e.msgId), [lid(1)]);
  assert.equal(journalLines(bus).filter((l) => l.ev === 'bad-file').length, 3);
  assert.equal(journalLines(bus).filter((l) => l.ev === 'bad-file')[0].path, join('expect', `${lid(2)}.json`));
  assert.equal(readFileSync(join(bus.dir, 'journal.jsonl'), 'utf8').includes('СЕКРЕТ'), false);
  assert.equal(readFileSync(join(dir, `${lid(2)}.json.bad`), 'utf8'), '{"owner": "СЕКРЕТ", обрыв');
  // replied тоже не падает на битой записи
  await replied(bus, letter(lid(30), OLD, { from: { ...SENDER, id: NEW }, replyTo: lid(1) }));
  assert.equal(existsSync(expectPath(bus, lid(1))), false);
});

test('ошибка чтения ожидания не переименовывает файл', async (t) => {
  if (!notRoot(t)) return;
  const { bus } = setup(t);
  await expectReply(bus, {
    msgId: lid(1), owner: OLD, recipients: [NEW], minutes: 1,
  });
  bus.now = () => T0 + 99 * 60000;
  const file = expectPath(bus, lid(1));
  try {
    chmodSync(file, 0o000);
    assert.deepEqual(dueExpects(bus, OLD), []);
    assert.equal(existsSync(file), true);
    assert.equal(journalLines(bus).filter((l) => l.ev === 'read-failed').length, 1);
    assert.equal(readdirSync(join(bus.dir, 'expect')).some((n) => n.endsWith('.bad')), false);
  } finally {
    chmodSync(file, 0o600);
  }
  assert.deepEqual(dueExpects(bus, OLD).map((e) => e.msgId), [lid(1)]);
});

test('moveExpect: меняет владельца и добавляет новый id к прежнему; removeOwned убирает только свои', async (t) => {
  const { bus } = setup(t);
  await expectReply(bus, {
    msgId: lid(1), owner: OLD, recipients: [THIRD], minutes: 10,
  });
  await expectReply(bus, {
    msgId: lid(2), owner: THIRD, recipients: [OLD, 'eeeeee05-0000'], minutes: 10,
  });
  await expectReply(bus, {
    msgId: lid(3), owner: THIRD, recipients: ['eeeeee05-0000'], minutes: 10,
  });
  const untouched = readFileSync(expectPath(bus, lid(3)), 'utf8');
  await moveExpect(bus, OLD, NEW);
  assert.equal(readExp(bus, lid(1)).owner, NEW);
  assert.deepEqual(readExp(bus, lid(1)).waiting, [{ ids: [THIRD] }]);
  assert.equal(readExp(bus, lid(2)).owner, THIRD);
  assert.deepEqual(readExp(bus, lid(2)).waiting, [{ ids: [OLD, NEW] }, { ids: ['eeeeee05-0000'] }]);
  assert.equal(readFileSync(expectPath(bus, lid(3)), 'utf8'), untouched);
  const once = readFileSync(expectPath(bus, lid(2)), 'utf8');
  await moveExpect(bus, OLD, NEW); // повтор безопасен
  await moveExpect(bus, NEW, NEW);
  assert.equal(readFileSync(expectPath(bus, lid(2)), 'utf8'), once);
  await removeOwned(bus, NEW);
  assert.equal(existsSync(expectPath(bus, lid(1))), false);
  assert.equal(existsSync(expectPath(bus, lid(2))), true, 'чужое ожидание ответа от удалённого остаётся');
  await removeOwned(bus, OLD); // нет таких - не падает
  await assert.rejects(removeOwned(bus, '../x'), /bad id/);
});

// ---------- register и removeMember ----------

test('register с clear переносит ящик и ожидания, повтор ничего не меняет', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc });
  await put(bus, letter(lid(1), OLD));
  await expectReply(bus, {
    msgId: lid(2), owner: OLD, recipients: [THIRD], minutes: 10,
  });
  await expectReply(bus, {
    msgId: lid(3), owner: THIRD, recipients: [OLD], minutes: 10,
  });
  const names = files(bus, OLD);
  await reg(bus, { id: NEW, proc, reason: 'clear' });
  assert.equal(existsSync(boxPath(bus, OLD)), false);
  assert.deepEqual(files(bus, NEW), names);
  assert.equal(readExp(bus, lid(2)).owner, NEW);
  assert.deepEqual(readExp(bus, lid(3)).waiting, [{ ids: [OLD, NEW] }]);
  const snap = [files(bus, NEW), readFileSync(expectPath(bus, lid(2)), 'utf8'), readFileSync(expectPath(bus, lid(3)), 'utf8')];
  await reg(bus, { id: NEW, proc, reason: 'clear' });
  assert.deepEqual([files(bus, NEW), readFileSync(expectPath(bus, lid(2)), 'utf8'), readFileSync(expectPath(bus, lid(3)), 'utf8')], snap);
});

test('register: повтор после сбоя посередине заканчивает перенос ящика и ожиданий', async (t) => {
  const { bus, proc } = setup(t);
  const base = { pid: 10, pidStarted: proc.started, boot: proc.boot };
  addMember(bus, OLD, { ...base, updatedAt: T0 });
  addMember(bus, NEW, { ...base, updatedAt: T0 + 5 });
  writeLetter(bus, NEW, 5, lid(1)); // ящик уже перенесён наполовину: письмо там и там
  writeLetter(bus, OLD, 5, lid(1));
  writeLetter(bus, OLD, 6, lid(2));
  await expectReply(bus, {
    msgId: lid(3), owner: OLD, recipients: [THIRD], minutes: 10,
  });
  const r = await reg(bus, { id: NEW, proc, reason: 'clear' });
  assert.equal(r.ignored, false);
  assert.equal(existsSync(boxPath(bus, OLD)), false);
  assert.deepEqual(peek(bus, NEW).letters.map((l) => l.id), [lid(1), lid(2)]);
  assert.equal(readExp(bus, lid(3)).owner, NEW);
  assert.equal(JSON.parse(readFileSync(memberPath(bus, OLD), 'utf8')).movedTo, NEW);
});

test('register без переноса (resume, startup) ящик и ожидания не трогает', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc });
  await put(bus, letter(lid(1), OLD));
  await expectReply(bus, {
    msgId: lid(2), owner: OLD, recipients: [THIRD], minutes: 10,
  });
  await reg(bus, { id: NEW, proc, reason: 'resume' });
  assert.equal(files(bus, OLD).length, 1);
  assert.equal(readExp(bus, lid(2)).owner, OLD);
  assert.equal(existsSync(boxPath(bus, NEW)), false);
});

test('запоздалый compact: ящики и ожидания старого и нового id не изменились', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc });
  await reg(bus, { id: NEW, proc, reason: 'clear' });
  await put(bus, letter(lid(1), NEW));
  await expectReply(bus, {
    msgId: lid(2), owner: NEW, recipients: [OLD], minutes: 10,
  });
  await expectReply(bus, {
    msgId: lid(3), owner: THIRD, recipients: [OLD, NEW], minutes: 10,
  });
  const snap = () => ({
    mail: Object.fromEntries(['mail', 'expect'].flatMap((d) => {
      const dir = join(bus.dir, d);
      return readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory()
        ? readdirSync(join(dir, n)).map((f) => [`${d}/${n}/${f}`, readFileSync(join(dir, n, f), 'utf8')])
        : [[`${d}/${n}`, readFileSync(join(dir, n), 'utf8')]]));
    })),
    old: files(bus, OLD),
  });
  const before = snap();
  const r = await reg(bus, { id: OLD, proc, reason: 'compact' });
  assert.equal(r.ignored, true);
  assert.deepEqual(snap(), before);
  assert.equal(existsSync(boxPath(bus, OLD)), false);
  assert.equal(files(bus, NEW).length, 1);
});

test('removeMember удаляет запись, ящик и свои ожидания, ожидания других остаются; блокировки не залипают', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc });
  await put(bus, letter(lid(1), OLD));
  writeRaw(bus, OLD, `5-${lid(2)}.json.bad`, 'брак');
  await expectReply(bus, {
    msgId: lid(2), owner: OLD, recipients: [THIRD], minutes: 10,
  });
  await expectReply(bus, {
    msgId: lid(3), owner: THIRD, recipients: [OLD], minutes: 10,
  });
  await removeMember(bus, OLD);
  assert.equal(existsSync(memberPath(bus, OLD)), false);
  assert.equal(existsSync(boxPath(bus, OLD)), false);
  assert.equal(existsSync(expectPath(bus, lid(2))), false);
  assert.deepEqual(readExp(bus, lid(3)).waiting, [{ ids: [OLD] }]);
  await withLock(bus, `box-${OLD}`, () => {}, { waitMs: 500 });
  await withLock(bus, 'expect', () => {}, { waitMs: 500 });
  await withLock(bus, 'members', () => {}, { waitMs: 500 });
});

test('prune: просроченный участник уходит вместе со своими ожиданиями, живого не трогает', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD, { deadSince: T0 - 8 * DAY });
  addMember(bus, NEW, { deadSince: T0 - DAY });
  writeLetter(bus, OLD, 1, lid(1));
  await expectReply(bus, {
    msgId: lid(2), owner: OLD, recipients: [THIRD], minutes: 10,
  });
  await expectReply(bus, {
    msgId: lid(3), owner: NEW, recipients: [THIRD], minutes: 10,
  });
  assert.deepEqual(await prune(bus), [OLD]);
  assert.equal(existsSync(boxPath(bus, OLD)), false);
  assert.equal(existsSync(expectPath(bus, lid(2))), false);
  assert.equal(existsSync(expectPath(bus, lid(3))), true);
});

// ---------- раунд исправлений 1 ----------

const readJournal = (bus) => journalLines(bus);
const badNames = (bus, id) => files(bus, id).filter((n) => n.endsWith('.bad'));

test('помощник процессов: убитый до вывода ребёнок даёт быструю ошибку, а withKids ждёт его конца', async () => {
  let pid;
  const t0 = Date.now();
  await withKids(async (kids) => {
    const k = kids('await new Promise((r) => setTimeout(r, 60000));');
    pid = k.p.pid;
    const wait = k.line(1);
    wait.catch(() => {});
    setTimeout(() => k.p.kill('SIGKILL'), 100);
    await assert.rejects(wait, /вышел раньше/);
  });
  assert.ok(Date.now() - t0 < 5000, 'не должно зависать до таймаута помощника');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'ребёнок не должен пережить withKids');
});

// I1: put пишет только то, что читатель примет

test('put: письмо, которое отверг бы читатель, - bad letter, файл и каталог не создаются', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  const cases = [
    { replyTo: 5 }, { replyTo: {} }, { from: undefined }, { from: 'я' },
    { from: { id: SENDER.id, name: 'x' } }, // нет tool
    { from: { id: SENDER.id, tool: 'fake' } }, // нет name
    { from: { id: SENDER.id, tool: 'fake', name: 5 } },
    { from: null }, // уведомление без notice
    { from: null, notice: true, replyTo: lid(9) }, // у уведомления нет replyTo
    { notice: true }, // обычное письмо с notice
    { notice: false },
    { body: 5 }, { to: 5 },
  ];
  for (const over of cases) {
    await assert.rejects(put(bus, letter(lid(1), OLD, over)), /bad letter|bad id/, JSON.stringify(over));
  }
  assert.equal(existsSync(join(bus.dir, 'mail')), false, 'ни файла, ни каталога');
  assert.deepEqual(peek(bus, OLD), { letters: [], remaining: 0 });
  assert.deepEqual(journalLines(bus), []);
});

test('put: replyTo null и undefined опускаются, письмо читается и не двоится при повторе', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  const mine = Object.freeze(letter(lid(1), OLD, { replyTo: null }));
  assert.deepEqual(await put(bus, mine), { ok: true });
  assert.deepEqual(await put(bus, letter(lid(2), OLD, { replyTo: undefined })), { ok: true });
  assert.deepEqual(await put(bus, letter(lid(3), OLD, { replyTo: lid(7) })), { ok: true });
  assert.equal(mine.replyTo, null, 'письмо вызывающего не изменено');
  const got = peek(bus, OLD).letters;
  assert.deepEqual(got.map((l) => l.id), [lid(1), lid(2), lid(3)]);
  assert.equal('replyTo' in got[0], false);
  assert.equal('replyTo' in got[1], false);
  assert.equal(got[2].replyTo, lid(7));
  assert.deepEqual(await put(bus, letter(lid(1), OLD, { replyTo: null })), { ok: true });
  assert.equal(files(bus, OLD).length, 3);
  assert.deepEqual(badNames(bus, OLD), []);
  // уведомление
  assert.deepEqual(await put(bus, { ...letter(lid(4), OLD), from: null, notice: true }), { ok: true });
  assert.equal(peek(bus, OLD).letters.at(-1).notice, true);
  assert.equal(readJournal(bus).length, 0);
});

// I2: ошибки чтения не считаются отсутствием данных

test('нечитаемое письмо учитывается: тот же id не двоится, байты в пределе, ts не уходит назад', async (t) => {
  if (!notRoot(t)) return;
  const { bus } = setup(t);
  addMember(bus, OLD);
  bus.now = () => T0;
  for (let i = 0; i < 16; i += 1) await put(bus, letter(lid(i), OLD, { body: 'x'.repeat(65536) }));
  const victim = boxPath(bus, OLD, files(bus, OLD)[7]);
  try {
    chmodSync(victim, 0o000);
    assert.deepEqual(await put(bus, letter(lid(7), OLD, { body: 'x' })), { ok: true }, 'тот же id: дубль не создаётся');
    assert.equal(files(bus, OLD).length, 16);
    assert.deepEqual(await put(bus, letter(lid(50), OLD, { body: 'x' })), { ok: false, reason: 'mailbox full' }, 'нечитаемое письмо входит в байты');
  } finally {
    chmodSync(victim, 0o600);
  }
  // порядок: нечитаемое письмо с самым большим ts тоже задаёт нижнюю границу
  const { bus: b2 } = setup(t);
  addMember(b2, OLD);
  b2.now = () => T0;
  for (let i = 1; i <= 3; i += 1) await put(b2, letter(lid(i), OLD));
  const last = boxPath(b2, OLD, files(b2, OLD)[2]);
  try {
    chmodSync(last, 0o000);
    b2.now = () => T0 - 100_000;
    assert.deepEqual(await put(b2, letter(lid(9), OLD)), { ok: true });
  } finally {
    chmodSync(last, 0o600);
  }
  assert.deepEqual(files(b2, OLD).map((n) => Number(n.split('-')[0])), [T0, T0 + 1, T0 + 2, T0 + 3]);
  assert.deepEqual(peek(b2, OLD).letters.map((l) => l.id), [lid(1), lid(2), lid(3), lid(9)]);
});

test('ящик, который нельзя перечислить: peek журналирует, take, ack и put - ошибка, ничего не создано', async (t) => {
  if (!notRoot(t)) return;
  const { bus } = setup(t);
  addMember(bus, OLD);
  await put(bus, letter(lid(1), OLD));
  const dir = boxPath(bus, OLD);
  try {
    chmodSync(dir, 0o000);
    assert.deepEqual(peek(bus, OLD), { letters: [], remaining: 0 });
    const failed = journalLines(bus).filter((l) => l.ev === 'read-failed');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].path, join('mail', OLD));
    await assert.rejects(take(bus, OLD), /EACCES/);
    await assert.rejects(ack(bus, OLD, [lid(1)]), /EACCES/);
    await assert.rejects(put(bus, letter(lid(1), OLD)), /EACCES/);
    await assert.rejects(put(bus, letter(lid(2), OLD)), /EACCES/);
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal(files(bus, OLD).length, 1, 'дубликата нет');
  assert.deepEqual(peek(bus, OLD).letters.map((l) => l.id), [lid(1)]);
});

test('expect/ не перечислить: clear и removeMember не завершаются, повтор после возврата прав доводит до конца', async (t) => {
  if (!notRoot(t)) return;
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc });
  await put(bus, letter(lid(1), OLD));
  await expectReply(bus, {
    msgId: lid(2), owner: OLD, recipients: [THIRD], minutes: 10,
  });
  const dir = join(bus.dir, 'expect');
  try {
    chmodSync(dir, 0o000);
    await assert.rejects(reg(bus, { id: NEW, proc, reason: 'clear' }), /EACCES/);
    assert.equal('movedTo' in JSON.parse(readFileSync(memberPath(bus, OLD), 'utf8')), false, 'movedTo не записан');
    assert.deepEqual(dueExpects({ ...bus, now: () => T0 + DAY }, OLD), []);
    assert.equal(journalLines(bus).filter((l) => l.ev === 'read-failed' && l.path === 'expect').length, 1);
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal(readExp(bus, lid(2)).owner, OLD);
  await reg(bus, { id: NEW, proc, reason: 'clear' });
  assert.equal(readExp(bus, lid(2)).owner, NEW);
  assert.equal(JSON.parse(readFileSync(memberPath(bus, OLD), 'utf8')).movedTo, NEW);
  assert.equal(files(bus, NEW).length, 1);

  // удаление
  try {
    chmodSync(dir, 0o000);
    await assert.rejects(removeMember(bus, NEW), /EACCES/);
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal(existsSync(memberPath(bus, NEW)), true, 'запись осталась для повтора');
  assert.equal(existsSync(expectPath(bus, lid(2))), true);
  await removeMember(bus, NEW);
  assert.equal(existsSync(memberPath(bus, NEW)), false);
  assert.equal(existsSync(expectPath(bus, lid(2))), false);
});

test('moveExpect и removeOwned: одну нечитаемую запись (EACCES) пропускают с журналом, replied её не трогает', async (t) => {
  if (!notRoot(t)) return;
  const { bus } = setup(t);
  for (const [id, owner, rec2] of [[1, OLD, [THIRD]], [2, OLD, [THIRD]], [3, THIRD, [OLD]]]) {
    await expectReply(bus, {
      msgId: lid(id), owner, recipients: rec2, minutes: 10,
    });
  }
  const stuck = expectPath(bus, lid(2));
  try {
    chmodSync(stuck, 0o000);
    await moveExpect(bus, OLD, NEW);
    assert.equal(readExp(bus, lid(1)).owner, NEW);
    assert.deepEqual(readExp(bus, lid(3)).waiting, [{ ids: [OLD, NEW] }]);
    assert.equal(journalLines(bus).filter((l) => l.ev === 'read-failed' && l.path === join('expect', `${lid(2)}.json`)).length, 1);
    await removeOwned(bus, NEW);
    assert.equal(existsSync(expectPath(bus, lid(1))), false);
    assert.equal(existsSync(stuck), true);
    await replied(bus, letter(lid(20), THIRD, { from: { ...SENDER, id: THIRD }, replyTo: lid(2) }));
    assert.equal(existsSync(stuck), true, 'нечитаемое ожидание replied оставляет');
  } finally {
    chmodSync(stuck, 0o600);
  }
  assert.equal(readExp(bus, lid(2)).owner, OLD);
  assert.equal(readExp(bus, lid(2)).waiting.length, 1);
});

test('moveExpect и removeOwned: прочая ошибка чтения (ENXIO) - остальные обработаны, затем ошибка для повтора', async (t) => {
  const { bus } = setup(t);
  await expectReply(bus, {
    msgId: lid(1), owner: OLD, recipients: [THIRD], minutes: 10,
  });
  await expectReply(bus, {
    msgId: lid(3), owner: OLD, recipients: [THIRD], minutes: 10,
  });
  // Путь сокета не длиннее 108 байт, а TMPDIR бывает длиннее. Поэтому сокет создаёт дочерний процесс
  // по короткому имени из своего текущего каталога.
  const sock = expectPath(bus, lid(2));
  await withKids(async (kids) => {
    const server = kids(`
      import net from 'node:net';
      net.createServer()
        .on('error', (e) => { console.error(e.message); process.exit(1); })
        .listen(${JSON.stringify(basename(sock))}, () => console.log('listening'));`, { cwd: dirname(sock) });
    await server.line(1);
    await assert.rejects(moveExpect(bus, OLD, NEW), /ENXIO/);
    assert.equal(readExp(bus, lid(1)).owner, NEW, 'остальные уже обработаны');
    assert.equal(readExp(bus, lid(3)).owner, NEW);
    await assert.rejects(removeOwned(bus, NEW), /ENXIO/);
    assert.equal(existsSync(expectPath(bus, lid(1))), false);
    assert.equal(existsSync(expectPath(bus, lid(3))), false);
  });
});

test('replied из нескольких процессов одновременно: сняты все получатели, запись удалена', async (t) => {
  const { bus } = setup(t);
  const people = [0, 1, 2, 3, 4, 5].map((i) => `person-${i}-0000`);
  const msgs = Array.from({ length: 12 }, (_, i) => lid(i + 1));
  for (const msgId of msgs) {
    await expectReply(bus, {
      msgId, owner: OLD, recipients: people, minutes: 10,
    });
  }
  const results = await withKids(async (kids) => {
    const ks = people.map((id) => kids(`
      import { replied } from ${JSON.stringify(join(LIB, 'expect.mjs'))};
      const bus = { dir: ${JSON.stringify(bus.dir)}, now: Date.now };
      process.stdin.once('data', async () => {
        for (const m of ${JSON.stringify(msgs)}) {
          await replied(bus, { id: 'r-' + m, from: { id: ${JSON.stringify(id)}, tool: 'fake', name: 'x' }, to: ${JSON.stringify(OLD)}, ts: 1, replyTo: m, body: 'x' });
        }
        console.log('done');
        process.stdin.destroy();
      });
      console.log('ready');`, { stdin: true }));
    for (const k of ks) await k.line(1);
    for (const k of ks) k.p.stdin.write('go\n');
    return Promise.all(ks.map((k) => k.done));
  });
  for (const r of results) assert.equal(r.status, 0);
  const left = msgs.filter((m) => existsSync(expectPath(bus, m)));
  assert.deepEqual(left, [], 'потерянное обновление оставило получателя в waiting');
});

// I3: карантин только под блокировкой файла и после повторного чтения

test('peek не переименовывает битый файл, пока ящик занят; свободен - карантин и одна строка журнала', async (t) => {
  const { bus } = setup(t);
  writeLetter(bus, OLD, 1, lid(1));
  writeRaw(bus, OLD, `2-${lid(2)}.json`, '{обрыв');
  await withKids(async (kids) => {
    const holder = await holdLock(kids, bus.dir, `box-${OLD}`);
    for (let i = 0; i < 3; i += 1) assert.deepEqual(peek(bus, OLD).letters.map((l) => l.id), [lid(1)]);
    assert.deepEqual(badNames(bus, OLD), []);
    assert.equal(existsSync(boxPath(bus, OLD, `2-${lid(2)}.json`)), true);
    assert.deepEqual(journalLines(bus), [], 'занята блокировка: ни переименования, ни журнала');
    holder.p.kill('SIGKILL');
    await holder.done;
  });
  peek(bus, OLD);
  peek(bus, OLD);
  assert.deepEqual(badNames(bus, OLD), [`2-${lid(2)}.json.bad`]);
  assert.equal(journalLines(bus).filter((l) => l.ev === 'bad-file').length, 1);
});

test('dueExpects не переименовывает битую запись, пока занята блокировка expect', async (t) => {
  const { bus } = setup(t);
  mkdirSync(join(bus.dir, 'expect'), { recursive: true });
  writeFileSync(expectPath(bus, lid(1)), '{обрыв');
  await withKids(async (kids) => {
    const holder = await holdLock(kids, bus.dir, 'expect');
    assert.deepEqual(dueExpects(bus, OLD), []);
    assert.equal(existsSync(expectPath(bus, lid(1))), true);
    assert.deepEqual(journalLines(bus), []);
    holder.p.kill('SIGKILL');
    await holder.done;
  });
  dueExpects(bus, OLD);
  assert.equal(existsSync(expectPath(bus, lid(1))), false);
  assert.equal(readdirSync(join(bus.dir, 'expect')).filter((n) => n.endsWith('.bad')).length, 1);
  assert.equal(journalLines(bus).filter((l) => l.ev === 'bad-file').length, 1);
});

test('readChecked: файл, подменённый целым до взятия блокировки, не переименовывается; исчезнувший - тихо', (t) => {
  const { bus } = setup(t);
  const file = boxPath(bus, OLD, `5-${lid(1)}.json`);
  mkdirSync(boxPath(bus, OLD), { recursive: true });
  const good = { ...letter(lid(1), OLD), ts: 5 };
  const shape = (v) => v.id === lid(1) && v.body === 'текст';
  // 1. между первым чтением и блокировкой файл заменили целым письмом
  writeFileSync(file, JSON.stringify({ id: 'не то' }));
  let calls = 0;
  const r = readChecked(bus, file, (v) => {
    calls += 1;
    if (calls === 1) { writeJson(file, good); return false; }
    return shape(v);
  }, `box-${OLD}`);
  assert.equal(r.ok, true);
  assert.equal(r.value.id, lid(1));
  assert.equal(existsSync(file), true);
  assert.deepEqual(badNames(bus, OLD), []);
  assert.deepEqual(journalLines(bus), []);
  // 2. файл исчез
  writeFileSync(file, JSON.stringify({ id: 'не то' }));
  const gone = readChecked(bus, file, () => { rmSync(file); return false; }, `box-${OLD}`);
  assert.deepEqual(gone, { ok: false, why: 'gone' });
  assert.deepEqual(journalLines(bus), []);
  // 3. всё ещё битый - переименован, одна строка
  writeFileSync(file, JSON.stringify({ id: 'не то' }));
  assert.equal(readChecked(bus, file, shape, `box-${OLD}`).ok, false);
  assert.deepEqual(badNames(bus, OLD), [`5-${lid(1)}.json.bad`]);
  assert.equal(journalLines(bus).length, 1);
  // 4. вызывающий уже держит блокировку: переименует сразу
  writeFileSync(file, '{');
  assert.equal(readChecked(bus, file, shape, HELD).ok, false);
  assert.equal(badNames(bus, OLD).length, 2);
  // 5. способ блокировки обязателен
  assert.throws(() => readChecked(bus, file, shape), /lock/);
});

test('сбой tryLock (нет flock): peek и dueExpects не падают, одна строка журнала, файл на месте', (t) => {
  const { bus } = setup(t);
  writeLetter(bus, OLD, 1, lid(1));
  writeRaw(bus, OLD, `2-${lid(2)}.json`, '{обрыв');
  mkdirSync(join(bus.dir, 'expect'), { recursive: true });
  writeFileSync(expectPath(bus, lid(3)), '{обрыв');
  const saved = process.env.PATH;
  try {
    process.env.PATH = '/nonexistent-dir';
    assert.deepEqual(peek(bus, OLD).letters.map((l) => l.id), [lid(1)]);
    assert.equal(journalLines(bus).filter((l) => l.ev === 'lock-failed').length, 1);
    assert.deepEqual(dueExpects(bus, OLD), []);
    assert.equal(journalLines(bus).filter((l) => l.ev === 'lock-failed').length, 2);
  } finally {
    process.env.PATH = saved;
  }
  assert.equal(existsSync(boxPath(bus, OLD, `2-${lid(2)}.json`)), true);
  assert.equal(existsSync(expectPath(bus, lid(3))), true);
  assert.equal(journalLines(bus).some((l) => l.ev === 'bad-file'), false);
});

test('moveBox: битый файл в старом ящике переезжает вместе с остальными, целое письмо после него не остаётся', async (t) => {
  const { bus } = setup(t);
  writeRaw(bus, OLD, `5-${lid(1)}.json`, '{обрыв');
  writeLetter(bus, OLD, 6, lid(2));
  writeLetter(bus, NEW, 1, lid(3));
  await moveBox(bus, OLD, NEW);
  assert.equal(existsSync(boxPath(bus, OLD)), false);
  assert.deepEqual(peek(bus, NEW).letters.map((l) => l.id), [lid(3), lid(2)]);
  assert.deepEqual(badNames(bus, NEW), [`5-${lid(1)}.json.bad`]);
});

// ---------- раунд исправлений 2: учёт нечитаемых и пропавших писем в put ----------

test('нечитаемое письмо входит в счёт: 255 целых и одно нечитаемое - ящик полон', async (t) => {
  if (!notRoot(t)) return;
  const { bus } = setup(t);
  addMember(bus, OLD);
  for (let i = 0; i < 256; i += 1) await put(bus, letter(lid(i), OLD));
  const victim = boxPath(bus, OLD, files(bus, OLD)[100]);
  try {
    chmodSync(victim, 0o000);
    assert.deepEqual(await put(bus, letter(lid(900), OLD)), { ok: false, reason: 'mailbox full' });
  } finally {
    chmodSync(victim, 0o600);
  }
  assert.equal(files(bus, OLD).length, 256);
});

test('нечитаемое письмо в байтах: берётся размер файла, а не предел письма и не ноль', async (t) => {
  if (!notRoot(t)) return;
  const { bus } = setup(t);
  addMember(bus, OLD);
  bus.now = () => T0;
  for (let i = 0; i < 15; i += 1) await put(bus, letter(lid(i), OLD, { body: 'x'.repeat(65536) }));
  await put(bus, letter(lid(15), OLD, { body: 'x'.repeat(40000) }));
  const victim = boxPath(bus, OLD, files(bus, OLD)[15]);
  const real = statSync(victim).size;
  assert.ok(real > 40000 && real < 41000);
  const room = 1048576 - 15 * 65536 - real; // сколько осталось, если считать по настоящему размеру
  try {
    chmodSync(victim, 0o000);
    // по настоящему размеру влезает, по пределу письма (65536) - нет
    assert.deepEqual(await put(bus, letter(lid(20), OLD, { body: 'x'.repeat(room - 400) })), { ok: true });
    // а сверх остатка уже нет: нечитаемое письмо не считается нулевым
    assert.deepEqual(await put(bus, letter(lid(21), OLD, { body: 'x'.repeat(600) })), { ok: false, reason: 'mailbox full' });
  } finally {
    chmodSync(victim, 0o600);
  }
});

test('нечитаемое письмо, у которого не узнать размер (stat тоже отказал): считается как 65536', async (t) => {
  if (!notRoot(t)) return;
  const { bus } = setup(t);
  addMember(bus, OLD);
  for (let i = 0; i < 16; i += 1) await put(bus, letter(lid(i), OLD, { body: 'x' }));
  const dir = boxPath(bus, OLD);
  try {
    // читать список можно, а читать и stat-ить файлы внутри - нет (нет права x)
    chmodSync(dir, 0o600);
    assert.deepEqual(await put(bus, letter(lid(50), OLD, { body: 'x' })), { ok: false, reason: 'mailbox full' });
    assert.equal(journalLines(bus).filter((l) => l.ev === 'read-failed').length, 16);
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal(files(bus, OLD).length, 16);
});

test('пропавшее при чтении письмо (висячая ссылка) не считается: ни дубля id, ни ts, ни места', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  bus.now = () => T0;
  mkdirSync(boxPath(bus, OLD), { recursive: true });
  symlinkSync(join(bus.dir, 'нет-такого-файла'), boxPath(bus, OLD, `${T0 + 1000}-${lid(1)}.json`));
  // тот же id: письмо должно лечь, а не считаться уже лежащим
  assert.deepEqual(await put(bus, letter(lid(1), OLD)), { ok: true });
  assert.deepEqual(peek(bus, OLD).letters.map((l) => l.id), [lid(1)]);
  assert.deepEqual(files(bus, OLD).filter((n) => !n.startsWith(`${T0 + 1000}-`)), [`${T0}-${lid(1)}.json`], 'ts не отсчитан от пропавшего');
  // и место: 255 целых плюс висячая ссылка не мешают 256-му письму
  const { bus: b2 } = setup(t);
  addMember(b2, OLD);
  for (let i = 0; i < 255; i += 1) await put(b2, letter(lid(i), OLD));
  symlinkSync(join(b2.dir, 'нет-такого-файла'), boxPath(b2, OLD, `1-${lid(900)}.json`));
  assert.deepEqual(await put(b2, letter(lid(901), OLD)), { ok: true });
  assert.equal(peek(b2, OLD, 32).letters.length, 32);
});

test('письмо, пропавшее между отказом чтения и stat, не считается: ни дубля id, ни ts', async (t) => {
  if (!notRoot(t)) return;
  const { bus } = setup(t);
  addMember(bus, OLD);
  bus.now = () => T0;
  for (let i = 1; i <= 3; i += 1) await put(bus, letter(lid(i), OLD));
  const victim = boxPath(bus, OLD, files(bus, OLD)[2]);
  chmodSync(victim, 0o000);
  let deleted = false;
  // Журнал берёт время сразу после отказа чтения и до stat: в этот момент письмо подтверждает другой процесс.
  bus.now = () => {
    if (!deleted) { deleted = true; unlinkSync(victim); }
    return T0;
  };
  try {
    assert.deepEqual(await put(bus, letter(lid(3), OLD)), { ok: true }, 'тот же id: письмо должно лечь заново');
  } finally {
    try { chmodSync(victim, 0o600); } catch { /* уже нет */ }
  }
  assert.equal(deleted, true);
  assert.equal(journalLines(bus).filter((l) => l.ev === 'read-failed').length, 1, 'отказ чтения был');
  assert.deepEqual(files(bus, OLD).map((n) => Number(n.split('-')[0])), [T0, T0 + 1, T0 + 2], 'ts идёт после оставшихся, а не после пропавшего');
  assert.deepEqual(peek(bus, OLD).letters.map((l) => l.id), [lid(1), lid(2), lid(3)]);
});

test('файл, только что ушедший в .bad, не считается: тот же id ложится целым, ts не отсчитан от него', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  bus.now = () => T0;
  writeRaw(bus, OLD, `${T0 + 500}-${lid(1)}.json`, '{обрыв');
  assert.deepEqual(await put(bus, letter(lid(1), OLD)), { ok: true });
  assert.deepEqual(files(bus, OLD).sort(), [`${T0 + 500}-${lid(1)}.json.bad`, `${T0}-${lid(1)}.json`].sort());
  assert.deepEqual(peek(bus, OLD).letters.map((l) => l.id), [lid(1)]);
  assert.equal(journalLines(bus).filter((l) => l.ev === 'bad-file').length, 1);
  // и в счёт не входит: 255 целых и один битый не мешают
  const { bus: b2 } = setup(t);
  addMember(b2, OLD);
  for (let i = 0; i < 255; i += 1) await put(b2, letter(lid(i), OLD));
  writeRaw(b2, OLD, `1-${lid(900)}.json`, '{обрыв');
  assert.deepEqual(await put(b2, letter(lid(901), OLD)), { ok: true });
});

// ---------- копии одного письма и конфликты id ----------

const acked = (bus) => journalLines(bus).filter((l) => l.ev === 'ack').map((l) => [l.msgId, l.to]);
const conflicts = (bus) => journalLines(bus).filter((l) => l.ev === 'id-conflict');
// Содержимое ящика: имя файла -> письмо.
const box = (bus, id) => Object.fromEntries(files(bus, id).map((n) => [n, readLetter(bus, id, n)]));

test('moveBox: копии с разным to остаются обе, ts и имена прежние; повтор ничего не меняет', async (t) => {
  const { bus } = setup(t);
  writeLetter(bus, OLD, 10, lid(1));
  writeLetter(bus, OLD, 20, lid(2));
  writeLetter(bus, NEW, 15, lid(1));
  await moveBox(bus, OLD, NEW);
  assert.deepEqual(Object.entries(box(bus, NEW)).map(([n, l]) => [n, l.to, l.ts]), [
    [`10-${lid(1)}.json`, OLD, 10], [`15-${lid(1)}.json`, NEW, 15], [`20-${lid(2)}.json`, OLD, 20],
  ]);
  assert.equal(existsSync(boxPath(bus, OLD)), false);
  const before = box(bus, NEW);
  await moveBox(bus, OLD, NEW);
  mkdirSync(boxPath(bus, OLD));
  await moveBox(bus, OLD, NEW);
  assert.deepEqual(box(bus, NEW), before);
});

test('moveBox: имя занято другой копией - следующий свободный ts в имени и внутри письма, остальные не тронуты', async (t) => {
  const { bus } = setup(t);
  writeLetter(bus, OLD, 5, lid(1));
  writeLetter(bus, OLD, 9, lid(3));
  // Несколько занятых ts подряд; у другого письма ts 8 занят, но это не мешает.
  for (const [ts, to] of [[5, NEW], [6, THIRD], [7, SENDER.id]]) writeLetter(bus, NEW, ts, lid(1), { to });
  writeLetter(bus, NEW, 8, lid(2));
  const before = box(bus, NEW);
  await moveBox(bus, OLD, NEW);
  const after = box(bus, NEW);
  assert.deepEqual(after[`8-${lid(1)}.json`], { ...letter(lid(1), OLD), ts: 8 });
  assert.deepEqual(after[`9-${lid(3)}.json`], { ...letter(lid(3), OLD), ts: 9 });
  assert.equal(Object.keys(after).length, 6);
  for (const name of Object.keys(before)) assert.deepEqual(after[name], before[name], name);
  assert.equal(existsSync(boxPath(bus, OLD)), false);
  assert.equal(statSync(boxPath(bus, NEW, `8-${lid(1)}.json`)).mode & 0o777, 0o600);
});

test('moveBox: сбой между записью копии с новым ts и удалением источника - повтор только убирает источник', async (t) => {
  if (!notRoot(t)) return;
  const { bus } = setup(t);
  writeLetter(bus, OLD, 5, lid(1));
  writeLetter(bus, NEW, 5, lid(1));
  const src = boxPath(bus, OLD);
  const dst = boxPath(bus, NEW);
  // Новый файл не записать: источник цел.
  chmodSync(dst, 0o500);
  try { await assert.rejects(moveBox(bus, OLD, NEW), /EACCES/); } finally { chmodSync(dst, 0o700); }
  assert.deepEqual(box(bus, OLD), { [`5-${lid(1)}.json`]: { ...letter(lid(1), OLD), ts: 5 } });
  assert.deepEqual(files(bus, NEW), [`5-${lid(1)}.json`]);
  // Новый файл записан, а источник не удалить.
  chmodSync(src, 0o500);
  try { await assert.rejects(moveBox(bus, OLD, NEW), /EACCES/); } finally { chmodSync(src, 0o700); }
  assert.deepEqual(files(bus, OLD), [`5-${lid(1)}.json`]);
  assert.deepEqual(files(bus, NEW), [`5-${lid(1)}.json`, `6-${lid(1)}.json`]);
  const before = box(bus, NEW);
  await moveBox(bus, OLD, NEW);
  assert.deepEqual(box(bus, NEW), before);
  assert.equal(existsSync(src), false);
});

test('moveBox: нечитаемый файл с тем же id - ошибка, источник цел; но если та же копия читается, источник просто убран', async (t) => {
  if (!notRoot(t)) return;
  const { bus } = setup(t);
  writeLetter(bus, OLD, 5, lid(1));
  writeLetter(bus, NEW, 5, lid(1));
  writeLetter(bus, NEW, 6, lid(1), { to: THIRD });
  const locked = boxPath(bus, NEW, `6-${lid(1)}.json`);
  const before = [files(bus, OLD), files(bus, NEW)];
  chmodSync(locked, 0o000);
  try {
    await assert.rejects(moveBox(bus, OLD, NEW), /unreadable/);
    assert.deepEqual([files(bus, OLD), files(bus, NEW)], before);
    writeLetter(bus, NEW, 7, lid(1), { to: OLD });
    await moveBox(bus, OLD, NEW);
    assert.equal(existsSync(boxPath(bus, OLD)), false);
    assert.deepEqual(files(bus, NEW), [5, 6, 7].map((ts) => `${ts}-${lid(1)}.json`));
  } finally {
    chmodSync(locked, 0o600);
  }
});

test('moveBox: новый ts копии - безопасное целое: 2^53-1 можно, больше - ошибка, ничего не изменилось', async (t) => {
  const max = Number.MAX_SAFE_INTEGER;
  const a = setup(t).bus;
  writeLetter(a, OLD, max - 1, lid(1));
  writeLetter(a, NEW, max - 1, lid(1));
  await moveBox(a, OLD, NEW);
  assert.deepEqual(files(a, NEW), [`${max - 1}-${lid(1)}.json`, `${max}-${lid(1)}.json`]);
  assert.equal(readLetter(a, NEW, `${max}-${lid(1)}.json`).ts, max);
  assert.equal(readLetter(a, NEW, `${max}-${lid(1)}.json`).to, OLD);
  assert.deepEqual(findLetter(a, { id: lid(1), to: OLD }, [NEW]), { boxes: [NEW], unknown: false });
  // peek видит обе копии как одно письмо, и take забирает обе.
  assert.deepEqual(peek(a, NEW).letters.map((l) => [l.id, l.ts]), [[lid(1), max - 1]]);
  await ack(a, NEW, [lid(1)]);
  writeLetter(a, NEW, max, lid(1), { to: OLD });
  assert.deepEqual(peek(a, NEW).letters.map((l) => [l.id, l.ts, l.to]), [[lid(1), max, OLD]]);

  for (const name of [String(max), '9999999999999999']) {
    const { bus } = setup(t);
    writeRaw(bus, OLD, `${name}-${lid(1)}.json`, JSON.stringify({ ...letter(lid(1), OLD), ts: Number(name) }));
    writeRaw(bus, NEW, `${name}-${lid(1)}.json`, JSON.stringify({ ...letter(lid(1), NEW), ts: Number(name) }));
    const before = [box(bus, OLD), box(bus, NEW)];
    await assert.rejects(moveBox(bus, OLD, NEW), /ts/, name);
    assert.deepEqual([box(bus, OLD), box(bus, NEW)], before, name);
  }
});

test('moveBox: разные письма с одним id остаются оба, перенос идёт дальше; отличие в любом поле - это конфликт', async (t) => {
  const changes = {
    body: { body: 'другой текст' },
    replyTo: { replyTo: lid(9) },
    'from.name': { from: { ...SENDER, name: 'другое имя' } },
    'поле внутри from': { from: { ...SENDER, extra: 1 } },
    notice: { from: null, notice: true },
  };
  for (const [what, over] of Object.entries(changes)) {
    const { bus } = setup(t);
    writeLetter(bus, OLD, 5, lid(1), { to: NEW });
    writeLetter(bus, OLD, 7, lid(2));
    writeLetter(bus, NEW, 5, lid(1), over);
    await moveBox(bus, OLD, NEW);
    assert.equal(existsSync(boxPath(bus, OLD)), false, what);
    assert.deepEqual(files(bus, NEW), [`5-${lid(1)}.json`, `6-${lid(1)}.json`, `7-${lid(2)}.json`], what);
    assert.equal(readLetter(bus, NEW, `6-${lid(1)}.json`).body, 'текст', what);
    assert.deepEqual(peek(bus, NEW).letters.map((l) => l.id), [lid(2)], what);
  }
  // Порядок полей в from роли не играет: это копия.
  const { bus } = setup(t);
  writeLetter(bus, NEW, 5, lid(1));
  writeLetter(bus, NEW, 6, lid(1), { to: OLD, from: { name: SENDER.name, tool: SENDER.tool, id: SENDER.id } });
  assert.deepEqual(peek(bus, NEW), { letters: [readLetter(bus, NEW, `5-${lid(1)}.json`)], remaining: 0 });
});

test('moveBox: нечитаемый источник не теряется: свободное имя - переехал как есть, занятое - ошибка', async (t) => {
  if (!notRoot(t)) return;
  const { bus } = setup(t);
  writeLetter(bus, OLD, 5, lid(1));
  writeLetter(bus, NEW, 6, lid(1));
  chmodSync(boxPath(bus, OLD, `5-${lid(1)}.json`), 0o000);
  await moveBox(bus, OLD, NEW);
  chmodSync(boxPath(bus, NEW, `5-${lid(1)}.json`), 0o600);
  assert.deepEqual(Object.values(box(bus, NEW)).map((l) => [l.ts, l.to]), [[5, OLD], [6, NEW]]);

  writeLetter(bus, OLD, 6, lid(1), { to: THIRD });
  const src = boxPath(bus, OLD, `6-${lid(1)}.json`);
  chmodSync(src, 0o000);
  try { await assert.rejects(moveBox(bus, OLD, NEW), /unreadable/); } finally { chmodSync(src, 0o600); }
  assert.equal(readLetter(bus, OLD, `6-${lid(1)}.json`).to, THIRD);
  assert.equal(files(bus, NEW).length, 2);
});

test('группа копий стоит на месте самой ранней; peek и take считают её за одно письмо', async (t) => {
  const { bus } = setup(t);
  writeLetter(bus, NEW, 20, lid(2));
  writeLetter(bus, NEW, 30, lid(1));
  writeLetter(bus, NEW, 10, lid(1), { to: OLD });
  writeLetter(bus, NEW, 40, lid(3));
  const first = readLetter(bus, NEW, `10-${lid(1)}.json`);
  const at = (...args) => { const r = peek(bus, NEW, ...args); return [r.letters.map((l) => [l.id, l.ts]), r.remaining]; };
  assert.deepEqual(at(), [[[lid(1), 10], [lid(2), 20], [lid(3), 40]], 0]);
  assert.deepEqual(at(1), [[[lid(1), 10]], 2]);
  assert.deepEqual(await take(bus, NEW, 1), { letters: [first], remaining: 2 });
  assert.deepEqual(files(bus, NEW), [`20-${lid(2)}.json`, `40-${lid(3)}.json`]);
  assert.deepEqual(acked(bus), [[lid(1), NEW], [lid(1), NEW]]);
  assert.deepEqual((await take(bus, NEW)).letters.map((l) => l.id), [lid(2), lid(3)]);
});

test('граница пачки: группа не делится, даже если её поздняя копия попала бы в следующую пачку', async (t) => {
  const { bus } = setup(t);
  for (let i = 1; i <= 34; i += 1) writeLetter(bus, NEW, i * 10, lid(i));
  writeLetter(bus, NEW, 5000, lid(32), { to: OLD }); // поздняя копия последнего письма пачки
  writeLetter(bus, NEW, 5001, lid(1), { to: OLD }); // и первого: в счёт пачки копии не идут
  const p = peek(bus, NEW);
  assert.deepEqual(p.letters.map((l) => l.id), Array.from({ length: 32 }, (_, i) => lid(i + 1)));
  assert.equal(p.remaining, 2);
  const got = await take(bus, NEW);
  assert.deepEqual([got.letters.map((l) => l.id), got.remaining], [p.letters.map((l) => l.id), 2]);
  assert.deepEqual(files(bus, NEW), [`330-${lid(33)}.json`, `340-${lid(34)}.json`]);
  const rest = await take(bus, NEW);
  assert.deepEqual([rest.letters.map((l) => l.id), rest.remaining], [[lid(33), lid(34)], 0]);
});

test('в пределах ящика считается каждая копия, и письмо конфликта тоже', async (t) => {
  const { bus } = setup(t);
  addMember(bus, NEW);
  for (let i = 1; i <= 253; i += 1) writeLetter(bus, NEW, i, lid(i));
  writeLetter(bus, NEW, 1000, lid(1), { to: OLD });
  writeLetter(bus, NEW, 1001, lid(2), { to: NEW, body: 'другое' });
  assert.deepEqual(await put(bus, letter(lid(900), NEW)), { ok: true });
  assert.deepEqual(await put(bus, letter(lid(901), NEW)), { ok: false, reason: 'mailbox full' });

  const b = setup(t).bus;
  addMember(b, NEW);
  const big = 'x'.repeat(LIMITS.body);
  for (let i = 0; i < 8; i += 1) {
    writeLetter(b, NEW, 10 + i, lid(1), { to: `person-${i}`, body: big });
    writeLetter(b, NEW, 50 + i, lid(2), { body: `${i}${big.slice(1)}` });
  }
  assert.deepEqual(await put(b, letter(lid(3), NEW, { body: 'x' })), { ok: false, reason: 'mailbox full' });
});

test('take: удалил часть копий и упал - письмо всё равно в ответе; не удалил ни одной - нет', async (t) => {
  if (!notRoot(t)) return;
  // Время берёт строка журнала об ack, то есть сразу после удаления очередного файла.
  for (const [closeAfter, letters, left] of [[1, [lid(1)], 4], [2, [lid(1)], 3], [3, [lid(1), lid(2)], 2]]) {
    const { bus } = setup(t);
    const dir = boxPath(bus, NEW);
    for (const [ts, id, to] of [[1, 1, NEW], [2, 1, OLD], [3, 2, NEW], [4, 2, OLD], [5, 3, NEW]]) writeLetter(bus, NEW, ts, lid(id), { to });
    let count = 0;
    bus.now = () => { count += 1; if (count === closeAfter) chmodSync(dir, 0o500); return T0; };
    let r;
    try { r = await take(bus, NEW); } finally { chmodSync(dir, 0o700); }
    assert.deepEqual(r.letters.map((l) => l.id), letters, String(closeAfter));
    assert.equal(files(bus, NEW).length, left, String(closeAfter));
    // Группа, от которой осталась хоть одна копия, ещё лежит в ящике.
    assert.equal(r.remaining, new Set(files(bus, NEW).map((n) => n.split('-').slice(1).join('-'))).size, String(closeAfter));
    assert.equal(journalLines(bus).filter((l) => l.ev === 'take-failed').length, 1);
    bus.now = () => T0;
    const again = (await take(bus, NEW)).letters.map((l) => l.id);
    assert.deepEqual([...new Set([...letters, ...again])], [lid(1), lid(2), lid(3)], 'ничего не потеряно');
  }
});

// Ящик из писем [ts, номер, to]; свой id - NEW. afterAck(n) вызывается после n-го удалённого файла.
function takeBox(t, list, afterAck = () => {}) {
  const { bus } = setup(t);
  for (const [ts, n, to = NEW] of list) writeLetter(bus, NEW, ts, lid(n), { to });
  let count = 0;
  bus.now = () => { count += 1; afterAck(count, boxPath(bus, NEW)); return T0; };
  return bus;
}
const THREE = [[1, 1], [2, 2], [3, 3]];
const takenBy = (r) => [r.letters.map((l) => l.id), r.remaining];
const failures = (bus) => journalLines(bus).filter((l) => l.ev === 'take-failed');
const opened = async (dir, fn) => { try { return await fn(); } finally { chmodSync(dir, 0o700); } };

test('take: первое письмо не удалить - исключение при любом limit, все письма на месте, потом они выдаются', async (t) => {
  if (!notRoot(t)) return;
  for (const limit of [undefined, 1, 2, 32]) {
    for (const list of [THREE, [[1, 1], [2, 1, OLD], [3, 2]], [[1, 1]]]) {
      const bus = takeBox(t, list);
      const before = box(bus, NEW);
      chmodSync(boxPath(bus, NEW), 0o500);
      await opened(boxPath(bus, NEW), () => assert.rejects(take(bus, NEW, limit), { code: 'EACCES' }));
      assert.deepEqual(box(bus, NEW), before);
      assert.deepEqual(failures(bus), [{
        t: T0, ev: 'take-failed', box: NEW, code: 'EACCES',
      }]);
      assert.equal(journalLines(bus).some((l) => l.ev === 'ack'), false);
      assert.equal(peek(bus, NEW).letters.length, new Set(list.map(([, n]) => n)).size);
      assert.deepEqual(takenBy(await take(bus, NEW)), [[...new Set(list.map(([, n]) => lid(n)))], 0]);
    }
  }
});

test('take: второе или последнее письмо не удалить - в ответе только удалённые, remaining считает остальные', async (t) => {
  if (!notRoot(t)) return;
  for (const [closeAfter, limit, taken, remaining] of [
    [1, undefined, [1], 2], [2, undefined, [1, 2], 1], [1, 2, [1], 2],
    [2, 2, [1, 2], 1], // limit выбран раньше ошибки: её и не было
  ]) {
    const bus = takeBox(t, THREE, (n, dir) => { if (n === closeAfter) chmodSync(dir, 0o500); });
    const r = await opened(boxPath(bus, NEW), () => take(bus, NEW, limit));
    assert.deepEqual(takenBy(r), [taken.map(lid), remaining]);
    assert.equal(files(bus, NEW).length, remaining);
    assert.equal(failures(bus).length, limit === taken.length ? 0 : 1);
    bus.now = () => T0;
    assert.equal((await take(bus, NEW)).letters.length, remaining);
  }
});

test('take: вторая копия первой группы не удалилась - письмо в ответе и в remaining, исключения нет', async (t) => {
  if (!notRoot(t)) return;
  for (const limit of [undefined, 1]) {
    const bus = takeBox(t, [[1, 1], [2, 1, OLD], [3, 2]], (n, dir) => { if (n === 1) chmodSync(dir, 0o500); });
    const r = await opened(boxPath(bus, NEW), () => take(bus, NEW, limit));
    assert.deepEqual(takenBy(r), [[lid(1)], 2]);
    assert.deepEqual(files(bus, NEW), [`2-${lid(1)}.json`, `3-${lid(2)}.json`]);
    assert.equal(failures(bus).length, 1);
  }
});

// Файлы пропадают между чтением ящика и удалением. Пара разных писем с одним id (конфликт) даёт строку
// журнала, когда ящик уже прочитан целиком, а now зовёт именно журнал.
function takeAfter(t, list, change) {
  const bus = takeBox(t, list);
  writeLetter(bus, NEW, 100, lid(99));
  writeLetter(bus, NEW, 101, lid(99), { body: 'другое письмо' });
  let done = false;
  bus.now = () => {
    if (!done) {
      done = true;
      change((name) => unlinkSync(boxPath(bus, NEW, name)), boxPath(bus, NEW));
    }
    return T0;
  };
  return { bus, changed: () => done };
}

test('take: файл уже пропал (ENOENT) - не ошибка: группа с одной копией выдана, пропавшая целиком - нет, следующие берутся', async (t) => {
  const PAIR = [[1, 1], [2, 1, OLD], [3, 2], [4, 3]];
  const first = [`1-${lid(1)}.json`];
  const both = [...first, `2-${lid(1)}.json`];
  for (const [gone, limit, taken, remaining] of [
    [first, undefined, [1, 2, 3], 0],
    [first, 1, [1], 2],
    [both, undefined, [2, 3], 0],
    [both, 1, [2], 1], // пропавшее письмо место в limit не занимает
    [both, 2, [2, 3], 0],
    [both, 0, [], 3], // ящик не трогали: о пропаже take не узнал
    [[...both, `3-${lid(2)}.json`, `4-${lid(3)}.json`], undefined, [], 0],
  ]) {
    const { bus, changed } = takeAfter(t, PAIR, (drop) => gone.forEach(drop));
    const r = await take(bus, NEW, limit);
    const label = `${gone.length} ${limit}`;
    assert.equal(changed(), true);
    assert.deepEqual(takenBy(r), [taken.map(lid), remaining], label);
    assert.deepEqual(failures(bus), [], label);
    // Строка ack только у файлов, которые удалил сам take.
    const acked = journalLines(bus).filter((l) => l.ev === 'ack').map((l) => l.msgId);
    assert.deepEqual(acked, taken.map(lid), label);
  }
});

test('take: первая группа пропала, а следующую не удалить - исключение, письма на месте', async (t) => {
  if (!notRoot(t)) return;
  for (const limit of [undefined, 1]) {
    const { bus } = takeAfter(t, THREE, (drop, dir) => { drop(`1-${lid(1)}.json`); chmodSync(dir, 0o500); });
    await opened(boxPath(bus, NEW), () => assert.rejects(take(bus, NEW, limit), { code: 'EACCES' }));
    assert.deepEqual(peek(bus, NEW).letters.map((l) => l.id), [lid(2), lid(3)]);
    assert.deepEqual(takenBy(await take(bus, NEW)), [[lid(2), lid(3)], 0]);
  }
});

test('take: пустой ящик, ящика нет и limit 0 - не ошибка, даже если удалить ничего нельзя', async (t) => {
  const { bus: empty } = setup(t);
  assert.deepEqual(await take(empty, NEW), { letters: [], remaining: 0 });
  mkdirSync(boxPath(empty, NEW), { recursive: true });
  assert.deepEqual(await take(empty, NEW), { letters: [], remaining: 0 });
  const bus = takeBox(t, THREE);
  chmodSync(boxPath(bus, NEW), 0o500);
  await opened(boxPath(bus, NEW), async () => {
    for (const limit of [0, -1]) assert.deepEqual(await take(bus, NEW, limit), { letters: [], remaining: 3 }, String(limit));
  });
  assert.deepEqual([files(bus, NEW).length, failures(bus)], [3, []]);
});

test('take: два вызова сразу - каждое письмо у одного; если удалить нельзя, оба бросают, и письма на месте', async (t) => {
  const bus = takeBox(t, [...THREE, [4, 4], [5, 4, OLD], [6, 5]]);
  const pair = await soon(Promise.all([take(bus, NEW, 3), take(bus, NEW, 3)]));
  assert.deepEqual(pair.flatMap((r) => r.letters.map((l) => l.id)).sort(), [1, 2, 3, 4, 5].map(lid));
  assert.deepEqual(pair.map((r) => r.remaining).sort(), [0, 2]);
  assert.deepEqual(files(bus, NEW), []);
  if (process.getuid?.() === 0) return;
  const stuck = takeBox(t, THREE);
  chmodSync(boxPath(stuck, NEW), 0o500);
  const both = await opened(boxPath(stuck, NEW), () => soon(Promise.allSettled([take(stuck, NEW), take(stuck, NEW)])));
  assert.deepEqual(both.map((r) => r.reason?.code), ['EACCES', 'EACCES']);
  assert.equal(files(stuck, NEW).length, 3);
});

test('take и peek: нечитаемая копия не мешает читаемой и остаётся в ящике', async (t) => {
  if (!notRoot(t)) return;
  const { bus } = setup(t);
  writeLetter(bus, NEW, 1, lid(1), { to: OLD });
  writeLetter(bus, NEW, 2, lid(1));
  const locked = boxPath(bus, NEW, `1-${lid(1)}.json`);
  chmodSync(locked, 0o000);
  try {
    assert.deepEqual(peek(bus, NEW).letters.map((l) => l.to), [NEW]);
    assert.deepEqual((await take(bus, NEW)).letters.map((l) => l.to), [NEW]);
    assert.deepEqual(files(bus, NEW), [`1-${lid(1)}.json`]);
  } finally {
    chmodSync(locked, 0o600);
  }
});

test('put: то же письмо - это id и to; нечитаемый файл с этим id считается повтором; смотрим все файлы', async (t) => {
  const { bus } = setup(t);
  addMember(bus, NEW);
  bus.now = () => T0;
  writeLetter(bus, NEW, 5, lid(1), { to: OLD });
  writeLetter(bus, NEW, 6, lid(1), { to: THIRD });
  assert.deepEqual(await put(bus, letter(lid(1), NEW)), { ok: true });
  assert.deepEqual(files(bus, NEW), [`${T0}-${lid(1)}.json`, `5-${lid(1)}.json`, `6-${lid(1)}.json`]);
  assert.equal(readLetter(bus, NEW, `${T0}-${lid(1)}.json`).to, NEW);
  // Своя копия теперь последняя по порядку, а перед ней чужие.
  assert.deepEqual(await put(bus, letter(lid(1), NEW)), { ok: true });
  assert.equal(files(bus, NEW).length, 3);
  if (!notRoot(t)) return;
  writeLetter(bus, NEW, 7, lid(2), { to: OLD });
  writeLetter(bus, NEW, 8, lid(2), { to: THIRD });
  const locked = boxPath(bus, NEW, `8-${lid(2)}.json`);
  chmodSync(locked, 0o000);
  try {
    assert.deepEqual(await put(bus, letter(lid(2), NEW)), { ok: true });
    assert.equal(files(bus, NEW).length, 5);
  } finally {
    chmodSync(locked, 0o600);
  }
});

test('ack по id: удаляет все копии, id в ответе один раз, строка журнала на каждый файл', async (t) => {
  const { bus } = setup(t);
  writeLetter(bus, NEW, 1, lid(1));
  writeLetter(bus, NEW, 2, lid(1), { to: OLD });
  writeLetter(bus, NEW, 3, lid(2));
  writeLetter(bus, NEW, 4, lid(3));
  assert.deepEqual(await ack(bus, NEW, [lid(1), lid(2), lid(1), lid(9)]), [lid(1), lid(2)]);
  assert.deepEqual(files(bus, NEW), [`4-${lid(3)}.json`]);
  assert.deepEqual(acked(bus), [[lid(1), NEW], [lid(1), NEW], [lid(2), NEW]]);
  // Файл с таким id один: читать его незачем, даже если он битый.
  writeRaw(bus, NEW, `5-${lid(4)}.json`, '{обрыв');
  assert.deepEqual(await ack(bus, NEW, [lid(4)]), [lid(4)]);
  assert.deepEqual(files(bus, NEW), [`4-${lid(3)}.json`]);
});

test('ack по id: конфликт или нечитаемая копия среди нескольких - ошибка, не удалено ничего, и другие id тоже', async (t) => {
  const { bus } = setup(t);
  writeLetter(bus, NEW, 1, lid(1));
  writeLetter(bus, NEW, 2, lid(2));
  writeLetter(bus, NEW, 3, lid(2), { body: 'другое письмо' });
  writeLetter(bus, NEW, 4, lid(3));
  const before = box(bus, NEW);
  await assert.rejects(ack(bus, NEW, [lid(1), lid(2), lid(3)]), (e) => /conflict/.test(e.message) && e.message.includes(lid(2)));
  assert.deepEqual(box(bus, NEW), before);
  assert.deepEqual(acked(bus), []);
  assert.deepEqual(await ack(bus, NEW, [lid(1), lid(3)]), [lid(1), lid(3)]);
  if (!notRoot(t)) return;
  writeLetter(bus, NEW, 5, lid(4));
  writeLetter(bus, NEW, 6, lid(5));
  writeLetter(bus, NEW, 7, lid(5), { to: OLD });
  const locked = boxPath(bus, NEW, `7-${lid(5)}.json`);
  chmodSync(locked, 0o000);
  try {
    const names = files(bus, NEW);
    await assert.rejects(ack(bus, NEW, [lid(4), lid(5)]), /unreadable/);
    assert.deepEqual(files(bus, NEW), names);
    // Один нечитаемый файл с этим id по-прежнему можно подтвердить.
    unlinkSync(boxPath(bus, NEW, `6-${lid(5)}.json`));
    assert.deepEqual(await ack(bus, NEW, [lid(5)]), [lid(5)]);
  } finally {
    try { chmodSync(locked, 0o600); } catch { /* уже подтверждён */ }
  }
});

test('конфликт id: peek и take его не выдают и не считают, файлы на месте, остальные письма идут', async (t) => {
  const { bus } = setup(t);
  writeLetter(bus, NEW, 1, lid(1));
  writeLetter(bus, NEW, 2, lid(2));
  writeLetter(bus, NEW, 3, lid(2), { body: 'СЕКРЕТ' });
  writeLetter(bus, NEW, 4, lid(3));
  assert.deepEqual([peek(bus, NEW, 1).letters.map((l) => l.id), peek(bus, NEW, 1).remaining], [[lid(1)], 1]);
  const got = await take(bus, NEW);
  assert.deepEqual([got.letters.map((l) => l.id), got.remaining], [[lid(1), lid(3)], 0]);
  assert.deepEqual(files(bus, NEW), [`2-${lid(2)}.json`, `3-${lid(2)}.json`]);
  assert.deepEqual(peek(bus, NEW), { letters: [], remaining: 0 });
  await take(bus, NEW);
  assert.deepEqual(conflicts(bus), [{
    t: T0, ev: 'id-conflict', msgId: lid(2), to: NEW,
  }]);
  assert.equal(readFileSync(join(bus.dir, 'journal.jsonl'), 'utf8').includes('СЕКРЕТ'), false);
});

test('строка о конфликте одна и из разных процессов; после чужих строк не повторяется; журнал не прочитать - без ошибок', async (t) => {
  const { bus } = setup(t);
  writeLetter(bus, NEW, 2, lid(2));
  writeLetter(bus, NEW, 3, lid(2), { body: 'другое' });
  // Одновременно из нескольких процессов: вопрос «есть ли строка» и запись идут под блокировкой ящика.
  const results = await withKids(async (kids) => {
    const ks = Array.from({ length: 5 }, () => kids(`
      import { peek, take } from ${MAILBOX};
      const bus = { dir: ${JSON.stringify(bus.dir)}, now: Date.now };
      process.stdin.once('data', async () => {
        for (let i = 0; i < 5; i += 1) { peek(bus, ${JSON.stringify(NEW)}); await take(bus, ${JSON.stringify(NEW)}); }
        console.log('done');
        process.stdin.destroy();
      });
      console.log('ready');`, { stdin: true }));
    for (const k of ks) await k.line(1);
    for (const k of ks) k.p.stdin.write('go\n');
    return Promise.all(ks.map((k) => k.done));
  });
  for (const r of results) assert.equal(r.status, 0);
  assert.equal(conflicts(bus).length, 1);
  // Другой конфликт, в том числе с тем же id в другом ящике, - другая строка.
  writeLetter(bus, NEW, 5, lid(5));
  writeLetter(bus, NEW, 6, lid(5), { body: 'другое' });
  writeLetter(bus, OLD, 2, lid(2));
  writeLetter(bus, OLD, 3, lid(2), { body: 'другое' });
  for (let i = 0; i < 3; i += 1) { peek(bus, NEW); peek(bus, OLD); }
  assert.deepEqual(conflicts(bus).map((l) => [l.msgId, l.to]).sort(), [[lid(2), OLD], [lid(2), NEW], [lid(5), NEW]].sort());
  // Другие строки в журнале между чтениями: строка о конфликте по-прежнему одна.
  for (let i = 0; i < 50; i += 1) journal(bus, { ev: 'send', pad: 'x'.repeat(100) });
  peek(bus, NEW);
  assert.equal(conflicts(bus).length, 3);
  if (!notRoot(t)) return;
  const file = join(bus.dir, 'journal.jsonl');
  const size = statSync(file).size;
  chmodSync(file, 0o200); // писать можно, а проверить прежние строки нельзя
  try {
    assert.deepEqual(peek(bus, NEW), { letters: [], remaining: 0 });
    assert.deepEqual(await take(bus, NEW), { letters: [], remaining: 0 });
  } finally {
    chmodSync(file, 0o600);
  }
  assert.equal(statSync(file).size, size, 'не проверили - не пишем, иначе строка была бы на каждом чтении');
});

test('строка о конфликте: ящик занят - без строки и без ожидания, следующее чтение её напишет', async (t) => {
  const { bus } = setup(t);
  writeLetter(bus, NEW, 2, lid(2));
  writeLetter(bus, NEW, 3, lid(2), { body: 'другое' });
  await withKids(async (kids) => {
    const holder = await holdLock(kids, bus.dir, `box-${NEW}`);
    assert.deepEqual(peek(bus, NEW), { letters: [], remaining: 0 });
    assert.deepEqual(conflicts(bus), []);
    holder.p.kill('SIGKILL');
    await holder.done;
  });
  peek(bus, NEW);
  assert.equal(conflicts(bus).length, 1);
});

test('findLetter: испорченный файл с id письма считается, только если попросили, и только при точном имени', (t) => {
  const { bus } = setup(t);
  const id = 'letter-0001-abc';
  const name = `5-${id}.json`;
  const want = { id, to: OLD };
  const ask = (file, options) => {
    writeRaw(bus, THIRD, file, '{');
    const found = findLetter(bus, want, [OLD, NEW], options);
    unlinkSync(boxPath(bus, THIRD, file));
    return found;
  };
  const yes = ['.bad', '.a1b2c3.bad', '.123456.bad', '.1.bad', '.1000.bad', '.a1b2c3.7.bad', '.7.12.bad', '.1', '.1000', '.3.4'];
  const no = ['.bak', '.bad.tmp', '.bad.1', '.bad.bad', '.bad.old', '.bad\n', '.BAD', '.abc.bad', '.a1b2c3d.bad', '.A1B2C3.bad', '.1.a1b2c3.bad',
    '.a1b2c3.d4e5f6.bad', '.a1b2c3', '.0.bad', '.01.bad', '.1001.bad', '..bad', '.1..bad', '.0', '.01', '.1001', '.x', '.1.x', '.123.abcd.tmp'];
  for (const tail of yes) {
    assert.deepEqual(ask(`${name}${tail}`, { damaged: true }), { boxes: [], unknown: true }, tail);
    assert.deepEqual(ask(`${name}${tail}`), { boxes: [], unknown: false }, `без просьбы: ${tail}`);
  }
  for (const tail of no) assert.deepEqual(ask(`${name}${tail}`, { damaged: true }), { boxes: [], unknown: false }, JSON.stringify(tail));
  for (const other of [
    `5-x${id}.json`, `5-${id}x.json`, `5-${id.slice(1)}.json`, `5-${id.slice(0, -1)}.json`, `5-${id}-2.json`, `5-a-${id}.json`,
    `${id}.json`, `x5-${id}.json`, `12345678901234567-${id}.json`, `5-${id}.JSON`, `5-${id}`, `5-${id}.json.json`,
  ]) {
    for (const tail of ['.bad', '.1.bad', '.1']) {
      assert.deepEqual(ask(`${other}${tail}`, { damaged: true }), { boxes: [], unknown: false }, `${other}${tail}`);
    }
  }
  // Письмо нашлось в ожидаемом ящике: другие ящики не смотрим. Файлы поиск не меняет и журнал не пишет.
  writeLetter(bus, OLD, 7, id);
  assert.deepEqual(ask(`${name}.bad`, { damaged: true }), { boxes: [OLD], unknown: false });
  assert.deepEqual(journalLines(bus), []);
});

test('ackCopies: to - все найденные копии, deleted - только удалённые на самом деле', async (t) => {
  if (!notRoot(t)) return;
  const { bus } = setup(t);
  const dir = boxPath(bus, NEW);
  for (const [ts, to] of [[1, NEW], [2, OLD], [3, THIRD]]) writeLetter(bus, NEW, ts, lid(1), { to });
  const one = letter(lid(1), NEW);
  assert.deepEqual(await ackCopies(bus, NEW, one, (to) => to === THIRD), { to: [THIRD], deleted: [THIRD], error: null });
  // Время берёт строка журнала об ack: после первого удаления каталог закрывается.
  bus.now = () => { chmodSync(dir, 0o500); return T0; };
  let r;
  try { r = await ackCopies(bus, NEW, one, () => true); } finally { chmodSync(dir, 0o700); }
  assert.deepEqual([[...r.to].sort(), r.deleted.length, r.error?.code], [[OLD, NEW].sort(), 1, 'EACCES']);
  assert.deepEqual(Object.values(box(bus, NEW)).map((l) => l.to), r.to.filter((to) => !r.deleted.includes(to)));
});

test('moveExpect A -> B: один ответ от B снимает ожидание и A, и B', async (t) => {
  const { bus } = setup(t);
  await expectReply(bus, {
    msgId: lid(1), owner: SENDER.id, recipients: [OLD, NEW], minutes: 10,
  });
  await moveExpect(bus, OLD, NEW);
  assert.deepEqual(readExp(bus, lid(1)).waiting, [{ ids: [OLD, NEW] }, { ids: [NEW] }]);
  assert.equal(await replied(bus, letter(lid(2), SENDER.id, { from: { id: NEW, tool: 'fake', name: 'b' }, replyTo: lid(1) })), true);
  assert.equal(existsSync(expectPath(bus, lid(1))), false, 'второго ответа никто не ждёт');
});

// ---------- перенос, оборвавшийся посередине ----------

const MAILS = [1, 2, 3].map(lid);
const EXPECT_ID = lid(9);
const handedPath = (bus, to, msgId) => join(bus.dir, 'handed', to, `${msgId}.json`);
const idOfName = (n) => n.replace(/^\d+-/, '').replace(/\.json$/, '');
// id писем в ящике, по одному на файл (повтор значит дубль).
const idsOf = (bus, box) => files(bus, box).filter((n) => /^\d+-.+\.json$/.test(n)).map(idOfName).sort();
const movedTo = (bus, id) => JSON.parse(readFileSync(memberPath(bus, id), 'utf8')).movedTo;

// Свежее состояние после clear OLD -> NEW, который упал на втором письме: перед ним одно письмо успело
// перейти, после него одно осталось. Сбой настоящий: в новом ящике лежит копия второго письма
// под другим ts, но без прав на чтение. Порядок обхода берём у файловой системы, а не угадываем.
async function failedClear(t) {
  const f = setup(t);
  const { bus, proc } = f;
  await reg(bus, { id: OLD, proc });
  MAILS.forEach((id, i) => writeLetter(bus, OLD, 10 + i, id));
  await expectReply(bus, {
    msgId: EXPECT_ID, owner: OLD, recipients: [THIRD], minutes: 10,
  });
  writeJson(handedPath(bus, OLD, MAILS[0]), {
    msgId: MAILS[0], from: SENDER.id, startedAt: T0, handedAt: T0,
  });
  const order = readdirSync(boxPath(bus, OLD));
  const [first, second, third] = order;
  const planted = boxPath(bus, NEW, `999-${idOfName(second)}.json`);
  writeJson(planted, { ...letter(idOfName(second), OLD), ts: 999 });
  chmodSync(planted, 0o000);
  const restore = () => { try { chmodSync(planted, 0o600); } catch { /* файла уже нет */ } };
  t.after(restore);
  await assert.rejects(reg(bus, { id: NEW, proc, reason: 'clear' }), /mailbox copy unreadable/);
  const state = {
    expect: readFileSync(expectPath(bus, EXPECT_ID), 'utf8'),
    handed: readFileSync(handedPath(bus, OLD, MAILS[0]), 'utf8'),
    a: files(bus, OLD),
    b: files(bus, NEW),
  };
  return {
    ...f, restore, state, first, second, third, planted,
  };
}

test('clear оборвался на нечитаемой копии: письма целы, у A нет movedTo, ожидания и записи передачи на месте', async (t) => {
  if (!notRoot(t)) return;
  const {
    bus, state, first, second, third, planted,
  } = await failedClear(t);
  // Первое письмо перешло, второе и третье остались у A, копия второго лежит у B.
  assert.deepEqual(state.a, [second, third].sort());
  assert.deepEqual(state.b, [first, planted.split('/').at(-1)].sort());
  const all = [...state.a, ...state.b].map(idOfName);
  assert.deepEqual([...new Set(all)].sort(), MAILS);
  assert.equal(movedTo(bus, OLD), undefined);
  assert.equal(JSON.parse(state.expect).owner, OLD); // ожидание не переехало
  assert.equal(existsSync(handedPath(bus, OLD, MAILS[0])), true); // запись передачи не удалена
  assert.equal(existsSync(expectPath(bus, EXPECT_ID)), true);
});

test('после оборванного переноса startup и resume, того же и другого id, ничего не теряют', async (t) => {
  if (!notRoot(t)) return;
  for (const [id, reason] of [[NEW, 'startup'], [NEW, 'resume'], [THIRD, 'startup'], [THIRD, 'resume']]) {
    const f = await failedClear(t);
    const { bus, proc, state } = f;
    const what = `${id.slice(0, 6)} ${reason}`;
    await reg(bus, { id, proc, reason });
    // Ящики те же, что после сбоя: без переноса их никто не трогает.
    assert.deepEqual(files(bus, OLD), state.a, what);
    assert.deepEqual(files(bus, NEW), state.b, what);
    assert.equal(existsSync(boxPath(bus, THIRD)), false, what);
    const all = [...files(bus, OLD), ...files(bus, NEW)].map(idOfName);
    assert.deepEqual([...new Set(all)].sort(), MAILS, what);
    assert.equal(movedTo(bus, OLD), undefined, what);
    assert.equal(readFileSync(expectPath(bus, EXPECT_ID), 'utf8'), state.expect, what);
    assert.equal(readFileSync(handedPath(bus, OLD, MAILS[0]), 'utf8'), state.handed, what);
    f.restore();
  }
});

test('после оборванного переноса clear и compact, того же и другого id, заканчивают его: всё у нынешнего id, без дублей', async (t) => {
  if (!notRoot(t)) return;
  for (const reason of ['clear', 'compact']) {
    for (const id of [NEW, THIRD]) {
      const f = await failedClear(t);
      const { bus, proc } = f;
      const what = `${reason} ${id.slice(0, 6)}`;
      f.restore(); // ошибку починили
      const r = await reg(bus, { id, proc, reason });
      assert.equal(r.ignored, false, what);
      assert.deepEqual(idsOf(bus, id), MAILS, what); // по одному файлу на письмо
      // Порядок по ts: копия второго письма осталась со своим ts, поэтому сравниваем как набор.
      assert.deepEqual(peek(bus, id).letters.map((l) => l.id).sort(), MAILS, what);
      for (const old of [OLD, NEW].filter((x) => x !== id)) {
        assert.equal(existsSync(boxPath(bus, old)), false, `${what}: ящик ${old.slice(0, 6)} убран`);
        assert.equal(movedTo(bus, old), id, `${what}: movedTo ${old.slice(0, 6)}`);
      }
      assert.equal(readExp(bus, EXPECT_ID).owner, id, what);
      assert.equal(existsSync(join(bus.dir, 'handed', OLD)), false, what);
    }
  }
});

// --- ошибка закрытия блокировки ящика после удаления не теряет итог (изменение H) ---
// Тест закрывает дескриптор блокировки сам, как только ящик опустел: настоящий closeSync получает EBADF.
function breakWhenEmpty(bus, box) {
  const state = { broke: null };
  const now = bus.now;
  bus.now = () => {
    if (state.broke === null && files(bus, box).length === 0) state.broke = closeFdUnder(bus.dir, `/locks/box-${box}.lock`);
    return now();
  };
  return state;
}

test('take: ошибка закрытия блокировки после удаления - письмо возвращено, ящик пуст', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  await put(bus, letter(lid(1), OLD));
  const state = breakWhenEmpty(bus, OLD);
  const got = await take(bus, OLD);
  assert.notEqual(state.broke, null, 'дескриптор блокировки найден и закрыт');
  assert.deepEqual([got.letters.map((l) => l.id), got.remaining], [[lid(1)], 0]);
  assert.deepEqual(files(bus, OLD), []);
  const bad = journalLines(bus).filter((l) => l.ev === 'lock-failed');
  assert.equal(bad.length, 1);
  assert.equal(bad[0].path, `locks/box-${OLD}.lock`);
  assert.equal(readFileSync(join(bus.dir, 'journal.jsonl'), 'utf8').includes('текст'), false);
});

test('ackCopies: ошибка закрытия блокировки после удаления - deleted называет удалённую копию', async (t) => {
  const { bus } = setup(t);
  addMember(bus, OLD);
  await put(bus, letter(lid(1), OLD));
  const [stored] = peek(bus, OLD).letters;
  const state = breakWhenEmpty(bus, OLD);
  assert.deepEqual(await ackCopies(bus, OLD, stored, () => true), { to: [OLD], deleted: [OLD], error: null });
  assert.notEqual(state.broke, null);
  assert.deepEqual(files(bus, OLD), []);
  assert.equal(journalLines(bus).filter((l) => l.ev === 'lock-failed').length, 1);
});
