import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { codex } from '../../cli/lib/bus/adapters/codex.mjs';
import { timesOf } from '../../cli/lib/bus/adapters/codex-bell-mail.mjs';
import { renderLetter } from '../../cli/lib/bus/render.mjs';
import { gate, leaseFile, soon, until } from './bus-fake.mjs';
import { tempDir } from './bus-guard.mjs';
import { mockManager, now } from './helpers.mjs';

const SID = '11111111-1111-4111-8111-111111111111';
const OLD = '22222222-2222-4222-8222-222222222222';
const MID = '33333333-3333-4333-8333-333333333333';
const LETTER = {
  id: '44444444-4444-4444-8444-444444444444',
  from: { id: '55555555-5555-4555-8555-555555555555', tool: 'codex', name: 'worker' },
  body: 'Юникод\r\nс NUL\0\nи строками',
};
const TURN = '66666666-6666-4666-8666-666666666666';
const ROUTE = '/claude-wt/bell-mail';
const helper = new URL('../../cli/lib/bus/adapters/codex-bell-mail.mjs', import.meta.url);
const hash = (message) => createHash('sha256').update(message).digest('hex');
const ack = (request) => ({ ok: true, applied: true, ...request });
// Боевой бюджет 1000 мс тратится на 3-4 запуска node: под нагрузкой они не укладываются. Здесь бюджет и окна
// внутри него растянуты в SCALE раз, и на столько же - задержки и пороги проверок времени.
const SCALE = 5;
const scaled = (ms) => ms * SCALE;
const BUDGET_MS = scaled(1000);

