// Шина стоит, пока не прочитать хоть одну запись участника или не перечислить members/.
// Всё сломано по-настоящему: каталог на месте записи (EISDIR), права 000 (EACCES), битая запись (битый JSON,
// не та форма, чужой id), сломанный каталог members/.
// Каждое действие проверяем и после починки: тот же вызов должен сработать.
// Здесь send, адреса и deliver; статус после сохранения - bus-stop-status и bus-stop-checks.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { send, sendCode, deliver } from '../../cli/lib/bus/core.mjs';
import { put as putLetter, ack } from '../../cli/lib/bus/mailbox.mjs';
import { resolveMember, prune } from '../../cli/lib/bus/members.mjs';
import { journalLines, BREAKS, treeOf, afterRead } from './bus-fake.mjs';
import {
  T0, UNREAD, A, B, C, D, N, U, Z, memberPath, ls, ev, calledWith, handedAll, readExp, addExpect, letter, boxes,
  during, breakRecord, STRANGER_STOPS, each, world, addExpired,
} from './bus-stop-world.mjs';


// --- send ---

// Отправитель сменил id (A -> N), получатель C тоже (C -> D). from у send - старая запись отправителя.
async function sendWorld(t) {
  const w = await world(t);
  const { bus, add } = w;
  await add(N, 10, { reason: 'clear' });
  await add(B, 20);
  await add(C, 30);
  await add(D, 30, { reason: 'clear' });
  await putLetter(bus, letter('letter-wait', B)); // ждало в ящике ещё до отправки
  addExpect(bus, 'old-letter', B, [A, N]); // B ждёт ответа: письмо с replyTo снимет этот срок
  addExpired(bus);
  return w;
}

for (const [what, stop] of each({
  посторонняя: U, получателя: B, 'получателя, который ушёл на другой id': C, 'на конце цепочки получателя': D, отправителя: A, 'на конце цепочки отправителя': N,
})) {
  test(`send, нечитаемо (${what}): всем rejected/members unreadable, код 1, на диске ничего не изменилось; после починки тот же send работает`, async (t) => {
    const { bus, calls, a } = await sendWorld(t);
    const addresses = [B, B.slice(0, 8), `n-${B.slice(0, 6)}`, C, D, N, U, Z, 'nobody-here', 'bad/../address', ''];
    const args = {
      from: a, to: [...addresses, B, 'nobody-here'], body: 'СЕКРЕТ', replyTo: 'old-letter', replyWithin: 5,
    };
    const before = treeOf(bus);
    const lines = journalLines(bus).length;
    const r = await during(stop(bus), () => send(bus, args));
    assert.deepEqual(r, { id: r.id, results: addresses.map((to) => ({ to, status: 'rejected', reason: UNREAD })) });
    assert.equal(sendCode(r.results), 1);
    assert.deepEqual(treeOf(bus), before);
    assert.equal(calls.length, 0);
    const [prune_, ...rejects] = journalLines(bus).slice(lines);
    assert.equal(prune_.ev, 'prune-failed');
    assert.deepEqual(rejects, addresses.map((to) => ({
      t: T0, ev: 'reject', msgId: r.id, replyTo: 'old-letter', from: A, size: 12, to, reason: UNREAD,
    })));
    assert.equal(readFileSync(join(bus.dir, 'journal.jsonl'), 'utf8').includes('СЕКРЕТ'), false);

    const ok = await send(bus, { ...args, to: [B, B.slice(0, 8), C] });
    assert.deepEqual(ok, { id: ok.id, results: handedAll(B, D) });
    assert.deepEqual(calledWith(calls), [[B, 'letter-wait'], [B, ok.id], [D, ok.id]]);
    assert.deepEqual(boxes(bus), {});
    assert.deepEqual(ls(join(bus.dir, 'expect')), [`${ok.id}.json`]);
    assert.deepEqual([readExp(bus, ok.id).owner, readExp(bus, ok.id).waiting], [N, [{ ids: [B] }, { ids: [D] }]]);
    assert.equal(existsSync(memberPath(bus, Z)), false);
  });
}

