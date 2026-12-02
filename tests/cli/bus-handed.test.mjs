// Записи о передаче и предупреждения после поздней смены id.
// Проверяем файлы на диске; процессы подставные, дочерние node убиваются по точному pid.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, readFileSync, writeFileSync, readdirSync, chmodSync, mkdirSync, statSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderUncertain } from '../../cli/lib/bus/render.mjs';
import { send, deliver } from '../../cli/lib/bus/core.mjs';
import {
  SLACK_MS, markStarted, markHanded, dropHanded, pruneHanded, windowStart, uncertain, noticeId as makeNoticeId,
} from '../../cli/lib/bus/handed.mjs';
import { put, peek, take } from '../../cli/lib/bus/mailbox.mjs';
import {
  register, removeMember, prune, getMember, resolveMember,
} from '../../cli/lib/bus/members.mjs';
import { withLock, writeJson } from '../../cli/lib/bus/store.mjs';
import {
  fakeBus, fakeProc, gate, soon, pendingFor, until, journalLines, filesUnder, withKids, breakFile, BREAKS,
} from './bus-fake.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const LIB = join(HERE, '..', '..', 'cli', 'lib', 'bus');
const T0 = 1_700_000_000_000;
const DAY = 24 * 3600 * 1000;
const OLD = 'aaaaaa01-0000';
const NEW = 'bbbbbb02-0000';
const S1 = 'cccccc03-0000';
const S2 = 'dddddd04-0000';
const S3 = 'eeeeee05-0000';
const UUID5 = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Получатель OLD (pid 10) и отправители S1 (pid 20), S2 (pid 30). Часы - clock.t.
// switched.at - ответ switchedAt: время, null или функция. plain - адаптер без switchedAt.
async function world(t, { plain = false, ...opts } = {}) {
  const switched = { at: null };
  const switchedAt = (id) => (typeof switched.at === 'function' ? switched.at(id) : switched.at);
  const f = fakeBus({ ...(plain ? {} : { switchedAt }), ...opts });
  t.after(f.cleanup);
  const { bus, procs } = f;
  const clock = { t: T0 };
  bus.now = () => clock.t;
  const add = async (id, pid, over = {}) => {
    const proc = fakeProc(pid);
    procs.set(pid, proc);
    return register(bus, {
      tool: 'fake', cwd: '/w', reason: 'startup', name: `n-${id.slice(0, 6)}`, id, proc, ...over,
    });
  };
  await add(OLD, 10);
  await add(S1, 20);
  await add(S2, 30);
  const mail = (from, body = 'x', to = OLD) => send(bus, { from: getMember(bus, from), to: [to], body });
  const clear = (over = {}) => add(NEW, 10, { reason: 'clear', ...over });
  return {
    ...f, clock, switched, add, mail, clear, adapter: bus.adapters.fake,
  };
}

const ls = (dir) => { try { return readdirSync(dir).sort(); } catch { return []; } };
const boxPath = (bus, id) => join(bus.dir, 'mail', id);
const recPath = (bus, to, msgId) => join(bus.dir, 'handed', to, `${msgId}.json`);
const readRec = (bus, to, msgId) => JSON.parse(readFileSync(recPath(bus, to, msgId), 'utf8'));
const handedOf = (bus, to) => ls(join(bus.dir, 'handed', to));
const addRec = (bus, to, msgId, over = {}) => writeJson(recPath(bus, to, msgId), {
  msgId, from: S1, startedAt: T0, handedAt: T0, ...over,
});
const memberPath = (bus, id) => join(bus.dir, 'members', `${id}.json`);
const editMember = (bus, id, fn) => {
  const m = JSON.parse(readFileSync(memberPath(bus, id), 'utf8'));
  fn(m);
  writeFileSync(memberPath(bus, id), JSON.stringify(m));
};
const letters = (bus, id) => peek(bus, id).letters;
const ev = (bus, kind) => journalLines(bus).filter((l) => l.ev === kind);
const letter = (id, over = {}) => ({
  id, from: { id: S1, tool: 'fake', name: 'worker' }, to: OLD, ts: 0, body: 'текст', ...over,
});
const held = (bus, fn) => withLock(bus, 'members', fn);
const msgIdOf = (text) => /^\[claude-wt mail ([^\]]+)\]/.exec(text)?.[1];
const notRoot = (t) => {
  if (process.getuid?.() !== 0) return true;
  t.skip('root обходит права файлов');
  return false;
};
// Формула R29a, посчитанная отдельно от кода шины: список сортируется по кодам символов.
const noticeId = (oldId, newId, sender, part, msgIds) => {
  const list = createHash('sha256').update([...msgIds].sort((a, b) => (a < b ? -1 : 1)).join('\n')).digest('hex');
  const h = createHash('sha256').update([oldId, newId, sender, part, list].join('\n')).digest().subarray(0, 16);
  h[6] = (h[6] & 0x0f) | 0x50; // eslint-disable-line no-bitwise
  h[8] = (h[8] & 0x3f) | 0x80; // eslint-disable-line no-bitwise
  const x = h.toString('hex');
  return [x.slice(0, 8), x.slice(8, 12), x.slice(12, 16), x.slice(16, 20), x.slice(20)].join('-');
};

// --- Записи ---

test('запись: startedAt есть уже во время deliver, handedAt - после успеха; повтор обновляет startedAt', async (t) => {
  const { bus, clock, mail, adapter } = await world(t);
  let during;
  let ok = false;
  adapter.deliver = (m, text) => {
    during = readRec(bus, OLD, msgIdOf(text));
    clock.t += 5;
    return { ok, reason: 'refused' };
  };
  clock.t = T0 + 100;
  const r = await mail(S1);
  assert.deepEqual(during, { msgId: r.id, from: S1, startedAt: T0 + 100 });
  assert.deepEqual(readRec(bus, OLD, r.id), during);
  clock.t = T0 + 200;
  ok = true;
  assert.deepEqual(await deliver(bus, getMember(bus, OLD)), { handed: [r.id] });
  assert.deepEqual(during, { msgId: r.id, from: S1, startedAt: T0 + 200 });
  assert.deepEqual(readRec(bus, OLD, r.id), {
    msgId: r.id, from: S1, startedAt: T0 + 200, handedAt: T0 + 205,
  });
  assert.equal(statSync(recPath(bus, OLD, r.id)).mode & 0o777, 0o600); // eslint-disable-line no-bitwise
  assert.equal(statSync(join(bus.dir, 'handed', OLD)).mode & 0o777, 0o700); // eslint-disable-line no-bitwise
});

test('повторная попытка убирает прежний handedAt', async (t) => {
  if (!notRoot(t)) return;
  const { bus, clock, mail, adapter } = await world(t);
  const box = boxPath(bus, OLD);
  adapter.deliver = () => { chmodSync(box, 0o500); return { ok: true }; };
  let r;
  try { r = await mail(S1); } finally { chmodSync(box, 0o700); }
  assert.equal(readRec(bus, OLD, r.id).handedAt, T0);
  assert.equal(letters(bus, OLD).length, 1, 'ack не прошёл');
  // Вторая попытка могла уйти в невидимый тред, поэтому старое время успеха ничего не говорит.
  clock.t = T0 + 1000;
  adapter.deliver = () => ({ ok: false, reason: 'refused' });
  await deliver(bus, getMember(bus, OLD));
  assert.deepEqual(readRec(bus, OLD, r.id), { msgId: r.id, from: S1, startedAt: T0 + 1000 });
  assert.deepEqual(uncertain(bus, OLD, T0 + 500).map((h) => h.msgId), [r.id]);
});

