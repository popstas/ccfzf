// Участники шины: регистрация, смена id, адрес, имя, очистка.
// Тесты работают только во временных каталогах и с подставными процессами.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, chmodSync, unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  register, servedBy, getMember, currentMember, listMembers, isAlive, resolveMember, removeMember, prune,
} from '../../cli/lib/bus/members.mjs';
import { send } from '../../cli/lib/bus/core.mjs';
import { withLock } from '../../cli/lib/bus/store.mjs';
import {
  fakeBus, fakeProc, breakFile, filesUnder, isRoot, BREAKS, LIST_BREAKS,
} from './bus-fake.mjs';

const DAY = 24 * 3600 * 1000;
const T0 = 1_700_000_000_000;
const OLD = 'aaaaaa01-0000';
const NEW = 'bbbbbb02-0000';
const THIRD = 'cccccc03-0000';

// Шина с одним живым процессом pid 10 (его обслуживает «сессия» fake).
function setup(t, opts) {
  const f = fakeBus(opts);
  t.after(f.cleanup);
  const proc = fakeProc(10);
  f.procs.set(10, proc);
  return { ...f, proc };
}

const reg = (bus, o) => register(bus, { tool: 'fake', cwd: '/w', reason: 'startup', ...o });
const memberPath = (bus, id) => join(bus.dir, 'members', `${id}.json`);
const readRec = (bus, id) => JSON.parse(readFileSync(memberPath(bus, id), 'utf8'));
const mailPath = (bus, id, f = '') => join(bus.dir, 'mail', id, f);
const putMail = (bus, id, name, text = 'x') => {
  mkdirSync(mailPath(bus, id), { recursive: true });
  writeFileSync(mailPath(bus, id, name), text);
};
const journalLines = (bus) => {
  try { return readFileSync(join(bus.dir, 'journal.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};
const snapshot = (bus) => Object.fromEntries(readdirSync(join(bus.dir, 'members')).map((f) => [f, readFileSync(join(bus.dir, 'members', f), 'utf8')]));
// Запись участника напрямую, без register: для состояний, которые register сам не создаёт.
const put = (bus, rec) => {
  mkdirSync(join(bus.dir, 'members'), { recursive: true });
  writeFileSync(memberPath(bus, rec.id), JSON.stringify(rec));
};
const rec = (id, over = {}) => ({
  id, tool: 'fake', name: id, cwd: '/w', pid: null, pidStarted: null, boot: null, joinedAt: T0, updatedAt: T0, registeredAt: T0, ...over,
});

test('clear и compact с новым неизвестным id: ящик переходит, старый адрес ведёт на новый', async (t) => {
  for (const reason of ['clear', 'compact']) {
    const { bus, proc } = setup(t);
    await reg(bus, { id: OLD, proc, name: 'w' });
    putMail(bus, OLD, '1-m1.json', 'письмо');
    const r = await reg(bus, { id: NEW, proc, reason, name: 'w' });
    assert.equal(r.ignored, false);
    assert.deepEqual(r.notified, []);
    assert.equal(r.member.id, NEW);
    assert.equal(readFileSync(mailPath(bus, NEW, '1-m1.json'), 'utf8'), 'письмо');
    assert.equal(existsSync(mailPath(bus, OLD)), false);
    const old = readRec(bus, OLD);
    assert.equal(old.movedTo, NEW);
    assert.equal(old.pid, null);
    assert.equal(readRec(bus, NEW).pid, 10);
    assert.equal(resolveMember(bus, OLD).member.id, NEW);
    assert.equal(servedBy(bus, 'fake', proc).id, NEW);
  }
});

test('перенос в уже существующий ящик ничего не теряет и не перезаписывает', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc });
  putMail(bus, OLD, '1-a.json', 'старое a');
  putMail(bus, OLD, '2-b.json', 'старое b');
  putMail(bus, NEW, '1-a.json', 'новое a');
  await reg(bus, { id: NEW, proc, reason: 'clear' });
  assert.equal(readFileSync(mailPath(bus, NEW, '1-a.json'), 'utf8'), 'новое a');
  assert.equal(readFileSync(mailPath(bus, NEW, '2-b.json'), 'utf8'), 'старое b');
  // Файл с занятым именем не пропал и не затёр чужой: он лёг под свободным именем, а старый ящик убран.
  assert.equal(readFileSync(mailPath(bus, NEW, '1-a.json.1'), 'utf8'), 'старое a');
  assert.equal(existsSync(mailPath(bus, OLD)), false);
});

test('resume другого разговора и unknown: ничего не переходит, у старого pid === null', async (t) => {
  for (const reason of ['resume', 'unknown', 'startup']) {
    const { bus, proc } = setup(t);
    await reg(bus, { id: OLD, proc });
    putMail(bus, OLD, '1-m1.json');
    await reg(bus, { id: NEW, proc, reason });
    assert.equal(existsSync(mailPath(bus, OLD, '1-m1.json')), true, reason);
    assert.equal(existsSync(mailPath(bus, NEW)), false, reason);
    const old = readRec(bus, OLD);
    assert.equal(old.pid, null, reason);
    assert.equal('movedTo' in old, false, reason);
    assert.equal(readRec(bus, NEW).pid, 10, reason);
    assert.equal(resolveMember(bus, OLD).member.id, OLD, reason);
  }
});

test('registeredAt === at при регистрации, кроме compact с тем же id; prune и правка имени его не меняют', async (t) => {
  const { bus, proc } = setup(t);
  const r1 = await reg(bus, { id: OLD, proc, at: 111 });
  assert.equal(r1.member.registeredAt, 111);
  assert.equal(r1.member.joinedAt, 111);
  const r2 = await reg(bus, { id: OLD, proc, reason: 'resume', at: 222 });
  assert.equal(r2.member.registeredAt, 222);
  assert.equal(r2.member.joinedAt, 111);
  // compact с новым id - обычная регистрация этого id.
  const r3 = await reg(bus, { id: NEW, proc, reason: 'compact', at: 333 });
  assert.equal(r3.member.registeredAt, 333);
  // правка имени (compact с тем же id) и prune поле не трогают
  const r4 = await reg(bus, { id: NEW, proc, reason: 'compact', at: 444, name: 'другое' });
  assert.equal(r4.member.name, 'другое');
  assert.equal(r4.member.registeredAt, 333);
  bus.now = () => T0 + 100;
  await prune(bus);
  assert.equal(readRec(bus, NEW).registeredAt, 333);
  assert.equal(readRec(bus, OLD).registeredAt, 222);
});

test('compact с тем же id и его повтор: registeredAt прежний; поля не было - его нет и после compact', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc, at: 50 });
  await reg(bus, { id: OLD, proc, reason: 'compact', at: 60 });
  await reg(bus, { id: OLD, proc, reason: 'compact', at: 70 });
  assert.equal(readRec(bus, OLD).registeredAt, 50);
  // запись без registeredAt (старый формат)
  const bare = rec(NEW, { pid: 10, pidStarted: proc.started, boot: proc.boot });
  delete bare.registeredAt;
  put(bus, bare);
  const r = await reg(bus, { id: NEW, proc, reason: 'compact', at: 80 });
  assert.equal('registeredAt' in r.member, false);
  assert.equal('registeredAt' in readRec(bus, NEW), false);
});

test('запоздалый compact после clear, и через цепочку из двух movedTo: ignored true, записи участников не изменились, одна строка журнала', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc });
  await reg(bus, { id: NEW, proc, reason: 'clear' });
  putMail(bus, NEW, '1-m.json');
  const before = snapshot(bus);
  const r = await reg(bus, { id: OLD, proc, reason: 'compact', at: T0 + 5 });
  assert.equal(r.ignored, true);
  assert.equal(r.member.id, NEW);
  assert.deepEqual(r.notified, []);
  assert.deepEqual(snapshot(bus), before);
  assert.equal(existsSync(mailPath(bus, NEW, '1-m.json')), true);
  const lines = journalLines(bus).filter((l) => l.ev === 'compact-ignored');
  assert.equal(lines.length, 1);
  assert.equal(journalLines(bus).length, 1);
  assert.equal(lines[0].id, OLD);

  // вторая смена: OLD -> NEW -> THIRD; compact от OLD и от NEW игнорируется
  await reg(bus, { id: THIRD, proc, reason: 'clear' });
  const before2 = snapshot(bus);
  for (const id of [OLD, NEW]) {
    const r2 = await reg(bus, { id, proc, reason: 'compact' });
    assert.equal(r2.ignored, true, id);
    assert.equal(r2.member.id, THIRD, id);
  }
  assert.deepEqual(snapshot(bus), before2);
  assert.equal(journalLines(bus).filter((l) => l.ev === 'compact-ignored').length, 3);
});