test('шина стоит: обычные проверки входа идут раньше, а неизвестный отправитель тоже получает отказы', async (t) => {
  const { bus, calls, add, a } = await world(t);
  await add(B, 20);
  const good = { from: a, to: [B], body: 'x' };
  const stranger = { ...good, from: { id: 'no-such-sender', tool: 'fake' } };
  const before = treeOf(bus);
  await during(breakRecord(bus, U), async () => {
    const lines = journalLines(bus).length;
    for (const [over, error] of [
      [{ to: [] }, /^Error: no recipients$/], [{ body: '' }, /^Error: empty body$/], [{ body: 'x'.repeat(65537) }, /^Error: body is over/],
      [{ replyTo: '../x' }, /^Error: bad id$/], [{ from: { id: '../x' } }, /^Error: bad id$/], [{ replyWithin: 0 }, /^Error: bad reply-within/],
    ]) await assert.rejects(send(bus, { ...good, ...over }), error);
    assert.equal(journalLines(bus).length, lines);
    assert.deepEqual((await send(bus, stranger)).results, [{ to: B, status: 'rejected', reason: UNREAD }]);
  });
  await assert.rejects(send(bus, stranger), /^Error: sender is not a member of the bus$/);
  assert.deepEqual([treeOf(bus), calls.length], [before, 0]);
});

test('запись перестала читаться уже после проверки в send, посреди поиска адресов: отказ всем, и первому, который нашёлся', async (t) => {
  for (const how of BREAKS) {
    const { bus, calls, add, a, adapter } = await world(t);
    await add(B, 20);
    await add(C, 30);
    const before = treeOf(bus);
    let restore;
    // Имя B ищут по уже прочитанному списку: в этот момент и ломаем. Адрес C ищут по новому чтению.
    adapter.liveName = (m) => { if (m.id === C) restore ??= breakRecord(bus, U, how); return null; };
    let r;
    try { r = await send(bus, { from: a, to: [`n-${B.slice(0, 6)}`, C], body: 'x' }); } finally { restore?.(); }
    assert.equal(typeof restore, 'function');
    assert.deepEqual(r.results, [`n-${B.slice(0, 6)}`, C].map((to) => ({ to, status: 'rejected', reason: UNREAD })));
    assert.deepEqual([treeOf(bus), calls.length], [before, 0]);
  }
});

test('запись отправителя перестала читаться между проверкой и её чтением: отказ всем, а не исключение', async (t) => {
  const { bus, calls, add, a } = await world(t);
  await add(B, 20);
  const before = treeOf(bus);
  let restore;
  // Чтения записи A: уборка, проверка в send и затем сам отправитель.
  const undo = afterRead('readFileSync', memberPath(bus, A), (n) => { if (n === 2) restore = breakRecord(bus, A); });
  let r;
  try { r = await send(bus, { from: a, to: [B], body: 'x' }); } finally { undo(); restore?.(); }
  assert.equal(typeof restore, 'function');
  assert.deepEqual(r.results, [{ to: B, status: 'rejected', reason: UNREAD }]);
  assert.deepEqual([treeOf(bus), calls.length], [before, 0]);
});

// --- Адреса ---

for (const [what, stop] of STRANGER_STOPS) {
  test(`адрес, нечитаема посторонняя запись или список (${what}): любому адресу members unreadable; после починки прежний ответ`, async (t) => {
    const { bus, add } = await world(t);
    await add(B, 20);
    await add(C, 30);
    await add(D, 30, { reason: 'clear' });
    await add('twin-01-0000', 40, { name: 'one' });
    await add('twin-02-0000', 50, { name: 'two' });
    const ids = {
      [B]: B, [B.slice(0, 6)]: B, [`n-${B.slice(0, 6)}`]: B, [C]: D, [C.slice(0, 8)]: D, [D]: D, [U]: U, one: 'twin-01-0000',
    };
    const all = [...Object.keys(ids), 'twin-0', 'nobody-here', '../x', '', null, 5];
    await during(stop(bus, U), () => {
      for (const arg of all) assert.deepEqual(resolveMember(bus, arg), { error: UNREAD }, String(arg));
    });
    for (const [arg, id] of Object.entries(ids)) assert.equal(resolveMember(bus, arg).member?.id, id, arg);
    assert.deepEqual([resolveMember(bus, 'twin-0').error, resolveMember(bus, 'twin-0').candidates.length], ['ambiguous', 2]);
    for (const arg of ['nobody-here', '../x', '', null, 5]) assert.deepEqual(resolveMember(bus, arg), { error: 'not found' }, String(arg));
  });
}