test('повтор: запись живёт 7 суток от последней попытки; окно решает handedAt, без него письмо в окне', async (t) => {
  const { bus, clock, mail, adapter } = await world(t);
  adapter.deliver = () => ({ ok: false, reason: 'refused' });
  const r = await mail(S1); // первая попытка
  const retry = T0 + 5 * DAY;
  clock.t = retry;
  adapter.deliver = () => { clock.t += 10; return { ok: true }; };
  assert.deepEqual(await deliver(bus, getMember(bus, OLD)), { handed: [r.id] });
  assert.deepEqual(readRec(bus, OLD, r.id), {
    msgId: r.id, from: S1, startedAt: retry, handedAt: retry + 10,
  });
  // После успеха границу окна решает handedAt повтора.
  assert.deepEqual(uncertain(bus, OLD, retry + 10).map((h) => h.msgId), [r.id]);
  assert.deepEqual(uncertain(bus, OLD, retry + 11), []);
  // Срок считается от повтора, а не от первой попытки.
  clock.t = retry + 7 * DAY;
  await prune(bus);
  assert.deepEqual(handedOf(bus, OLD), [`${r.id}.json`]);
  clock.t += 1;
  await prune(bus);
  assert.deepEqual(handedOf(bus, OLD), []);

  // Прежняя попытка удалась, а повтор ещё идёт или закончился ошибкой: handedAt нет, письмо в окне.
  const at = clock.t;
  addRec(bus, OLD, 'letter-retry', { startedAt: at - 1000, handedAt: at - 900 });
  await put(bus, letter('letter-retry'));
  const want = [{ msgId: 'letter-retry', from: S1, startedAt: at }];
  let during;
  adapter.deliver = () => { during = uncertain(bus, OLD, at + DAY); return { ok: false, reason: 'timeout' }; };
  await deliver(bus, getMember(bus, OLD));
  assert.deepEqual(during, want);
  assert.deepEqual(uncertain(bus, OLD, at + DAY), want);
});

// Общая запись копий ведёт себя как запись одного письма при повторе: окно решает последний успех.
for (const copies of [true, false]) {
  for (const [offset, warned] of [[0, true], [1, false]]) {
    test(`${copies ? 'две копии в одном ящике' : 'повтор одного письма'}: таймаут, успешный вызов, сбой ack, clear; окно ${offset ? 'на 1 мс позже' : 'ровно с'} handedAt - предупреждение ${warned ? 'есть' : 'не нужно'}`, async (t) => {
      if (!notRoot(t)) return;
      const {
        bus, clock, switched, add, adapter, procs,
      } = await world(t);
      const box = boxPath(bus, OLD);
      adapter.deliver = () => ({ ok: false, reason: 'timeout' });
      clock.t = T0 + 1000;
      const r = await send(bus, { from: getMember(bus, S1), to: copies ? [OLD, S2] : [OLD], body: 'x' });
      assert.deepEqual(readRec(bus, OLD, r.id), { msgId: r.id, from: S1, startedAt: T0 + 1000 });
      procs.delete(10);
      clock.t = T0 + 60000;
      await add(OLD, 30, { reason: 'compact' });
      assert.equal(ls(box).length, copies ? 2 : 1);
      let calls = 0;
      adapter.deliver = () => { calls += 1; clock.t += 500; chmodSync(box, 0o500); return { ok: true }; };
      clock.t = T0 + 100000;
      let d;
      try { d = await deliver(bus, getMember(bus, OLD)); } finally { chmodSync(box, 0o700); }
      assert.deepEqual([d, calls], [{ handed: [r.id], reason: 'ack failed' }, 1]);
      assert.deepEqual(handedOf(bus, OLD), [`${r.id}.json`]);
      assert.deepEqual(readRec(bus, OLD, r.id), {
        msgId: r.id, from: S1, startedAt: T0 + 100000, handedAt: T0 + 100500,
      });
      const since = T0 + 100500 + offset;
      switched.at = since + SLACK_MS;
      clock.t = switched.at + 1000;
      const got = await add(NEW, 30, { reason: 'clear' });
      assert.deepEqual(got.notified, warned ? [S1] : []);
      assert.deepEqual(letters(bus, S1).map((l) => l.body), warned
        ? [renderUncertain([{ msgId: r.id, at: T0 + 100500 }])] : []);
      assert.deepEqual(
        ev(bus, 'uncertain').map((l) => [l.msgId, l.since, l.basis, l.result]),
        warned ? [[r.id, since, 'id', 'warned']] : [],
      );
    });
  }
}

test('первая попытка старше 7 суток, успешный повтор на старый id после его смены: отправитель предупреждён', async (t) => {
  const {
    bus, clock, switched, mail, clear, adapter,
  } = await world(t);
  const { deliver: original } = adapter;
  adapter.deliver = () => ({ ok: false, reason: 'refused' });
  const r = await mail(S1); // день 0
  adapter.deliver = original;
  switched.at = T0 + 5 * DAY; // новый id уже создан, шина о нём ещё не знает
  clock.t = switched.at + 10000;
  assert.deepEqual(await deliver(bus, getMember(bus, OLD)), { handed: [r.id] });
  clock.t = T0 + 7.1 * DAY;
  await mail(S2, 'о другом', S1); // send чистит просроченное
  clock.t = T0 + 7.2 * DAY;
  assert.deepEqual((await clear()).notified, [S1]);
  assert.deepEqual(letters(bus, S1).map((l) => l.body), [
    renderUncertain([{ msgId: r.id, at: switched.at + 10000 }]),
  ]);
  assert.deepEqual(ev(bus, 'uncertain').map((l) => [l.msgId, l.basis, l.result]), [[r.id, 'id', 'warned']]);
});

test('markStarted не прошёл: адаптер не вызван, письмо на месте, причина в ответе', async (t) => {
  if (!notRoot(t)) return;
  const { bus, calls, mail } = await world(t);
  const dir = join(bus.dir, 'handed');
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o500);
  let r;
  try { r = await mail(S1); } finally { chmodSync(dir, 0o700); }
  assert.equal(r.results[0].status, 'stored');
  assert.match(r.results[0].reason, /EACCES/);
  assert.equal(calls.length, 0);
  assert.deepEqual(letters(bus, OLD).map((l) => l.id), [r.id]);
  assert.deepEqual(handedOf(bus, OLD), []);
  // Из прежней записи повтор ничего не берёт: нечитаемую просто заменяет, передаче она не мешает.
  addRec(bus, OLD, r.id, { startedAt: 5 });
  chmodSync(recPath(bus, OLD, r.id), 0o000);
  assert.deepEqual(await deliver(bus, getMember(bus, OLD)), { handed: [r.id] });
  assert.equal(readRec(bus, OLD, r.id).startedAt, T0);
  assert.equal(calls.length, 1);
});

test('markHanded не прошёл: строка в журнале, ack всё равно выполнен', async (t) => {
  if (!notRoot(t)) return;
  const { bus, mail, adapter } = await world(t);
  const dir = join(bus.dir, 'handed', OLD);
  adapter.deliver = () => { chmodSync(dir, 0o500); return { ok: true }; };
  let r;
  try { r = await mail(S1); } finally { chmodSync(dir, 0o700); }
  assert.equal(r.results[0].status, 'handed');
  assert.deepEqual(letters(bus, OLD), []);
  assert.equal('handedAt' in readRec(bus, OLD, r.id), false);
  assert.deepEqual(ev(bus, 'mark-failed').map((l) => [l.msgId, l.to]), [[r.id, OLD]]);
});

