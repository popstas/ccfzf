// Приёмник (runWaiter): ждёт писем и сроков, пишет их через write и выходит с кодом 2, только если сам
// удалил хоть что-то из написанного. Функции шины настоящие, блокировки настоящие, процессы - таблица procOf,
// часы свои (каждый вызов - следующая миллисекунда, так у каждой регистрации своё время).
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, {
  existsSync, mkdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { runWaiter } from '../../cli/lib/bus/waiter.mjs';
import { send, waiterAlive, deliver } from '../../cli/lib/bus/core.mjs';
import {
  put, take, ackLetters, peek,
} from '../../cli/lib/bus/mailbox.mjs';
import {
  register, removeMember, arrive, getMember,
} from '../../cli/lib/bus/members.mjs';
import {
  expectReply, replied, dropExpects, dueExpects,
} from '../../cli/lib/bus/expect.mjs';
import { withLock, tryLock, writeJson } from '../../cli/lib/bus/store.mjs';
import { renderLetter, renderNotice } from '../../cli/lib/bus/render.mjs';
import { PROC_UNKNOWN } from '../../cli/lib/bus/proc.mjs';
import {
  fakeBus, fakeProc, gate, soon, until, journalLines, breakFile, isRoot, RECORD_BREAKS, LIST_BREAKS, afterRead,
  failRead, failClose, lockWaiters, T0, memberPath, ls,
} from './bus-fake.mjs';

const MIN = 60000;
const S = '5e5e5e01-0000'; // отправитель, процесс 10
const A = 'aaaaaa01-0000'; // участник приёмника, процесс 20
const C = 'cccccc03-0000'; // другой участник, процесс 30
const N = 'eeeeee05-0000'; // новый id после clear
const Z = 'f2f2f202-0000'; // разговор после resume
const U = 'f1f1f101-0000'; // посторонний, процесс 90
const X = 'abcabc07-0000'; // разговор, который не вступал
const O = '0a0a0a08-0000'; // ещё одна запись того же процесса
const W = 77; // процесс самого приёмника
const LIMIT = 65536;

const realSleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
// Срок любого ожидания в проверке: на одном ядре под нагрузкой всё медленнее.
const done = (promise) => soon(promise, 30000);
const waitFor = (check) => until(check, 30000);
const strip = ({ t, ...rest }) => rest;
const ev = (bus, kind) => journalLines(bus).filter((l) => l.ev === kind).map(strip);
const waiterPath = (bus, id) => join(bus.dir, 'waiters', `${id}.json`);
const expectPath = (bus, id) => join(bus.dir, 'expect', `${id}.json`);
// Письма ящика: пары [id, to] по порядку файлов.
const box = (bus, id) => ls(join(bus.dir, 'mail', id)).filter((n) => /^\d+-[^.]+\.json$/.test(n))
  .map((n) => JSON.parse(readFileSync(join(bus.dir, 'mail', id, n), 'utf8'))).map((l) => [l.id, l.to]);
// Все ящики: id -> пары [id, to]; пустых нет.
const boxes = (bus) => Object.fromEntries(ls(join(bus.dir, 'mail')).map((id) => [id, box(bus, id)]).filter(([, l]) => l.length > 0));
const expects = (bus) => ls(join(bus.dir, 'expect')).filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5));
const noText = (bus, ...texts) => {
  const all = readFileSync(join(bus.dir, 'journal.jsonl'), 'utf8');
  for (const text of texts) assert.equal(all.includes(text), false, 'текст письма в журнале');
};

// Шина: S (процесс 10) - отправитель, U (90) - посторонний, A обслуживает процесс 20. Адаптер fake с wake waiter,
// hold берёт причину из w.hold. run - приёмник A: write копит тексты, sleep считает паузы опроса (w.polls)
// и зовёт w.onPoll, если он задан.
async function world(t) {
  const f = fakeBus({ wake: 'waiter' });
  t.after(f.cleanup);
  const { bus, procs } = f;
  let clock = T0;
  bus.now = () => { clock += 1; return clock; };
  const w = {
    ...f, writes: [], polls: 0, hold: null, onWrite: null, onPoll: null,
  };
  w.advance = (ms) => { clock += ms; };
  bus.adapters.fake.hold = (m, env) => (w.hold ? w.hold(m, env) : null);
  w.proc = (pid, over = {}) => { procs.set(pid, fakeProc(pid, over)); return fakeProc(pid, over); };
  w.add = async (id, pid, reason = 'startup', over = {}) => {
    const r = await register(bus, {
      id, tool: 'fake', name: `n-${id.slice(0, 6)}`, cwd: '/w', reason, proc: w.proc(pid), ...over,
    });
    return r.member;
  };
  w.letter = (id, to, body = `текст ${id}`, extra = {}) => ({
    id, from: { id: S, tool: 'fake', name: 'sender' }, to, ts: 0, body, ...extra,
  });
  w.put = async (id, to = A, body = undefined, extra = {}) => {
    const r = await put(bus, w.letter(id, to, body, extra));
    assert.deepEqual(r, { ok: true });
    return peek(bus, to, 256).letters.find((l) => l.id === id);
  };
  w.sleep = async (ms) => {
    w.polls += 1;
    if (w.onPoll) await w.onPoll(w.polls, ms);
    await realSleep(1);
  };
  w.run = (member = w.a, opts = {}) => runWaiter(bus, member, {
    write: async (text) => { w.writes.push(text); if (w.onWrite) await w.onWrite(text); },
    wait: w.sleep,
    takeoverMs: 300,
    sleep: w.sleep,
    waiterPid: W,
    waitMs: 300,
    ...opts,
  });
  w.s = await w.add(S, 10);
  await w.add(U, 90);
  w.a = await w.add(A, 20);
  w.proc(W);
  return w;
}

// Срок, который уже наступил: владелец owner ждёт ответа от ids.
async function dueExpect(w, msgId, owner = A, recipients = [C]) {
  await expectReply(w.bus, {
    msgId, owner, recipients, minutes: 1,
  });
  w.advance(2 * MIN);
  return dueExpects(w.bus, owner).find((e) => e.msgId === msgId);
}

// --- Тесты из плана ---

