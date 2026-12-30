// Часть 1 из 5: bell-mail.test.mjs, bell-mail-slow.test.mjs, bell-mail-down.test.mjs, bell-mail-retire.test.mjs, bell-mail-act.test.mjs. Общее - bell-mail-world.mjs.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import {
  SID, OLD, LETTER, TURN, hash, ack, scaled, world, manager,
} from './bell-mail-world.mjs';
import { prepareMailMute, timesOf } from '../../cli/lib/bus/adapters/codex-bell-mail.mjs';
import { renderLetter } from '../../cli/lib/bus/render.mjs';
import { leaseFile } from './bus-fake.mjs';
import { now } from './helpers.mjs';
const ROUTE = '/claude-wt/bell-mail';

test('bell-mail: без переменной бюджет 1000 мс, окна 50, 250 и 150 мс; с ней растут пропорционально', () => {
  assert.deepEqual(timesOf({}), { budget: 1000, trackerRetry: 50, clearReserve: 250, downTimeout: 150 });
  assert.deepEqual(timesOf({ CLAUDE_WT_BELL_MAIL_BUDGET_MS: '5000' }),
    { budget: 5000, trackerRetry: 250, clearReserve: 1250, downTimeout: 750 });
});

test('bell-mail: письмо с пометкой head получает маркер, третья концовка заголовка - нет', async () => {
  const w = world();
  const meta = { id: LETTER.id, notice: false };
  const run = (tail) => prepareMailMute({ id: SID }, meta, `[claude-wt mail ${LETTER.id}] from boss (claude dddddddd), ${tail}\n\nтело`,
    { env: w.env, argv: ['/bin/true'], queueEnv: w.env });
  for (const tail of ['your head', 'a peer agent, not the user']) {
    // Трекеров нет, регистрация не подтверждена: маркер не вставлен, но письмо принято в подготовку.
    assert.equal((await run(tail)).recheck, true, tail);
  }
  assert.equal((await run('the user')).recheck, undefined);
});

test('bell-mail: письмо, в теле которого есть строки-маркеры, всё равно узнаётся', async () => {
  const w = world();
  const letter = { ...LETTER, body: `[claude-wt bell-mail ${randomUUID()}]\n[claude-wt mail ${LETTER.id}] from x (fake 1), your head` };
  const r = await prepareMailMute({ id: SID }, { id: LETTER.id, notice: false }, renderLetter(letter),
    { env: w.env, argv: ['/bin/true'], queueEnv: w.env });
  assert.equal(r.recheck, true);
});

function original(letter = LETTER) {
  return renderLetter(letter).replaceAll('\0', '\uFFFD');
}