test('функции записей: markHanded не создаёт запись, битая запись в карантине, чужая форма не принимается', async (t) => {
  const { bus, clock } = await world(t);
  await held(bus, async () => {
    await markHanded(bus, OLD, 'letter-1');
    assert.equal(existsSync(recPath(bus, OLD, 'letter-1')), false);
    await markStarted(bus, OLD, letter('letter-1'));
    clock.t = T0 + 7;
    await markHanded(bus, OLD, 'letter-1');
    assert.deepEqual(readRec(bus, OLD, 'letter-1'), {
      msgId: 'letter-1', from: S1, startedAt: T0, handedAt: T0 + 7,
    });
    await markStarted(bus, OLD, letter('letter-1'));
    assert.deepEqual(readRec(bus, OLD, 'letter-1'), { msgId: 'letter-1', from: S1, startedAt: T0 + 7 });
    assert.throws(() => uncertain(bus, '../x', 0), /bad id/);
  });
  const bad = {
    'broken-json': '{',
    'other-name': JSON.stringify({ msgId: 'letter-1', from: S1, startedAt: T0 }),
    'no-started': JSON.stringify({ msgId: 'no-started', from: S1 }),
    'null-handed': JSON.stringify({
      msgId: 'null-handed', from: S1, startedAt: T0, handedAt: null,
    }),
    'no-date': JSON.stringify({ msgId: 'no-date', from: S1, startedAt: 1e300 }),
    'from-null': JSON.stringify({ msgId: 'from-null', from: null, startedAt: T0 }),
  };
  for (const [id, text] of Object.entries(bad)) writeFileSync(recPath(bus, OLD, id), text);
  await held(bus, () => {
    assert.deepEqual(uncertain(bus, OLD, -Infinity).map((h) => h.msgId), ['letter-1']);
  });
  assert.equal(ev(bus, 'bad-file').length, Object.keys(bad).length);
  assert.deepEqual(handedOf(bus, OLD).filter((f) => f.endsWith('.json')), ['letter-1.json']);
});

test('ошибка, таймаут и сбой до ack: handedAt нет, письмо попадает в окно', async (t) => {
  const { bus, mail, adapter } = await world(t);
  const ids = [];
  for (const fn of [() => ({ ok: false, reason: 'refused' }), () => ({ ok: false, reason: 'timeout' }), () => { throw new Error('нет программы'); }]) {
    adapter.deliver = fn;
    ids.push((await mail(S1)).id);
    await take(bus, OLD); // чтобы следующее письмо снова было первым
  }
  // Настоящий сбой: процесс доставки погиб внутри вызова адаптера.
  await put(bus, letter('letter-crash'));
  const r = await withKids((run) => run(`
    import { deliver } from ${JSON.stringify(join(LIB, 'core.mjs'))};
    import { getMember } from ${JSON.stringify(join(LIB, 'members.mjs'))};
    import { fakeBus, fakeProc } from ${JSON.stringify(join(HERE, 'bus-fake.mjs'))};
    const { bus, procs } = fakeBus({ dir: ${JSON.stringify(bus.dir)}, switchedAt: () => null, deliver: () => {
      process.kill(process.pid, 'SIGKILL');
      return new Promise(() => { setTimeout(() => {}, 10000); });
    } });
    procs.set(10, fakeProc(10));
    await deliver(bus, getMember(bus, ${JSON.stringify(OLD)}));
  `).done);
  assert.equal(r.signal, 'SIGKILL', r.err);
  ids.push('letter-crash');
  for (const id of ids) assert.equal('handedAt' in readRec(bus, OLD, id), false, id);
  // Начало окна позже любой попытки, но без handedAt письмо всё равно в нём.
  assert.deepEqual(uncertain(bus, OLD, T0 + DAY).map((h) => h.msgId).sort(), [...ids].sort());
});

test('адаптер без switchedAt: после clear нет ни записей, ни предупреждений', async (t) => {
  const { bus, calls, mail, clear } = await world(t, { plain: true });
  const r = await mail(S1);
  assert.equal(r.results[0].status, 'handed');
  assert.equal(calls.length, 1);
  assert.equal(existsSync(join(bus.dir, 'handed')), false);
  const reg = await clear();
  assert.deepEqual(reg.notified, []);
  assert.deepEqual(letters(bus, S1), []);
  assert.deepEqual(ev(bus, 'uncertain'), []);
  assert.equal(getMember(bus, OLD).movedTo, NEW);
  // Даже если запись осталась от прежней версии адаптера, без switchedAt предупреждений нет.
  addRec(bus, NEW, 'letter-1');
  const again = await register(bus, {
    tool: 'fake', cwd: '/w', id: S3, proc: fakeProc(10), reason: 'clear',
  });
  assert.deepEqual(again.notified, []);
  assert.deepEqual(letters(bus, S1), []);
});

// --- Окно ---

test('окно по id: границы registeredAt, at и now включены; since не раньше registeredAt и на 30 с раньше switchedAt', () => {
  assert.equal(SLACK_MS, 30000);
  const w = (o) => windowStart({
    registeredAt: 100000, switchedAt: 200000, at: 300000, now: 300000, ...o,
  });
  assert.deepEqual(w({}), { since: 170000, basis: 'id' });
  assert.deepEqual(w({ switchedAt: 130000 }), { since: 100000, basis: 'id' });
  assert.deepEqual(w({ switchedAt: 130001 }), { since: 100001, basis: 'id' });
  assert.deepEqual(w({ switchedAt: 129999 }), { since: 100000, basis: 'id' });
  assert.deepEqual(w({ switchedAt: 100000 }), { since: 100000, basis: 'id' });
  assert.deepEqual(w({ switchedAt: 300000 }), { since: 270000, basis: 'id' });
  assert.deepEqual(w({ switchedAt: 200000, now: 200000 }), { since: 170000, basis: 'id' });
});

test('switchedAt null, NaN, в будущем, позже at или раньше registeredAt: since === registeredAt', () => {
  const w = (o) => windowStart({
    registeredAt: 100000, switchedAt: 200000, at: 300000, now: 300000, ...o,
  });
  const cases = [
    { switchedAt: null }, { switchedAt: undefined }, { switchedAt: NaN }, { switchedAt: Infinity }, { switchedAt: '200000' },
    { now: 199999 }, { switchedAt: 300001, now: 400000 }, { switchedAt: 99999 },
  ];
  for (const c of cases) assert.deepEqual(w(c), { since: 100000, basis: 'registered' }, JSON.stringify(c));
  assert.deepEqual(w({ switchedAt: null, registeredAt: 300000 }), { since: 300000, basis: 'registered' });
});

test('registeredAt нет или он позже at: взяты все записи', () => {
  for (const registeredAt of [undefined, null, NaN, '100000', 300001]) {
    for (const switchedAt of [200000, null]) {
      assert.deepEqual(
        windowStart({
          registeredAt, switchedAt, at: 300000, now: 300000,
        }),
        { since: -Infinity, basis: 'all' },
        `${registeredAt} ${switchedAt}`,
      );
    }
  }
});

test('at или now - не конечное число: значения не приводятся, окно не сужается', () => {
  // При приведении строк '5' и '300000' прошли бы все сравнения.
  for (const at of [NaN, undefined, null, 'x', '5', '300000', Infinity, -Infinity, {}, [300000]]) {
    for (const [registeredAt, switchedAt] of [[1, 2], [1, null], [100000, 200000], [-1, 0]]) {
      assert.deepEqual(
        windowStart({
          registeredAt, switchedAt, at, now: 300000,
        }),
        { since: -Infinity, basis: 'all' },
        `${String(at)} ${registeredAt} ${switchedAt}`,
      );
    }
  }
  for (const now of [NaN, undefined, 'x', '300000', Infinity]) {
    assert.deepEqual(
      windowStart({
        registeredAt: 1, switchedAt: 2, at: 300000, now,
      }),
      { since: 1, basis: 'registered' },
      String(now),
    );
  }
});