test('compact от старого id, если текущий id обслуживает не тот процесс, что прислал событие (другой pid или другой запуск, в том числе закрытый): ignored false, прежнее правило', async (t) => {
  // Сессия: OLD -> NEW за процессом pid 10; событие compact от OLD присылает `sender`.
  const cases = {
    'другой живой pid': (procs) => { const o = fakeProc(11); procs.set(11, o); return o; },
    'тот же pid, другой pidStarted': (procs, proc) => {
      const o = fakeProc(10, { started: proc.started + 1 });
      procs.set(10, o);
      return o;
    },
    'тот же pid и pidStarted, другой boot': (procs, proc) => {
      const o = fakeProc(10, { boot: 'boot-2', started: proc.started });
      procs.set(10, o);
      return o;
    },
    'процесс NEW закрыт, событие от нового процесса': (procs) => {
      procs.delete(10);
      const o = fakeProc(12);
      procs.set(12, o);
      return o;
    },
  };
  for (const [what, makeSender] of Object.entries(cases)) {
    const { bus, proc, procs } = setup(t);
    await reg(bus, { id: OLD, proc });
    await reg(bus, { id: NEW, proc, reason: 'clear' });
    const sender = makeSender(procs, proc);
    const r = await reg(bus, { id: OLD, proc: sender, reason: 'compact' });
    assert.equal(r.ignored, false, what);
    assert.equal(r.member.id, OLD, what);
    assert.equal('movedTo' in readRec(bus, OLD), false, what);
    assert.equal(readRec(bus, OLD).pid, sender.pid, what);
    assert.equal(journalLines(bus).some((l) => l.ev === 'compact-ignored'), false, what);
  }
});

test('запоздалый compact: процесс уже закрыт, но tool, pid, pidStarted и boot те же - ignored true, ничего не изменилось', async (t) => {
  const { bus, proc, procs } = setup(t);
  await reg(bus, { id: OLD, proc });
  await reg(bus, { id: NEW, proc, reason: 'clear' });
  putMail(bus, NEW, '1-m.json', 'письмо');
  procs.delete(10); // процесс вышел, пока хук ждал блокировку
  assert.equal(isAlive(bus, readRec(bus, NEW)), false);
  const files = snapshot(bus);
  const before = journalLines(bus).length;
  const r = await reg(bus, { id: OLD, proc, reason: 'compact' });
  assert.equal(r.ignored, true);
  assert.equal(r.member.id, NEW);
  assert.deepEqual(snapshot(bus), files);
  assert.equal(readFileSync(mailPath(bus, NEW, '1-m.json'), 'utf8'), 'письмо');
  assert.equal(existsSync(mailPath(bus, OLD)), false);
  const lines = journalLines(bus);
  assert.equal(lines.length, before + 1);
  assert.equal(lines.at(-1).ev, 'compact-ignored');
});

test('после запоздалого compact resume старого id снимает movedTo и возвращает ему адрес', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc });
  await reg(bus, { id: NEW, proc, reason: 'clear' });
  putMail(bus, NEW, '1-m.json');
  assert.equal((await reg(bus, { id: OLD, proc, reason: 'compact' })).ignored, true);
  const r = await reg(bus, { id: OLD, proc, reason: 'resume' });
  assert.equal(r.ignored, false);
  assert.equal('movedTo' in readRec(bus, OLD), false);
  assert.equal(readRec(bus, OLD).pid, 10);
  assert.equal(readRec(bus, NEW).pid, null);
  assert.equal(resolveMember(bus, OLD).member.id, OLD);
  // перешедшее остаётся у нового
  assert.equal(existsSync(mailPath(bus, NEW, '1-m.json')), true);
});

test('до SessionStart с новым id адрес остаётся старым', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc });
  putMail(bus, OLD, '1-m.json');
  assert.equal(resolveMember(bus, OLD).member.id, OLD);
  assert.equal(servedBy(bus, 'fake', proc).id, OLD);
  assert.equal('movedTo' in readRec(bus, OLD), false);
  assert.equal(existsSync(mailPath(bus, OLD, '1-m.json')), true);
});

test('возврат старого id через resume: movedTo снят, перешедшее остаётся у нового', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc, name: 'w' });
  putMail(bus, OLD, '1-m.json');
  await reg(bus, { id: NEW, proc, reason: 'clear', name: 'w' });
  const r = await reg(bus, { id: OLD, proc, reason: 'resume', name: 'w' });
  assert.equal(r.member.id, OLD);
  assert.equal('movedTo' in readRec(bus, OLD), false);
  assert.equal('deadSince' in readRec(bus, OLD), false);
  assert.equal(readRec(bus, NEW).pid, null);
  assert.equal(existsSync(mailPath(bus, NEW, '1-m.json')), true);
  assert.equal(existsSync(mailPath(bus, OLD, '1-m.json')), false);
  assert.equal(resolveMember(bus, OLD).member.id, OLD);
  assert.equal(resolveMember(bus, NEW).member.id, NEW);
});

test('имя: живой важнее закрытого, два живых тёзки - ambiguous', async (t) => {
  const { bus, proc, procs } = setup(t);
  // закрытые тёзки: имя занимает только живой, поэтому оба могут носить его
  put(bus, rec(OLD, { name: 'worker' }));
  put(bus, rec(NEW, { name: 'worker' }));
  const closed = resolveMember(bus, 'worker');
  assert.equal(closed.error, 'ambiguous');
  assert.deepEqual(closed.candidates.map((c) => c.id).sort(), [OLD, NEW]);
  // живой побеждает закрытых
  await reg(bus, { id: THIRD, proc, name: 'worker' });
  assert.equal(readRec(bus, THIRD).name, 'worker');
  assert.equal(resolveMember(bus, 'worker').member.id, THIRD);
  // два живых с одним именем (запись создана мимо register)
  const p2 = fakeProc(20);
  procs.set(20, p2);
  put(bus, rec('dddddd04-0000', { name: 'worker', pid: 20, pidStarted: p2.started, boot: p2.boot }));
  const two = resolveMember(bus, 'worker');
  assert.equal(two.error, 'ambiguous');
  assert.deepEqual(two.candidates.map((c) => c.id).sort(), [THIRD, 'dddddd04-0000']);
});

test('имя живого занято: новый получает имя-2, при возврате занятого имени тоже', async (t) => {
  const { bus, proc, procs } = setup(t);
  const p2 = fakeProc(20);
  const p3 = fakeProc(30);
  procs.set(20, p2);
  procs.set(30, p3);
  await reg(bus, { id: OLD, proc, name: 'worker' });
  const b = await reg(bus, { id: NEW, proc: p2, name: 'worker' });
  assert.equal(b.member.name, 'worker-2');
  const c = await reg(bus, { id: THIRD, proc: p3, name: 'worker' });
  assert.equal(c.member.name, 'worker-3');
  assert.equal(readRec(bus, THIRD).name, 'worker-3');

  // возврат: закрытый участник возвращается, а его имя уже занято живым
  const { bus: b2, proc: pa, procs: pr2 } = setup(t);
  await reg(b2, { id: OLD, proc: pa, name: 'worker' });
  pr2.delete(10); // OLD закрыт
  const pb = fakeProc(21);
  pr2.set(21, pb);
  await reg(b2, { id: NEW, proc: pb, name: 'worker' }); // занимает освободившееся имя
  assert.equal(readRec(b2, NEW).name, 'worker');
  const pc = fakeProc(22);
  pr2.set(22, pc);
  const back = await reg(b2, { id: OLD, proc: pc, reason: 'resume' }); // имя не передано, берётся сохранённое
  assert.equal(back.member.name, 'worker-2');
});

test('имя: свои записи процесса не занимают его; -N укладывается в 80 символов; без имени берётся сохранённое', async (t) => {
  const { bus, proc, procs } = setup(t);
  await reg(bus, { id: OLD, proc, name: 'worker' });
  // clear: старая запись отдаёт процесс, имя остаётся прежним
  const r = await reg(bus, { id: NEW, proc, reason: 'clear', name: 'worker' });
  assert.equal(r.member.name, 'worker');
  // без имени запись берёт сохранённое
  const again = await reg(bus, { id: NEW, proc, reason: 'resume' });
  assert.equal(again.member.name, 'worker');
  // длинное имя: суффикс не выводит за 80
  const long = 'x'.repeat(80);
  const p2 = fakeProc(20);
  procs.set(20, p2);
  await reg(bus, { id: THIRD, proc: p2, name: long });
  const p3 = fakeProc(21);
  procs.set(21, p3);
  const second = await reg(bus, { id: 'eeeeee05-0000', proc: p3, name: long });
  assert.equal(second.member.name, `${'x'.repeat(78)}-2`);
  assert.equal(second.member.name.length, 80);
});

test('имя по умолчанию: tool и первые 8 символов id', async (t) => {
  const { bus, proc } = setup(t);
  const r = await reg(bus, { id: OLD, proc });
  assert.equal(r.member.name, 'fake-aaaaaa01');
  const e = await reg(bus, { id: NEW, proc, name: ' \n\t ' });
  assert.equal(e.member.name, 'fake-bbbbbb02');
});