test('письмо head своему ребёнку приходит с пометкой your head', async (t) => {
  const w = await world(t);
  const stored = await w.put('letter-1');
  const dir = join(w.bus.env.HOME, '.ccfzf', 'children');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${A}.json`), JSON.stringify({ sessionId: A, headId: S }));
  assert.deepEqual(await done(w.run()), { code: 2 });
  assert.match(w.writes[0], /\), your head\n/);
  assert.deepEqual(w.writes, [renderLetter(stored, { fromHead: true })]);
});

test('письмо: write(renderLetter), потом ack, код 2', async (t) => {
  const w = await world(t);
  const stored = await w.put('letter-1');
  let during;
  w.onWrite = () => { during = box(w.bus, A); };
  assert.deepEqual(await done(w.run()), { code: 2 });
  assert.deepEqual(w.writes, [renderLetter(stored)]);
  assert.deepEqual(during, [['letter-1', A]], 'во время write письмо ещё в ящике');
  assert.deepEqual(box(w.bus, A), []);
  assert.deepEqual(ev(w.bus, 'hand'), [{
    ev: 'hand', msgId: 'letter-1', from: S, size: Buffer.byteLength(stored.body), to: A, result: 'ok',
  }]);
  assert.deepEqual(ev(w.bus, 'ack'), [{ ev: 'ack', msgId: 'letter-1', to: A }]);
  noText(w.bus, stored.body);
});

test('write бросил: код 0, письмо в ящике, причина в журнале', async (t) => {
  const w = await world(t);
  await w.put('letter-1');
  w.onWrite = () => { throw Object.assign(new Error('EPIPE: broken pipe, write'), { code: 'EPIPE' }); };
  assert.deepEqual(await done(w.run()), { code: 0 });
  assert.deepEqual(box(w.bus, A), [['letter-1', A]]);
  assert.deepEqual(ev(w.bus, 'write-failed'), [{ ev: 'write-failed', to: A, error: 'EPIPE: broken pipe, write' }]);
  assert.deepEqual([ev(w.bus, 'hand'), ev(w.bus, 'ack')], [[], []]);
});

test('hold: письмо ждёт, причина снята - отдано; одна причина - одна строка журнала', async (t) => {
  const w = await world(t);
  const stored = await w.put('letter-1');
  const reasons = ['active', 'active', 'question', 'active', 'question', null];
  const asked = [];
  w.hold = (m) => { asked.push(m.id); return reasons[Math.min(asked.length - 1, reasons.length - 1)]; };
  assert.deepEqual(await done(w.run()), { code: 2 });
  // Пять опросов с причиной, затем два вызова подряд (до чтения писем и перед write).
  assert.deepEqual(asked, [A, A, A, A, A, A, A]);
  assert.deepEqual(w.writes, [renderLetter(stored)]);
  assert.deepEqual(ev(w.bus, 'hold'), [
    {
      ev: 'hold', to: A, reason: 'active', msgIds: ['letter-1'],
    },
    {
      ev: 'hold', to: A, reason: 'question', msgIds: ['letter-1'],
    },
  ]);
  assert.deepEqual(box(w.bus, A), []);
});

test('срок: уведомление один раз, под hold ждёт, снято ответом - не приходит', async (t) => {
  const w = await world(t);
  const c = await w.add(C, 30);
  const due = await dueExpect(w, 'sent-0001', A, [C]);
  let held = 3;
  w.hold = () => (held-- > 0 ? 'active' : null);
  assert.deepEqual(await done(w.run()), { code: 2 });
  assert.deepEqual(w.writes, [renderNotice(due, [{ name: 'n-cccccc', alive: true }])]);
  assert.deepEqual(ev(w.bus, 'hold'), [{
    ev: 'hold', to: A, reason: 'active', msgIds: ['sent-0001'],
  }]);
  assert.deepEqual(ev(w.bus, 'deadline'), [{
    ev: 'deadline', msgId: 'sent-0001', owner: A, recipients: [C],
  }]);
  assert.deepEqual(expects(w.bus), []);
  // Второй раз не приходит. Новый срок снимает ответ C: приходит само письмо-ответ, а уведомления нет.
  await expectReply(w.bus, {
    msgId: 'sent-0002', owner: A, recipients: [C], minutes: 1,
  });
  const r = await send(w.bus, {
    from: c, to: [A], body: 'ответ', replyTo: 'sent-0002',
  });
  w.advance(2 * MIN);
  assert.deepEqual(expects(w.bus), []);
  assert.deepEqual(await done(w.run()), { code: 2 });
  assert.equal(w.writes.length, 2);
  assert.match(w.writes[1], new RegExp(`^\\[claude-wt mail ${r.id}\\]`));
  assert.equal(w.writes[1].includes('no reply'), false);
  assert.deepEqual(ev(w.bus, 'deadline').length, 1);
});

test('сначала уведомления, потом письма; вместе не больше 32 и 65536 байт, но минимум одно', async (t) => {
  const w = await world(t);
  await w.add(C, 30);
  for (let i = 0; i < 40; i += 1) await w.put(`letter-${String(i).padStart(2, '0')}`);
  // Позже срок - позже в тексте, даже если записан раньше.
  await expectReply(w.bus, {
    msgId: 'sent-late', owner: A, recipients: [C], minutes: 2,
  });
  await expectReply(w.bus, {
    msgId: 'sent-early', owner: A, recipients: [C], minutes: 1,
  });
  w.advance(3 * MIN);
  assert.deepEqual(await done(w.run()), { code: 2 });
  const parts = w.writes[0].split('\n\n[claude-wt ');
  assert.equal(parts.length, 32);
  assert.match(parts[0], /^\[claude-wt bus notice\] no reply to sent-early/);
  assert.match(parts[1], /^bus notice\] no reply to sent-late/);
  assert.match(parts[2], /^mail letter-00\]/);
  assert.match(parts[31], /^mail letter-29\]/);
  assert.deepEqual(box(w.bus, A).map(([id]) => id), Array.from({ length: 10 }, (_, i) => `letter-${30 + i}`));
  assert.deepEqual(expects(w.bus), []);
  // Байты: два больших письма вместе не влезают, уходит первое; следующее - отдельным выходом.
  const big = 'б'.repeat(20000); // 40000 байт
  const w2 = await world(t);
  const one = await w2.put('big-001', A, big);
  const two = await w2.put('big-002', A, big);
  assert.deepEqual(await done(w2.run()), { code: 2 });
  assert.deepEqual(await done(w2.run()), { code: 2 });
  assert.deepEqual(w2.writes, [renderLetter(one), renderLetter(two)]);
});

test('одно письмо с телом 65536 байт отдаётся целиком', async (t) => {
  const w = await world(t);
  const stored = await w.put('letter-big', A, 'x'.repeat(LIMIT));
  await w.put('letter-small');
  assert.deepEqual(await done(w.run()), { code: 2 });
  assert.deepEqual(w.writes, [renderLetter(stored)]);
  assert.ok(Buffer.byteLength(w.writes[0]) > LIMIT);
  assert.deepEqual(box(w.bus, A), [['letter-small', A]]);
});

test('предупреждение из ящика (notice): write получает ровно body, hold, порядок по ts и лимит 32/65536 действуют', async (t) => {
  const w = await world(t);
  const notice = (id, body) => put(w.bus, {
    id, from: null, to: A, ts: 0, notice: true, body,
  });
  await w.put('letter-0');
  await notice('notice-1', '[claude-wt bus notice] delivery uncertain\nоднa строка');
  await w.put('letter-2');
  let held = 2;
  w.hold = () => (held-- > 0 ? 'active' : null);
  assert.deepEqual(await done(w.run()), { code: 2 });
  assert.deepEqual(peek(w.bus, A).letters, []);
  const text = w.writes[0];
  const parts = text.split('\n\n');
  assert.ok(text.includes('\n\n[claude-wt bus notice] delivery uncertain\nоднa строка\n\n[claude-wt mail letter-2]'), 'notice - ровно body и на своём месте');
  assert.match(parts[0], /^\[claude-wt mail letter-0\]/);
  assert.deepEqual(ev(w.bus, 'hold').map((l) => l.msgIds), [['letter-0', 'notice-1', 'letter-2']]);
  // Лимит: 33 предупреждения - уходят 32; два по 40000 байт - уходит одно.
  const w2 = await world(t);
  for (let i = 0; i < 33; i += 1) {
    await put(w2.bus, {
      id: `notice-${String(i).padStart(2, '0')}`, from: null, to: A, ts: 0, notice: true, body: `n${i}`,
    });
  }
  assert.deepEqual(await done(w2.run()), { code: 2 });
  assert.equal(w2.writes[0], Array.from({ length: 32 }, (_, i) => `n${i}`).join('\n\n'));
  assert.deepEqual(box(w2.bus, A), [['notice-32', A]]);
  const w3 = await world(t);
  for (const id of ['notice-a', 'notice-b']) {
    await put(w3.bus, {
      id, from: null, to: A, ts: 0, notice: true, body: 'ж'.repeat(20000),
    });
  }
  assert.deepEqual(await done(w3.run()), { code: 2 });
  assert.deepEqual([w3.writes, box(w3.bus, A)], [['ж'.repeat(20000)], [['notice-b', A]]]);
});

test('второй приёмник того же id сразу выходит с кодом 0, первый живёт', async (t) => {
  const w = await world(t);
  await w.put('letter-1');
  w.hold = () => 'active';
  const first = w.run();
  await waitFor(() => w.polls >= 2);
  // Второй с огромным takeoverMs: ждать прежнего он не должен.
  const second = await done(w.run(w.a, { takeoverMs: 600000, sleep: realSleep }));
  assert.deepEqual(second, { code: 0 });
  assert.equal(waiterAlive(w.bus, w.a), true);
  const polls = w.polls;
  await waitFor(() => w.polls >= polls + 2);
  assert.deepEqual(ev(w.bus, 'waiter-exit'), [{ ev: 'waiter-exit', to: A, reason: 'receiver already running' }]);
  w.hold = () => null;
  assert.deepEqual(await done(first), { code: 2 });
  assert.equal(w.writes.length, 1);
});

test('после clear: старый приёмник вышел, новый дождался блокировки процесса и отдал письмо', async (t) => {
  const w = await world(t);
  const stored = await w.put('letter-1');
  w.hold = (m) => (m.id === A ? 'active' : null);
  // Старый приёмник стоит в паузе, пока проверка его не отпустит.
  const pause = gate();
  w.onPoll = async (n) => { if (n === 2) await pause.opened; };
  const old = w.run();
  await waitFor(() => w.polls >= 2);
  const n = await w.add(N, 20, 'clear');
  assert.deepEqual(boxes(w.bus), { [N]: [['letter-1', A]] });
  let tries = 0;
  const fresh = w.run(n, {
    takeoverMs: 600000,
    sleep: async () => { tries += 1; if (tries === 2) pause.open(); await realSleep(5); },
  });
  assert.deepEqual(await done(old), { code: 0 });
  assert.deepEqual(await done(fresh), { code: 2 });
  assert.ok(tries >= 2, 'новый ждал блокировку');
  assert.deepEqual(w.writes, [renderLetter(stored)]);
  assert.deepEqual(boxes(w.bus), {});
  assert.deepEqual(ev(w.bus, 'waiter-exit'), [{ ev: 'waiter-exit', to: A, reason: 'id changed' }]);
});

test('процесс закрыт, leave или другой id: код 0, письма на месте', async (t) => {
  for (const [what, change, where] of [
    ['процесс закрыт', (w) => w.procs.delete(20), A],
    ['другое время запуска', (w) => w.proc(20, { started: 5 }), A],
    ['другая загрузка', (w) => w.proc(20, { boot: 'boot-2' }), A],
    ['resume в другой id', (w) => w.add(Z, 20, 'resume'), A],
    ['clear в другой id', (w) => w.add(N, 20, 'clear'), N],
    ['leave', (w) => removeMember(w.bus, A), null],
  ]) {
    const w = await world(t);
    await w.put('letter-1');
    w.hold = () => 'active';
    const running = w.run();
    await waitFor(() => w.polls >= 2);
    await change(w);
    assert.deepEqual(await done(running), { code: 0 }, what);
    assert.deepEqual(w.writes, [], what);
    assert.deepEqual(boxes(w.bus), where ? { [where]: [['letter-1', A]] } : {}, what);
    assert.deepEqual(ev(w.bus, 'ack'), [], what);
    assert.equal(ev(w.bus, 'waiter-exit').length, 1, what);
  }
});

test('waiters/<id>.json есть, пока приёмник жив, и удалён после выхода', async (t) => {
  const w = await world(t);
  assert.equal(existsSync(waiterPath(w.bus, A)), false);
  const running = w.run();
  await waitFor(() => w.polls >= 2);
  assert.deepEqual(JSON.parse(readFileSync(waiterPath(w.bus, A), 'utf8')), { pid: W, pidStarted: 1000 + W, boot: 'boot-1' });
  assert.equal(waiterAlive(w.bus, w.a), true);
  const r = await send(w.bus, { from: w.s, to: [A], body: 'привет' });
  assert.deepEqual(r.results, [{ to: A, status: 'pending' }]);
  assert.deepEqual(await done(running), { code: 2 });
  assert.equal(existsSync(waiterPath(w.bus, A)), false);
  assert.equal(waiterAlive(w.bus, w.a), false);
});

// --- Во время write: события настоящими функциями ---

// Ошибка удаления только для path, остальные файлы удаляет настоящая функция. Снять - в finally.
function failUnlink(path, code = 'EIO') {
  const orig = fs.unlinkSync;
  fs.unlinkSync = (p, ...rest) => {
    if (p === path) throw Object.assign(new Error(`${code}: внесённая ошибка удаления`), { code });
    return orig(p, ...rest);
  };
  syncBuiltinESMExports();
  return () => { fs.unlinkSync = orig; syncBuiltinESMExports(); };
}
const letterFile = (bus, id, msgId) => join(bus.dir, 'mail', id, ls(join(bus.dir, 'mail', id)).find((n) => n.endsWith(`-${msgId}.json`)));
const statusOk = (results) => results.every((r) => r.status === 'pending' || r.status === 'stored');

test('находка: во время write 20 ушёл в Z (resume), 30 взял A (compact) - обе копии на месте со своим to, код 0, статусы не handed', async (t) => {
  const w = await world(t);
  await w.add(C, 30);
  const sent = await send(w.bus, { from: w.s, to: [A, C], body: 'общее письмо' });
  assert.ok(statusOk(sent.results));
  const statuses = [];
  w.onWrite = async () => {
    await w.add(Z, 20, 'resume');
    await w.add(A, 30, 'compact');
    assert.deepEqual(box(w.bus, A), [[sent.id, A], [sent.id, C]]);
    statuses.push(...(await send(w.bus, { from: w.s, to: [A], body: 'во время write' })).results);
  };
  assert.deepEqual(await done(w.run()), { code: 0 });
  assert.equal(w.writes.length, 1);
  assert.ok(w.writes[0].startsWith(`[claude-wt mail ${sent.id}]`));
  assert.deepEqual(box(w.bus, A).filter(([id]) => id === sent.id), [[sent.id, A], [sent.id, C]]);
  statuses.push(...(await send(w.bus, { from: w.s, to: [A], body: 'после' })).results);
  assert.ok(statusOk(statuses), JSON.stringify(statuses));
  assert.deepEqual(ev(w.bus, 'waiter-failed'), [{ ev: 'waiter-failed', to: A, error: 'process changed' }]);
  assert.deepEqual([ev(w.bus, 'ack'), ev(w.bus, 'hand')], [[], []]);
});

// Одно письмо без копий: событие во время write - код 0, письмо там, где его оставило событие.
const SINGLE = [
  ['resume в Z', (w) => w.add(Z, 20, 'resume'), { [A]: [['letter-1', A]] }, 'process changed'],
  ['clear в N', (w) => w.add(N, 20, 'clear'), { [N]: [['letter-1', A]] }, 'id changed'],
  ['A -> N -> A', async (w) => { await w.add(N, 20, 'clear'); await w.add(A, 20, 'resume'); }, { [N]: [['letter-1', A]] }, 'registration changed'],
  ['процесс закрыт', (w) => w.procs.delete(20), { [A]: [['letter-1', A]] }, 'process gone'],
  ['тот же pid, другое время запуска', (w) => w.proc(20, { started: 5 }), { [A]: [['letter-1', A]] }, 'process gone'],
  ['другая загрузка', (w) => w.proc(20, { boot: 'boot-2' }), { [A]: [['letter-1', A]] }, 'process gone'],
  ['leave', (w) => removeMember(w.bus, A), {}, 'not a member'],
  ['leave и новое вступление', async (w) => { await removeMember(w.bus, A); await w.add(A, 20); }, {}, 'registration changed'],
  ['resume в невступивший X (arrive снимает процесс)', async (w) => {
    assert.deepEqual(await arrive(w.bus, {
      id: X, tool: 'fake', name: 'x', cwd: '/w', proc: fakeProc(20), reason: 'resume',
    }), { member: null, released: [A] });
  }, { [A]: [['letter-1', A]] }, 'process changed'],
  ['новая регистрация того же id: resume', (w) => w.add(A, 20, 'resume'), { [A]: [['letter-1', A]] }, 'registration changed'],
  ['новая регистрация того же id: startup', (w) => w.add(A, 20, 'startup'), { [A]: [['letter-1', A]] }, 'registration changed'],
];
for (const [what, change, left, why] of SINGLE) {
  test(`одно письмо, во время write ${what}: код 0, удалено ничего${what === 'resume в Z' ? ', статусы не handed' : ''}`, async (t) => {
    const w = await world(t);
    const sent = await send(w.bus, { from: w.s, to: [A], body: 'одно письмо' });
    const id = sent.id;
    const rename = (m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.map(([, to]) => [id, to])]));
    const statuses = [...sent.results];
    w.onWrite = async () => {
      await change(w);
      if (what === 'resume в Z') {
        assert.deepEqual(box(w.bus, A), [[id, A]]);
        statuses.push(...(await send(w.bus, { from: w.s, to: [A], body: 'во время write' })).results);
      }
    };
    assert.deepEqual(await done(w.run()), { code: 0 });
    assert.equal(w.writes.length, 1);
    const kept = Object.fromEntries(Object.entries(boxes(w.bus)).map(([k, v]) => [k, v.filter(([m]) => m === id)]).filter(([, v]) => v.length));
    assert.deepEqual(kept, rename(left));
    assert.deepEqual(ev(w.bus, 'ack'), []);
    assert.deepEqual(ev(w.bus, 'waiter-failed'), [{ ev: 'waiter-failed', to: A, error: why }]);
    if (what === 'resume в Z') {
      statuses.push(...(await send(w.bus, { from: w.s, to: [A], body: 'после' })).results);
      assert.ok(statusOk(statuses), JSON.stringify(statuses));
    }
  });
}

test('новая регистрация того же id во время write: compact - код 2, письмо подтверждено', async (t) => {
  const w = await world(t);
  await w.put('letter-1');
  w.onWrite = () => w.add(A, 20, 'compact');
  assert.deepEqual(await done(w.run()), { code: 2 });
  assert.deepEqual(boxes(w.bus), {});
});

// Настоящими функциями joinedAt меняется только вместе с registeredAt (leave и новое вступление). Здесь запись
// правят руками (сбой, а не обычная работа), чтобы проверить сравнение joinedAt отдельно.
test('после write другой joinedAt при том же registeredAt (запись правили руками): код 0, письмо на месте', async (t) => {
  const w = await world(t);
  await w.put('letter-1');
  w.onWrite = () => {
    const m = getMember(w.bus, A);
    writeJson(memberPath(w.bus, A), { ...m, joinedAt: m.joinedAt + 1 });
  };
  assert.deepEqual(await done(w.run()), { code: 0 });
  assert.deepEqual(boxes(w.bus), { [A]: [['letter-1', A]] });
  assert.deepEqual(ev(w.bus, 'waiter-failed'), [{ ev: 'waiter-failed', to: A, error: 'registration changed' }]);
});

test('новая регистрация того же id во время write: её приёмник видит живой приёмник этого id и сразу выходит, старый возвращает 0, письмо ждёт', async (t) => {
  const w = await world(t);
  await w.put('letter-1');
  let second;
  w.onWrite = async () => {
    const again = await w.add(A, 20, 'startup');
    second = await done(w.run(again, { takeoverMs: 600000, sleep: realSleep }));
  };
  assert.deepEqual(await done(w.run()), { code: 0 });
  assert.deepEqual(second, { code: 0 });
  assert.equal(w.writes.length, 1);
  assert.deepEqual(boxes(w.bus), { [A]: [['letter-1', A]] });
  assert.deepEqual(ev(w.bus, 'waiter-exit'), [{ ev: 'waiter-exit', to: A, reason: 'receiver already running' }]);
  assert.deepEqual(ev(w.bus, 'waiter-failed'), [{ ev: 'waiter-failed', to: A, error: 'registration changed' }]);
});

test('resume в невступивший X до write (arrive снимает процесс): приёмник выходит с кодом 0 и ничего не пишет', async (t) => {
  const w = await world(t);
  await w.put('letter-1');
  w.hold = () => 'active';
  const running = w.run();
  await waitFor(() => w.polls >= 2);
  assert.deepEqual(await arrive(w.bus, {
    id: X, tool: 'fake', name: 'x', cwd: '/w', proc: fakeProc(20), reason: 'resume',
  }), { member: null, released: [A] });
  assert.deepEqual(await done(running), { code: 0 });
  assert.deepEqual(w.writes, []);
  assert.deepEqual(boxes(w.bus), { [A]: [['letter-1', A]] });
  assert.deepEqual(ev(w.bus, 'waiter-exit'), [{ ev: 'waiter-exit', to: A, reason: 'process changed' }]);
});

test('сорванный перенос во время write: у процесса две читаемые записи - код 0, письмо на месте (другая новее и старше)', async (t) => {
  for (const older of [false, true]) {
    const w = await world(t);
    await w.put('letter-1');
    const other = older ? O : N;
    // Обычный файл на месте ящика нового id: moveBox падает уже после записи нового id.
    writeFileSync(join(w.bus.dir, 'mail', other), '');
    w.onWrite = async () => {
      if (older) w.advance(-3600000); // часы назад: новая запись старше записи A
      await assert.rejects(w.add(other, 20, 'clear'), /ENOTDIR/);
      const [a, o] = [getMember(w.bus, A), getMember(w.bus, other)];
      assert.deepEqual([a.pid, a.movedTo, o.pid], [20, undefined, 20]);
      assert.equal(o.updatedAt < a.updatedAt, older);
    };
    assert.deepEqual(await done(w.run()), { code: 0 }, String(older));
    assert.deepEqual(box(w.bus, A), [['letter-1', A]], String(older));
    assert.deepEqual(ev(w.bus, 'waiter-failed'), [{ ev: 'waiter-failed', to: A, error: 'process serves another id' }]);
  }
});

// --- Нечитаемые записи ---

const breakRecord = (w, id, how) => breakFile(memberPath(w.bus, id), how);
const STOPS = [
  ...RECORD_BREAKS.flatMap((how) => [
    [`посторонняя запись, ${how}`, (w) => breakRecord(w, U, how)],
    [`своя запись, ${how}`, (w) => breakRecord(w, A, how)],
  ]),
  ...Object.entries(LIST_BREAKS).map(([what, spoil]) => [`список members: ${what}`, (w) => spoil(join(w.bus.dir, 'members'))]),
];

for (const [what, spoil] of STOPS) {
  test(`нечитаемо до write (${what}): ничего не печатает и ждёт, одна строка журнала; после починки отдаёт письмо один раз, код 2`, async (t) => {
    const w = await world(t);
    await w.add(C, 30);
    const stored = await w.put('letter-1');
    const due = await dueExpect(w, 'sent-0001');
    let restore = spoil(w);
    let running;
    try {
      running = w.run();
      await waitFor(() => w.polls >= 8);
      assert.deepEqual(w.writes, []);
      assert.deepEqual(ev(w.bus, 'waiter-paused'), [{ ev: 'waiter-paused', to: A, reason: 'members unreadable' }]);
      restore();
      restore = () => {};
    } finally {
      restore();
    }
    assert.deepEqual(await done(running), { code: 2 });
    assert.deepEqual(w.writes, [`${renderNotice(due, [{ name: 'n-cccccc', alive: true }])}\n\n${renderLetter(stored)}`]);
    assert.deepEqual([boxes(w.bus), expects(w.bus)], [{}, []]);
    assert.equal(ev(w.bus, 'waiter-paused').length, 1);
  });

  test(`нечитаемо во время write (${what}): код 0, письма и сроки на месте`, async (t) => {
    const w = await world(t);
    await w.add(C, 30);
    await w.put('letter-1');
    await dueExpect(w, 'sent-0001');
    let restore = () => {};
    w.onWrite = () => { restore = spoil(w); };
    let r;
    try { r = await done(w.run()); } finally { restore(); }
    assert.deepEqual(r, { code: 0 });
    assert.deepEqual([boxes(w.bus), expects(w.bus)], [{ [A]: [['letter-1', A]] }, ['sent-0001']]);
    assert.deepEqual(ev(w.bus, 'waiter-failed'), [{ ev: 'waiter-failed', to: A, error: 'members unreadable' }]);
  });
}

test('каталога members нет: своей записи нет - приёмник выходит с кодом 0 и до write, и после', async (t) => {
  for (const when of ['до write', 'во время write']) {
    const w = await world(t);
    await w.put('letter-1');
    const dir = join(w.bus.dir, 'members');
    const away = () => fs.renameSync(dir, `${dir}-saved`);
    if (when === 'до write') away(); else w.onWrite = away;
    const r = await done(w.run());
    fs.renameSync(`${dir}-saved`, dir);
    assert.deepEqual(r, { code: 0 }, when);
    assert.equal(w.writes.length, when === 'до write' ? 0 : 1);
    assert.deepEqual(boxes(w.bus), { [A]: [['letter-1', A]] });
    const line = when === 'до write' ? ev(w.bus, 'waiter-exit') : ev(w.bus, 'waiter-failed');
    assert.deepEqual(line.map((l) => l.reason ?? l.error), ['not a member']);
  }
});

// --- Ничего не изменилось ---

test('ничего не изменилось: код 2, удалены все копии группы, и пришедшая во время write; другое письмо остаётся', async (t) => {
  for (const arrives of [false, true]) {
    const w = await world(t);
    // O перешёл в A (clear): письмо на старый адрес O ляжет в ящик O, доставка перенесёт его в A.
    await w.add(O, 20);
    w.a = await w.add(A, 20, 'clear');
    const stored = await w.put('letter-1');
    const copyToO = async () => {
      await put(w.bus, w.letter('letter-1', O));
      await deliver(w.bus, { id: O });
    };
    if (!arrives) await copyToO();
    assert.deepEqual(box(w.bus, A), arrives ? [['letter-1', A]] : [['letter-1', A], ['letter-1', O]]);
    w.onWrite = async () => {
      if (arrives) await copyToO();
      await w.put('letter-2');
      assert.deepEqual(box(w.bus, A), [['letter-1', A], ['letter-1', O], ['letter-2', A]]);
    };
    assert.deepEqual(await done(w.run()), { code: 2 }, String(arrives));
    assert.deepEqual(w.writes, [renderLetter(stored)]);
    assert.deepEqual(boxes(w.bus), { [A]: [['letter-2', A]] }, String(arrives));
    assert.deepEqual(ev(w.bus, 'ack').length, 2);
  }
});

test('после clear во время write: новый приёмник отдаёт письмо один раз, старый вернул 0; без дублей и остатков', async (t) => {
  const w = await world(t);
  const stored = await w.put('letter-1');
  let fresh;
  w.onWrite = async () => {
    w.onWrite = null;
    const n = await w.add(N, 20, 'clear');
    fresh = w.run(n, { takeoverMs: 600000, sleep: (ms) => realSleep(ms) });
    await waitFor(() => lockWaiters(w.bus, 'members') === 0 && fresh !== undefined);
  };
  assert.deepEqual(await done(w.run()), { code: 0 });
  assert.deepEqual(await done(fresh), { code: 2 });
  assert.deepEqual(w.writes, [renderLetter(stored), renderLetter(stored)]);
  assert.deepEqual(boxes(w.bus), {});
  assert.deepEqual(ev(w.bus, 'hand').map((l) => l.to), [N]);
  assert.deepEqual(ev(w.bus, 'ack'), [{ ev: 'ack', msgId: 'letter-1', to: N }]);
});

test('members не взять после write: код 0, письма и сроки на месте, строка журнала; то же, если запись не прочитать', async (t) => {
  for (const how of ['lock', 'EIO']) {
    const w = await world(t);
    await w.add(C, 30);
    await w.put('letter-1');
    await dueExpect(w, 'sent-0001');
    let undo = () => {};
    w.onWrite = () => {
      if (how === 'lock') { const release = tryLock(w.bus, 'members'); undo = release; } else undo = failRead(memberPath(w.bus, A), 'EIO');
    };
    let r;
    try { r = await done(w.run()); } finally { undo(); }
    assert.deepEqual(r, { code: 0 }, how);
    assert.deepEqual([boxes(w.bus), expects(w.bus)], [{ [A]: [['letter-1', A]] }, ['sent-0001']]);
    assert.deepEqual(ev(w.bus, 'waiter-failed'), [{ ev: 'waiter-failed', to: A, error: how === 'lock' ? 'lock timeout' : 'members unreadable' }]);
  }
});

test('срок сняли ответом во время write, у другого поменяли dueAt или владельца: этот приёмник их не удалял, код 0', async (t) => {
  const w = await world(t);
  await w.add(C, 30);
  await dueExpect(w, 'sent-0001');
  await dueExpect(w, 'sent-0002');
  w.onWrite = async () => {
    assert.equal(await replied(w.bus, { from: { id: C }, replyTo: 'sent-0001' }), true);
    await expectReply(w.bus, {
      msgId: 'sent-0002', owner: A, recipients: [C], minutes: 1,
    });
  };
  assert.deepEqual(await done(w.run()), { code: 0 });
  assert.match(w.writes[0], /no reply to sent-0001[^]*no reply to sent-0002/);
  assert.deepEqual(expects(w.bus), ['sent-0002']);
  assert.deepEqual(ev(w.bus, 'waiter-failed'), [{ ev: 'waiter-failed', to: A, error: 'nothing confirmed' }]);
  assert.deepEqual(ev(w.bus, 'deadline'), []);
  // Владелец сменился (перенос сроков) - тоже не наше.
  const w2 = await world(t);
  await w2.add(C, 30);
  await w2.add(N, 40);
  await dueExpect(w2, 'sent-0003');
  w2.onWrite = async () => { await (await import('../../cli/lib/bus/expect.mjs')).moveExpect(w2.bus, A, N); };
  assert.deepEqual(await done(w2.run()), { code: 0 });
  assert.deepEqual(expects(w2.bus), ['sent-0003']);
  assert.equal(JSON.parse(readFileSync(expectPath(w2.bus, 'sent-0003'), 'utf8')).owner, N);
});

// --- Ошибки подтверждения ---

// Держать блокировку во время write и отпустить после выхода приёмника.
async function runHolding(w, name, opts) {
  let release = null;
  const previous = w.onWrite;
  w.onWrite = async (text) => { release = tryLock(w.bus, name); assert.ok(release, name); if (previous) await previous(text); };
  try { return await done(w.run(w.a, opts)); } finally { release?.(); }
}

test('подтверждение: box-* не взять - письмо остаётся, срок снят, код 2; только письма - код 0 и строка', async (t) => {
  const w = await world(t);
  await w.add(C, 30);
  await w.put('letter-1');
  await dueExpect(w, 'sent-0001');
  assert.deepEqual(await runHolding(w, `box-${A}`), { code: 2 });
  assert.deepEqual([boxes(w.bus), expects(w.bus)], [{ [A]: [['letter-1', A]] }, []]);
  assert.deepEqual(ev(w.bus, 'ack-failed'), [{
    ev: 'ack-failed', msgId: 'letter-1', to: A, error: 'lock timeout',
  }]);
  assert.deepEqual(ev(w.bus, 'hand').map((l) => l.msgId), ['letter-1']);
  assert.deepEqual(ev(w.bus, 'deadline').map((l) => l.msgId), ['sent-0001']);
  const w2 = await world(t);
  await w2.put('letter-1');
  assert.deepEqual(await runHolding(w2, `box-${A}`), { code: 0 });
  assert.deepEqual(boxes(w2.bus), { [A]: [['letter-1', A]] });
  assert.deepEqual(ev(w2.bus, 'ack-failed').length, 1);
  assert.deepEqual(ev(w2.bus, 'waiter-failed'), [{ ev: 'waiter-failed', to: A, error: 'nothing confirmed' }]);
  assert.deepEqual(ev(w2.bus, 'hand'), []);
});

test('подтверждение: ошибка на втором из трёх писем - код 2, второе остаётся, первое и третье удалены', async (t) => {
  const w = await world(t);
  for (const id of ['letter-1', 'letter-2', 'letter-3']) await w.put(id);
  const undo = failUnlink(letterFile(w.bus, A, 'letter-2'));
  let r;
  try { r = await done(w.run()); } finally { undo(); }
  assert.deepEqual(r, { code: 2 });
  assert.deepEqual(box(w.bus, A), [['letter-2', A]]);
  assert.deepEqual(ev(w.bus, 'ack-failed').map((l) => [l.msgId, l.error]), [['letter-2', 'EIO: внесённая ошибка удаления']]);
  assert.deepEqual(ev(w.bus, 'hand').map((l) => l.msgId), ['letter-1', 'letter-2', 'letter-3']);
});

test('подтверждение: письма удалены, а expect не взять - код 2; ничего не удалено и expect не взять - код 0', async (t) => {
  const w = await world(t);
  await w.add(C, 30);
  await w.put('letter-1');
  await dueExpect(w, 'sent-0001');
  assert.deepEqual(await runHolding(w, 'expect'), { code: 2 });
  assert.deepEqual([boxes(w.bus), expects(w.bus)], [{}, ['sent-0001']]);
  assert.deepEqual(ev(w.bus, 'deadline-failed'), [{ ev: 'deadline-failed', to: A, error: 'lock timeout' }]);
  const w2 = await world(t);
  await w2.add(C, 30);
  await dueExpect(w2, 'sent-0001');
  assert.deepEqual(await runHolding(w2, 'expect'), { code: 0 });
  assert.deepEqual(expects(w2.bus), ['sent-0001']);
  assert.deepEqual(ev(w2.bus, 'waiter-failed'), [{ ev: 'waiter-failed', to: A, error: 'nothing confirmed' }]);
});

test('подтверждение: 32 письма берут box-<id> ровно один раз', async (t) => {
  const w = await world(t);
  for (let i = 0; i < 32; i += 1) await w.put(`letter-${String(i).padStart(2, '0')}`);
  let opens = 0;
  let undo = () => {};
  w.onWrite = () => { undo = afterRead('openSync', join(w.bus.dir, 'locks', `box-${A}.lock`), () => { opens += 1; }); };
  let r;
  try { r = await done(w.run()); } finally { undo(); }
  assert.deepEqual(r, { code: 2 });
  assert.deepEqual([opens, boxes(w.bus)], [1, {}]);
});

test('после write members берут ровно один раз: проверка, письма и сроки под одним захватом', async (t) => {
  const w = await world(t);
  await w.add(C, 30);
  await w.put('letter-1');
  await dueExpect(w, 'sent-0001');
  let opens = 0;
  let undo = () => {};
  w.onWrite = () => { undo = afterRead('openSync', join(w.bus.dir, 'locks', 'members.lock'), () => { opens += 1; }); };
  let r;
  try { r = await done(w.run()); } finally { undo(); }
  assert.deepEqual(r, { code: 2 });
  assert.deepEqual([opens, boxes(w.bus), expects(w.bus)], [1, {}, []]);
});

test('после удаления: не удалить запись приёмника, не снять его блокировку, не записать журнал - код 2', async (t) => {
  for (const what of ['запись приёмника', 'блокировка', 'журнал']) {
    const w = await world(t);
    await w.put('letter-1');
    let undo = () => {};
    let broken = null;
    w.onWrite = () => {
      if (what === 'запись приёмника') undo = failUnlink(waiterPath(w.bus, A));
      if (what === 'блокировка') { broken = failClose(w.bus.dir, 'waiter-fake-20-1020.lock'); undo = () => broken.restore(); }
      if (what === 'журнал') {
        // Журнала до write ещё нет: на его месте каталог, и ни одна строка не запишется.
        const file = join(w.bus.dir, 'journal.jsonl');
        assert.equal(existsSync(file), false);
        mkdirSync(file);
        undo = () => rmSync(file, { recursive: true, force: true });
      }
    };
    let r;
    try { r = await done(w.run()); } finally { undo(); }
    assert.deepEqual(r, { code: 2 }, what);
    assert.deepEqual(boxes(w.bus), {}, what);
    if (broken) broken.assertReuse();
    assert.equal(existsSync(waiterPath(w.bus, A)), what === 'запись приёмника', what);
  }
});

test('частичная и неудачная запись: код 0, ничего не удалено, текста письма нет в журнале', async (t) => {
  for (const partial of [true, false]) {
    const w = await world(t);
    const stored = await w.put('letter-1', A, 'секретный текст письма');
    let got = '';
    const r = await done(w.run(w.a, {
      write: async (text) => {
        if (partial) got = text.slice(0, 40); // записали часть и узнали об этом
        throw new Error(`short write after ${got.length} bytes: ${text} | ${stored.body}`);
      },
    }));
    assert.deepEqual(r, { code: 0 });
    assert.deepEqual(boxes(w.bus), { [A]: [['letter-1', A]] });
    noText(w.bus, stored.body, renderLetter(stored));
    assert.deepEqual(ev(w.bus, 'write-failed'), [{
      ev: 'write-failed', to: A, error: `short write after ${got.length} bytes: [letter] | [letter]`,
    }]);
    assert.deepEqual(ev(w.bus, 'ack'), []);
  }
});

test('письмо забрал кто-то другой во время write, сроков нет: этот приёмник ничего не удалил - код 0', async (t) => {
  const w = await world(t);
  await w.put('letter-1');
  w.onWrite = async () => { assert.equal((await take(w.bus, A)).letters.length, 1); };
  assert.deepEqual(await done(w.run()), { code: 0 });
  assert.deepEqual(ev(w.bus, 'waiter-failed'), [{ ev: 'waiter-failed', to: A, error: 'nothing confirmed' }]);
  assert.deepEqual(ev(w.bus, 'hand'), []);
});

// --- Пределы ---

test('пределы: 32 части из сроков и писем вперемешку; ровно 65536 байт с разделителями - обе части, на байт больше - одна', async (t) => {
  const w = await world(t);
  await w.add(C, 30);
  for (let i = 0; i < 30; i += 1) await w.put(`letter-${String(i).padStart(2, '0')}`);
  for (let i = 0; i < 5; i += 1) {
    await expectReply(w.bus, {
      msgId: `sent-000${i}`, owner: A, recipients: [C], minutes: 1,
    });
  }
  w.advance(2 * MIN);
  assert.deepEqual(await done(w.run()), { code: 2 });
  const parts = w.writes[0].split('\n\n[claude-wt ');
  assert.equal(parts.length, 32);
  assert.deepEqual(parts.slice(0, 5).map((p) => /no reply to (\S+)/.exec(p)[1]), ['sent-0000', 'sent-0001', 'sent-0002', 'sent-0003', 'sent-0004']);
  assert.match(parts[31], /^mail letter-26\]/);
  assert.deepEqual([box(w.bus, A).length, expects(w.bus)], [3, []]);
  for (const extra of [0, 1]) {
    const v = await world(t);
    const first = await v.put('letter-a1', A, 'a'.repeat(30000));
    const empty = Buffer.byteLength(renderLetter({ ...first, id: 'letter-b2', body: '' }));
    const size = LIMIT - Buffer.byteLength(renderLetter(first)) - 2 - empty + extra;
    const second = await v.put('letter-b2', A, 'b'.repeat(size));
    assert.equal(Buffer.byteLength(`${renderLetter(first)}\n\n${renderLetter(second)}`), LIMIT + extra);
    assert.deepEqual(await done(v.run()), { code: 2 });
    assert.deepEqual(v.writes, extra ? [renderLetter(first)] : [`${renderLetter(first)}\n\n${renderLetter(second)}`], String(extra));
    assert.deepEqual(box(v.bus, A), extra ? [['letter-b2', A]] : []);
  }
});

test('пределы: следующее не влезло - меньшие после него не идут вперёд', async (t) => {
  const w = await world(t);
  const one = await w.put('letter-a1', A, 'a'.repeat(40000));
  await w.put('letter-b2', A, 'b'.repeat(40000));
  await w.put('letter-c3', A, 'c');
  assert.deepEqual(await done(w.run()), { code: 2 });
  assert.deepEqual(w.writes, [renderLetter(one)]);
  assert.deepEqual(box(w.bus, A).map(([id]) => id), ['letter-b2', 'letter-c3']);
});

// --- Каждая проверка перед write отдельно ---

test('проверка участника под members перед write: запись сменилась после опроса - ничего не написано, код 0', async (t) => {
  const w = await world(t);
  await w.put('letter-1');
  // Первый вызов hold - после проверки опроса и до members.
  w.hold = async () => { w.hold = null; await w.add(Z, 20, 'resume'); return null; };
  assert.deepEqual(await done(w.run()), { code: 0 });
  assert.deepEqual(w.writes, []);
  assert.deepEqual(boxes(w.bus), { [A]: [['letter-1', A]] });
  assert.deepEqual(ev(w.bus, 'waiter-exit'), [{ ev: 'waiter-exit', to: A, reason: 'process changed' }]);
});

test('второй вызов hold перед write: причина появилась после чтения писем - ничего не написано, приёмник ждёт дальше', async (t) => {
  const w = await world(t);
  const stored = await w.put('letter-1');
  const answers = [null, 'active', 'active', null, null];
  let n = 0;
  w.hold = () => answers[Math.min(n++, answers.length - 1)];
  assert.deepEqual(await done(w.run()), { code: 2 });
  assert.equal(n, 5);
  assert.deepEqual(w.writes, [renderLetter(stored)]);
  assert.deepEqual(ev(w.bus, 'hold'), [{
    ev: 'hold', to: A, reason: 'active', msgIds: ['letter-1'],
  }]);
});

test('hold бросил или вернул не строку: это причина удержания, одна строка журнала', async (t) => {
  const w = await world(t);
  const stored = await w.put('letter-1');
  const answers = [() => { throw new Error('state.json\nне прочитан'); }, () => { throw new Error('state.json\nне прочитан'); }, () => 42, () => null];
  let n = 0;
  w.hold = () => answers[Math.min(n++, answers.length - 1)]();
  assert.deepEqual(await done(w.run()), { code: 2 });
  assert.deepEqual(w.writes, [renderLetter(stored)]);
  assert.deepEqual(ev(w.bus, 'hold').map((l) => l.reason), ['hold failed: state.json не прочитан', 'held']);
});

test('hold не зовут, когда отдавать нечего; тела не читают, пока hold держит; одна ошибка чтения - одна строка за много опросов', async (t) => {
  const w = await world(t);
  let asked = 0;
  w.hold = () => { asked += 1; return 'active'; };
  const running = w.run();
  await waitFor(() => w.polls >= 5);
  assert.equal(asked, 0);
  // Нечитаемое письмо (каталог на месте файла) и нечитаемый срок.
  mkdirSync(join(w.bus.dir, 'mail', A, `${T0}-letter-dir.json`), { recursive: true });
  mkdirSync(join(w.bus.dir, 'expect', 'sent-0dir.json'), { recursive: true });
  const from = w.polls;
  await waitFor(() => w.polls >= from + 5);
  assert.ok(asked >= 4);
  assert.deepEqual(ev(w.bus, 'read-failed').map((l) => l.path), [join('expect', 'sent-0dir.json')]);
  assert.deepEqual(ev(w.bus, 'hold').map((l) => l.msgIds), [['letter-dir']]);
  w.hold = () => null;
  const later = w.polls;
  await waitFor(() => w.polls >= later + 5);
  assert.deepEqual(ev(w.bus, 'read-failed').map((l) => l.path).sort(), [join('expect', 'sent-0dir.json'), join('mail', A, `${T0}-letter-dir.json`)]);
  assert.deepEqual(w.writes, []);
  w.procs.delete(20);
  assert.deepEqual(await done(running), { code: 0 });
});

test('ящик не перечислить: код 0 и одна строка журнала', async (t) => {
  const w = await world(t);
  mkdirSync(join(w.bus.dir, 'mail'), { recursive: true });
  writeFileSync(join(w.bus.dir, 'mail', A), ''); // файл на месте ящика: ENOTDIR
  assert.deepEqual(await done(w.run()), { code: 0 });
  assert.deepEqual(ev(w.bus, 'waiter-failed').map((l) => l.to), [A]);
  assert.match(ev(w.bus, 'waiter-failed')[0].error, /ENOTDIR/);
});

test('процесс агента не узнать (PROC_UNKNOWN): не печатает и не уходит; после write - не подтверждает, код 0', async (t) => {
  const w = await world(t);
  const stored = await w.put('letter-1');
  const { procOf } = w.bus;
  let unknown = true;
  w.bus.procOf = (pid) => (pid === 20 && unknown ? PROC_UNKNOWN : procOf(pid));
  const running = w.run();
  await waitFor(() => w.polls >= 5);
  assert.deepEqual(w.writes, []);
  assert.deepEqual(ev(w.bus, 'waiter-paused'), [{ ev: 'waiter-paused', to: A, reason: 'process unknown' }]);
  unknown = false;
  assert.deepEqual(await done(running), { code: 2 });
  assert.deepEqual(w.writes, [renderLetter(stored)]);
  // То же во время write: проверка после write не проходит.
  const v = await world(t);
  await v.put('letter-1');
  const vProc = v.bus.procOf;
  v.onWrite = () => { v.bus.procOf = (pid) => (pid === 20 ? PROC_UNKNOWN : vProc(pid)); };
  assert.deepEqual(await done(v.run()), { code: 0 });
  assert.deepEqual(boxes(v.bus), { [A]: [['letter-1', A]] });
  assert.deepEqual(ev(v.bus, 'waiter-failed'), [{ ev: 'waiter-failed', to: A, error: 'process unknown' }]);
});

test('свой процесс приёмника не прочитать: код 0 и строка журнала, записи приёмника нет', async (t) => {
  const w = await world(t);
  await w.put('letter-1');
  w.procs.delete(W);
  assert.deepEqual(await done(w.run()), { code: 0 });
  assert.deepEqual(ev(w.bus, 'waiter-failed'), [{ ev: 'waiter-failed', to: A, error: 'waiter process unreadable' }]);
  assert.equal(existsSync(waiterPath(w.bus, A)), false);
  assert.deepEqual(w.writes, []);
});

// --- Захват блокировки процесса ---

const LOCK = 'waiter-fake-20-1020';

test('блокировка занята, записи приёмника ещё нет: ждём; запись появилась - выходим сразу, код 0', async (t) => {
  const w = await world(t);
  await w.put('letter-1');
  const release = tryLock(w.bus, LOCK);
  let tries = 0;
  try {
    const r = await done(w.run(w.a, {
      takeoverMs: 600000,
      sleep: async () => {
        tries += 1;
        if (tries === 3) {
          w.proc(88);
          writeJson(waiterPath(w.bus, A), { pid: 88, pidStarted: 1088, boot: 'boot-1' });
        }
      },
    }));
    assert.deepEqual(r, { code: 0 });
  } finally { release(); }
  assert.equal(tries, 3);
  assert.deepEqual(ev(w.bus, 'waiter-exit'), [{ ev: 'waiter-exit', to: A, reason: 'receiver already running' }]);
  assert.deepEqual(JSON.parse(readFileSync(waiterPath(w.bus, A), 'utf8')).pid, 88, 'чужую запись не трогает');
  assert.deepEqual(w.writes, []);
});

test('блокировка занята до конца ожидания: код 0, строка журнала, письмо на месте; освободилась на последней паузе - отдаёт', async (t) => {
  for (const freeAtEnd of [false, true]) {
    const w = await world(t);
    await w.put('letter-1');
    let release = tryLock(w.bus, LOCK);
    const slept = [];
    let r;
    try {
      r = await done(w.run(w.a, {
        takeoverMs: 250,
        sleep: async (ms) => {
          slept.push(ms);
          if (freeAtEnd && slept.reduce((a, b) => a + b, 0) >= 250) { release(); release = () => {}; }
        },
      }));
    } finally { release(); }
    assert.deepEqual(slept.slice(0, 3), [100, 100, 50], String(freeAtEnd));
    assert.deepEqual(r, { code: freeAtEnd ? 2 : 0 }, String(freeAtEnd));
    if (freeAtEnd) {
      assert.deepEqual(boxes(w.bus), {});
    } else {
      assert.deepEqual(slept, [100, 100, 50]);
      assert.deepEqual(boxes(w.bus), { [A]: [['letter-1', A]] });
      assert.deepEqual(ev(w.bus, 'waiter-failed'), [{ ev: 'waiter-failed', to: A, error: 'takeover timeout' }]);
      assert.equal(existsSync(waiterPath(w.bus, A)), false);
    }
  }
});

// --- Запись приёмника ---

test('запись приёмника: удаляет только владелец; dropMember удаляет её; после leave и нового вступления пишется снова', async (t) => {
  const w = await world(t);
  w.hold = () => 'active';
  const pause = gate();
  let leaveJoin = false;
  w.onPoll = async (n) => {
    if (n === 3) await pause.opened;
    if (leaveJoin) {
      leaveJoin = false;
      await removeMember(w.bus, A); // dropMember удаляет и запись приёмника
      assert.equal(existsSync(waiterPath(w.bus, A)), false);
      await w.add(A, 20);
    }
  };
  const running = w.run();
  await waitFor(() => w.polls >= 3);
  assert.equal(waiterAlive(w.bus, w.a), true);
  leaveJoin = true;
  pause.open();
  await waitFor(() => w.polls >= 5);
  assert.equal(waiterAlive(w.bus, getMember(w.bus, A)), true, 'запись написана снова');
  // Чужая запись на её месте: приёмник её не перезаписывает и при выходе не удаляет.
  w.proc(88);
  writeJson(waiterPath(w.bus, A), { pid: 88, pidStarted: 1088, boot: 'boot-1' });
  const at = w.polls;
  await waitFor(() => w.polls >= at + 3);
  w.procs.delete(20);
  assert.deepEqual(await done(running), { code: 0 });
  assert.equal(JSON.parse(readFileSync(waiterPath(w.bus, A), 'utf8')).pid, 88);
});

test('dropMember удаляет запись приёмника вместе с участником', async (t) => {
  const w = await world(t);
  writeJson(waiterPath(w.bus, A), { pid: W, pidStarted: 1000 + W, boot: 'boot-1' });
  writeJson(waiterPath(w.bus, U), { pid: W, pidStarted: 1000 + W, boot: 'boot-1' });
  await removeMember(w.bus, A);
  assert.deepEqual(ls(join(w.bus.dir, 'waiters')), [`${U}.json`]);
});

// --- dropExpects и ackLetters напрямую ---

test('dropExpects: удаляет только ту же запись; пропавшая и изменённая не удалены; сбой одной не мешает остальным; id до удаления', async (t) => {
  const w = await world(t);
  const at = (id) => dueExpect(w, id);
  const [e1, e2, e3, e4] = [await at('sent-0001'), await at('sent-0002'), await at('sent-0003'), await at('sent-0004')];
  await expectReply(w.bus, {
    msgId: 'sent-0002', owner: A, recipients: [C], minutes: 1,
  }); // другой dueAt
  writeJson(expectPath(w.bus, 'sent-0003'), { ...e3, owner: N }); // другой владелец
  fs.renameSync(expectPath(w.bus, 'sent-0004'), `${expectPath(w.bus, 'sent-0004')}-saved`);
  mkdirSync(expectPath(w.bus, 'sent-0004')); // не прочитать: EISDIR
  const missing = { msgId: 'sent-0009', owner: A, dueAt: T0 };
  await assert.rejects(dropExpects(w.bus, [e1, { ...missing, msgId: '../x' }]), /bad id/);
  assert.deepEqual(expects(w.bus), ['sent-0001', 'sent-0002', 'sent-0003', 'sent-0004']);
  const r = await dropExpects(w.bus, [e1, e2, e3, e4, missing]);
  assert.deepEqual(r.deleted, ['sent-0001']);
  assert.deepEqual(r.errors.map((x) => [x.msgId, x.error.message]), [['sent-0004', 'expect unreadable: sent-0004: EISDIR']]);
  assert.deepEqual(expects(w.bus), ['sent-0002', 'sent-0003', 'sent-0004']);
  // Блокировку не получили - исключение, ничего не удалено.
  const release = tryLock(w.bus, 'expect');
  try {
    await assert.rejects(dropExpects(w.bus, [dueExpects(w.bus, N)[0]], { waitMs: 100 }), /lock timeout/);
  } finally { release(); }
  assert.deepEqual(expects(w.bus), ['sent-0002', 'sent-0003', 'sent-0004']);
});

test('ackLetters: все копии письма, конфликт, нечитаемая копия, сбой одного письма, один захват box-<id>', async (t) => {
  const w = await world(t);
  await w.add(O, 40);
  await w.add(N, 50);
  const write = (name, value) => writeJson(join(w.bus.dir, 'mail', A, name), value);
  const one = w.letter('letter-1', A);
  write('10-letter-1.json', { ...one, ts: 10 });
  write('11-letter-1.json', { ...one, to: O, ts: 11 }); // копия другого получателя
  write('12-letter-2.json', { ...w.letter('letter-2', A), ts: 12 });
  write('13-letter-2.json', { ...w.letter('letter-2', A, 'другое'), ts: 13 }); // конфликт
  write('14-letter-3.json', { ...w.letter('letter-3', A), ts: 14 });
  mkdirSync(join(w.bus.dir, 'mail', A, '15-letter-3.json')); // нечитаемая копия: остаётся
  write('16-letter-4.json', { ...w.letter('letter-4', A), ts: 16 });
  write('17-letter-5.json', { ...w.letter('letter-5', A), ts: 17 });
  let opens = 0;
  const undoOpen = afterRead('openSync', join(w.bus.dir, 'locks', `box-${A}.lock`), () => { opens += 1; });
  const undo = failUnlink(join(w.bus.dir, 'mail', A, '16-letter-4.json'));
  let r;
  try {
    r = await ackLetters(w.bus, A, ['letter-1', 'letter-2', 'letter-3', 'letter-4', 'letter-5'].map((id) => w.letter(id, A)));
  } finally { undo(); undoOpen(); }
  assert.equal(opens, 1);
  assert.deepEqual(r.deleted, [
    { msgId: 'letter-1', to: A }, { msgId: 'letter-1', to: O }, { msgId: 'letter-3', to: A }, { msgId: 'letter-5', to: A },
  ]);
  assert.deepEqual(r.errors.map((x) => [x.msgId, x.error.message]), [
    ['letter-2', 'id conflict: different letters have the id letter-2'],
    ['letter-4', 'EIO: внесённая ошибка удаления'],
  ]);
  assert.deepEqual(ls(join(w.bus.dir, 'mail', A)), ['12-letter-2.json', '13-letter-2.json', '15-letter-3.json', '16-letter-4.json']);
  // Блокировку не получили - исключение, ничего не удалено.
  const release = tryLock(w.bus, `box-${A}`);
  try {
    await assert.rejects(ackLetters(w.bus, A, [w.letter('letter-2', A)], { waitMs: 100 }), /lock timeout/);
  } finally { release(); }
});

// --- Лёгкий приёмник: ожидание событий вместо опроса, уход, когда ждать нечего ---

// Пауза опроса - ошибка: настоящий приёмник между проходами ждёт событий, а не спит.
const noPolls = async () => { throw new Error('опрос'); };
// Наблюдатель и таймеры процесса: после выхода приёмника их не больше, чем до него.
// Закрытый наблюдатель исчезает из списка не сразу, а после оборота цикла событий.
const handles = async () => {
  await realSleep(50);
  return process.getActiveResourcesInfo().filter((r) => r === 'FSEventWrap' || r === 'Timeout').length;
};
// Настоящий наблюдатель: wait не передан, страховка далеко, sleep - только для takeover и здесь не нужен.
const watched = (w, opts = {}) => w.run(w.a, {
  wait: undefined, sleep: noPolls, safetyMs: 600000, ...opts,
});

test('просыпается от письма без опроса: ящика ещё нет, письмо создаёт mail/<id>, код 2; наблюдатели закрыты', async (t) => {
  const w = await world(t);
  assert.equal(existsSync(join(w.bus.dir, 'mail', A)), false);
  const before = await handles();
  const running = watched(w);
  await realSleep(100);
  const stored = await w.put('letter-1');
  assert.deepEqual(await soon(running, 5000), { code: 2 });
  assert.deepEqual(w.writes, [renderLetter(stored)]);
  assert.equal(await handles(), before);
});

test('срок приходит по таймеру ближайшего dueAt, без опроса', async (t) => {
  const w = await world(t);
  w.bus.now = () => Date.now();
  await expectReply(w.bus, {
    msgId: 'deadline-1', owner: A, recipients: [C], minutes: 0.005,
  });
  const before = await handles();
  const started = Date.now();
  assert.deepEqual(await soon(watched(w), 5000), { code: 2 });
  assert.ok(Date.now() - started >= 250, 'не раньше срока');
  assert.equal(w.writes.length, 1);
  assert.match(w.writes[0], /deadline-1|n-cccccc|cccccc03/);
  assert.equal(await handles(), before);
});

test('ждать нечего (живые участники без своего канала закрылись): код 0, waiter-exit nothing to wait, записи приёмника нет', async (t) => {
  const w = await world(t);
  const waits = [];
  const running = w.run(w.a, { wait: async (ms) => { waits.push(ms); await realSleep(1); } });
  await waitFor(() => waits.length >= 2);
  assert.equal(existsSync(waiterPath(w.bus, A)), true);
  w.procs.delete(10);
  w.procs.delete(90);
  assert.deepEqual(await soon(running, 5000), { code: 0 });
  assert.deepEqual(ev(w.bus, 'waiter-exit'), [{ ev: 'waiter-exit', to: A, reason: 'nothing to wait' }]);
  assert.equal(existsSync(waiterPath(w.bus, A)), false);
  assert.ok(waits.every((ms) => ms <= 15000), `страховка не больше 15 с: ${waits}`);
});

test('письмо пришло, когда приёмник уже снял свою запись перед уходом: не уходит, отдаёт письмо', async (t) => {
  const w = await world(t);
  w.procs.delete(10);
  w.procs.delete(90);
  const file = waiterPath(w.bus, A);
  const orig = fs.unlinkSync;
  let dropped = 0;
  fs.unlinkSync = (p, ...rest) => {
    const r = orig(p, ...rest);
    if (p === file && dropped++ === 0) {
      mkdirSync(join(w.bus.dir, 'mail', A), { recursive: true });
      writeFileSync(join(w.bus.dir, 'mail', A, `5-late-1.json`), JSON.stringify({ ...w.letter('late-1', A), ts: 5 }));
    }
    return r;
  };
  syncBuiltinESMExports();
  let r;
  try {
    r = await soon(w.run(w.a, { wait: async () => { await realSleep(1); } }), 5000);
  } finally { fs.unlinkSync = orig; syncBuiltinESMExports(); }
  assert.deepEqual(r, { code: 2 });
  assert.equal(w.writes.length, 1);
  assert.match(w.writes[0], /текст late-1/);
  assert.deepEqual(ev(w.bus, 'waiter-exit'), []);
});

test('пока hold держит письмо: чужой state-файл не будит, свой - будит; наблюдатель только на нужное имя', async (t) => {
  const w = await world(t);
  const dir = join(w.bus.dir, '..', `state-${A}`);
  mkdirSync(dir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  w.bus.adapters.fake.holdWatch = (m) => [{ dir, prefix: `${m.id}.` }];
  let holds = 0;
  let held = true;
  w.hold = () => { holds += 1; return held ? 'active' : null; };
  await w.put('letter-1');
  const running = watched(w);
  await waitFor(() => holds >= 1);
  await realSleep(100);
  const settled = holds;
  writeFileSync(join(dir, 'ffffffff-0000.state.json'), '{"state":"active"}');
  await realSleep(200);
  assert.equal(holds, settled, 'чужой файл не будит');
  held = false;
  writeFileSync(join(dir, `${A}.state.json`), '{"state":"idle"}');
  assert.deepEqual(await soon(running, 5000), { code: 2 });
  assert.equal(w.writes.length, 1);
});

test('сроки не прочитать (expect - не каталог), а больше ждать нечего: приёмник не уходит; починили - уходит', async (t) => {
  const w = await world(t);
  w.procs.delete(10);
  w.procs.delete(90);
  writeFileSync(join(w.bus.dir, 'expect'), '');
  const running = w.run();
  await waitFor(() => w.polls >= 5);
  assert.deepEqual(journalLines(w.bus).filter((l) => /waiter/.test(l.ev)).map(strip), []);
  // Починили: сроков нет, ящик пуст, живых без своего канала нет - теперь ждать нечего.
  rmSync(join(w.bus.dir, 'expect'));
  assert.deepEqual(await done(running), { code: 0 });
  assert.deepEqual(ev(w.bus, 'waiter-exit'), [{ ev: 'waiter-exit', to: A, reason: 'nothing to wait' }]);
});

test('после clear с настоящим наблюдателем: старый уходит по событию members, новый берёт блокировку раньше takeoverMs и отдаёт письмо', async (t) => {
  const w = await world(t);
  const old = watched(w);
  await waitFor(() => existsSync(waiterPath(w.bus, A)));
  const n = await w.add(N, 20, 'clear');
  const stored = await w.put('letter-1', N);
  const started = Date.now();
  const fresh = w.run(n, {
    wait: undefined, sleep: realSleep, safetyMs: 600000, takeoverMs: 5000,
  });
  assert.deepEqual(await soon(old, 5000), { code: 0 });
  assert.deepEqual(await soon(fresh, 5000), { code: 2 });
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} мс`);
  assert.deepEqual(w.writes, [renderLetter(stored)]);
  // Какое из двух изменений записей старый увидит первым, решает событие: обе причины - уход.
  const exits = ev(w.bus, 'waiter-exit');
  assert.equal(exits.length, 1);
  assert.ok(['id changed', 'process serves another id'].includes(exits[0].reason), exits[0].reason);
});