test('handedAt === since - в окне, на 1 мс раньше - нет, без handedAt - в окне', async (t) => {
  const { bus } = await world(t);
  addRec(bus, OLD, 'letter-edge', { handedAt: 500 });
  addRec(bus, OLD, 'letter-before', { handedAt: 499 });
  addRec(bus, OLD, 'letter-after', { handedAt: 501 });
  addRec(bus, OLD, 'letter-none', { startedAt: 1, handedAt: undefined });
  addRec(bus, S2, 'letter-other', { handedAt: 501 });
  writeFileSync(join(bus.dir, 'handed', OLD, 'letter-x.json.1.tmp'), '{}');
  await held(bus, () => {
    assert.deepEqual(uncertain(bus, OLD, 500).map((h) => h.msgId).sort(), ['letter-after', 'letter-edge', 'letter-none']);
    assert.deepEqual(uncertain(bus, S1, 500), []);
    assert.equal(uncertain(bus, OLD, -Infinity).length, 4);
  });
});

// --- Предупреждения ---

test('clear: три письма двух отправителей - по одному предупреждению каждому, только его id и время', async (t) => {
  const {
    bus, clock, mail, clear, adapter,
  } = await world(t);
  clock.t = T0 + 1000;
  const m1 = await mail(S1);
  clock.t = T0 + 2000;
  const m2 = await mail(S2);
  clock.t = T0 + 3000;
  adapter.deliver = () => { clock.t = T0 + 9000; return { ok: false, reason: 'timeout' }; };
  const m3 = await mail(S1); // handedAt нет, в предупреждении startedAt
  clock.t = T0 + 10000;
  const r = await clear();
  assert.deepEqual(r.notified.sort(), [S1, S2]);
  const [n1, ...rest1] = letters(bus, S1);
  const [n2, ...rest2] = letters(bus, S2);
  assert.deepEqual([rest1, rest2], [[], []]);
  assert.deepEqual(n1, {
    id: noticeId(OLD, NEW, S1, 1, [m1.id, m3.id]),
    from: null,
    to: S1,
    ts: T0 + 10000,
    notice: true,
    body: renderUncertain([{ msgId: m1.id, at: T0 + 1000 }, { msgId: m3.id, at: T0 + 3000 }]),
  });
  assert.equal(n2.body, renderUncertain([{ msgId: m2.id, at: T0 + 2000 }]));
  // Перенос закончен, записи старого id удалены.
  assert.equal(getMember(bus, OLD).movedTo, NEW);
  assert.equal(existsSync(join(bus.dir, 'handed', OLD)), false);
  assert.deepEqual(letters(bus, NEW).map((l) => l.id), [m3.id]);
});

test('501 письмо одного отправителя: два предупреждения с разными id, каждое не больше 65536 байт', async (t) => {
  const { bus, clear } = await world(t);
  const ids = [];
  for (let n = 0; n < 501; n += 1) {
    const id = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    ids.push(id);
    // Время одинаковое у пар писем: внутри пары порядок по id.
    addRec(bus, OLD, id, { handedAt: T0 + Math.floor(n / 2) });
  }
  const r = await clear({ at: T0 });
  assert.deepEqual(r.notified, [S1]);
  const got = letters(bus, S1);
  assert.deepEqual(got.map((l) => l.id), [
    noticeId(OLD, NEW, S1, 1, ids.slice(0, 500)), noticeId(OLD, NEW, S1, 2, ids.slice(500)),
  ]);
  for (const l of got) {
    assert.match(l.id, UUID5);
    assert.equal(Buffer.byteLength(l.body) <= 65536, true);
  }
  const listed = got.map((l) => l.body.split('\n').filter((x) => x.startsWith('00000000-')).map((x) => x.split(' ')[0]));
  assert.deepEqual(listed.map((x) => x.length), [500, 1]);
  assert.deepEqual(listed.flat(), ids);
  assert.equal(ev(bus, 'uncertain').length, 501);
});

test('текста письма нет ни в handed/, ни в предупреждении, ни в журнале', async (t) => {
  const { bus, mail, clear, adapter } = await world(t);
  const marker = 'СЕКРЕТНЫЙ-МАРКЕР';
  let during;
  adapter.deliver = () => {
    during = filesUnder(join(bus.dir, 'handed')).map((f) => readFileSync(f, 'utf8')).join('');
    return { ok: true };
  };
  const r = await mail(S1, `тело ${marker}`);
  assert.equal(during.includes(r.id), true);
  assert.equal(during.includes(marker), false);
  const all = () => filesUnder(bus.dir).filter((f) => readFileSync(f, 'utf8').includes(marker));
  assert.deepEqual(all(), []); // ack уже прошёл: письма нет нигде
  await clear();
  assert.equal(letters(bus, S1).length, 1);
  assert.deepEqual(all(), []);
});

test('в предупреждении есть Do not resend, нет lost и not executed; исходное письмо повторно не отправлено', async (t) => {
  const { bus, calls, mail, clear } = await world(t);
  const r = await mail(S1);
  await clear();
  const [n] = letters(bus, S1);
  assert.match(n.body, /^\[claude-wt bus notice\] delivery uncertain\n/);
  assert.match(n.body, /Do not resend/);
  assert.equal(/lost|not executed/i.test(n.body), false);
  assert.equal(calls.length, 1);
  assert.deepEqual(letters(bus, NEW), []);
  assert.deepEqual(await deliver(bus, getMember(bus, NEW)), { handed: [] });
  assert.equal(calls.filter((c) => msgIdOf(c.text) === r.id).length, 1);
});

test('повтор SessionStart с тем же новым id: второго предупреждения нет, даже если первое уже прочитано', async (t) => {
  const { bus, mail, clear } = await world(t);
  await mail(S1);
  assert.deepEqual((await clear()).notified, [S1]);
  assert.deepEqual((await clear()).notified, []);
  assert.equal(letters(bus, S1).length, 1);
  await take(bus, S1);
  assert.deepEqual((await clear()).notified, []);
  assert.deepEqual(letters(bus, S1), []);
  assert.equal(ev(bus, 'uncertain').length, 1);
});

test('сбой после put и до переноса, повтор SessionStart: в ящике одно предупреждение, id - UUID и тот же', async (t) => {
  if (!notRoot(t)) return;
  const {
    bus, mail, clear, adapter,
  } = await world(t);
  mkdirSync(boxPath(bus, S1), { recursive: true });
  const r1 = await mail(S1);
  adapter.deliver = () => ({ ok: false, reason: 'refused' });
  const r2 = await mail(S1); // остаётся в ящике, значит есть что переносить
  const dir = join(bus.dir, 'mail');
  chmodSync(dir, 0o500); // ящик не переименовать, но в ящик отправителя писать можно
  try {
    await assert.rejects(clear(), /EACCES/);
  } finally {
    chmodSync(dir, 0o700);
  }
  // Предупреждение уже лежит, а переноса нет: порядок именно такой.
  const [first, ...rest] = letters(bus, S1);
  assert.deepEqual(rest, []);
  assert.match(first.id, UUID5);
  assert.equal(first.id, noticeId(OLD, NEW, S1, 1, [r1.id, r2.id]));
  assert.equal('movedTo' in getMember(bus, OLD), false);
  assert.deepEqual(handedOf(bus, OLD), [`${r1.id}.json`, `${r2.id}.json`].sort());
  const again = await clear();
  assert.deepEqual(again.notified, [S1]); // предупреждение с прошлой попытки тоже надо доставить
  assert.deepEqual(letters(bus, S1).map((l) => l.id), [first.id]);
  assert.equal(getMember(bus, OLD).movedTo, NEW);
  assert.deepEqual(handedOf(bus, OLD), []);
  assert.deepEqual(letters(bus, NEW).map((l) => l.id), [r2.id]);
});