test('liveName адаптера важнее сохранённого имени', async (t) => {
  const { bus, proc } = setup(t, { liveName: (m) => (m.id === OLD ? 'Живое\nимя' : null) });
  await reg(bus, { id: OLD, proc, name: 'saved' });
  assert.equal(resolveMember(bus, 'Живое имя').member.id, OLD);
  assert.equal(resolveMember(bus, 'saved').error, 'not found');
  // чужое живое имя занято и для новых участников
  const p2 = fakeProc(20);
  bus.procOf = ((orig) => (pid) => (pid === 20 ? p2 : orig(pid)))(bus.procOf);
  const r = await reg(bus, { id: NEW, proc: p2, name: 'Живое имя' });
  assert.equal(r.member.name, 'Живое имя-2');
});

test('адрес: полный id, префикс от 6, префикс из 5 - not found, неоднозначный - candidates', async (t) => {
  const { bus, proc, procs } = setup(t);
  const p2 = fakeProc(20);
  procs.set(20, p2);
  await reg(bus, { id: 'abc123xx-1111', proc, name: 'one' });
  await reg(bus, { id: 'abc123yy-2222', proc: p2, name: 'two' });
  await reg(bus, { id: 'zzzzzz99-3333', proc: fakeProc(21), name: 'three' });
  assert.equal(resolveMember(bus, 'abc123xx-1111').member.id, 'abc123xx-1111');
  assert.equal(resolveMember(bus, 'abc123xx').member.id, 'abc123xx-1111');
  assert.equal(resolveMember(bus, 'zzzzzz').member.id, 'zzzzzz99-3333');
  assert.deepEqual(resolveMember(bus, 'zzzzz'), { error: 'not found' });
  const amb = resolveMember(bus, 'abc123');
  assert.equal(amb.error, 'ambiguous');
  assert.deepEqual(amb.candidates.map((c) => c.id).sort(), ['abc123xx-1111', 'abc123yy-2222']);
  assert.deepEqual(resolveMember(bus, 'nope-nope'), { error: 'not found' });
  // по имени
  assert.equal(resolveMember(bus, 'two').member.id, 'abc123yy-2222');
});

test('точный id важнее префикса и имени; пустой и неверный адрес - not found', (t) => {
  const { bus } = setup(t);
  put(bus, rec('abcdef1', { name: 'n1' }));
  put(bus, rec('abcdef12', { name: 'abcdef1' }));
  assert.equal(resolveMember(bus, 'abcdef1').member.id, 'abcdef1');
  assert.equal(resolveMember(bus, 'abcdef12').member.id, 'abcdef12');
  for (const bad of ['', '../x', '../../etc/passwd', 'a/b', 'abc\ndef', undefined, null, 12345, {}]) {
    assert.deepEqual(resolveMember(bus, bad), { error: 'not found' }, String(bad));
  }
});

test('цикл в movedTo не зацикливает', (t) => {
  const { bus } = setup(t);
  put(bus, rec(OLD, { movedTo: NEW }));
  put(bus, rec(NEW, { movedTo: OLD }));
  put(bus, rec(THIRD, { movedTo: THIRD }));
  put(bus, rec('dddddd04-0000', { movedTo: 'gone-gone-gone' }));
  put(bus, rec('eeeeee05-0000', { movedTo: '../escape' }));
  for (const id of [OLD, NEW, THIRD, 'dddddd04-0000', 'eeeeee05-0000']) {
    assert.deepEqual(resolveMember(bus, id), { error: 'not found' }, id);
  }
});

test('два адреса одной цепочки: дубли по конечному id не дают ambiguous', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: 'abc123xx-1111', proc, name: 'w' });
  await reg(bus, { id: 'abc123yy-2222', proc, reason: 'clear', name: 'w' });
  // обе записи подходят под префикс, но ведут к одному участнику
  assert.equal(resolveMember(bus, 'abc123').member.id, 'abc123yy-2222');
  assert.equal(resolveMember(bus, 'w').member.id, 'abc123yy-2222');
});

test('чужой процесс с тем же pid: isAlive === false', async (t) => {
  const { bus, proc, procs } = setup(t);
  const { member } = await reg(bus, { id: OLD, proc });
  assert.equal(isAlive(bus, member), true);
  procs.set(10, fakeProc(10, { started: proc.started + 1 }));
  assert.equal(isAlive(bus, member), false);
  procs.set(10, fakeProc(10, { boot: 'boot-2', started: proc.started }));
  assert.equal(isAlive(bus, member), false);
  procs.delete(10);
  assert.equal(isAlive(bus, member), false);
  assert.equal(isAlive(bus, { ...member, pid: null }), false);
});

test('prune: первый проход ставит deadSince, удаление строго позже 7 суток, ожил - deadSince снят', async (t) => {
  const { bus, proc, procs } = setup(t);
  await reg(bus, { id: OLD, proc });
  putMail(bus, OLD, '1-m.json');
  procs.delete(10);
  bus.now = () => T0;
  await prune(bus);
  assert.equal(readRec(bus, OLD).deadSince, T0);
  bus.now = () => T0 + 7 * DAY; // ровно 7 суток: ещё не строго позже
  await prune(bus);
  assert.equal(existsSync(memberPath(bus, OLD)), true);
  assert.equal(readRec(bus, OLD).deadSince, T0);
  // ожил: тот же процесс вернулся
  procs.set(10, proc);
  await prune(bus);
  assert.equal('deadSince' in readRec(bus, OLD), false);
  // умер снова - отсчёт заново
  procs.delete(10);
  bus.now = () => T0 + 8 * DAY;
  await prune(bus);
  assert.equal(readRec(bus, OLD).deadSince, T0 + 8 * DAY);
  bus.now = () => T0 + 15 * DAY + 1;
  const removed = await prune(bus);
  assert.deepEqual(removed, [OLD]);
  assert.equal(existsSync(memberPath(bus, OLD)), false);
  assert.equal(existsSync(mailPath(bus, OLD)), false);
});

test('prune: запись с movedTo живёт, пока жив конец цепочки; поздний compact остаётся проигнорированным', async (t) => {
  const { bus, proc, procs } = setup(t);
  await reg(bus, { id: OLD, proc });
  await reg(bus, { id: NEW, proc, reason: 'clear' });
  bus.now = () => T0 + 1 * DAY;
  await prune(bus);
  bus.now = () => T0 + 9 * DAY;
  assert.deepEqual(await prune(bus), []);
  assert.equal('deadSince' in readRec(bus, OLD), false);
  assert.equal(getMember(bus, OLD).movedTo, NEW);
  const late = await reg(bus, { id: OLD, proc, reason: 'compact' });
  assert.equal(late.ignored, true);
  assert.equal(late.member.id, NEW);
  assert.equal(readRec(bus, OLD).movedTo, NEW);
  assert.equal(existsSync(mailPath(bus, OLD)), false);

  // конец цепочки закрыт: старая запись получает deadSince вместе с ним
  procs.delete(10);
  await prune(bus);
  assert.equal(readRec(bus, OLD).deadSince, T0 + 9 * DAY);
  assert.equal(readRec(bus, NEW).deadSince, T0 + 9 * DAY);
  bus.now = () => T0 + 17 * DAY;
  assert.deepEqual((await prune(bus)).sort(), [OLD, NEW]);
});

test('prune: цепочка с пропавшим концом считается закрытой', async (t) => {
  const { bus } = setup(t);
  put(bus, rec(OLD, { movedTo: NEW }));
  bus.now = () => T0;
  await prune(bus);
  assert.equal(readRec(bus, OLD).deadSince, T0);
});

test('перевод строки и управляющие символы в имени заменены пробелом, длина до 80', async (t) => {
  const { bus, proc, procs } = setup(t);
  const r = await reg(bus, { id: OLD, proc, name: '  a\nb\r\tc\u0000d\u007fe\u0085f\u2028g\u2029h  ' });
  assert.equal(r.member.name, 'a b  c d e f g h');
  assert.equal(readRec(bus, OLD).name, 'a b  c d e f g h');
  // пара суррогатов на границе 80 не рвётся
  const p2 = fakeProc(20);
  procs.set(20, p2);
  const emoji = `${'x'.repeat(79)}😀tail`;
  const e = await reg(bus, { id: NEW, proc: p2, name: emoji });
  assert.equal(e.member.name, 'x'.repeat(79));
  assert.equal(Array.from(e.member.name).length, 79);
  const f = await reg(bus, { id: THIRD, proc: fakeProc(21), name: 'y'.repeat(200) });
  assert.equal(f.member.name.length, 80);
});

