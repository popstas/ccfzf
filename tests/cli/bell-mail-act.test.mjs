// Часть 5 из 5: bell-mail.test.mjs, bell-mail-slow.test.mjs, bell-mail-down.test.mjs, bell-mail-retire.test.mjs, bell-mail-act.test.mjs. Общее - bell-mail-world.mjs.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  SID, OLD, LETTER, TURN, ack, scaled, world, manager, gatedManager,
} from './bell-mail-world.mjs';
import { gate, leaseFile, soon } from './bus-fake.mjs';
const MID = '33333333-3333-4333-8333-333333333333';

const ACT_REPLIES = [
  ...['generation', 'protocol', 'deadlineAt'].map((key) => [
    'duplicate без ' + key, (req) => ({ body: { ...ack(req), [key]: undefined, applied: false, reason: 'duplicate' } }),
  ]),
  ['unknown', (req) => ({ body: { ...ack(req), applied: false, reason: 'unconfirmed' } })],
  ['duplicate', (req) => ({ body: { ...ack(req), applied: false, reason: 'duplicate' } })],
  ['wrong echo', (req) => ({ body: { ...ack(req), attemptId: OLD, applied: false, reason: 'duplicate' } })],
  ['lost response', () => 'destroy'],
  ['timeout', () => 'hang'],
];

for (const [name, reply] of ACT_REPLIES) {
  test(`bell-mail: ${name} ACT на новом хосте и clear старого active`, async (t) => {
    const w = world();
    let active = false;
    const old = await manager(t, (_path, req) => {
      if (req.operation === 'activateV2') active = true;
      if (req.operation === 'human') active = false;
      return { body: ack(req) };
    });
    const current = await manager(t, (_path, req) => req.operation === 'activateV2' ? reply(req) : { body: ack(req) });
    w.tracker('old', old.port);
    await w.deliver();
    const first = { ...old.requests[0].body, operation: 'activate', turnId: TURN };
    assert.equal((await w.hook(first)).ok, true);
    assert.equal(active, true);
    w.tracker('old', old.port, {});
    w.tracker('current', current.port);
    await w.deliver();
    const act = { ...current.requests[0].body, operation: 'activate', turnId: 'another-turn' };
    const duplicate = name === 'duplicate';
    assert.equal((await w.hook(act)).ok, duplicate);
    assert.equal(active, duplicate);
    if (duplicate) {
      assert.deepEqual(old.requests.map((r) => r.body.operation), ['prepare', 'activateV2']);
      assert.deepEqual(current.requests.map((r) => r.body.operation), ['prepare', 'activateV2']);
    } else {
      const clear = { operation: 'human', sessionId: SID, turnId: 'another-turn', generation: 123 };
      assert.deepEqual(old.requests.at(-1).body, clear);
      assert.deepEqual(current.requests.at(-1).body, clear);
    }
  });
}

test('bell-mail: параллельные prepare на двух снимках сохраняют union в registry', async (t) => {
  const w = world();
  const firstSeen = gate();
  const a = await manager(t, (_path, req) => {
    firstSeen.open();
    return { body: ack(req) };
  });
  const b = await manager(t);
  w.tracker('a', a.port);
  const first = w.deliver();
  await soon(firstSeen.opened);
  w.tracker('a', a.port, {});
  w.tracker('b', b.port);
  const second = w.deliver();
  assert.deepEqual(await Promise.all([first, second]), [{ ok: true }, { ok: true }]);
  w.tracker('b', b.port, {});
  const human = { operation: 'human', sessionId: SID, turnId: TURN };
  assert.equal((await w.hook(human)).ok, true);
  for (const m of [a, b]) {
    assert.deepEqual(m.requests.map((r) => r.body.operation), ['prepare', 'human']);
    assert.deepEqual(m.requests.at(-1).body, human);
  }
});

test('bell-mail: execve ENOENT отменяет только подготовленную попытку', async (t) => {
  const w = world();
  const a = await manager(t, (_path, req) => {
    if (req.operation === 'prepare') unlinkSync(w.env.CODEX_BIN);
    return { body: ack(req) };
  });
  w.tracker('a', a.port);
  assert.deepEqual(await w.deliver(), { ok: false, reason: 'cannot run codex: ENOENT' });
  const [prepare, cancel] = a.requests.map((r) => r.body);
  assert.deepEqual(cancel, {
    operation: 'cancel', sessionId: SID, letterId: LETTER.id, attemptId: prepare.attemptId,
  });
  assert.deepEqual(w.readQueue(), []);
});

for (const applied of [true, false]) {
  test(`bell-mail: смена UUID между prepare и ACK (applied=${applied}) оставляет письмо в шине`, async (t) => {
    const w = world();
    const a = await manager(t, (_path, req) => {
      if (req.operation === 'prepare') {
        w.member(SID, OLD);
        w.member(OLD);
        return { body: { ...ack(req), applied } };
      }
      return { body: ack(req) };
    });
    w.tracker('a', a.port);
    assert.deepEqual(await w.deliver(), { ok: false, reason: 'codex recipient changed before queue' });
    assert.deepEqual(w.readQueue(), []);
    const [prepare, cancel] = a.requests.map((r) => r.body);
    assert.deepEqual(cancel, {
      operation: 'cancel', sessionId: SID, letterId: LETTER.id, attemptId: prepare.attemptId,
    });
  });
}