// clear, который оборвался после предупреждений: mail/ закрыт, поэтому ящик не переименовать.
// Ящик отправителя уже есть, и предупреждение в него попадает.
async function brokenClear(bus, clear) {
  const dir = join(bus.dir, 'mail');
  chmodSync(dir, 0o500);
  try {
    await assert.rejects(clear(), /EACCES/);
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal('movedTo' in getMember(bus, OLD), false);
}

test('между сбоем и повтором отдано ещё одно письмо: второе предупреждение с полным списком, записи удалены только потом', async (t) => {
  if (!notRoot(t)) return;
  const {
    bus, clock, mail, clear,
  } = await world(t);
  mkdirSync(boxPath(bus, S1), { recursive: true });
  // Каждое письмо с warned названо в предупреждении, которое лежит у отправителя.
  const allListed = () => {
    const listed = letters(bus, S1).flatMap((l) => l.body.split('\n').map((line) => line.split(' ')[0]));
    const warned = ev(bus, 'uncertain').filter((l) => l.result === 'warned').map((l) => l.msgId);
    assert.deepEqual(warned.filter((id) => !listed.includes(id)), []);
    return new Set(warned);
  };
  const r1 = await mail(S1);
  await brokenClear(bus, clear);
  assert.deepEqual([...allListed()], [r1.id]);
  clock.t = T0 + 1000;
  const r2 = await mail(S1);
  assert.deepEqual(r2.results, [{ to: OLD, status: 'handed' }]);
  const both = [`${r1.id}.json`, `${r2.id}.json`].sort();
  // Повтор тоже оборвался: оба предупреждения уже лежат, а записи ещё на месте.
  await brokenClear(bus, clear);
  assert.equal(letters(bus, S1).length, 2);
  assert.equal(allListed().size, 2);
  assert.deepEqual(handedOf(bus, OLD), both);
  assert.deepEqual((await clear()).notified, [S1]);
  assert.deepEqual(letters(bus, S1).map((l) => [l.id, l.body]), [
    [noticeId(OLD, NEW, S1, 1, [r1.id]), renderUncertain([{ msgId: r1.id, at: T0 }])],
    [
      noticeId(OLD, NEW, S1, 1, [r1.id, r2.id]),
      renderUncertain([{ msgId: r1.id, at: T0 }, { msgId: r2.id, at: T0 + 1000 }]),
    ],
  ]);
  assert.equal(allListed().size, 2);
  assert.deepEqual(handedOf(bus, OLD), []);
});

test('id предупреждения: порядок и время писем его не меняют, другой список меняет', async (t) => {
  const msgIds = Object.freeze(['letter-b', 'letter-B', 'letter_1', 'letter-a', 'letter-10', 'letter-9']);
  const id = makeNoticeId(OLD, NEW, S1, 1, msgIds);
  assert.match(id, UUID5);
  assert.equal(id, noticeId(OLD, NEW, S1, 1, msgIds)); // сортировка по кодам, а не по локали
  assert.equal(makeNoticeId(OLD, NEW, S1, 1, [...msgIds].reverse()), id);
  assert.notEqual(makeNoticeId(OLD, NEW, S1, 1, msgIds.slice(1)), id);
  assert.notEqual(makeNoticeId(OLD, NEW, S1, 1, [...msgIds, 'letter-c']), id);
  assert.notEqual(makeNoticeId(OLD, NEW, S1, 2, msgIds), id);

  // То же через регистрацию: между попытками время, а с ним и порядок в тексте, поменялись.
  if (!notRoot(t)) return;
  const { bus, clear } = await world(t);
  mkdirSync(boxPath(bus, S1), { recursive: true });
  mkdirSync(boxPath(bus, OLD), { recursive: true }); // есть что переносить
  addRec(bus, OLD, 'letter-a', { handedAt: T0 + 1 });
  addRec(bus, OLD, 'letter-b', { handedAt: T0 + 2 });
  await brokenClear(bus, clear);
  const [first] = letters(bus, S1);
  assert.equal(first.body, renderUncertain([{ msgId: 'letter-a', at: T0 + 1 }, { msgId: 'letter-b', at: T0 + 2 }]));
  addRec(bus, OLD, 'letter-a', { handedAt: T0 + 3 });
  assert.deepEqual((await clear()).notified, [S1]);
  assert.deepEqual(letters(bus, S1), [first]);
  assert.equal(first.id, noticeId(OLD, NEW, S1, 1, ['letter-b', 'letter-a']));
});

test('предупреждение отправителю с push: deliver получает body, записи handed и ожидания нет, clear отправителя новых предупреждений не создаёт', async (t) => {
  const {
    bus, calls, mail, clear, add,
  } = await world(t);
  await mail(S1);
  await clear();
  const [n] = letters(bus, S1);
  calls.length = 0;
  assert.deepEqual(await deliver(bus, getMember(bus, S1)), { handed: [n.id] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text, n.body);
  assert.deepEqual(letters(bus, S1), []);
  assert.deepEqual(filesUnder(join(bus.dir, 'handed')), []);
  assert.equal(existsSync(join(bus.dir, 'expect')), false);
  const r = await add(S3, 20, { reason: 'clear' });
  assert.equal(getMember(bus, S1).movedTo, S3);
  assert.deepEqual(r.notified, []);
  assert.equal(ev(bus, 'uncertain').length, 1);
});

test('отправитель сменил id: предупреждение у нового; удалён: только журнал, ящик не создан', async (t) => {
  const {
    bus, mail, clear, add,
  } = await world(t);
  const r = await mail(S1);
  await add(S3, 20, { reason: 'compact' });
  addRec(bus, OLD, 'letter-by-new', { from: S3, handedAt: T0 + 1 }); // тот же участник под новым id
  addRec(bus, OLD, 'letter-gone', { from: 'gone-gone-gone' });
  const got = await clear({ at: T0 });
  assert.deepEqual(got.notified, [S3]);
  assert.deepEqual(letters(bus, S3).map((l) => [l.id, l.body]), [[
    noticeId(OLD, NEW, S3, 1, [r.id, 'letter-by-new']),
    renderUncertain([{ msgId: r.id, at: T0 }, { msgId: 'letter-by-new', at: T0 + 1 }]),
  ]]);
  assert.equal(existsSync(boxPath(bus, S1)), false);
  assert.equal(existsSync(boxPath(bus, 'gone-gone-gone')), false);
  const lines = Object.fromEntries(ev(bus, 'uncertain').map((l) => [l.msgId, [l.from, l.result]]));
  assert.deepEqual(lines, {
    [r.id]: [S1, 'warned'], 'letter-by-new': [S3, 'warned'], 'letter-gone': ['gone-gone-gone', 'not found'],
  });
});

test('отправитель - прежний id самой сессии: предупреждение у нового id', async (t) => {
  const { bus, clear } = await world(t);
  addRec(bus, OLD, 'letter-self', { from: OLD });
  const r = await clear();
  assert.deepEqual(r.notified, [NEW]);
  assert.deepEqual(letters(bus, NEW).map((l) => l.id), [noticeId(OLD, NEW, NEW, 1, ['letter-self'])]);
  assert.equal(existsSync(boxPath(bus, OLD)), false);
});

test('ящик отправителя полон: предупреждения нет, есть строка журнала, перенос прошёл', async (t) => {
  const { bus, mail, clear } = await world(t);
  const r = await mail(S1);
  for (let n = 0; n < 256; n += 1) {
    writeJson(join(boxPath(bus, S1), `${n}-filler-${n}.json`), letter(`filler-${n}`, { to: S1, ts: n }));
  }
  const got = await clear();
  assert.deepEqual(got.notified, []);
  assert.equal(ls(boxPath(bus, S1)).length, 256);
  assert.deepEqual(ev(bus, 'uncertain').map((l) => [l.msgId, l.result]), [[r.id, 'mailbox full']]);
  assert.equal(getMember(bus, OLD).movedTo, NEW);
  assert.deepEqual(handedOf(bus, OLD), []);
});

test('предупреждение отказано из-за ts: в журнале failed, перенос и удаление записей идут дальше', async (t) => {
  const { bus, mail, clear } = await world(t);
  const r = await mail(S1);
  // В ящике отправителя письмо с последним безопасным ts: следующего номера нет.
  const last = Number.MAX_SAFE_INTEGER;
  writeJson(join(boxPath(bus, S1), `${last}-filler-1.json`), letter('filler-1', { to: S1, ts: last }));
  const got = await clear();
  assert.deepEqual(got.notified, []);
  assert.deepEqual(ls(boxPath(bus, S1)), [`${last}-filler-1.json`]); // предупреждения нет
  assert.deepEqual(ev(bus, 'uncertain').map((l) => [l.msgId, l.result]), [[r.id, 'failed']]);
  assert.equal(getMember(bus, OLD).movedTo, NEW);
  assert.deepEqual(handedOf(bus, OLD), []);
});

test('startup, resume, compact, join и unknown: предупреждений нет', async (t) => {
  for (const reason of ['startup', 'resume', 'compact', 'join', 'unknown', undefined]) {
    const { bus, mail, clear } = await world(t);
    await mail(S1);
    const r = await clear({ reason });
    assert.deepEqual(r.notified, [], reason);
    assert.deepEqual(letters(bus, S1), [], reason);
    assert.deepEqual(ev(bus, 'uncertain'), [], reason);
    assert.equal(getMember(bus, OLD).movedTo, reason === 'compact' ? NEW : undefined, reason);
    // Без переноса записи остаются, после переноса удаляются.
    assert.equal(handedOf(bus, OLD).length, reason === 'compact' ? 0 : 1, reason);
  }
});

test('clear с тем же id и clear другого процесса: предупреждений нет', async (t) => {
  const {
    bus, mail, add,
  } = await world(t);
  await mail(S1);
  assert.deepEqual((await add(OLD, 10, { reason: 'clear' })).notified, []);
  assert.deepEqual((await add(NEW, 40, { reason: 'clear' })).notified, []);
  assert.deepEqual(letters(bus, S1), []);
  assert.equal(handedOf(bus, OLD).length, 1);
});

// --- Границы окна на регистрациях ---

const BASES = [['id', (clock) => clock.t], ['registered', () => null]];

test('register → compact с тем же id → письмо → clear: предупреждение есть и по правилу id, и по запасному', async (t) => {
  for (const [basis, at] of BASES) {
    const {
      bus, clock, switched, mail, clear, add,
    } = await world(t);
    clock.t = T0 + 100000;
    await add(OLD, 10, { reason: 'compact' });
    clock.t = T0 + 110000;
    const r = await mail(S1);
    clock.t = T0 + 120000;
    switched.at = at(clock);
    clock.t = T0 + 130000;
    const got = await clear();
    assert.deepEqual(got.notified, [S1], basis);
    assert.deepEqual(ev(bus, 'uncertain').map((l) => [l.msgId, l.basis]), [[r.id, basis]]);
  }
});

test('письмо отдано → compact от старого id до переноса → clear: предупреждение есть по обоим правилам, registeredAt прежний', async (t) => {
  for (const [basis, at] of BASES) {
    const {
      bus, clock, switched, mail, clear, add,
    } = await world(t);
    clock.t = T0 + 100000;
    switched.at = at(clock); // /clear уже был, шина о нём ещё не знает
    clock.t = T0 + 105000;
    const r = await mail(S1);
    clock.t = T0 + 110000;
    await add(OLD, 10, { reason: 'compact' });
    assert.equal(getMember(bus, OLD).registeredAt, T0, basis);
    clock.t = T0 + 200000;
    const got = await clear();
    assert.deepEqual(got.notified, [S1], basis);
    assert.deepEqual(ev(bus, 'uncertain').map((l) => [l.msgId, l.basis]), [[r.id, basis]]);
  }
});

test('switchedAt бросил - запасное правило; письмо раньше запаса по id не попадает в окно', async (t) => {
  const a = await world(t);
  a.switched.at = () => { throw new Error('формат id сменился'); };
  a.clock.t = T0 + 1000;
  await a.mail(S1);
  assert.deepEqual((await a.clear()).notified, [S1]);
  assert.deepEqual(ev(a.bus, 'uncertain').map((l) => [l.basis, l.since]), [['registered', T0]]);

  const b = await world(t);
  addRec(b.bus, OLD, 'letter-early', { handedAt: T0 + 69999 });
  addRec(b.bus, OLD, 'letter-slack', { handedAt: T0 + 70000 });
  const asked = [];
  b.switched.at = (id) => { asked.push(id); return T0 + 100000; };
  b.clock.t = T0 + 200000;
  await b.clear();
  assert.deepEqual(asked, [NEW]);
  assert.deepEqual(ev(b.bus, 'uncertain').map((l) => [l.msgId, l.basis, l.since]), [['letter-slack', 'id', T0 + 70000]]);
});

test('clear → запоздалый compact: movedTo, адрес, ящик, ожидания и handed прежние, notified пуст, нового вызова deliver нет', async (t) => {
  const {
    bus, calls, mail, clear, add,
  } = await world(t, { deadlines: true });
  await mail(S1);
  await clear();
  await send(bus, {
    from: getMember(bus, S2), to: [OLD], body: 'x', replyWithin: 5,
  });
  await put(bus, letter('letter-stays', { to: NEW }));
  const snap = () => Object.fromEntries(filesUnder(bus.dir)
    .filter((f) => !f.includes('/locks/') && !f.endsWith('journal.jsonl'))
    .map((f) => [f, readFileSync(f, 'utf8')]));
  const before = snap();
  assert.equal(handedOf(bus, NEW).length, 1);
  const count = calls.length;
  const r = await add(OLD, 10, { reason: 'compact' });
  assert.equal(r.ignored, true);
  assert.deepEqual(r.notified, []);
  assert.deepEqual(snap(), before);
  assert.equal(resolveMember(bus, OLD).member.id, NEW);
  assert.equal(calls.length, count);
});

test('старый id без registeredAt → compact с тем же id → clear: взяты все записи', async (t) => {
  const {
    bus, clock, switched, clear, add,
  } = await world(t);
  addRec(bus, OLD, 'letter-ancient', { startedAt: T0 - DAY, handedAt: T0 - DAY });
  editMember(bus, OLD, (m) => { delete m.registeredAt; });
  await add(OLD, 10, { reason: 'compact' });
  assert.equal('registeredAt' in getMember(bus, OLD), false);
  clock.t = T0 + 1000;
  switched.at = T0 + 500;
  assert.deepEqual((await clear()).notified, [S1]);
  assert.deepEqual(ev(bus, 'uncertain').map((l) => [l.msgId, l.basis, l.since]), [['letter-ancient', 'all', null]]);
});

// --- Доставка во время переноса ---

test('id сменился до вызова deliver: на старый id вызова нет, письмо ушло новому id', async (t) => {
  const {
    bus, calls, mail, clear,
  } = await world(t);
  const release = gate();
  const taken = gate();
  const busy = withLock(bus, 'deliver-fake-10-1010', () => { taken.open(); return release.opened; });
  let sending;
  try {
    await taken.opened;
    sending = mail(S1);
    await until(() => ls(boxPath(bus, OLD)).length === 1);
    // Письмо ещё не отдавали, поэтому предупреждать не о чем.
    assert.deepEqual((await clear()).notified, []);
  } finally {
    release.open();
    await busy;
  }
  const r = await sending;
  assert.deepEqual(r.results, [{ to: OLD, status: 'handed' }]);
  assert.deepEqual(calls.map((c) => c.member.id), [NEW]);
  // Запись о передаче - у того id, которому письмо отдали.
  assert.deepEqual(handedOf(bus, OLD), []);
  assert.equal(readRec(bus, NEW, r.id).handedAt, T0);
  assert.deepEqual(ls(boxPath(bus, NEW)), []);
});

test('перенос во время успешного deliver: один вызов, одно предупреждение, ack нашёл письмо в новом ящике, запись не создана заново', async (t) => {
  const {
    bus, calls, mail, clear, adapter,
  } = await world(t);
  const original = adapter.deliver;
  let reg;
  adapter.deliver = async (...args) => {
    reg = await clear();
    assert.equal(letters(bus, NEW).length, 1, 'письмо уже в новом ящике');
    return original(...args);
  };
  const r = await mail(S1);
  assert.deepEqual(r.results, [{ to: OLD, status: 'handed' }]);
  assert.deepEqual(calls.map((c) => c.member.id), [OLD]);
  assert.deepEqual(reg.notified, [S1]);
  assert.deepEqual(letters(bus, S1).map((l) => l.body), [renderUncertain([{ msgId: r.id, at: T0 }])]);
  assert.deepEqual(ls(boxPath(bus, NEW)), []);
  assert.deepEqual(ls(boxPath(bus, OLD)), []);
  assert.deepEqual(handedOf(bus, OLD), []);
  assert.deepEqual(handedOf(bus, NEW), []);
});

test('перенос во время deliver с ошибкой: новый id получает письмо только после конца старого вызова', async (t) => {
  const {
    bus, clear, adapter,
  } = await world(t);
  await put(bus, letter('letter-1'));
  const inCall = gate();
  const back = gate();
  const events = [];
  adapter.deliver = async (m, text) => {
    events.push(`start ${m.id} ${msgIdOf(text)}`);
    if (m.id === OLD) { inCall.open(); await back.opened; }
    events.push(`end ${m.id}`);
    return m.id === OLD ? { ok: false, reason: 'timeout' } : { ok: true };
  };
  const first = deliver(bus, getMember(bus, OLD));
  let second;
  try {
    await soon(inCall.opened);
    assert.deepEqual((await clear()).notified, [S1]);
    second = deliver(bus, getMember(bus, NEW));
    assert.equal(await pendingFor(second, 300), true, 'новый id ждёт конца старого вызова');
    assert.deepEqual(events, [`start ${OLD} letter-1`]);
  } finally {
    back.open();
    await Promise.allSettled([first, second]);
  }
  assert.deepEqual(await first, { handed: [], reason: 'timeout' });
  assert.deepEqual(await second, { handed: ['letter-1'] });
  assert.deepEqual(events, [`start ${OLD} letter-1`, `end ${OLD}`, `start ${NEW} letter-1`, `end ${NEW}`]);
  assert.deepEqual(ls(boxPath(bus, NEW)), []);
  assert.equal(letters(bus, S1).length, 1);
});

test('письмо положено в старый ящик после переноса: ушло новому id, доставка сама себя не заблокировала', async (t) => {
  const {
    bus, calls, clear, adapter,
  } = await world(t);
  await put(bus, letter('letter-1'));
  const original = adapter.deliver;
  // Перенос идёт во время первого вызова, а второе письмо попадает в старый ящик уже после него.
  adapter.deliver = async (...args) => {
    if (calls.length === 0) {
      await clear();
      await put(bus, letter('letter-2'));
      assert.deepEqual(letters(bus, OLD).map((l) => l.id), ['letter-2']);
    }
    return original(...args);
  };
  const r = await deliver(bus, getMember(bus, OLD), { waitMs: 1000 });
  assert.deepEqual(r, { handed: ['letter-1', 'letter-2'] });
  assert.deepEqual(calls.map((c) => [c.member.id, msgIdOf(c.text)]), [[OLD, 'letter-1'], [NEW, 'letter-2']]);
  assert.deepEqual(ls(boxPath(bus, OLD)), []);
  assert.deepEqual(ls(boxPath(bus, NEW)), []);
  assert.deepEqual(handedOf(bus, NEW), ['letter-2.json']);
});

test('register с clear в другом процессе во время вызова адаптера: один вызов, одно предупреждение, ящик пуст', async (t) => {
  const {
    bus, calls, mail, adapter,
  } = await world(t);
  const original = adapter.deliver;
  let kid;
  adapter.deliver = async (...args) => {
    kid = await withKids((run) => run(`
      import { register } from ${JSON.stringify(join(LIB, 'members.mjs'))};
      import { fakeBus, fakeProc } from ${JSON.stringify(join(HERE, 'bus-fake.mjs'))};
      const { bus, procs } = fakeBus({ dir: ${JSON.stringify(bus.dir)}, switchedAt: () => null });
      for (const pid of [10, 20, 30]) procs.set(pid, fakeProc(pid));
      const r = await register(bus, {
        tool: 'fake', cwd: '/w', reason: 'clear', id: ${JSON.stringify(NEW)}, proc: fakeProc(10),
      });
      console.log(JSON.stringify(r.notified));
    `).done);
    return original(...args);
  };
  const r = await mail(S1);
  assert.equal(kid.code, 0, kid.err);
  assert.deepEqual(JSON.parse(kid.out), [S1]);
  assert.deepEqual(r.results, [{ to: OLD, status: 'handed' }]);
  assert.equal(calls.length, 1);
  assert.equal(getMember(bus, OLD).movedTo, NEW);
  assert.deepEqual(letters(bus, S1).map((l) => l.id), [noticeId(OLD, NEW, S1, 1, [r.id])]);
  assert.deepEqual(ls(boxPath(bus, NEW)), []);
  assert.deepEqual(ls(boxPath(bus, OLD)), []);
  assert.deepEqual(handedOf(bus, OLD), []);
});

// --- Хранение и сбои ---

test('prune: запись живёт ровно 7 суток от startedAt и удаляется позже; removeMember удаляет записи и получателя, и отправителя', async (t) => {
  const { bus, clock } = await world(t);
  addRec(bus, OLD, 'letter-week', { startedAt: T0 - 7 * DAY, handedAt: T0 - 7 * DAY + 5 });
  addRec(bus, OLD, 'letter-older', { startedAt: T0 - 7 * DAY - 1, handedAt: T0 - 7 * DAY + 5 });
  addRec(bus, S2, 'letter-alone', { startedAt: T0 - 8 * DAY });
  await prune(bus);
  assert.deepEqual(handedOf(bus, OLD), ['letter-week.json']);
  assert.equal(existsSync(join(bus.dir, 'handed', S2)), false, 'пустой каталог убран');
  clock.t = T0 + 1;
  await prune(bus);
  assert.equal(existsSync(join(bus.dir, 'handed', OLD)), false);
  await held(bus, () => pruneHanded(bus)); // пусто: не ошибка

  addRec(bus, S1, 'letter-to-s1', { from: OLD });
  addRec(bus, OLD, 'letter-from-s1', { from: S1 });
  addRec(bus, OLD, 'letter-from-s2', { from: S2 });
  addRec(bus, S2, 'letter-only-s1', { from: S1 });
  await removeMember(bus, S1);
  assert.equal(existsSync(join(bus.dir, 'handed', S1)), false);
  assert.equal(existsSync(join(bus.dir, 'handed', S2)), false);
  assert.deepEqual(handedOf(bus, OLD), ['letter-from-s2.json']);
  // sender: false - только записи получателя.
  addRec(bus, S2, 'letter-from-old', { from: OLD });
  await held(bus, () => dropHanded(bus, OLD, { sender: false }));
  assert.deepEqual(handedOf(bus, OLD), []);
  assert.deepEqual(handedOf(bus, S2), ['letter-from-old.json']);
});

test('нечитаемая запись другого участника не мешает удалению и очистке', async (t) => {
  if (!notRoot(t)) return;
  const { bus } = await world(t);
  addRec(bus, OLD, 'letter-locked', { from: S1, startedAt: T0 - 8 * DAY });
  addRec(bus, OLD, 'letter-old', { from: S2, startedAt: T0 - 8 * DAY });
  addRec(bus, S2, 'letter-from-s1', { from: S1 });
  addRec(bus, S3, 'letter-hidden', { from: S1 });
  const file = recPath(bus, OLD, 'letter-locked');
  const dir = join(bus.dir, 'handed', S3);
  chmodSync(file, 0o000);
  chmodSync(dir, 0o000);
  try {
    await prune(bus);
    assert.deepEqual(handedOf(bus, OLD), ['letter-locked.json']);
    const count = ev(bus, 'read-failed').length;
    assert.equal(count >= 2, true);
    await removeMember(bus, S1);
    assert.equal(getMember(bus, S1), null);
    assert.equal(existsSync(join(bus.dir, 'handed', S2)), false);
    assert.deepEqual(handedOf(bus, OLD), ['letter-locked.json']);
    assert.equal(ev(bus, 'read-failed').length > count, true);
  } finally {
    chmodSync(file, 0o600);
    chmodSync(dir, 0o700);
  }
});

test('сбой очистки записей не останавливает уборку участников', async (t) => {
  if (!notRoot(t)) return;
  const { bus, procs } = await world(t);
  addRec(bus, S2, 'letter-old', { startedAt: T0 - 8 * DAY });
  procs.delete(10);
  const root = join(bus.dir, 'handed');
  chmodSync(root, 0o000);
  try {
    await prune(bus);
  } finally {
    chmodSync(root, 0o700);
  }
  assert.equal(getMember(bus, OLD).deadSince, T0);
  assert.equal(journalLines(bus).some((l) => l.ev === 'prune-failed' || l.ev === 'read-failed'), true);
  assert.deepEqual(handedOf(bus, S2), ['letter-old.json']);
});

test('каталог записей не перечислить: перенос прошёл, одна строка uncertain-failed, записи на месте', async (t) => {
  if (!notRoot(t)) return;
  const { bus, mail, clear } = await world(t);
  const r = await mail(S1);
  const dir = join(bus.dir, 'handed', OLD);
  chmodSync(dir, 0o000);
  try {
    const got = await clear();
    assert.deepEqual(got.notified, []);
    assert.equal(getMember(bus, OLD).movedTo, NEW);
    assert.equal(ev(bus, 'uncertain-failed').length, 1);
    assert.equal(ev(bus, 'uncertain-failed')[0].id, OLD);
    assert.deepEqual(ev(bus, 'uncertain'), []);
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.deepEqual(handedOf(bus, OLD), [`${r.id}.json`]);
  assert.deepEqual(letters(bus, S1), []);
  assert.deepEqual(ev(bus, 'handed-failed'), [], 'удалять записи даже не пробовали');
});

test('вместо каталога записей файл: его не перечислить, но можно удалить - он остаётся', async (t) => {
  const { bus, clear } = await world(t);
  const path = join(bus.dir, 'handed', OLD);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'не каталог');
  assert.deepEqual((await clear()).notified, []);
  assert.equal(getMember(bus, OLD).movedTo, NEW);
  assert.equal(ev(bus, 'uncertain-failed').length, 1);
  assert.equal(readFileSync(path, 'utf8'), 'не каталог');
});

test('одна нечитаемая запись: она в журнале, об остальных предупреждаем, перенос прошёл', async (t) => {
  if (!notRoot(t)) return;
  const { bus, clear } = await world(t);
  addRec(bus, OLD, 'letter-ok');
  addRec(bus, OLD, 'letter-locked');
  chmodSync(recPath(bus, OLD, 'letter-locked'), 0o000);
  const got = await clear();
  assert.deepEqual(got.notified, [S1]);
  assert.deepEqual(ev(bus, 'uncertain').map((l) => l.msgId), ['letter-ok']);
  assert.equal(ev(bus, 'read-failed').filter((l) => l.path.includes('letter-locked')).length, 1);
  assert.equal(getMember(bus, OLD).movedTo, NEW);
});

test('ящик отправителя непригоден: result failed, другой отправитель предупреждён, перенос прошёл, записи удалены', async (t) => {
  if (!notRoot(t)) return;
  const { bus, mail, clear } = await world(t);
  const r1 = await mail(S1);
  const r2 = await mail(S2);
  const box = boxPath(bus, S1);
  mkdirSync(box, { recursive: true });
  chmodSync(box, 0o000);
  let got;
  try { got = await clear(); } finally { chmodSync(box, 0o700); }
  assert.deepEqual(got.notified, [S2]);
  assert.deepEqual(
    Object.fromEntries(ev(bus, 'uncertain').map((l) => [l.msgId, l.result])),
    { [r1.id]: 'failed', [r2.id]: 'warned' },
  );
  assert.deepEqual(ls(box), []);
  assert.equal(getMember(bus, OLD).movedTo, NEW);
  assert.deepEqual(handedOf(bus, OLD), []);
});

test('записи не удалить после переноса: регистрация прошла, строка в журнале', async (t) => {
  if (!notRoot(t)) return;
  const { bus, mail, clear } = await world(t);
  const r = await mail(S1);
  const dir = join(bus.dir, 'handed', OLD);
  chmodSync(dir, 0o500);
  let got;
  try { got = await clear(); } finally { chmodSync(dir, 0o700); }
  assert.equal(got.member.id, NEW);
  assert.deepEqual(got.notified, [S1]);
  assert.equal(getMember(bus, OLD).movedTo, NEW);
  assert.deepEqual(handedOf(bus, OLD), [`${r.id}.json`]);
  assert.equal(ev(bus, 'handed-failed').length, 1);
  assert.equal(ev(bus, 'handed-failed')[0].id, OLD);
});

test('журнал uncertain: msgId, from, to, since, basis, result', async (t) => {
  const { bus, clock, mail, clear } = await world(t);
  clock.t = T0 + 5;
  const r = await mail(S1);
  clock.t = T0 + 10;
  await clear();
  assert.deepEqual(ev(bus, 'uncertain'), [{
    t: T0 + 10, ev: 'uncertain', msgId: r.id, from: S1, to: OLD, since: T0, basis: 'registered', result: 'warned',
  }]);
});

for (const how of BREAKS) {
  test(`запись одного отправителя не прочитать посреди clear (${how}): у его писем failed, другой предупреждён, перенос прошёл, записи о передаче целы`, async (t) => {
    const w = await world(t);
    const { bus } = w;
    addRec(bus, OLD, 'letter-1', { from: S1 });
    addRec(bus, OLD, 'letter-2', { from: S2 });
    let restore;
    // switchedAt спрашивают уже после записи нового id и до поиска отправителей.
    w.switched.at = () => { restore ??= breakFile(memberPath(bus, S1), how); return null; };
    let r;
    try { r = await w.clear(); } finally { restore?.(); }
    assert.equal(typeof restore, 'function');
    assert.deepEqual(r.notified, [S2]);
    assert.deepEqual(ev(bus, 'uncertain').map((l) => [l.msgId, l.result]).sort(), [['letter-1', 'failed'], ['letter-2', 'warned']]);
    assert.deepEqual([letters(bus, S1).length, letters(bus, S2).length], [0, 1]);
    assert.equal(getMember(bus, OLD).movedTo, NEW);
    assert.deepEqual(handedOf(bus, OLD), ['letter-1.json', 'letter-2.json']);
    assert.equal(ev(bus, 'prune-failed').length, 1); // регистрация прошла, а уборки не было
  });
}