test('removeMember удаляет запись и ящик, чужие не трогает', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc });
  await reg(bus, { id: NEW, proc: fakeProc(20) });
  putMail(bus, OLD, '1-m.json');
  putMail(bus, NEW, '1-n.json');
  await removeMember(bus, OLD);
  assert.equal(existsSync(memberPath(bus, OLD)), false);
  assert.equal(existsSync(mailPath(bus, OLD)), false);
  assert.equal(existsSync(memberPath(bus, NEW)), true);
  assert.equal(existsSync(mailPath(bus, NEW, '1-n.json')), true);
  await removeMember(bus, 'unknown-id-0'); // нет такого: не ошибка
  await assert.rejects(removeMember(bus, '../members/x'), /bad id/);
});

test('процесс обслуживает несколько записей: на clear и compact каждая переходит, иначе каждая лишь pid null', async (t) => {
  for (const reason of ['clear', 'compact']) {
    const { bus, proc } = setup(t);
    const base = { pid: 10, pidStarted: proc.started, boot: proc.boot };
    put(bus, rec(OLD, base));
    put(bus, rec(THIRD, base));
    putMail(bus, OLD, '1-a.json');
    putMail(bus, THIRD, '1-c.json');
    await reg(bus, { id: NEW, proc, reason });
    for (const id of [OLD, THIRD]) {
      assert.equal(readRec(bus, id).movedTo, NEW, `${reason} ${id}`);
      assert.equal(readRec(bus, id).pid, null);
      assert.equal(resolveMember(bus, id).member.id, NEW);
    }
    assert.equal(existsSync(mailPath(bus, NEW, '1-a.json')), true);
    assert.equal(existsSync(mailPath(bus, NEW, '1-c.json')), true);
  }
  for (const reason of ['resume', 'unknown', 'startup']) {
    const { bus, proc } = setup(t);
    const base = { pid: 10, pidStarted: proc.started, boot: proc.boot };
    put(bus, rec(OLD, base));
    put(bus, rec(THIRD, base));
    putMail(bus, OLD, '1-a.json');
    await reg(bus, { id: NEW, proc, reason });
    for (const id of [OLD, THIRD]) {
      assert.equal(readRec(bus, id).pid, null, `${reason} ${id}`);
      assert.equal('movedTo' in readRec(bus, id), false);
    }
    assert.equal(existsSync(mailPath(bus, OLD, '1-a.json')), true);
    assert.equal(existsSync(mailPath(bus, NEW)), false);
  }
});

test('половина переноса: обе записи за процессом, ящик не перенесён - повтор SessionStart заканчивает перенос', async (t) => {
  const { bus, proc } = setup(t);
  const base = { pid: 10, pidStarted: proc.started, boot: proc.boot };
  put(bus, rec(OLD, { ...base, updatedAt: T0 }));
  put(bus, rec(NEW, { ...base, updatedAt: T0 + 5 })); // новая запись успела записаться
  putMail(bus, OLD, '1-m.json', 'не потеряется');
  // servedBy выбирает самую свежую запись
  assert.equal(servedBy(bus, 'fake', proc).id, NEW);
  const r = await reg(bus, { id: NEW, proc, reason: 'clear' });
  assert.equal(r.ignored, false);
  assert.equal(readFileSync(mailPath(bus, NEW, '1-m.json'), 'utf8'), 'не потеряется');
  assert.equal(existsSync(mailPath(bus, OLD)), false);
  assert.equal(readRec(bus, OLD).movedTo, NEW);
  assert.equal(readRec(bus, OLD).pid, null);
  assert.equal(readRec(bus, NEW).pid, 10);
  // записи с movedTo servedBy пропускает
  assert.equal(servedBy(bus, 'fake', proc).id, NEW);
});

test('servedBy: другой tool, другой процесс и закрытые записи не подходят', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc });
  assert.equal(servedBy(bus, 'other', proc), null);
  assert.equal(servedBy(bus, 'fake', fakeProc(10, { started: 1 })), null);
  assert.equal(servedBy(bus, 'fake', fakeProc(11)), null);
  assert.equal(servedBy(bus, 'fake', null), null);
});

test('register на существующий id сохраняет joinedAt и обновляет cwd, процесс и updatedAt', async (t) => {
  const { bus, proc, procs } = setup(t);
  await reg(bus, { id: OLD, proc, cwd: '/a', at: 5 });
  bus.now = () => T0 + 777;
  const p2 = fakeProc(30);
  procs.set(30, p2);
  const r = await reg(bus, { id: OLD, proc: p2, cwd: '/b', reason: 'resume', at: 9 });
  assert.equal(r.member.joinedAt, 5);
  assert.equal(r.member.cwd, '/b');
  assert.equal(r.member.pid, 30);
  assert.equal(r.member.pidStarted, p2.started);
  assert.equal(r.member.boot, p2.boot);
  assert.equal(r.member.updatedAt, T0 + 777);
  assert.deepEqual(readRec(bus, OLD), r.member);
  // at по умолчанию - bus.now()
  const d = await reg(bus, { id: NEW, proc: fakeProc(31) });
  assert.equal(d.member.registeredAt, T0 + 777);
  // файл закрыт для остальных
  assert.equal(statSync(memberPath(bus, OLD)).mode & 0o777, 0o600);
  assert.equal(statSync(join(bus.dir, 'members')).mode & 0o777, 0o700);
});

test('битый или посторонний файл с годным именем останавливает остальных, а с негодным - нет', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc, name: 'ok' });
  writeFileSync(join(bus.dir, 'members', 'bad id.json'), JSON.stringify(rec('bad id')));
  for (const [id, text, why] of [
    ['broken-broken', '{не json', 'bad json'],
    ['mismatch-0000', JSON.stringify(rec('otherid-0000')), 'other id'],
    ['array-array', '[]', 'wrong shape'],
    ['backup', JSON.stringify({ note: 'не запись участника' }), 'wrong shape'],
    [`${OLD}-copy`, readFileSync(memberPath(bus, OLD), 'utf8'), 'other id'],
  ]) {
    const message = `member record unreadable: ${id}: ${why}`;
    writeFileSync(memberPath(bus, id), text);
    const before = state(bus);
    assert.throws(() => listMembers(bus), { message });
    assert.throws(() => getMember(bus, id), { message });
    assert.equal(getMember(bus, OLD).id, OLD); // сама по себе целая запись читается
    for (const arg of ['ok', OLD, id]) assert.deepEqual(resolveMember(bus, arg), UNREAD, arg);
    await assert.rejects(reg(bus, { id: NEW, proc: fakeProc(20), name: 'next' }), { message });
    await assert.rejects(prune(bus), { message });
    assert.deepEqual(state(bus), before);
    unlinkSync(memberPath(bus, id));
  }
  assert.deepEqual(listMembers(bus).map((m) => m.id), [OLD]);
  assert.equal(getMember(bus, 'bad id'), null);
  assert.equal(getMember(bus, '../x'), null);
  assert.equal(getMember(bus, 5), null);
  assert.equal(resolveMember(bus, 'ok').member.id, OLD);
  assert.equal(resolveMember(bus, 'broken-broken').error, 'not found');
  await reg(bus, { id: NEW, proc: fakeProc(20), name: 'next' });
  await prune(bus);
  assert.deepEqual(listMembers(bus).map((m) => m.id), [OLD, NEW]);
  assert.deepEqual(listMembers(setup(t).bus), []); // пустая шина
});

test('register отклоняет небезопасный id до записи', async (t) => {
  const { bus, proc } = setup(t);
  await assert.rejects(reg(bus, { id: '../evil-evil', proc }), /bad id/);
  assert.equal(existsSync(join(bus.dir, 'members')), false);
});

// Просроченного закрытого участника записываем мимо register: так задаём его deadSince.
const putDead = (bus, id, deadSince, over = {}) => put(bus, rec(id, { deadSince, ...over }));

test('register чистит просроченных: старше 7 суток уходит с ящиком, ровно 7 суток остаётся', async (t) => {
  const { bus, proc } = setup(t);
  putDead(bus, OLD, T0 - 7 * DAY - 1);
  putDead(bus, THIRD, T0 - 7 * DAY);
  putMail(bus, OLD, '1-m.json');
  putMail(bus, THIRD, '1-m.json');
  await reg(bus, { id: NEW, proc });
  assert.equal(existsSync(memberPath(bus, OLD)), false);
  assert.equal(existsSync(mailPath(bus, OLD)), false);
  assert.equal(existsSync(memberPath(bus, THIRD)), true);
  assert.equal(existsSync(mailPath(bus, THIRD, '1-m.json')), true);
  assert.equal(existsSync(memberPath(bus, NEW)), true);
});

test('просроченный участник вернулся через register: запись, ящик и joinedAt целы, deadSince снят', async (t) => {
  // Уборка после записи: до неё вернувшегося удалили бы вместе с ящиком.
  const { bus, proc } = setup(t);
  putDead(bus, OLD, T0 - 8 * DAY, { joinedAt: 5 });
  putMail(bus, OLD, '1-m.json', 'ждёт resume');
  const r = await reg(bus, { id: OLD, proc, reason: 'resume' });
  assert.equal(r.member.joinedAt, 5);
  const saved = readRec(bus, OLD);
  assert.equal(saved.joinedAt, 5);
  assert.equal('deadSince' in saved, false);
  assert.equal(saved.pid, 10);
  assert.equal(readFileSync(mailPath(bus, OLD, '1-m.json'), 'utf8'), 'ждёт resume');
});