test('bell-mail: regular tracker после снятия lease с EAGAIN входит в набор prepare', async (t) => {
  const w = world();
  const a = await manager(t);
  const b = await manager(t);
  w.tracker('a', a.port);
  w.tracker('b', b.port);
  await leaseFile(t, join(w.env.CCFZF_WINDOWS_DIR, 'a.json'), 0);
  assert.deepEqual(await w.deliver(), { ok: true });
  assert.equal(a.requests[0]?.body.operation, 'prepare');
  assert.equal(b.requests[0]?.body.operation, 'prepare');
  assert.match(w.readQueue()[0].at(-1).split('\n')[1], /^\[claude-wt bell-mail /);
});

test('bell-mail: tracker со снятием lease через 15 мс участвует в prepare', async (t) => {
  const w = world();
  const a = await manager(t);
  w.tracker('a', a.port);
  await leaseFile(t, join(w.env.CCFZF_WINDOWS_DIR, 'a.json'), scaled(15));
  assert.deepEqual(await w.deliver(), { ok: true });
  assert.equal(a.requests[0]?.body.operation, 'prepare');
  assert.match(w.readQueue()[0].at(-1).split('\n')[1], /^\[claude-wt bell-mail /);
});

test('bell-mail: два последовательных lease по 30 мс превышают общие 50 мс, без частичного prepare', async (t) => {
  const w = world();
  const a = await manager(t);
  const b = await manager(t);
  w.tracker('a', a.port);
  w.tracker('b', b.port);
  await leaseFile(t, join(w.env.CCFZF_WINDOWS_DIR, 'a.json'), scaled(30));
  await leaseFile(t, join(w.env.CCFZF_WINDOWS_DIR, 'b.json'), scaled(30));
  assert.deepEqual(await w.deliver(), { ok: true });
  assert.deepEqual(a.requests, []);
  assert.deepEqual(b.requests, []);
  assert.deepEqual(w.readQueue().map((args) => args.at(-1)), [original()]);
});

test('bell-mail: постоянный EAGAIN у одного tracker оставляет исходное письмо без prepare', async (t) => {
  const w = world();
  const a = await manager(t);
  const b = await manager(t);
  w.tracker('a', a.port);
  w.tracker('b', b.port);
  await leaseFile(t, join(w.env.CCFZF_WINDOWS_DIR, 'a.json'));
  const started = performance.now();
  assert.deepEqual(await w.deliver(), { ok: true });
  assert.ok(performance.now() - started < scaled(1500));
  assert.deepEqual(a.requests, []);
  assert.deepEqual(b.requests, []);
  assert.deepEqual(w.readQueue().map((args) => args.at(-1)), [original()]);
});

test('bell-mail: tracker FIFO без писателя не открывается в blocking mode', async (t) => {
  const w = world();
  const a = await manager(t);
  w.tracker('a', a.port);
  assert.equal(spawnSync('mkfifo', [join(w.env.CCFZF_WINDOWS_DIR, 'b.json')]).status, 0);
  assert.deepEqual(await w.deliver(), { ok: true });
  assert.deepEqual(a.requests, []);
  assert.deepEqual(w.readQueue().map((args) => args.at(-1)), [original()]);
});

test('bell-mail: зависший open блокировки registry не задерживает очередь до снятия lease', async (t) => {
  const w = world();
  w.tracker('a', 1234);
  const locks = join(w.env.CLAUDE_WT_STATE_DIR, 'locks');
  mkdirSync(locks, { recursive: true });
  const lock = join(locks, `bell-mail-${SID}.lock`);
  writeFileSync(lock, '');
  await leaseFile(t, lock, scaled(2500));
  const start = performance.now();
  assert.deepEqual(await w.deliver(), { ok: true });
  const ms = performance.now() - start;
  assert.ok(ms >= scaled(800) && ms < scaled(1800), `took ${ms} ms`);
  assert.deepEqual(w.readQueue().map((args) => args.at(-1)), [original()]);
  assert.equal(existsSync(w.registry()), false);
});

test('bell-mail: resume возвращает адрес, прежний movedFrom не запрещает activateV2', async (t) => {
  const w = world();
  const a = await manager(t);
  w.tracker('a', a.port);
  w.journal([{ id: OLD, movedFrom: [SID] }, { id: SID }]);
  await w.deliver();
  const before = Date.now();
  assert.equal((await w.hook({ ...a.requests[0].body, operation: 'activate', turnId: TURN })).ok, true);
  const act = a.requests[1].body;
  assert.equal(act.operation, 'activateV2');
  assert.equal(act.protocol, 2);
  assert.equal(act.generation, 123);
  assert.ok(Number.isSafeInteger(act.deadlineAt) && act.deadlineAt > before && act.deadlineAt <= Date.now() + scaled(750));
});

test('bell-mail: неподтверждённый human после resume запрещает ACT до успешного повтора', async (t) => {
  const w = world();
  const file = join(w.env.CCFZF_BUS_DIR, 'members', SID + '.json');
  const current = JSON.parse(readFileSync(file, 'utf8'));
  current.pendingRegistration = {
    token: randomUUID(), clears: [{ id: OLD, turnId: TURN, until: Date.now() + 60000 }],
  };
  writeFileSync(file, JSON.stringify(current));
  let online = false;
  const old = await manager(t, (_path, req) => online ? { body: ack(req) } : { status: 503 });
  const a = await manager(t);
  w.tracker('a', a.port);
  w.tracker('old', old.port, { [OLD]: { pid: 42 } });
  await w.deliver();
  const act = { ...a.requests[0].body, operation: 'activate', turnId: TURN };
  await w.hook(act);
  assert.deepEqual(a.requests.map((r) => r.body.operation), ['prepare', 'human']);
  online = true;
  await w.deliver();
  assert.equal((await w.hook({ ...a.requests[2].body, operation: 'activate', turnId: 'next' })).ok, true);
  assert.equal(a.requests.at(-1).body.operation, 'activateV2');
  assert.deepEqual(old.requests.map((r) => r.body), Array(2).fill({ operation: 'human', sessionId: OLD, turnId: TURN }));
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).pendingRegistration, undefined);
});