test('bell-mail: ненулевой exit queue не доказывает отказ сервера', async (t) => {
  const w = world({ exit: 1 });
  const a = await manager(t);
  w.tracker('a', a.port);
  assert.deepEqual(await w.deliver(), { ok: false, reason: 'codex queue exited with code 1' });
  assert.deepEqual(a.requests.map((r) => r.body.operation), ['prepare']);
  assert.equal(w.readQueue().length, 1);
});

test('bell-mail: retire читает цепочку из members и журнала до обработки хода', async (t) => {
  const w = world();
  const a = await manager(t);
  w.member(OLD);
  w.tracker('a', a.port, { [OLD]: { pid: 42, title: 'same title' } });
  await w.deliver(LETTER, {}, OLD);
  w.member(OLD, MID);
  w.journal([{ id: MID, movedFrom: [OLD] }, { id: SID, movedFrom: [MID] }]);
  w.tracker('b', a.port);
  const request = { operation: 'human', sessionId: SID, turnId: TURN };
  assert.equal((await w.hook(request)).ok, true);
  const afterPrepare = a.requests.slice(1).map((r) => r.body);
  assert.deepEqual(afterPrepare, [
    { operation: 'retire', sessionId: OLD, movedTo: MID, generation: 123 },
    request,
  ]);
  const prepare = a.requests[0].body;
  const late = { ...prepare, operation: 'activate', turnId: TURN };
  assert.equal((await w.hook(late)).ok, false);
  assert.ok(a.requests.slice(1).every((r) => r.body.operation !== 'activateV2'));
});

test('bell-mail: цикл lineage запрещает activate и сохраняет human clear', async (t) => {
  const w = world();
  const a = await manager(t);
  w.tracker('a', a.port);
  await w.deliver();
  w.journal([{ id: SID, movedFrom: [OLD] }, { id: OLD, movedFrom: [MID] }, { id: MID, movedFrom: [OLD] }]);
  const request = { ...a.requests[0].body, operation: 'activate', turnId: TURN };
  assert.equal((await w.hook(request)).ok, false);
  assert.deepEqual(a.requests.slice(1).map((r) => r.body), [
    { operation: 'human', sessionId: SID, turnId: TURN },
  ]);
});

test('bell-mail: зависший open registry предка оставляет резерв human текущему UUID без ACT', async (t) => {
  const w = world();
  const old = await manager(t);
  const current = await manager(t);
  w.member(OLD);
  w.tracker('old', old.port, { [OLD]: { pid: 42 } });
  await w.deliver(LETTER, {}, OLD);
  w.member(OLD, SID);
  w.journal([{ id: SID, movedFrom: [OLD] }]);
  w.tracker('current', current.port);
  await w.deliver();
  const act = { ...current.requests[0].body, operation: 'activate', turnId: TURN };
  await leaseFile(t, join(w.env.CLAUDE_WT_STATE_DIR, 'locks', `bell-mail-${OLD}.lock`), scaled(2500));
  const start = performance.now();
  assert.equal((await w.hook(act)).ok, false);
  assert.deepEqual(current.requests.slice(1).map((r) => r.body), [
    { operation: 'human', sessionId: SID, turnId: TURN },
  ]);
  assert.ok(performance.now() - start < scaled(1300));
});

test('bell-mail: зависший retire оставляет время отправить human текущему менеджеру', async (t) => {
  const w = world();
  const a = await manager(t, (_path, req) => req.operation === 'retire' ? 'hang' : { body: ack(req) });
  const b = await manager(t);
  w.member(OLD);
  w.tracker('a', a.port, { [OLD]: { pid: 42 } });
  await w.deliver(LETTER, {}, OLD);
  w.member(OLD, SID);
  w.journal([{ id: SID, movedFrom: [OLD] }]);
  w.tracker('a', a.port, {});
  w.tracker('b', b.port);
  const request = { operation: 'human', sessionId: SID, turnId: TURN };
  assert.equal((await w.hook(request)).ok, false);
  assert.deepEqual(a.requests.map((r) => r.body.operation), ['prepare', 'retire']);
  assert.deepEqual(b.requests.map((r) => r.body), [request]);
});

test('bell-mail: human очищает endpoints, записанные отправителем во время retire', async (t) => {
  const w = world();
  const started = gate();
  const release = gate();
  const cleared = gate();
  t.after(release.open);
  t.after(cleared.open);
  const oldPort = await gatedManager(t, async (body) => {
    if (body.operation === 'retire') {
      started.open();
      await release.opened;
    }
    return ack(body);
  });
  const current = [];
  const currentPort = await gatedManager(t, async (body) => {
    current.push(body);
    if (body.operation === 'prepare') {
      // Sender уже записал endpoint. Убираем его из свежего трекера,
      // затем отдаём retire, чтобы human мог найти адрес только в registry.
      w.tracker('current', currentPort, {});
      release.open();
      await cleared.opened;
    }
    if (body.operation === 'human') cleared.open();
    return ack(body);
  });
  w.member(OLD);
  w.tracker('old', oldPort, { [OLD]: { pid: 42 } });
  await w.deliver(LETTER, {}, OLD);
  w.member(OLD, SID);
  w.journal([{ id: SID, movedFrom: [OLD] }]);
  w.tracker('old', oldPort, {});
  const request = { operation: 'human', sessionId: SID, turnId: TURN };
  const clear = w.hook(request);
  await soon(started.opened);
  w.tracker('current', currentPort);
  const send = w.deliver();
  await Promise.all([clear, send]);
  assert.deepEqual(current.map((r) => r.operation), ['prepare', 'human']);
  assert.deepEqual(current.at(-1), request);
});