// Живая запись со старой отметкой deadSince: например, её ошибочно поставила прежняя версия, и с тех пор
// отметку никто не снимал.
const staleLive = async (bus, id, proc, over = {}) => {
  await reg(bus, { id, proc, ...over });
  put(bus, { ...readRec(bus, id), deadSince: T0 - 8 * DAY });
};

test('resume другого id: у записи, у которой забрали процесс, старая deadSince снята, ящик живёт 7 суток от новой отметки', async (t) => {
  for (const reason of ['resume', 'startup']) {
    const { bus, proc } = setup(t);
    await staleLive(bus, OLD, proc);
    putMail(bus, OLD, '1-m1.json', 'первое');
    putMail(bus, OLD, '2-m2.json', 'второе');
    putDead(bus, THIRD, T0 - 8 * DAY); // чужой закрытый участник с просроченной отметкой
    putMail(bus, THIRD, '1-m.json');
    await reg(bus, { id: NEW, proc, reason });
    // Старого участника с ящиком нельзя удалять: отсчёт идёт заново.
    assert.equal(existsSync(memberPath(bus, OLD)), true, reason);
    assert.equal(readFileSync(mailPath(bus, OLD, '1-m1.json'), 'utf8'), 'первое', reason);
    assert.equal(readFileSync(mailPath(bus, OLD, '2-m2.json'), 'utf8'), 'второе', reason);
    const old = readRec(bus, OLD);
    assert.equal(old.pid, null, reason);
    assert.equal(old.deadSince, T0, reason); // новая отметка от самой уборки в этом register
    // Чужая просроченная запись убрана, как раньше: register её отметку не трогает.
    assert.equal(existsSync(memberPath(bus, THIRD)), false, reason);
    assert.equal(existsSync(mailPath(bus, THIRD)), false, reason);
    // Ровно 7 суток от новой отметки ящик ещё лежит, позже - убран.
    bus.now = () => T0 + 7 * DAY;
    assert.deepEqual(await prune(bus), [], reason);
    assert.equal(existsSync(mailPath(bus, OLD, '2-m2.json')), true, reason);
    bus.now = () => T0 + 7 * DAY + 1;
    assert.deepEqual(await prune(bus), [OLD], reason);
    assert.equal(existsSync(memberPath(bus, OLD)), false, reason);
    assert.equal(existsSync(mailPath(bus, OLD)), false, reason);
    assert.equal(existsSync(memberPath(bus, NEW)), true, reason);
  }
});

test('clear и compact: у записи, отдавшей процесс, старой deadSince нет, письма у нового id, чужая просроченная запись убрана', async (t) => {
  for (const reason of ['clear', 'compact']) {
    const { bus, proc } = setup(t);
    await staleLive(bus, OLD, proc);
    putMail(bus, OLD, '1-m1.json', 'первое');
    putDead(bus, THIRD, T0 - 8 * DAY);
    await reg(bus, { id: NEW, proc, reason });
    const old = readRec(bus, OLD);
    assert.equal(old.movedTo, NEW, reason);
    assert.equal('deadSince' in old, false, reason);
    assert.equal(readFileSync(mailPath(bus, NEW, '1-m1.json'), 'utf8'), 'первое', reason);
    assert.equal(existsSync(memberPath(bus, THIRD)), false, reason);
    // Пока жив новый id, старый адрес не удаляется и через 8 суток.
    bus.now = () => T0 + 8 * DAY;
    assert.deepEqual(await prune(bus), [], reason);
    assert.equal(existsSync(memberPath(bus, OLD)), true, reason);
  }
});

test('игнорируемый запоздалый compact просроченных не чистит', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc });
  await reg(bus, { id: NEW, proc, reason: 'clear' });
  putDead(bus, THIRD, T0 - 8 * DAY);
  putMail(bus, THIRD, '1-m.json');
  const r = await reg(bus, { id: OLD, proc, reason: 'compact' });
  assert.equal(r.ignored, true);
  assert.equal(existsSync(memberPath(bus, THIRD)), true);
  assert.equal(existsSync(mailPath(bus, THIRD, '1-m.json')), true);
});

test('сбой уборки не ломает register: регистрация остаётся, в журнале prune-failed', async (t) => {
  if (process.getuid?.() === 0) { t.skip('root обходит права файлов'); return; }
  const { bus, proc } = setup(t);
  putDead(bus, OLD, T0 - 8 * DAY);
  putMail(bus, OLD, '1-m.json');
  const box = mailPath(bus, OLD);
  chmodSync(box, 0o500); // письма из ящика удалить нельзя
  try {
    const r = await reg(bus, { id: NEW, proc });
    assert.equal(r.ignored, false);
    assert.equal(readRec(bus, NEW).pid, 10);
    const failed = journalLines(bus).filter((l) => l.ev === 'prune-failed');
    assert.equal(failed.length, 1);
    assert.equal(typeof failed[0].error, 'string');
    assert.deepEqual(Object.keys(failed[0]).sort(), ['error', 'ev', 't']);
  } finally {
    chmodSync(box, 0o700);
  }
});

// Ящик, из которого нельзя удалить письма: настоящий сбой удаления без подмены внутренностей.
// Права возвращает restore (в finally и при уборке каталога).
function stuckBox(bus, id) {
  const box = mailPath(bus, id);
  chmodSync(box, 0o500);
  return () => { try { chmodSync(box, 0o700); } catch { /* ящика уже нет */ } };
}
const notRoot = (t) => {
  if (process.getuid?.() !== 0) return true;
  t.skip('root обходит права файлов');
  return false;
};

test('сбой удаления ящика: запись остаётся, остальные просроченные убраны, следующий проход заканчивает', async (t) => {
  if (!notRoot(t)) return;
  const { bus } = setup(t);
  putDead(bus, OLD, T0 - 8 * DAY);
  putDead(bus, THIRD, T0 - 8 * DAY);
  putMail(bus, OLD, '1-m.json', 'секрет');
  putMail(bus, THIRD, '1-m.json');
  const restore = stuckBox(bus, OLD);
  t.after(restore);
  const removed = await prune(bus); // сбой одного участника не роняет проход
  assert.deepEqual(removed, [THIRD]);
  assert.equal(existsSync(memberPath(bus, THIRD)), false);
  assert.equal(existsSync(mailPath(bus, THIRD)), false);
  // запись осталась, значит следующий проход найдёт и ящик
  assert.equal(existsSync(memberPath(bus, OLD)), true);
  assert.equal(readFileSync(mailPath(bus, OLD, '1-m.json'), 'utf8'), 'секрет');
  assert.equal(journalLines(bus).filter((l) => l.ev === 'prune-failed').length, 1);
  restore();
  bus.now = () => T0 + 30 * DAY;
  assert.deepEqual(await prune(bus), [OLD]);
  assert.equal(existsSync(memberPath(bus, OLD)), false);
  assert.equal(existsSync(mailPath(bus, OLD)), false);
});

test('removeMember: сбой удаления ящика оставляет запись, повтор заканчивает', async (t) => {
  if (!notRoot(t)) return;
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc });
  putMail(bus, OLD, '1-m.json', 'секрет');
  const restore = stuckBox(bus, OLD);
  t.after(restore);
  await assert.rejects(removeMember(bus, OLD));
  assert.equal(existsSync(memberPath(bus, OLD)), true);
  assert.equal(existsSync(mailPath(bus, OLD, '1-m.json')), true);
  restore();
  await removeMember(bus, OLD);
  assert.equal(existsSync(memberPath(bus, OLD)), false);
  assert.equal(existsSync(mailPath(bus, OLD)), false);
});

test('at по умолчанию берётся до ожидания блокировки', async (t) => {
  const { bus, proc } = setup(t);
  let pending;
  await withLock(bus, 'members', async () => {
    pending = reg(bus, { id: OLD, proc });
    await new Promise((r) => setTimeout(r, 150)); // register уже стоит в очереди на блокировку
    bus.now = () => T0 + 5000;
  });
  const r = await pending;
  assert.equal(r.member.registeredAt, T0);
  assert.equal(r.member.joinedAt, T0);
  assert.equal(readRec(bus, OLD).registeredAt, T0);
});

test('имя: перешедшая сессия не держит имя, которое занял живой другой; без живого старое имя ведёт на нового', async (t) => {
  const { bus, proc, procs } = setup(t);
  await reg(bus, { id: OLD, proc, name: 'worker' });
  await reg(bus, { id: NEW, proc, reason: 'clear', name: 'renamed' }); // OLD(worker) -> NEW(renamed)
  // пока имя никто не занял, старое имя ведёт к новому id
  assert.equal(resolveMember(bus, 'worker').member.id, NEW);
  // имя занял живой C: ambiguous с NEW быть не должно
  const pc = fakeProc(20);
  procs.set(20, pc);
  await reg(bus, { id: THIRD, proc: pc, name: 'worker' });
  assert.equal(readRec(bus, THIRD).name, 'worker');
  assert.equal(resolveMember(bus, 'worker').member.id, THIRD);
  assert.equal(resolveMember(bus, 'renamed').member.id, NEW);
});