// Строка PREFIX - и начало id участника PA, и имя участника X.
const PREFIX = 'abcdef';
const PA = 'abcdef12-0000';
const PB = 'abcdef34-0000';
for (const how of BREAKS) {
  test(`строка - и префикс id, и чужое имя (${how}): письмо уходит по префиксу, а пока запись с этим именем не прочитать - отказ`, async (t) => {
    const { bus, calls, add, a } = await world(t);
    await add(PA, 20);
    await add(B, 30, { name: PREFIX });
    const sendIt = () => send(bus, { from: a, to: [PREFIX], body: 'x' });
    assert.deepEqual((await sendIt()).results, handedAll(PA));
    const before = treeOf(bus);
    const r = await during(breakRecord(bus, B, how), sendIt);
    assert.deepEqual(r.results, [{ to: PREFIX, status: 'rejected', reason: UNREAD }]);
    assert.deepEqual([treeOf(bus), calls.length], [before, 1]);
    assert.deepEqual((await sendIt()).results, handedAll(PA));
    assert.deepEqual(calls.map((c) => c.member.id), [PA, PA]);
  });

  test(`префикс подходит двоим (${how}): ambiguous, только когда читаются все записи`, async (t) => {
    const { bus, calls, add, a } = await world(t);
    await add(PA, 20);
    await add(PB, 40);
    await add(B, 30, { name: PREFIX });
    await add(C, 50, { name: 'only-name' });
    const whole = await send(bus, { from: a, to: [PREFIX], body: 'x' });
    assert.deepEqual([whole.results[0].reason, whole.results[0].candidates.map((c) => c.id)], ['ambiguous', [PA, PB]]);
    // Нечитаемый id подходит под префикс; подходят двое прочитанных, а не читается посторонняя; имя нашлось бы одно.
    for (const [address, broken] of [[PREFIX, PB], [PREFIX, U], ['only-name', U]]) {
      const before = treeOf(bus);
      const r = await during(breakRecord(bus, broken, how), () => send(bus, { from: a, to: [address], body: 'x' }));
      assert.deepEqual(r.results, [{ to: address, status: 'rejected', reason: UNREAD }], `${address} ${broken}`);
      assert.deepEqual([treeOf(bus), calls.length], [before, 0]);
    }
    assert.equal(resolveMember(bus, 'only-name').member.id, C);
  });
}

// --- deliver ---

for (const [what, stop] of each({ посторонняя: U, получателя: B, 'на конце цепочки получателя': N })) {
  test(`deliver, нечитаемо до первого письма (${what}): вызова нет, ящик не перенесён и ничего не отмечено; после починки письма уходят по разу`, async (t) => {
    const { bus, calls, add } = await world(t);
    const b = await add(B, 20);
    await add(N, 20, { reason: 'clear' });
    // Такое состояние оставляет обрыв между записью письма и переносом: B уже ведёт к N, а письмо в старом ящике.
    for (const id of ['letter-1', 'letter-2']) await putLetter(bus, letter(id, B));
    addExpect(bus, 'letter-1', A, [B]);
    const before = treeOf(bus);
    const lines = journalLines(bus).length;
    const restore = stop(bus);
    await during(restore, async () => {
      for (const id of [B, N]) assert.deepEqual(await deliver(bus, { id }), { handed: [], reason: UNREAD }, id);
    });
    assert.deepEqual([treeOf(bus), calls.length, journalLines(bus).length], [before, 0, lines]);
    assert.deepEqual(await deliver(bus, b), { handed: ['letter-1', 'letter-2'] });
    assert.deepEqual(calledWith(calls), [[N, 'letter-1'], [N, 'letter-2']]);
    assert.deepEqual(readExp(bus, 'letter-1').waiting, [{ ids: [B, N] }]);
    assert.deepEqual(await deliver(bus, b), { handed: [] });
    assert.deepEqual(boxes(bus), {});
  });
}