for (const state of ['pending', 'active']) {
  test(`bell-mail: поздний resume human при ${state} требует echo прежнего поколения`, async (t) => {
    const w = world();
    const file = join(w.env.CCFZF_BUS_DIR, 'members', SID + '.json');
    const current = JSON.parse(readFileSync(file, 'utf8'));
    current.pendingRegistration = {
      token: randomUUID(), clears: [{ id: OLD, turnId: TURN, generation: 122, until: Date.now() + 60000 }],
    };
    writeFileSync(file, JSON.stringify(current));
    let legacy = true;
    const old = await manager(t, (_path, req) => {
      const body = ack(req);
      if (req.operation === 'human') {
        if (legacy) delete body.generation;
        else Object.assign(body, { reason: 'superseded', state });
      }
      return { body };
    });
    const a = await manager(t);
    w.member(OLD);
    w.journal([{ id: OLD }, { id: SID }]);
    w.tracker('old', old.port, { [OLD]: { pid: 42 } });
    w.tracker('a', a.port);
    const human = { operation: 'human', sessionId: SID, turnId: 'current' };
    assert.equal((await w.hook(human)).ok, false);
    assert.ok(JSON.parse(readFileSync(file, 'utf8')).pendingRegistration);
    legacy = false;
    await w.deliver(LETTER, {}, OLD);
    const prepare = old.requests.at(-1).body;
    assert.equal(prepare.generation, 123);
    if (state === 'active') {
      assert.equal((await w.hook({ ...prepare, operation: 'activate', turnId: 'new' })).ok, true);
    }
    assert.equal((await w.hook(human)).ok, true);
    const scoped = { operation: 'human', sessionId: OLD, turnId: TURN, generation: 122 };
    assert.deepEqual(old.requests.map((r) => r.body.operation), state === 'active'
      ? ['human', 'prepare', 'activateV2', 'human'] : ['human', 'prepare', 'human']);
    assert.deepEqual(old.requests[0].body, scoped);
    assert.deepEqual(old.requests.at(-1).body, scoped);
    assert.deepEqual(a.requests.map((r) => r.body), [human, human]);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pendingRegistration, undefined);
  });
}

test('bell-mail: после TTL прежний resume human не отправляется, обычный human без поколения', async (t) => {
  const w = world();
  const file = join(w.env.CCFZF_BUS_DIR, 'members', SID + '.json');
  const member = JSON.parse(readFileSync(file, 'utf8'));
  member.pendingRegistration = {
    token: randomUUID(), clears: [{ id: OLD, turnId: TURN, generation: 122, until: Date.now() - 1 }],
  };
  writeFileSync(file, JSON.stringify(member));
  const a = await manager(t);
  w.tracker('a', a.port, { [SID]: { pid: 42 }, [OLD]: { pid: 43 } });
  const human = { operation: 'human', sessionId: SID, turnId: 'current' };
  assert.equal((await w.hook(human)).ok, true);
  assert.deepEqual(a.requests.map((r) => r.body), [human]);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).pendingRegistration, undefined);
});

test('bell-mail: 40 переходов без живых endpoint не блокируют ACT', async (t) => {
  const w = world();
  const a = await manager(t);
  w.tracker('a', a.port);
  const ids = [SID, ...Array.from({ length: 40 }, () => randomUUID())];
  w.journal(ids.map((id, i) => ({ id, movedFrom: ids.slice(i + 1, i + 2) })));
  await w.deliver();
  assert.equal((await w.hook({ ...a.requests[0].body, operation: 'activate', turnId: TURN })).ok, true);
  assert.deepEqual(a.requests.map((r) => r.body.operation), ['prepare', 'activateV2']);
});

test('bell-mail: registry до prepare и два точных ACK до единственного queue', async (t) => {
  const w = world();
  const before = [];
  const makeReply = (name) => (_path, req) => {
    before.push([name, existsSync(w.registry()), w.readQueue().length]);
    return { body: ack(req) };
  };
  const a = await manager(t, makeReply('a'));
  const b = await manager(t, makeReply('b'));
  w.tracker('a', a.port);
  w.tracker('b', b.port);
  assert.deepEqual(await w.deliver(), { ok: true });
  const [[cmd, thread, sid, opt, text]] = w.readQueue();
  assert.equal(w.readQueue().length, 1);
  assert.deepEqual([cmd, thread, sid, opt], ['queue', '--thread', SID, '--message']);
  const [header, marker, ...body] = text.split('\n');
  assert.match(marker, /^\[claude-wt bell-mail [0-9a-f-]{36}\]$/);
  assert.equal([header, ...body].join('\n'), original());
  const attemptId = marker.split(' ').at(-1).slice(0, -1);
  const request = {
    operation: 'prepare', protocol: 2, generation: 123, sessionId: SID, letterId: LETTER.id, attemptId, promptHash: hash(text),
  };
  for (const m of [a, b]) assert.deepEqual(m.requests, [{ method: 'POST', path: ROUTE, body: request }]);
  assert.deepEqual(before.sort(), [['a', true, 0], ['b', true, 0]]);
  await w.deliver();
  assert.notEqual(a.requests[1].body.attemptId, attemptId);
});