test('запоздалый compact при недописанном втором переносе: B ещё без movedTo, C уже записан', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc });
  await reg(bus, { id: NEW, proc, reason: 'clear' }); // OLD -> NEW
  putMail(bus, NEW, '1-b.json', 'в B');
  // второй перенос оборвался после записи C: NEW (B) ещё без movedTo, ящик не перенесён
  put(bus, rec(THIRD, {
    pid: 10, pidStarted: proc.started, boot: proc.boot, updatedAt: T0 + 50,
  }));
  assert.equal(servedBy(bus, 'fake', proc).id, THIRD);
  const files = snapshot(bus);
  const r = await reg(bus, { id: OLD, proc, reason: 'compact' });
  assert.equal(r.ignored, true);
  assert.equal(r.member.id, THIRD);
  assert.deepEqual(snapshot(bus), files);
  assert.equal(readFileSync(mailPath(bus, NEW, '1-b.json'), 'utf8'), 'в B');
  assert.equal(existsSync(mailPath(bus, THIRD)), false);
  assert.equal(journalLines(bus).filter((l) => l.ev === 'compact-ignored').length, 1);
  // повтор clear с id C заканчивает перенос B -> C
  await reg(bus, { id: THIRD, proc, reason: 'clear' });
  assert.equal(readRec(bus, NEW).movedTo, THIRD);
  assert.equal(readFileSync(mailPath(bus, THIRD, '1-b.json'), 'utf8'), 'в B');
  assert.equal(existsSync(mailPath(bus, NEW)), false);
  assert.equal(resolveMember(bus, OLD).member.id, THIRD);
});

// --- Ошибка чтения не значит, что участника нет ---

const FOURTH = 'dddddd04-0000';
const UNREAD = { error: 'members unreadable' };
const MISSING = { error: 'not found' };
// Всё на диске, кроме журнала и файлов блокировок.
const state = (bus) => Object.fromEntries(filesUnder(bus.dir)
  .filter((f) => !f.includes('/locks/') && !f.endsWith('journal.jsonl'))
  .map((f) => [f, readFileSync(f, 'utf8')]));
// Выполнить fn, пока что-то сломано, и всегда вернуть как было.
const during = async (restore, fn) => { try { return await fn(); } finally { restore(); } };

for (const [what, spoil] of Object.entries(LIST_BREAKS)) {
  test(`список участников не прочитать (${what}): register и prune - ошибка, поиск адреса - members unreadable, на диске ничего не изменилось`, async (t) => {
    const { bus, proc } = setup(t);
    await reg(bus, { id: OLD, proc, name: 'worker' });
    putMail(bus, OLD, '1-m.json');
    put(bus, rec(THIRD, { deadSince: T0 - 8 * DAY }));
    putMail(bus, THIRD, '1-m.json');
    const before = state(bus);
    await during(spoil(join(bus.dir, 'members')), async () => {
      const code = /EACCES|ENOTDIR|unreadable/;
      assert.throws(() => listMembers(bus), code);
      assert.throws(() => servedBy(bus, 'fake', proc), code);
      for (const arg of [OLD, OLD.slice(0, 8), 'worker', 'nobody-here']) assert.deepEqual(resolveMember(bus, arg), UNREAD, arg);
      await assert.rejects(prune(bus), code);
      for (const id of [OLD, NEW]) await assert.rejects(reg(bus, { id, proc, reason: 'clear' }), code);
      await assert.rejects(reg(bus, { id: NEW, proc: null }), code);
    });
    assert.deepEqual(state(bus), before);
    assert.equal(resolveMember(bus, 'worker').member.id, OLD);
  });
}

test('списка участников нет (ENOENT): пусто, адрес не найден, register работает', async (t) => {
  const { bus, proc } = setup(t);
  assert.deepEqual([listMembers(bus), servedBy(bus, 'fake', proc), resolveMember(bus, OLD), await prune(bus)], [[], null, MISSING, []]);
  assert.equal((await reg(bus, { id: OLD, proc })).member.id, OLD);
});