test('leave с настоящим наблюдателем: приёмник уходит по событию members, не дожидаясь страховки', async (t) => {
  const w = await world(t);
  const running = watched(w);
  await waitFor(() => existsSync(waiterPath(w.bus, A)));
  await removeMember(w.bus, A);
  assert.deepEqual(await soon(running, 3000), { code: 0 });
  assert.deepEqual(ev(w.bus, 'waiter-exit'), [{ ev: 'waiter-exit', to: A, reason: 'not a member' }]);
});

test('наблюдатель не взвести (ENOSPC): одна строка журнала watch-failed, проходы не реже раза в секунду, письмо доходит', async (t) => {
  const w = await world(t);
  const orig = fs.watch;
  fs.watch = () => { throw Object.assign(new Error('ENOSPC: внесённая ошибка'), { code: 'ENOSPC' }); };
  syncBuiltinESMExports();
  let r;
  try {
    const running = watched(w);
    await realSleep(1500);
    await w.put('letter-1');
    r = await soon(running, 5000);
  } finally { fs.watch = orig; syncBuiltinESMExports(); }
  assert.deepEqual(r, { code: 2 });
  assert.deepEqual(ev(w.bus, 'watch-failed'), [{ ev: 'watch-failed', to: A, error: 'ENOSPC' }]);
});

// Характеристика (принятое ограничение дизайна, п.3): приёмник ушёл, потом участник без своего канала снова
// жив и пишет. Приёмника нет - письмо честно stored/no receiver и ждёт следующего Stop или SessionStart.
test('ушёл, когда ждать нечего; потом пишет вернувшийся участник: stored/no receiver, письмо в ящике', async (t) => {
  const w = await world(t);
  w.procs.delete(10);
  w.procs.delete(90);
  assert.deepEqual(await done(w.run()), { code: 0 });
  w.proc(10);
  const r = await send(w.bus, { from: w.s, to: [A], body: 'ответ после возвращения' });
  assert.deepEqual(r.results, [{ to: A, status: 'stored', reason: 'no receiver' }]);
  assert.deepEqual(box(w.bus, A), [[r.id, A]]);
});