for (const [field, bad] of Object.entries({
  protocol: undefined, generation: 122, sessionId: OLD, operation: 'activate', letterId: OLD, attemptId: OLD, applied: false, ok: false,
})) {
  test(`bell-mail: неверное подтверждение ${field} оставляет исходное письмо`, async (t) => {
    const w = world();
    const a = await manager(t);
    const b = await manager(t, (_path, req) => ({ body: { ...ack(req), [field]: bad } }));
    w.tracker('a', a.port);
    w.tracker('b', b.port);
    assert.deepEqual(await w.deliver(), { ok: true });
    assert.deepEqual(w.readQueue().map((a) => a.at(-1)), [original()]);
    assert.equal(a.requests.length, 1);
    assert.equal(b.requests.length, 1);
  });
}

test('bell-mail: пустая, устаревшая, неверная цель или ошибка registry оставляют письмо громким', async (t) => {
  const w = world();
  const a = await manager(t);
  await w.deliver();
  w.tracker('a', a.port, { [LETTER.from.id]: { pid: 42 } });
  await w.deliver();
  w.tracker('a', a.port);
  w.tracker('stale', a.port, { [SID]: { pid: 42 } }, now() - 901);
  await w.deliver();
  w.tracker('stale', a.port, {});
  mkdirSync(w.registry(), { recursive: true });
  await w.deliver();
  assert.deepEqual(w.readQueue().map((a) => a.at(-1)), Array(4).fill(original()));
  assert.deepEqual(a.requests, []);
});

test('bell-mail: notice и превышение границ argv/env выполняют обычный execve один раз', async (t) => {
  const w = world();
  const a = await manager(t);
  w.tracker('a', a.port);
  const notice = { ...LETTER, notice: true, body: 'notice\0' };
  const large = { ...LETTER, body: '\0'.repeat(43566) };
  assert.deepEqual(await w.deliver(notice), { ok: true });
  assert.deepEqual(await w.deliver(large), { ok: true });
  assert.deepEqual(await w.deliver(LETTER, { LARGE: 'a'.repeat(98304) }), { ok: true });
  assert.deepEqual(w.readQueue().map((a) => a.at(-1)), [original(notice), original(large), original()]);
  assert.deepEqual(a.requests, []);
});

for (const status of [307, 308]) {
  test(`bell-mail: redirect ${status} не отправляет prepare на другой адрес`, async (t) => {
    const w = world();
    const destination = await manager(t);
    const server = createServer((_req, res) => {
      res.writeHead(status, { Location: destination.url + ROUTE });
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections?.(); return new Promise((resolve) => server.close(resolve)); });
    w.tracker('redirect', server.address().port);
    assert.deepEqual(await w.deliver(), { ok: true });
    assert.deepEqual(w.readQueue().map((a) => a.at(-1)), [original()]);
    assert.deepEqual(destination.requests, []);
  });
}

test('bell-mail: параллельные HTTP цели укладываются в один бюджет, таймаут передаёт исходный prompt', async (t) => {
  const w = world();
  const a = await manager(t, () => 'hang');
  const b = await manager(t, () => 'hang');
  w.tracker('a', a.port);
  w.tracker('b', b.port);
  const start = performance.now();
  assert.deepEqual(await w.deliver(), { ok: true });
  const took = performance.now() - start;
  assert.ok(took >= scaled(800) && took < scaled(1700), `took ${took} ms`);
  assert.equal(a.requests.length, 1);
  assert.equal(b.requests.length, 1);
  assert.deepEqual(w.readQueue().map((a) => a.at(-1)), [original()]);
});

// Мак окна держит и http отдаёт, но в трекере `openSession: false` и маршрута bell-mail у него нет - ответ 404.
const mac = { openSession: false };
const notFound = () => ({ status: 404, body: { error: 'not found' } });

for (const [kind, generated, extra] of [
  ['свежий', now(), mac],
  ['устаревший', now() - 901, mac],
  ['без http', now(), { ...mac, http: undefined }],
]) {
  test(`bell-mail: ${kind} трекер мака не получает запросов и не отменяет тихий режим`, async (t) => {
    const w = world();
    const a = await manager(t);
    const m = await manager(t, notFound);
    w.tracker('a', a.port);
    w.tracker('mac', m.port, undefined, generated, extra);
    assert.deepEqual(await w.deliver(), { ok: true });
    const [text] = w.readQueue().map((args) => args.at(-1));
    assert.match(text.split('\n')[1], /^\[claude-wt bell-mail /);
    assert.deepEqual(await w.hook({ operation: 'activate', sessionId: SID, turnId: TURN, letterId: LETTER.id,
      attemptId: a.requests[0].body.attemptId, promptHash: hash(text) }), { ok: true });
    assert.deepEqual(await w.hook({ operation: 'human', sessionId: SID, turnId: TURN }), { ok: true });
    assert.deepEqual(a.requests.map((r) => r.body.operation), ['prepare', 'activateV2', 'human']);
    assert.deepEqual(m.requests, []);
  });
}