for (const how of BREAKS) {
  test(`запись не прочитать (${how}): getMember, currentMember, listMembers и servedBy - ошибка; битая запись - тоже, нет файла - участника нет`, async (t) => {
    const { bus, proc } = setup(t);
    await reg(bus, { id: OLD, proc });
    put(bus, rec(THIRD, { movedTo: OLD }));
    await during(breakFile(memberPath(bus, OLD), how), () => {
      const error = new RegExp(`^Error: member record unreadable: ${OLD}: E(ISDIR|ACCES)$`);
      for (const fn of [() => getMember(bus, OLD), () => currentMember(bus, OLD), () => currentMember(bus, THIRD),
        () => listMembers(bus), () => servedBy(bus, 'fake', proc), () => servedBy(bus, 'fake', fakeProc(99))]) assert.throws(fn, error);
      assert.equal(getMember(bus, THIRD).movedTo, OLD);
      assert.equal(getMember(bus, NEW), null);
    });
    for (const [text, why] of [['', 'bad json'], ['{', 'bad json'], ['[]', 'wrong shape'], [JSON.stringify(rec(NEW)), 'other id']]) {
      writeFileSync(memberPath(bus, OLD), text);
      const message = `member record unreadable: ${OLD}: ${why}`;
      for (const fn of [() => getMember(bus, OLD), () => currentMember(bus, OLD), () => currentMember(bus, THIRD),
        () => listMembers(bus)]) assert.throws(fn, { message }, text);
      assert.deepEqual(resolveMember(bus, OLD), UNREAD);
    }
    unlinkSync(memberPath(bus, OLD));
    assert.deepEqual([getMember(bus, OLD), currentMember(bus, OLD), currentMember(bus, THIRD)], [null, null, null]);
    assert.deepEqual(listMembers(bus).map((m) => m.id), [THIRD]);
    assert.deepEqual(resolveMember(bus, OLD), MISSING);
  });

  test(`адрес, когда одну запись не прочитать (${how}): любому members unreadable, а когда читаются все - обычные правила`, async (t) => {
    const { bus, proc } = setup(t);
    const live = { pid: 10, pidStarted: proc.started, boot: proc.boot };
    const U = 'abcdef1';
    put(bus, rec(U, { name: 'hidden' }));
    put(bus, rec('abcdef12-near', { name: 'near' }));
    put(bus, rec('zzzzzz99-far', { name: U, ...live })); // имя совпадает с полным id нечитаемой записи
    put(bus, rec('mmmmmm01-to-unread', { name: 'moved', movedTo: U }));
    put(bus, rec('mmmmmm02-to-mid', { name: 'moved-twice', movedTo: 'mmmmmm01-to-unread' }));
    put(bus, rec('nnnnnn01-to-near', { name: 'good', movedTo: 'abcdef12-near' }));
    put(bus, rec('pppppp01-twin', { name: 'hidden2' }));
    put(bus, rec('qqqqqq01-a', { name: 'twin' }));
    put(bus, rec('qqqqqq02-b', { name: 'twin' }));
    put(bus, rec('rrrrrr01-a', { name: 'mixed' }));
    put(bus, rec('rrrrrr02-b', { name: 'mixed', movedTo: U }));
    put(bus, rec('uuuuuu01-a', { name: 'three' }));
    put(bus, rec('uuuuuu02-b', { name: 'three' }));
    put(bus, rec('uuuuuu03-c', { name: 'three', movedTo: U }));
    put(bus, rec('ssssss01-lost', { name: 'lost', movedTo: 'gone-gone-gone' }));
    put(bus, rec('tttttt01-a', { name: 'alive-wins', ...live }));
    put(bus, rec('tttttt02-b', { name: 'alive-wins', movedTo: U }));
    const found = [
      ['abcdef12-near', 'abcdef12-near'], ['abcdef12', 'abcdef12-near'], ['near', 'abcdef12-near'], ['hidden2', 'pppppp01-twin'],
      ['nnnnnn01-to-near', 'abcdef12-near'], ['nnnnnn', 'abcdef12-near'], ['good', 'abcdef12-near'], ['alive-wins', 'tttttt01-a'],
      ['qqqqqq01', 'qqqqqq01-a'],
    ];
    const missing = ['nobody-here', '../x', 'ssssss01-lost', 'ssssss', 'lost', '', null, 5];
    await during(breakFile(memberPath(bus, U), how), () => {
      for (const arg of [
        U, // полный id нечитаемой записи: ни префикс, ни имя другого участника его не заменяют
        'abcdef', // под префикс подходит и нечитаемая запись
        'hidden', // имя могло быть у нечитаемой записи
        'mmmmmm01-to-unread', 'mmmmmm02-to-mid', 'mmmmmm01', 'mmmmmm02', 'mmmmmm', 'moved', 'moved-twice', // цепочка через неё
        'rrrrrr', 'mixed', // второй подходящий адрес ведёт к нечитаемой записи
        'three', // третий с этим именем мог оказаться живым, тогда нашёлся бы только он
        ...found.map(([arg]) => arg), // нашлись бы среди прочитанных
        'qqqqqq', 'twin', 'uuuuuu', // двое уже прочитаны
        ...missing,
      ]) assert.deepEqual(resolveMember(bus, arg), UNREAD, String(arg));
    });
    // Контроль: всё читается.
    assert.equal(resolveMember(bus, U).member.id, U);
    for (const [arg, id] of found) assert.equal(resolveMember(bus, arg).member?.id, id, arg);
    for (const [arg, n] of [['qqqqqq', 2], ['twin', 2], ['uuuuuu', 3]]) {
      assert.deepEqual([resolveMember(bus, arg).error, resolveMember(bus, arg).candidates?.length], ['ambiguous', n], arg);
    }
    for (const arg of missing) assert.deepEqual(resolveMember(bus, arg), MISSING, String(arg));
  });

  test(`полный id нечитаемой записи (${how}): members unreadable, даже если под него как префикс подходят двое`, async (t) => {
    const { bus } = setup(t);
    for (const id of ['abcdef1', 'abcdef12-near', 'abcdef13-near']) put(bus, rec(id));
    await during(breakFile(memberPath(bus, 'abcdef1'), how), () => assert.deepEqual(resolveMember(bus, 'abcdef1'), UNREAD));
    assert.equal(resolveMember(bus, 'abcdef1').member.id, 'abcdef1');
  });

  test(`prune, когда не прочитать запись, с которой остальные не связаны (${how}): просроченные не удалены`, async (t) => {
    const { bus } = setup(t);
    put(bus, rec(OLD));
    put(bus, rec(THIRD, { deadSince: T0 - 8 * DAY }));
    putMail(bus, THIRD, '1-m.json');
    const before = state(bus);
    await during(breakFile(memberPath(bus, OLD), how), () => assert.rejects(prune(bus), /member record unreadable/));
    assert.deepEqual(state(bus), before);
    assert.deepEqual(await prune(bus), [THIRD]);
  });

  test(`register, когда запись не прочитать (${how}): этот id и любой другой - ошибка до первой записи, всё на месте`, async (t) => {
    for (const reason of ['startup', 'resume', 'clear', 'compact', 'unknown']) {
      const { bus, proc, procs } = setup(t);
      const other = fakeProc(20);
      procs.set(20, other);
      await reg(bus, { id: OLD, proc, name: 'worker' }); // её и не прочитать, процесс тот же, что у новых регистраций
      await reg(bus, { id: THIRD, proc: other, name: 'other' });
      putMail(bus, OLD, '1-m.json', 'письмо');
      put(bus, rec(FOURTH, { deadSince: T0 - 8 * DAY }));
      putMail(bus, FOURTH, '1-m.json');
      const before = state(bus);
      const lines = journalLines(bus).length;
      await during(breakFile(memberPath(bus, OLD), how), async () => {
        for (const args of [
          { id: OLD, proc, name: 'new-name' }, { id: NEW, proc }, { id: THIRD, proc: other }, { id: NEW, proc: null },
        ]) await assert.rejects(reg(bus, { ...args, reason }), /member record unreadable/, `${reason} ${args.id}`);
      });
      assert.deepEqual(state(bus), before, reason);
      assert.equal(journalLines(bus).length, lines, reason);
    }
    // Запись снова читается: clear переносит ящик, а joinedAt старой записи прежний.
    const { bus, proc } = setup(t);
    await reg(bus, { id: OLD, proc, at: 5 });
    putMail(bus, OLD, '1-m.json', 'письмо');
    const restore = breakFile(memberPath(bus, OLD), how);
    await during(restore, () => assert.rejects(reg(bus, { id: NEW, proc, reason: 'clear' })));
    await reg(bus, { id: NEW, proc, reason: 'clear' });
    assert.equal(readFileSync(mailPath(bus, NEW, '1-m.json'), 'utf8'), 'письмо');
    assert.deepEqual([readRec(bus, OLD).movedTo, readRec(bus, OLD).joinedAt], [NEW, 5]);
  });

  test(`запоздалый compact, а конец цепочки не прочитать (${how}): ошибка, movedTo и ящики на месте`, async (t) => {
    const { bus, proc } = setup(t);
    await reg(bus, { id: OLD, proc });
    await reg(bus, { id: NEW, proc, reason: 'clear' });
    putMail(bus, NEW, '1-m.json', 'письмо');
    const before = state(bus);
    await during(breakFile(memberPath(bus, NEW), how), () => (
      assert.rejects(reg(bus, { id: OLD, proc, reason: 'compact' }), /member record unreadable/)));
    assert.deepEqual(state(bus), before);
    assert.equal((await reg(bus, { id: OLD, proc, reason: 'compact' })).ignored, true);
  });

  test(`prune, когда запись не прочитать (${how}): ошибка, ничего не удалено и не помечено; запись вернулась - уборка прошла`, async (t) => {
    const { bus, proc } = setup(t);
    await reg(bus, { id: NEW, proc }); // жива, но её не прочитать
    put(bus, rec(OLD, { movedTo: NEW, deadSince: T0 - 8 * DAY })); // жива, пока жив NEW
    put(bus, rec(THIRD, { deadSince: T0 - 8 * DAY })); // просрочена
    put(bus, rec(FOURTH)); // закрыта, отметки ещё нет
    for (const id of [NEW, OLD, THIRD, FOURTH]) putMail(bus, id, '1-m.json', id);
    const before = state(bus);
    await during(breakFile(memberPath(bus, NEW), how), () => assert.rejects(prune(bus), /member record unreadable/));
    assert.deepEqual(state(bus), before);
    assert.deepEqual(await prune(bus), [THIRD]);
    assert.deepEqual(['deadSince' in readRec(bus, OLD), readRec(bus, FOURTH).deadSince], [false, T0]);
    assert.equal(existsSync(mailPath(bus, OLD, '1-m.json')), true);
  });

  test(`removeMember, когда запись не прочитать (${how}): ошибка, запись и ящик на месте; вернулась - удалены`, async (t) => {
    const { bus, proc } = setup(t);
    await reg(bus, { id: OLD, proc });
    putMail(bus, OLD, '1-m.json', 'письмо');
    mkdirSync(join(bus.dir, 'expect'));
    writeFileSync(join(bus.dir, 'expect', 'letter-1.json'), JSON.stringify({
      msgId: 'letter-1', owner: OLD, waiting: [{ ids: [NEW] }], dueAt: T0, minutes: 1,
    }));
    const before = state(bus);
    await during(breakFile(memberPath(bus, OLD), how), () => assert.rejects(removeMember(bus, OLD), /member record unreadable/));
    assert.deepEqual(state(bus), before);
    await removeMember(bus, OLD);
    assert.deepEqual([existsSync(memberPath(bus, OLD)), existsSync(mailPath(bus, OLD)), readdirSync(join(bus.dir, 'expect'))], [false, false, []]);
  });
}

test('removeMember: каталог участников закрыт или запись битая - ошибка, ящик на месте; записи нет - ящик удалён, как раньше', async (t) => {
  if (!isRoot()) {
    const { bus, proc } = setup(t);
    await reg(bus, { id: OLD, proc });
    putMail(bus, OLD, '1-m.json', 'письмо');
    const before = state(bus);
    const dir = join(bus.dir, 'members');
    chmodSync(dir, 0o000);
    await during(() => chmodSync(dir, 0o700), () => assert.rejects(removeMember(bus, OLD), /member record unreadable/));
    assert.deepEqual(state(bus), before);
  }
  const { bus } = setup(t);
  put(bus, rec(OLD));
  putMail(bus, OLD, '1-m.json');
  writeFileSync(memberPath(bus, OLD), '{');
  const broken = state(bus);
  await assert.rejects(removeMember(bus, OLD), { message: `member record unreadable: ${OLD}: bad json` });
  assert.deepEqual(state(bus), broken);
  unlinkSync(memberPath(bus, OLD));
  await removeMember(bus, OLD);
  assert.deepEqual([existsSync(memberPath(bus, OLD)), existsSync(mailPath(bus, OLD))], [false, false]);
});

