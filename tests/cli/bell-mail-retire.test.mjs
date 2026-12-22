// Часть 4 из 5: bell-mail.test.mjs, bell-mail-slow.test.mjs, bell-mail-down.test.mjs, bell-mail-retire.test.mjs, bell-mail-act.test.mjs. Общее - bell-mail-world.mjs.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  SID, OLD, LETTER, TURN, hash, ack, scaled, world, manager, gatedManager,
} from './bell-mail-world.mjs';
import { gate, leaseFile, soon } from './bus-fake.mjs';

test('bell-mail: смена поколения во время retire до ACT сохраняет поколение исходной регистрации', async (t) => {
  const w = world();
  const old = await manager(t, (_path, req) => {
    if (req.operation === 'retire') {
      const file = join(w.env.CCFZF_BUS_DIR, 'members', SID + '.json');
      const member = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, JSON.stringify({ ...member, pid: 43, bellGeneration: 124 }));
    }
    return { body: ack(req) };
  });
  const current = await manager(t);
  w.member(OLD);
  w.tracker('old', old.port, { [OLD]: { pid: 42 } });
  await w.deliver(LETTER, {}, OLD);
  w.member(OLD, SID);
  w.journal([{ id: SID, movedFrom: [OLD] }]);
  w.tracker('current', current.port);
  await w.deliver();
  const { letterId, attemptId, promptHash } = current.requests[0].body;
  const act = { operation: 'activate', sessionId: SID, turnId: TURN, letterId, attemptId, promptHash };
  assert.equal((await w.hook(act)).ok, false);
  assert.equal(old.requests.at(-1).body.operation, 'retire');
  assert.deepEqual(current.requests.slice(1).map((r) => r.body), [
    { operation: 'human', sessionId: SID, turnId: TURN, generation: 123 },
  ]);
});

test('bell-mail: зависший текущий registry не мешает human по свежему трекеру', async (t) => {
  const w = world();
  const a = await manager(t);
  w.tracker('a', a.port);
  await w.deliver();
  const lock = join(w.env.CLAUDE_WT_STATE_DIR, 'locks', `bell-mail-${SID}.lock`);
  await leaseFile(t, lock, scaled(2500));
  const request = { operation: 'human', sessionId: SID, turnId: TURN };
  const start = performance.now();
  assert.equal((await w.hook(request)).ok, false);
  assert.deepEqual(a.requests.slice(1).map((r) => r.body), [request]);
  assert.ok(performance.now() - start < scaled(1300));
});

test('bell-mail: зависший повтор registry после ACT сохраняет прежние адреса и новый трекер', async (t) => {
  const w = world();
  // Журнал стадий: по нему отличаем «срок истёк до ACT» от «clear пропал после ACT».
  const stages = [];
  let start = performance.now();
  const stage = (who, req, extra) => stages.push({ ms: Math.round(performance.now() - start), who, op: req.operation, ...extra });
  const observe = (who) => (_path, req) => {
    stage(who, req);
    return { body: ack(req) };
  };
  const earlier = await manager(t, observe('earlier'));
  const latest = await manager(t, observe('latest'));
  const calls = [];
  const port = await gatedManager(t, async (req) => {
    calls.push(req);
    stage('current', req);
    if (req.operation === 'activateV2') {
      w.tracker('current', port, {});
      w.tracker('latest', latest.port);
      const lock = join(w.env.CLAUDE_WT_STATE_DIR, 'locks', `bell-mail-${SID}.lock`);
      await leaseFile(t, lock, scaled(2500));
      stage('current', req, { reply: 'unconfirmed' });
      return { ...ack(req), applied: false, reason: 'unconfirmed' };
    }
    return ack(req);
  });
  w.tracker('earlier', earlier.port);
  await w.deliver();
  w.tracker('earlier', earlier.port, {});
  w.tracker('current', port);
  await w.deliver();
  start = performance.now();
  stages.length = 0;
  const act = { ...calls[0], operation: 'activate', turnId: TURN };
  const result = await w.hook(act);
  stage('hook', { operation: 'exit' }, { ok: result.ok });
  const clear = { operation: 'human', sessionId: SID, turnId: TURN, generation: 123 };
  const log = () => {
    const file = join(w.env.CCFZF_BUS_DIR, 'journal.jsonl');
    const notes = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
      .filter((r) => r.ev === 'bell-mail').map((r) => `${r.operation}:${r.reason}`) : [];
    return JSON.stringify({ stages, notes });
  };
  t.diagnostic(log());
  assert.ok(stages.some((s) => s.op === 'activateV2'), `ACT не отправлен: ${log()}`);
  try {
    assert.equal(result.ok, false);
    assert.deepEqual(calls.slice(2), [clear]);
    assert.deepEqual(earlier.requests.slice(1).map((r) => r.body), [clear]);
    assert.deepEqual(latest.requests.map((r) => r.body), [clear]);
    const humans = stages.filter((s) => s.op === 'human');
    assert.equal(humans.length, 3);
    assert.ok(Math.max(...humans.map((s) => s.ms)) < scaled(1000), 'все три адреса получили human в общем бюджете');
    // Известные до ACT адреса не ждут повторного поиска: registry висит до конца бюджета.
    const exit = stages.find((s) => s.who === 'hook').ms;
    const known = humans.filter((s) => s.who !== 'latest').map((s) => s.ms);
    assert.ok(exit - Math.max(...known) > scaled(250), 'human на известные адреса до повторного поиска');
    assert.ok(performance.now() - start < scaled(1300));
  } catch (error) {
    error.message += `\nстадии: ${log()}`;
    throw error;
  }
});