function world({ exit = 0 } = {}) {
  const home = tempDir('bell-mail-');
  const env = {
    HOME: home, PATH: process.env.PATH,
    CCFZF_WINDOWS_DIR: join(home, 'windows'),
    CLAUDE_WT_STATE_DIR: join(home, 'state'),
    CCFZF_BUS_DIR: join(home, 'bus'),
    CCFZF_CODEX_SESSIONS_FILE: join(home, 'sessions.jsonl'),
    CODEX_BIN: join(home, 'codex'),
    CLAUDE_WT_BELL_MAIL_BUDGET_MS: String(BUDGET_MS),
  };
  const members = join(env.CCFZF_BUS_DIR, 'members');
  mkdirSync(members, { recursive: true });
  mkdirSync(env.CCFZF_WINDOWS_DIR);
  const registry = (sid = SID) => join(env.CLAUDE_WT_STATE_DIR, sid + '.bell-mail.json');
  function member(id, movedTo) {
    writeFileSync(join(members, id + '.json'), JSON.stringify({ id, tool: 'codex', registeredAt: 123, pid: 42, movedTo }));
  }
  function journal(records) {
    writeFileSync(env.CCFZF_CODEX_SESSIONS_FILE, records.map((r) => JSON.stringify(r) + '\n').join(''));
  }
  const calls = join(home, 'calls.jsonl');
  writeFileSync(env.CODEX_BIN,
    `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nprocess.exit(${exit});\n`,
    { mode: 0o700 });
  member(SID);
  journal([{ id: SID }]);
  return {
    env, calls, registry, member, journal,
    tracker(name, port, windows = { [SID]: { pid: 42, title: 'same title' } }, generated = now()) {
      writeFileSync(join(env.CCFZF_WINDOWS_DIR, name + '.json'), JSON.stringify({
        host: name, generated, http: { host: '127.0.0.1', port }, windows,
      }));
    },
    readQueue() {
      if (!existsSync(calls)) return [];
      return readFileSync(calls, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
    },
    deliver(letter = LETTER, extraEnv = {}, sid = SID) {
      return codex.deliver({ id: sid, tool: 'codex' }, renderLetter(letter), {
        env: { ...env, ...extraEnv }, letter,
      });
    },
    hook(request) {
      return new Promise((resolve, reject) => {
        const deadline = process.hrtime.bigint() + BigInt(BUDGET_MS) * 1_000_000n;
        const child = spawn(process.execPath, [helper.pathname, String(deadline)], {
          env, stdio: ['pipe', 'pipe', 'inherit'],
        });
        let output = '';
        child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
        child.once('error', reject);
        child.once('close', (code) => {
          try { assert.equal(code, 0); resolve(JSON.parse(output)); } catch (e) { reject(e); }
        });
        child.stdin.end(JSON.stringify(request));
      });
    },
  };
}

async function manager(t, reply = (_path, req) => ({ body: ack(req) })) {
  const m = await mockManager(reply);
  t.after(m.close);
  return m;
}

async function gatedManager(t, handler) {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    res.end(JSON.stringify(await handler(body)));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
  return server.address().port;
}

test('bell-mail: без переменной бюджет 1000 мс, окна 50, 250 и 150 мс; с ней растут пропорционально', () => {
  assert.deepEqual(timesOf({}), { budget: 1000, trackerRetry: 50, clearReserve: 250, downTimeout: 150 });
  assert.deepEqual(timesOf({ CLAUDE_WT_BELL_MAIL_BUDGET_MS: '5000' }),
    { budget: 5000, trackerRetry: 250, clearReserve: 1250, downTimeout: 750 });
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

test('bell-mail: медленный обход tracker не лишает human адреса из registry', async (t) => {
  const w = world();
  const a = await manager(t);
  w.tracker('a', a.port);
  await w.deliver();
  // Один файл на диске, много чтений и разборов JSON в пределах лимита 2 МиБ.
  const file = join(w.env.CCFZF_WINDOWS_DIR, 'a.json');
  writeFileSync(file, JSON.stringify({ windows: {}, padding: 'x'.repeat(2000000) }));
  for (let i = 0; i < scaled(512); i++) linkSync(file, join(w.env.CCFZF_WINDOWS_DIR, i + '.json'));
  const request = { operation: 'human', sessionId: SID, turnId: TURN };
  const start = performance.now();
  assert.equal((await w.hook(request)).ok, false);
  assert.deepEqual(a.requests.slice(1).map((r) => r.body), [request]);
  assert.ok(performance.now() - start < scaled(1300));
});

test('bell-mail: недоступный менеджер из registry не держит каждый human до конца срока', async (t) => {
  const w = world();
  const a = await manager(t);
  // Менеджер молчит (спит, пакеты теряются), потом отвечает быстро, потом медленно.
  let mode = 'silent';
  const seen = [];
  // Сколько клиент держал молчащий запрос: это и есть его срок, без учёта запуска процессов.
  const held = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen.push(mode);
    if (mode === 'silent') {
      const start = performance.now();
      res.on('close', () => held.push(Math.round(performance.now() - start)));
      return;
    }
    if (mode === 'slow') await new Promise((resolve) => setTimeout(resolve, scaled(300)));
    res.end(JSON.stringify(ack(JSON.parse(raw))));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address();
  w.tracker('a', a.port);
  await w.deliver();
  const registry = JSON.parse(readFileSync(w.registry(), 'utf8'));
  registry[`http://127.0.0.1:${port}`] = Date.now() + 60000;
  writeFileSync(w.registry(), JSON.stringify(registry));
  const human = { operation: 'human', sessionId: SID, turnId: TURN };
  const timed = async () => {
    const start = performance.now();
    const { ok } = await w.hook(human);
    return { ok, ms: Math.round(performance.now() - start) };
  };
  const first = await timed();
  const second = await timed();
  await until(() => held.length === 2);
  t.diagnostic(JSON.stringify({ first, second, held }));
  assert.equal(first.ok, false);
  assert.equal(second.ok, false);
  // Запрос всё равно уходит, но с коротким сроком.
  assert.deepEqual(seen, ['silent', 'silent']);
  assert.ok(held[0] > scaled(400), `первый запрос ждал полный срок: ${held[0]} мс`);
  assert.ok(held[1] < scaled(400), `повторный запрос с коротким сроком: ${held[1]} мс`);
  assert.equal(a.requests.length, 3);
  // Вернувшийся менеджер получает human, успех снимает отметку.
  mode = 'fast';
  assert.equal((await timed()).ok, true);
  mode = 'slow';
  assert.equal((await timed()).ok, true);
  assert.deepEqual(seen, ['silent', 'silent', 'fast', 'slow']);
});

test('bell-mail: запрос в полёте к медленному живому менеджеру не укорачивает срок другим', async (t) => {
  const w = world();
  const arrived = gate();
  let humans = 0;
  const port = await gatedManager(t, async (req) => {
    if (req.operation === 'human' && ++humans === 1) arrived.open();
    // Живой, но медленнее короткого срока 150 мс.
    await new Promise((resolve) => setTimeout(resolve, scaled(300)));
    return ack(req);
  });
  w.tracker('a', port);
  await w.deliver();
  const human = { operation: 'human', sessionId: SID, turnId: TURN };
  const first = w.hook(human);
  await soon(arrived.opened);
  const second = await w.hook(human);
  assert.equal(second.ok, true, 'второй human получил полный срок');
  assert.equal((await first).ok, true);
  assert.equal(humans, 2);
});

test('bell-mail: сбой кеша недоступности не мешает human', async (t) => {
  const w = world();
  const a = await manager(t);
  const seen = [];
  const port = await gatedManager(t, (req) => { seen.push(req); return new Promise(() => {}); });
  w.tracker('a', a.port);
  await w.deliver();
  const registry = JSON.parse(readFileSync(w.registry(), 'utf8'));
  registry[`http://127.0.0.1:${port}`] = Date.now() + 60000;
  writeFileSync(w.registry(), JSON.stringify(registry));
  // Кеш нельзя ни прочитать, ни записать.
  const cache = join(w.env.CLAUDE_WT_STATE_DIR, 'bell-mail-down.json');
  if (existsSync(cache)) unlinkSync(cache);
  mkdirSync(cache);
  const human = { operation: 'human', sessionId: SID, turnId: TURN };
  for (let i = 0; i < 2; i++) {
    assert.equal((await w.hook(human)).ok, false);
    assert.deepEqual(a.requests.at(-1).body, human);
  }
  assert.deepEqual(seen, [human, human]);
});

test('bell-mail: долгий обход трекеров не оставляет предка без очистки по registry', async (t) => {
  const w = world();
  const old = await manager(t);
  w.member(OLD);
  w.tracker('old', old.port, { [OLD]: { pid: 42 } });
  await w.deliver(LETTER, {}, OLD);
  // Адрес предка остаётся только в его registry.
  w.tracker('old', old.port, {});
  w.member(OLD, SID);
  w.journal([{ id: SID, movedFrom: [OLD] }]);
  const file = join(w.env.CCFZF_WINDOWS_DIR, 'slow.json');
  writeFileSync(file, JSON.stringify({ windows: {}, padding: 'x'.repeat(2000000) }));
  for (let i = 0; i < scaled(512); i++) linkSync(file, join(w.env.CCFZF_WINDOWS_DIR, i + '.json'));
  const human = { operation: 'human', sessionId: SID, turnId: TURN };
  assert.equal((await w.hook(human)).ok, false);
  assert.deepEqual(old.requests.slice(1).map((r) => r.body.operation), ['retire']);
  assert.deepEqual(old.requests[1].body, { operation: 'retire', sessionId: OLD, movedTo: SID, generation: 123 });
});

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