test('битая запись (JSON, форма или чужой id): register и prune - ошибка, запись и ящик на месте; после починки всё работает, joinedAt прежний', async (t) => {
  for (const [text, why] of [['', 'bad json'], ['{', 'bad json'], ['[]', 'wrong shape'], [JSON.stringify(rec(NEW)), 'other id']]) {
    const { bus, proc } = setup(t);
    await reg(bus, { id: OLD, proc, at: 5 });
    putMail(bus, OLD, '1-m.json', 'письмо');
    put(bus, rec(THIRD, { deadSince: T0 - 8 * DAY }));
    const good = readFileSync(memberPath(bus, OLD), 'utf8');
    writeFileSync(memberPath(bus, OLD), text);
    const before = state(bus);
    const message = `member record unreadable: ${OLD}: ${why}`;
    await assert.rejects(prune(bus), { message });
    await assert.rejects(reg(bus, { id: OLD, proc, at: 9 }), { message });
    assert.deepEqual(state(bus), before, text);
    writeFileSync(memberPath(bus, OLD), good);
    assert.deepEqual(await prune(bus), [THIRD], text);
    const r = await reg(bus, { id: OLD, proc, at: 9 });
    assert.equal(r.member.joinedAt, 5);
    assert.equal(readFileSync(mailPath(bus, OLD, '1-m.json'), 'utf8'), 'письмо');
  }
});

test('вместо каталога участников файл: getMember - ошибка, removeMember - ошибка до первого удаления, все файлы прежние', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc });
  put(bus, rec(THIRD));
  putMail(bus, OLD, '1-m.json', 'письмо');
  putMail(bus, THIRD, '1-m.json', 'чужое письмо');
  const write = (path, value) => {
    mkdirSync(join(bus.dir, path, '..'), { recursive: true });
    writeFileSync(join(bus.dir, path), JSON.stringify(value));
  };
  write('expect/letter-1.json', {
    msgId: 'letter-1', owner: OLD, waiting: [{ ids: [THIRD] }], dueAt: T0, minutes: 1,
  });
  write(`handed/${OLD}/letter-2.json`, { msgId: 'letter-2', from: THIRD, startedAt: T0 }); // OLD - получатель
  write(`handed/${THIRD}/letter-3.json`, { msgId: 'letter-3', from: OLD, startedAt: T0 }); // OLD - отправитель
  const before = state(bus);
  assert.equal(Object.keys(before).length, 7);
  await during(LIST_BREAKS['вместо каталога файл'](join(bus.dir, 'members')), async () => {
    const message = `member record unreadable: ${OLD}: ENOTDIR`;
    assert.throws(() => getMember(bus, OLD), { message });
    assert.throws(() => currentMember(bus, OLD), { message });
    await assert.rejects(removeMember(bus, OLD), { message });
    assert.equal(statSync(join(bus.dir, 'members')).isFile(), true);
  });
  assert.deepEqual(state(bus), before);
  await removeMember(bus, OLD); // контроль: каталог вернулся, и удаление доходит до конца
  assert.deepEqual(Object.keys(state(bus)).sort(), [memberPath(bus, THIRD), mailPath(bus, THIRD, '1-m.json')].sort());
});

// [что в файле записи OLD, его текст, причина в ошибке]. СЕКРЕТ не должен попасть ни в ошибку, ни в журнал.
const BROKEN = [
  ['пустой файл', '', 'bad json'],
  ['не JSON', 'СЕКРЕТ', 'bad json'],
  ['незаконченный JSON', JSON.stringify(rec(OLD, { name: 'СЕКРЕТ' })).slice(0, -1), 'bad json'],
  ['лишнее после JSON', `${JSON.stringify(rec(OLD))} СЕКРЕТ`, 'bad json'],
  ['массив', '[]', 'wrong shape'],
  ['запись внутри массива', JSON.stringify([rec(OLD, { name: 'СЕКРЕТ' })]), 'wrong shape'],
  ['null', 'null', 'wrong shape'],
  ['число', '5', 'wrong shape'],
  ['строка', '"СЕКРЕТ"', 'wrong shape'],
  ['пустой объект', '{}', 'wrong shape'],
  ['нет tool', JSON.stringify(rec(OLD, { tool: undefined, name: 'СЕКРЕТ' })), 'wrong shape'],
  ['tool не строка', JSON.stringify(rec(OLD, { tool: ['СЕКРЕТ'] })), 'wrong shape'],
  ['нет id', JSON.stringify(rec(undefined, { name: 'СЕКРЕТ' })), 'wrong shape'],
  ['id не строка', JSON.stringify(rec(5)), 'wrong shape'],
  ['чужой id и не та форма', JSON.stringify(rec('СЕКРЕТ-other-id', { tool: null })), 'wrong shape'],
  ['чужой id, такого участника нет', JSON.stringify(rec('СЕКРЕТ-other-id')), 'other id'],
  ['чужой id, такой участник есть', JSON.stringify(rec(NEW)), 'other id'],
];
for (const [what, text, why] of BROKEN) {
  test(`битая запись (${what}): нечитаема (${why}), всё стоит и ничего не меняет, содержимого нет ни в ошибке, ни в журнале`, async (t) => {
    const { bus, proc, procs } = setup(t);
    procs.set(20, fakeProc(20));
    await reg(bus, { id: OLD, proc, name: 'worker' });
    const from = (await reg(bus, { id: NEW, proc: fakeProc(20), name: 'other' })).member;
    put(bus, rec(FOURTH, { movedTo: OLD }));
    put(bus, rec(THIRD, { deadSince: T0 - 8 * DAY }));
    for (const id of [OLD, THIRD]) putMail(bus, id, '1-m.json');
    const good = readFileSync(memberPath(bus, OLD), 'utf8');
    writeFileSync(memberPath(bus, OLD), text);
    const before = state(bus);
    const message = `member record unreadable: ${OLD}: ${why}`;
    for (const fn of [() => getMember(bus, OLD), () => currentMember(bus, OLD), () => currentMember(bus, FOURTH),
      () => listMembers(bus), () => servedBy(bus, 'fake', proc), () => servedBy(bus, 'fake', fakeProc(99))]) assert.throws(fn, { message });
    for (const arg of [OLD, OLD.slice(0, 8), 'worker', NEW, 'other', FOURTH, 'nobody-here']) assert.deepEqual(resolveMember(bus, arg), UNREAD, arg);
    for (const reason of ['startup', 'resume', 'clear', 'compact', 'unknown']) {
      for (const args of [{ id: OLD, proc }, { id: 'ffffff06-0000', proc }, { id: NEW, proc: fakeProc(20) }, { id: OLD, proc: null }]) {
        await assert.rejects(reg(bus, { ...args, reason }), { message }, `${reason} ${args.id}`);
      }
    }
    await assert.rejects(prune(bus), { message });
    for (const id of [OLD, THIRD, 'nobody-here']) await assert.rejects(removeMember(bus, id), { message }, id);
    assert.deepEqual([state(bus), journalLines(bus)], [before, []]);
    const sent = await send(bus, { from, to: [OLD], body: 'x' });
    assert.deepEqual(sent.results, [{ to: OLD, status: 'rejected', reason: 'members unreadable' }]);
    assert.deepEqual(journalLines(bus)[0], { t: T0, ev: 'prune-failed', error: message });
    assert.equal(readFileSync(join(bus.dir, 'journal.jsonl'), 'utf8').includes('СЕКРЕТ'), false);
    assert.deepEqual(state(bus), before);

    // Исправить может только человек. Исправил - всё работает, и joinedAt прежний.
    writeFileSync(memberPath(bus, OLD), good);
    assert.deepEqual(await prune(bus), [THIRD]);
    assert.deepEqual([resolveMember(bus, FOURTH).member.id, servedBy(bus, 'fake', proc).id], [OLD, OLD]);
    assert.equal((await reg(bus, { id: OLD, proc, at: T0 + 9 })).member.joinedAt, JSON.parse(good).joinedAt);
    assert.equal(existsSync(mailPath(bus, OLD, '1-m.json')), true);
  });
}

test('не записи: имя не по правилам id, .tmp и другие окончания, шине они не мешают', async (t) => {
  const { bus, proc } = setup(t);
  await reg(bus, { id: OLD, proc, name: 'ok' });
  const names = [
    'bad id.json', 'short.json', '.json', '-dash-first.json', `${'x'.repeat(129)}.json`, `${NEW}.json.12.0a1b2c3d.tmp`, `${NEW}.json.saved`,
    `${NEW}.json.bad`, `${NEW}.JSON`, NEW, 'readme',
  ];
  for (const name of names) writeFileSync(join(bus.dir, 'members', name), '{не json');
  assert.deepEqual([listMembers(bus).map((m) => m.id), getMember(bus, NEW), getMember(bus, 'bad id')], [[OLD], null, null]);
  assert.equal(resolveMember(bus, 'ok').member.id, OLD);
  await reg(bus, { id: THIRD, proc: null });
  assert.deepEqual([await prune(bus), listMembers(bus).map((m) => m.id)], [[], [OLD, THIRD]]);
  await removeMember(bus, THIRD);
  for (const name of names) assert.equal(readFileSync(join(bus.dir, 'members', name), 'utf8'), '{не json', name);
});