test('bell-mail: fallback после ACT при смене владельца требует echo исходного поколения', async (t) => {
  const w = world();
  const a = await manager(t, (_path, req) => {
    if (req.operation === 'activateV2') {
      const file = join(w.env.CCFZF_BUS_DIR, 'members', SID + '.json');
      const member = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, JSON.stringify({ ...member, pid: 43, bellGeneration: 124 }));
      return 'destroy';
    }
    const body = ack(req);
    if (req.operation === 'human') delete body.generation;
    return { body };
  });
  w.tracker('a', a.port);
  await w.deliver();
  const act = { ...a.requests[0].body, operation: 'activate', turnId: TURN };
  assert.equal((await w.hook(act)).ok, false);
  assert.deepEqual(a.requests[2].body, { operation: 'human', sessionId: SID, turnId: TURN, generation: 123 });
  const log = readFileSync(join(w.env.CCFZF_BUS_DIR, 'journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(log.some((r) => r.operation === 'human' && r.reason === 'unconfirmed'));
});

test('bell-mail: human при смене хоста очищает прежнюю и текущую цель', async (t) => {
  const w = world();
  const a = await manager(t);
  const b = await manager(t, () => ({ status: 503 }));
  w.tracker('a', a.port);
  await w.deliver();
  w.tracker('a', a.port, {});
  w.tracker('b', b.port);
  const request = { operation: 'human', sessionId: SID, turnId: TURN };
  assert.equal((await w.hook(request)).ok, false);
  assert.deepEqual(a.requests.at(-1).body, request);
  assert.deepEqual(b.requests.at(-1).body, request);
});

test('bell-mail: human на новом трекере опережает задержанный activate на прежнем менеджере', async (t) => {
  const w = world();
  const started = gate();
  const release = gate();
  let pending;
  let appliedAfterHuman;
  const operations = [];
  t.after(release.open);
  const oldPort = await gatedManager(t, async (body) => {
    operations.push(body.operation);
    let applied = true;
    if (body.operation === 'prepare') pending = body.attemptId;
    if (body.operation === 'human') pending = null;
    if (body.operation === 'activateV2') {
      started.open();
      await release.opened;
      applied = appliedAfterHuman = pending === body.attemptId;
    }
    return { ...ack(body), applied };
  });
  const current = await manager(t);
  w.tracker('old', oldPort);
  await w.deliver();
  const activate = w.hook({
    operation: 'activate', sessionId: SID, turnId: TURN, letterId: LETTER.id,
    attemptId: pending, promptHash: hash(w.readQueue()[0].at(-1)),
  });
  await soon(started.opened);
  w.tracker('old', oldPort, {});
  w.tracker('current', current.port);
  const human = { operation: 'human', sessionId: SID, turnId: TURN };
  assert.equal((await w.hook(human)).ok, true);
  release.open();
  assert.equal((await activate).ok, false);
  assert.equal(appliedAfterHuman, false);
  assert.deepEqual(operations, ['prepare', 'activateV2', 'human', 'human']);
  const clears = current.requests.map((r) => r.body);
  t.diagnostic(JSON.stringify({ operations, pending, appliedAfterHuman, clears: clears.map((c) => c.generation ?? 'plain') }));
  assert.equal(pending, null);
  assert.equal(clears.length, 2);
  assert.deepEqual(new Set(clears), new Set([human, { ...human, generation: 123 }]));
});