// Во время первого вызова. Своя запись, конец её цепочки и каталог, в котором не открыть записи, - это сбой confirm
// (ack failed). Иначе confirm проходит целиком, и очередь останавливает проверка перед вторым письмом.
for (const [what, stop, target] of each({ посторонняя: U, получателя: B, 'на конце цепочки получателя': N })) {
  for (const clear of [false, true]) {
    if (!clear && target === N) continue;
    test(`deliver, нечитаемо во время вызова (${what}${clear ? ', после clear в том же вызове' : ''}): отданное подтверждено и больше не уходит, очередь стоит; после починки второе уходит один раз`, async (t) => {
      const { bus, calls, add, adapter } = await world(t);
      const b = await add(B, 20);
      for (const id of ['letter-1', 'letter-2']) await putLetter(bus, letter(id, B));
      const { deliver: original } = adapter;
      let restore;
      adapter.deliver = async (...args) => {
        if (calls.length === 0) {
          if (clear) {
            await add(N, 20, { reason: 'clear' });
            // Предупреждение о письме, которое сейчас уходит, лежит у отправителя: здесь оно ни при чём.
            await ack(bus, A, boxes(bus)[A].map(([id]) => id));
          }
          restore = stop(bus);
        }
        return original(...args);
      };
      const box = clear ? N : B;
      let first;
      let again;
      let left;
      let marks;
      try {
        first = await deliver(bus, b);
        again = await deliver(bus, b);
        left = boxes(bus);
        marks = ls(join(bus.dir, 'handed', box));
      } finally {
        restore?.();
      }
      const own = target === B || (clear && target === N) || what.includes('файл') || what.endsWith('права 0');
      assert.deepEqual(first, { handed: ['letter-1'], reason: own ? 'ack failed' : UNREAD });
      assert.deepEqual(again, { handed: [], reason: UNREAD });
      assert.deepEqual(left, { [box]: [['letter-2', B]] });
      assert.deepEqual(marks, clear ? [] : ['letter-1.json']); // перенос при clear записи о передаче удаляет
      assert.deepEqual(calledWith(calls), [[B, 'letter-1']]);
      assert.deepEqual(ev(bus, 'ack').filter((l) => l.msgId === 'letter-1').map((l) => l.to), [box]);
      assert.equal(ev(bus, 'ack-failed').length, own ? 1 : 0);
      assert.deepEqual(await deliver(bus, b), { handed: ['letter-2'] });
      assert.deepEqual(await deliver(bus, { id: N }), clear ? { handed: [] } : { handed: [], reason: 'not found' });
      assert.deepEqual(calledWith(calls), [[B, 'letter-1'], [box, 'letter-2']]);
      assert.deepEqual(boxes(bus), {});
    });
  }
}

test('deliver: запись получателя перестала читаться между проверкой и её чтением - та же причина, вызова нет', async (t) => {
  const { bus, calls, add } = await world(t);
  const b = await add(B, 20);
  await putLetter(bus, letter('letter-1', B));
  const before = treeOf(bus);
  let restore;
  const undo = afterRead('readFileSync', memberPath(bus, B), (n) => { if (n === 1) restore = breakRecord(bus, B); });
  let r;
  try { r = await deliver(bus, b); } finally { undo(); restore?.(); }
  assert.equal(typeof restore, 'function');
  assert.deepEqual([r, treeOf(bus), calls.length], [{ handed: [], reason: UNREAD }, before, 0]);
  assert.deepEqual(await deliver(bus, b), { handed: ['letter-1'] });
});
