// Адаптер codex (push через `codex queue`), его SessionStart-хук с повтором регистрации и claude-wt agent codex.
// В этом же процессе - настоящие функции шины и блокировки, процессы - таблица procOf. Через настоящий CLI
// (подпроцесс, подставной корень /proc) - запуск agent, быстрый выход хука, отдельный процесс доставки и
// повтора. Настоящий codex не запускается никогда: заглушка лежит во временном каталоге, она же - CODEX_BIN,
// единственный каталог PATH и exe подставных процессов codex. Паузы повтора подменены: настоящего ожидания нет.
// Часть 3 из 3: msg-codex.test.mjs, msg-codex-retry.test.mjs, msg-codex-agent.test.mjs. Общее - msg-codex-world.mjs.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  X, Y, Z, N, U, CX, WINDOW, done, ev, boxIds, boxes, mid, letter, startEv, codexProc, hold, world, STOPS, TITLE, NO_TITLE, agentWorld, SPAWN, spawnWorld, BELL_SCALE,
} from './msg-codex-world.mjs';
import { codex, FIRST_PROMPT, RESUME_PROMPT } from '../../cli/lib/bus/adapters/codex.mjs';
import { FLAGS_ENV, readCodexSessions, sessionsFile } from '../../cli/lib/bus/adapters/codex-sessions.mjs';
import { openBus } from '../../cli/lib/bus/adapters/index.mjs';
import { bellGeneration } from '../../cli/lib/bus/adapters/codex-bell-mail.mjs';
import { register, getMember } from '../../cli/lib/bus/members.mjs';
import { deliver as deliverTo } from '../../cli/lib/bus/core.mjs';
import { renderLetter } from '../../cli/lib/bus/render.mjs';
import { tryLock } from '../../cli/lib/bus/store.mjs';
import { mockManager, now } from './helpers.mjs';
import { fakeProc, leaseFile, until, T0, memberPath, ls } from './bus-fake.mjs';

test('agent --prompt-file: файла нет, не прочитать или он пустой - отказ, codex не стартует', () => {
  const a = agentWorld();
  const empty = join(a.dir, 'empty.md');
  writeFileSync(empty, ' \n');
  for (const f of [join(a.dir, 'missing.md'), a.dir, empty]) {
    const r = a.run(['codex', '--prompt-file', f]);
    assert.equal(r.code, 1, f);
    assert.match(r.err, /--prompt-file/, f);
  }
  assert.equal(a.stub.calls().length, 0);
});

test('agent --prompt-file: промпт из файла идёт после -- (начало с "-" и одно слово codex иначе не примет)', () => {
  const a = agentWorld();
  const file = join(a.dir, 'task.md');
  for (const text of ['- fix the list\n- and the tests', 'review', 'fix the login']) {
    writeFileSync(file, text);
    const r = a.run(['codex', '--name', 'x', '--prompt-file', file, '--', '-a', 'never']);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(a.stub.calls().at(-1).args, ['--no-daemon', ...NO_TITLE, '-a', 'never', '--', text]);
  }
});

// --- журнал codex-сессий: флаги запуска для продолжения закрытого codex ---

const sessionsOf = (bus) => {
  try {
    return readFileSync(sessionsFile(bus), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
};
const FLAGS = ['--sandbox', 'workspace-write', '-a', 'never'];

test('agent codex передаёт флаги после -- в CLAUDE_WT_AGENT_FLAGS (JSON), без -- - "[]"; снаружи переменная не проходит', () => {
  const a = agentWorld();
  assert.equal(FLAGS_ENV, 'CLAUDE_WT_AGENT_FLAGS');
  let r = a.run(['codex', '--name', 'x', '--', ...FLAGS], { CLAUDE_WT_AGENT_FLAGS: '["--yolo"]' });
  assert.equal(r.code, 0, r.err);
  assert.equal(a.stub.calls().at(-1).env.CLAUDE_WT_AGENT_FLAGS, '["--sandbox","workspace-write","-a","never"]');
  r = a.run(['codex'], { CLAUDE_WT_AGENT_FLAGS: '["--yolo"]' });
  assert.equal(r.code, 0, r.err);
  assert.equal(a.stub.calls().at(-1).env.CLAUDE_WT_AGENT_FLAGS, '[]');
});

test('journal: регистрация codex дописывает запись {id, name, cwd, flags, spawnId, at}; spawnId из CLAUDE_WT_SPAWN_ID или null', async (t) => {
  const w = await world(t);
  const s = spawnWorld(t, null);
  assert.deepEqual(await done(w.hook(startEv(X, 'startup'), { env: { ...s.env, [FLAGS_ENV]: JSON.stringify(FLAGS) } })), { code: 0, text: '' });
  const m = getMember(w.bus, X);
  assert.equal(m.spawnId, SPAWN);
  assert.deepEqual(sessionsOf(w.bus), [{
    id: X, name: 'proj-codex', cwd: '/work', flags: FLAGS, spawnId: SPAWN, at: m.registeredAt,
  }]);
  const w2 = await world(t);
  await done(w2.hook(startEv(X, 'startup'), { env: { [FLAGS_ENV]: '[]' } }));
  assert.deepEqual(sessionsOf(w2.bus).map((r) => [r.flags, r.spawnId]), [[[], null]]);
  assert.deepEqual(readCodexSessions(w2.bus).get(X).flags, []);
});

test('Codex model/effort: agent сохраняет оба аргумента в журнале для resume', async (t) => {
  const w = await world(t);
  const a = agentWorld({ bus: w.bus.dir });
  const flags = ['--sandbox', 'workspace-write', '-a', 'never', '--model', 'gpt-6.2-sol', '-c', 'model_reasoning_effort=high'];
  const r = a.run(['codex', '--', ...flags]);
  assert.equal(r.code, 0, r.err);
  const launch = a.stub.calls().at(-1);
  assert.deepEqual(launch.args, ['--no-daemon', ...NO_TITLE, ...flags, FIRST_PROMPT]);
  await done(w.hook(startEv(X, 'startup'), { env: { [FLAGS_ENV]: launch.env[FLAGS_ENV] } }));
  assert.deepEqual(readCodexSessions(w.bus).get(X).flags, flags);
});

test('journal: переменной нет или она битая - запись без поля flags (не [])', async (t) => {
  for (const env of [{}, { [FLAGS_ENV]: 'nope' }, { [FLAGS_ENV]: '[1]' }, { [FLAGS_ENV]: '{"a":1}' }]) {
    const w = await world(t);
    await done(w.hook(startEv(X, 'startup'), { env }));
    const recs = sessionsOf(w.bus);
    assert.equal(recs.length, 1, JSON.stringify(env));
    assert.equal('flags' in recs[0], false, JSON.stringify(env));
  }
});

test('journal: /clear (новая регистрация того же окна) - новая запись с теми же flags; последняя по id главная', async (t) => {
  const w = await world(t);
  const env = { [FLAGS_ENV]: JSON.stringify(FLAGS) };
  await done(w.hook(startEv(X, 'startup'), { env }));
  await done(w.hook(startEv(N, 'clear'), { env }));
  assert.deepEqual(sessionsOf(w.bus).map((r) => [r.id, r.flags]), [[X, FLAGS], [N, FLAGS]]);
  // Цепочка /clear - в журнале: после session close записей участников нет, а ccfzf показывает только её конец.
  assert.deepEqual(sessionsOf(w.bus).map((r) => r.movedFrom), [undefined, [X]]);
  // resume X с другим именем: главная запись X - последняя.
  await done(w.hook(startEv(X, 'resume'), { env: { ...env, CLAUDE_WT_AGENT_NAME: 'renamed' } }));
  const map = readCodexSessions(w.bus);
  assert.deepEqual([...map.keys()].sort(), [X, N].sort());
  assert.equal(map.get(X).name, getMember(w.bus, X).name);
  assert.equal(map.get(X).name, 'renamed');
});

function registerInChild(w) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { register } from '${new URL('../../cli/lib/bus/members.mjs', import.meta.url)}';
    import { fakeBus, fakeProc } from '${new URL('./bus-fake.mjs', import.meta.url)}';
    import { codex } from '${new URL('../../cli/lib/bus/adapters/codex.mjs', import.meta.url)}';
    const { bus } = fakeBus({ dir: process.argv[1] });
    bus.adapters.codex = codex;
    await register(bus, { id: process.argv[2], tool: 'codex', reason: 'resume', proc: fakeProc(40), at: 123 });
  `, w.bus.dir, X], { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL' });
}

test('bell-mail: FIFO вместо счётчика не блокирует members и отключает только mute', async (t) => {
  const w = await world(t);
  const file = join(w.bus.dir, 'codex-bell-generation.json');
  assert.equal(spawnSync('mkfifo', [file]).status, 0);
  const child = registerInChild(w);
  assert.equal(child.status, 0, child.error?.message ?? child.stderr);
  assert.equal(getMember(w.bus, X).bellGeneration, null);
  assert.ok(fs.statSync(file).isFIFO());
  const other = await register(w.bus, { id: Y, tool: 'fake', proc: fakeProc(11), reason: 'startup' });
  assert.equal(other.member.pid, 11);
});

for (const value of [0, { bad: [1] }, [{ bad: true }]]) {
  test(`bell-mail: неизменный bellGeneration ${JSON.stringify(value)} оставляет обычную доставку без marker`, async (t) => {
    const w = await world(t);
    const member = await w.enrol(X);
    writeFileSync(memberPath(w.bus, X), JSON.stringify({ ...member, bellGeneration: value }));
    const l = await w.put(mid(1), X);
    const result = await deliverTo(w.bus, { id: X });
    assert.deepEqual(result.handed, [l.id]);
    assert.deepEqual(w.stub.calls().map((call) => call.args.at(-1)), [renderLetter(l)]);
    assert.deepEqual(boxIds(w.bus, X), []);
  });
}

for (const timeout of [false, true]) {
  test(`bell-mail: занятый members после prepare — ${timeout ? 'таймаут без смены владельца' : 'одна доставка после освобождения'}`, async (t) => {
    const w = await world(t);
    await w.enrol(X);
    const windows = join(w.stub.dir, 'windows');
    w.bus.env.CCFZF_WINDOWS_DIR = windows;
    if (timeout) w.bus.env.CCFZF_BUS_LOCK_WAIT_MS = '150';
    let release;
    const manager = await mockManager((_path, req) => {
      // Регистрация уже держит members, но ещё не сняла процесс со старого UUID.
      if (req.operation === 'prepare') release = tryLock(w.bus, 'members');
      return { body: { ...req, ok: true, applied: true } };
    });
    t.after(manager.close);
    mkdirSync(windows);
    writeFileSync(join(windows, 'box.json'), JSON.stringify({
      host: 'box', generated: now(), http: { host: '127.0.0.1', port: manager.port },
      windows: { [X]: { pid: CX } },
    }));
    await w.put(mid(1), X);
    const delivery = deliverTo(w.bus, { id: X });
    try {
      await until(() => release);
      if (timeout) await until(() => manager.requests.length > 1, 2500);
      else await new Promise((resolve) => setTimeout(resolve, 600));
    } finally {
      release?.();
    }
    const result = await delivery;
    if (!timeout) {
      assert.deepEqual(result.handed, [mid(1)]);
      assert.equal(w.stub.calls().length, 1);
      assert.deepEqual(boxIds(w.bus, X), []);
      assert.deepEqual(manager.requests.map((r) => r.body.operation), ['prepare']);
      return;
    }
    assert.match(result.reason, /lock timeout/);
    assert.deepEqual(result.handed, []);
    assert.deepEqual(w.stub.calls(), []);
    assert.deepEqual(boxIds(w.bus, X), [mid(1)]);
    assert.deepEqual(manager.requests.map((r) => r.body.operation), ['prepare', 'cancel']);
  });
}

test('bell-mail: /clear при ошибке lineage использует поколение предка до его resume', async (t) => {
  const w = await world(t);
  const old = await w.enrol(X);
  const windows = join(w.stub.dir, 'windows');
  w.bus.env.CCFZF_WINDOWS_DIR = windows;
  const manager = await mockManager((_path, req) => ({ body: { ...req, ok: true, applied: true } }));
  t.after(manager.close);
  mkdirSync(windows);
  writeFileSync(join(windows, 'box.json'), JSON.stringify({
    host: 'box', generated: now(), http: { host: '127.0.0.1', port: manager.port },
    windows: { [X]: { pid: CX } },
  }));
  mkdirSync(sessionsFile(w.bus), { recursive: true });
  const release = await hold({ ...w.bus, dir: dirname(sessionsFile(w.bus)) }, 'codex-sessions');
  t.after(release);
  const hook = w.hook(startEv(N, 'clear'), { waitMs: 3000 });
  await until(() => getMember(w.bus, X)?.movedTo === N);
  w.procs.set(45, codexProc(45, WINDOW, { exe: w.stub.bin }));
  const resumed = await w.enrol(X, 45, 'resume');
  assert.ok(resumed.bellGeneration > old.bellGeneration);
  await release();
  await done(hook);
  assert.equal(manager.requests.length, 1);
  const req = manager.requests[0].body;
  assert.deepEqual([req.operation, req.sessionId, req.generation], ['human', X, old.bellGeneration]);
});

for (const reason of ['clear', 'resume']) {
  test(`bell-mail: зависший open registry при /${reason} ограничен до deliver, очистка повторяется`, async (t) => {
    const w = await world(t);
    await w.enrol(X);
    const windows = join(w.stub.dir, 'windows');
    const state = join(w.stub.dir, 'state');
    w.bus.env.CCFZF_WINDOWS_DIR = windows;
    w.bus.env.CLAUDE_WT_STATE_DIR = state;
    const manager = await mockManager((_path, req) => ({ body: { ...req, ok: true, applied: true } }));
    t.after(manager.close);
    mkdirSync(windows);
    writeFileSync(join(windows, 'box.json'), JSON.stringify({
      host: 'box', generated: now(), http: { host: '127.0.0.1', port: manager.port },
      windows: { [X]: { pid: CX } },
    }));
    mkdirSync(join(state, 'locks'), { recursive: true });
    const lock = join(state, 'locks', `bell-mail-${X}.lock`);
    writeFileSync(lock, '');
    const release = await leaseFile(t, lock, 3000 * BELL_SCALE);
    const started = performance.now();
    await done(w.hook(startEv(N, reason)));
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1800 * BELL_SCALE, `SessionStart ${elapsed} ms`);
    assert.ok(w.delivers().includes(N));
    assert.deepEqual(manager.requests, []);
    await release();
    await done(w.hook(startEv(N, 'compact')));
    assert.deepEqual(manager.requests.map((r) => [r.body.operation, r.body.sessionId]),
      [[reason === 'resume' ? 'human' : 'retire', X]]);
  });
}

for (const [change, applied] of [['exit', true], ['reuse', true], ['exit', false]]) {
  test(`bell-mail: ${change} во время prepare (applied=${applied}) отменяет попытку и сохраняет письмо`, async (t) => {
    const w = await world(t);
    await w.enrol(X);
    const windows = join(w.stub.dir, 'windows');
    w.bus.env.CCFZF_WINDOWS_DIR = windows;
    const manager = await mockManager((_path, req) => {
      if (req.operation === 'prepare') {
        const proc = w.procs.get(CX);
        if (change === 'exit') w.procs.delete(CX);
        else w.procs.set(CX, { ...proc, started: proc.started + 1 });
        return { body: { ...req, ok: true, applied } };
      }
      return { body: { ...req, ok: true, applied: true } };
    });
    t.after(manager.close);
    mkdirSync(windows);
    writeFileSync(join(windows, 'box.json'), JSON.stringify({
      host: 'box', generated: now(), http: { host: '127.0.0.1', port: manager.port },
      windows: { [X]: { pid: CX } },
    }));
    await w.put(mid(1), X);
    const result = await deliverTo(w.bus, { id: X });
    assert.deepEqual(result.handed, []);
    assert.deepEqual(boxIds(w.bus, X), [mid(1)]);
    assert.deepEqual(w.stub.calls(), []);
    assert.deepEqual(manager.requests.map((r) => r.body.operation), ['prepare', 'cancel']);
    assert.equal(manager.requests[0].body.attemptId, manager.requests[1].body.attemptId);
  });
}

test('bell-mail: поколение растёт при возврате UUID даже после удаления записи и сохраняется на compact', async (t) => {
  const w = await world(t);
  const start = async (reason) => (await register(w.bus, {
    id: X, tool: 'codex', reason, proc: w.procs.get(CX), at: 123,
  })).member.bellGeneration;
  const first = await start('startup');
  assert.ok(first > 0);
  assert.equal(await start('compact'), first);
  const second = await start('resume');
  assert.ok(second > first);
  unlinkSync(memberPath(w.bus, X));
  const restarted = registerInChild(w);
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.ok(getMember(w.bus, X).bellGeneration > second);
});

test('bell-mail: legacy registeredAt задаёт нижнюю границу даже при переводе часов назад', async (t) => {
  const w = await world(t);
  const legacy = { id: X, tool: 'codex', registeredAt: T0, pid: null };
  writeFileSync(memberPath(w.bus, X), JSON.stringify(legacy));
  assert.equal(bellGeneration(getMember(w.bus, X)), T0);
  const { member } = await register(w.bus, {
    id: X, tool: 'codex', reason: 'resume', proc: w.procs.get(CX), at: T0 - 100,
  });
  assert.equal(member.bellGeneration, T0 + 1);
});

test('bell-mail: битый счётчик отключает mute, не мешает compact и регистрации других агентов', async (t) => {
  const w = await world(t);
  const file = join(w.bus.dir, 'codex-bell-generation.json');
  for (const bad of ['{', '0', 'null', String(Number.MAX_SAFE_INTEGER)]) {
    writeFileSync(file, bad);
    await w.enrol(X, CX, 'resume');
    const m = getMember(w.bus, X);
    assert.ok(m.registeredAt > 0);
    assert.equal(m.bellGeneration, null);
    assert.equal(bellGeneration(m), null);
    assert.equal(bellGeneration(await w.enrol(X, CX, 'compact')), null);
    assert.equal(readFileSync(file, 'utf8'), bad);
  }
  const other = await register(w.bus, { id: Y, tool: 'fake', proc: fakeProc(11), reason: 'startup' });
  assert.equal(other.member.pid, 11);
  assert.equal(Object.hasOwn(other.member, 'bellGeneration'), false);
});

for (const shape of ['object', 'null entry', 'invalid fields']) {
  test(`bell-mail: malformed clears (${shape}) не блокируют регистрацию и deliver`, async (t) => {
    const w = await world(t);
    const old = await w.enrol(X);
    const valid = { id: Y, turnId: Z, generation: 12, until: Date.now() + 60000 };
    const clears = shape === 'object' ? {} : [
      shape === 'null entry' ? null : { ...valid, id: 'broken' }, valid,
    ];
    writeFileSync(memberPath(w.bus, X), JSON.stringify({
      ...old, pendingRegistration: { token: U, clears },
    }));
    await done(w.hook(startEv(N, 'resume')));
    assert.deepEqual(w.delivers(), [N]);
    assert.equal(getMember(w.bus, N).pid, CX);
    assert.equal(getMember(w.bus, X).pid, null);
    const retained = getMember(w.bus, N).pendingRegistration.clears.filter((item) => item.id !== X);
    assert.deepEqual(retained, shape === 'object' ? [] : [valid]);
    assert.ok(ev(w.bus, 'bell-mail').some((r) => r.reason === 'malformed clears'));
  });
}

for (const generation of [0, null, { bad: true }]) {
  test(`bell-mail: malformed clears generation ${JSON.stringify(generation)} сохраняет долг без поколения`, async (t) => {
    const w = await world(t);
    const old = await w.enrol(X);
    const clear = { id: Y, turnId: Z, until: Date.now() + 60000 };
    writeFileSync(memberPath(w.bus, X), JSON.stringify({
      ...old, pendingRegistration: { token: U, clears: [{ ...clear, generation }] },
    }));
    const member = await w.enrol(N, CX, 'resume');
    assert.deepEqual(member.pendingRegistration.clears.find((item) => item.id === Y), clear);
    assert.ok(ev(w.bus, 'bell-mail').some((r) => r.reason === 'malformed clears'));
  });
}

test('bell-mail: /resume очищает предыдущий UUID до deliver без переноса ящика', async (t) => {
  const w = await world(t);
  const windows = join(w.stub.dir, 'windows');
  w.bus.env.CCFZF_WINDOWS_DIR = windows;
  const deliveries = [];
  const manager = await mockManager((_path, req) => {
    deliveries.push(w.delivers().length);
    if (deliveries.length === 1) return { status: 503 };
    return { body: { ...req, ok: true, applied: true } };
  });
  t.after(manager.close);
  mkdirSync(windows);
  writeFileSync(join(windows, 'box.json'), JSON.stringify({
    host: 'box', generated: now(), http: { host: '127.0.0.1', port: manager.port },
    windows: { [X]: { pid: CX } },
  }));
  const released = await w.enrol(X);
  await w.put(mid(1), X);
  await done(w.hook(startEv(N, 'resume')));
  assert.deepEqual(manager.requests.map(({ body }) => [body.operation, body.sessionId]), [['human', X]]);
  assert.deepEqual(deliveries, [0]);
  assert.deepEqual(w.delivers(), [N]);
  assert.equal(getMember(w.bus, X).movedTo, undefined);
  assert.deepEqual(boxes(w.bus), { [X]: [mid(1)] });
  const clear = getMember(w.bus, N).pendingRegistration.clears[0];
  assert.equal(clear.id, X);
  assert.equal(clear.generation, released.bellGeneration);
  assert.equal(manager.requests[0].body.generation, released.bellGeneration);
  await done(w.hook(startEv(N, 'compact')));
  assert.equal(manager.requests.length, 2);
  assert.deepEqual(manager.requests[1].body, manager.requests[0].body);
  assert.equal(getMember(w.bus, N).pendingRegistration, undefined);
  await done(w.hook(startEv(N, 'compact')));
  assert.equal(manager.requests.length, 2);
});

test('bell-mail: /clear отзывает старый UUID до detached deliver при прежних PID и title', async (t) => {
  const w = await world(t);
  const windows = join(w.stub.dir, 'windows');
  w.bus.env.CCFZF_WINDOWS_DIR = windows;
  const detachCounts = [];
  const manager = await mockManager((_path, req) => {
    detachCounts.push(w.delivers().length);
    return { body: { ...req, ok: true, applied: true } };
  });
  t.after(manager.close);
  mkdirSync(windows);
  const dump = (at) => writeFileSync(join(windows, 'box.json'), JSON.stringify({
    host: 'box', generated: at, http: { host: '127.0.0.1', port: manager.port },
    windows: { [X]: { pid: CX, title: 'proj-codex' } },
  }));
  dump(now());
  await done(w.hook(startEv(X, 'startup')));
  await w.put(mid(1), X);
  await w.flush();
  assert.match(w.stub.calls()[0].args.at(-1).split('\n')[1], /^\[claude-wt bell-mail /);
  dump(now() - 901);
  await done(w.hook(startEv(N, 'clear')));
  assert.equal(getMember(w.bus, N).pid, CX);
  assert.deepEqual(manager.requests.map((r) => r.body.operation), ['prepare', 'retire']);
  assert.deepEqual(manager.requests[1].body, { operation: 'retire', sessionId: X, movedTo: N, generation: getMember(w.bus, X).bellGeneration });
  assert.deepEqual(detachCounts, [0, 0]);
  assert.ok(w.delivers().includes(N));
  dump(now());
  const delayed = letter(mid(2), X);
  await codex.deliver({ id: X }, renderLetter(delayed), { env: w.bus.env, letter: delayed });
  assert.equal(manager.requests.length, 2, 'старый отправитель не возобновил prepare');
});

test('journal: сбой записи - строка журнала шины codex-session-failed, регистрация успешна', async (t) => {
  const w = await world(t);
  mkdirSync(sessionsFile(w.bus), { recursive: true });
  assert.deepEqual(await done(w.hook(startEv(X, 'startup'), { env: { [FLAGS_ENV]: '[]' } })), { code: 0, text: '' });
  assert.equal(getMember(w.bus, X).pid, CX);
  assert.deepEqual(ev(w.bus, 'codex-session-failed').map((e) => [e.id, e.error]), [[X, 'EISDIR']]);
  assert.equal(w.retries().length, 0, 'сбой журнала не повод для повтора');
});

test('journal: повтор регистрации в отдельном процессе пишет флаги из входных данных', async (t) => {
  const w = await world(t);
  const free = await STOPS.lock(w);
  t.after(free);
  await done(w.hook(startEv(X, 'startup'), { env: { [FLAGS_ENV]: JSON.stringify(FLAGS) } }));
  const rec = w.retries()[0];
  assert.equal(rec.env[FLAGS_ENV], undefined, 'переменная не уходит дальше хука');
  assert.deepEqual(JSON.parse(rec.env.CLAUDE_WT_CODEX_RETRY).flags, FLAGS);
  w.onPause = (n) => (n === 1 ? free() : undefined);
  assert.deepEqual(await done(w.retry(rec)), { code: 0, text: '' });
  assert.deepEqual(sessionsOf(w.bus).map((r) => [r.id, r.flags]), [[X, FLAGS]]);
  // Без флагов у хука - во входных данных null, запись без flags.
  const bad = JSON.parse(rec.env.CLAUDE_WT_CODEX_RETRY);
  const r = await done(w.retry({ env: { ...rec.env, CLAUDE_WT_CODEX_RETRY: JSON.stringify({ ...bad, flags: [1] }) } }));
  assert.deepEqual(r, { code: 0, text: '' });
  assert.equal(ev(w.bus, 'hook-failed').at(-1).error, 'bad retry input');
});

test('journal: запоздалый compact (ignored) записи не добавляет', async (t) => {
  const w = await world(t);
  const env = { [FLAGS_ENV]: '[]' };
  await done(w.hook(startEv(X, 'startup'), { env }));
  await done(w.hook(startEv(N, 'clear'), { env }));
  const before = sessionsOf(w.bus).length;
  await done(w.hook(startEv(X, 'compact'), { env }));
  assert.equal(sessionsOf(w.bus).length, before);
});

test('readCodexSessions: нет файла - пустая карта; битые строки и записи без id пропускаются', async (t) => {
  const w = await world(t);
  assert.equal(readCodexSessions(w.bus).size, 0);
  mkdirSync(dirname(sessionsFile(w.bus)), { recursive: true });
  writeFileSync(sessionsFile(w.bus), `{"id":"${X}","name":"a","cwd":"/w","at":1}\nnot json\n{"name":"b"}\n{"id":"../x"}\n{"id":"${X}","name":"c","cwd":"/w","flags":[],"at":2}\n{"id":"${Y}","na`);
  const map = readCodexSessions(w.bus);
  assert.deepEqual([...map.keys()], [X]);
  assert.equal(map.get(X).name, 'c');
});

test('journal: файл больше 512 КБ - чистка оставляет последнюю строку каждого id не старше 180 суток, атомарно', async (t) => {
  const w = await world(t);
  const old = { id: Y, name: 'old', cwd: '/w', flags: [], spawnId: null, at: T0 - 200 * 24 * 3600 * 1000 };
  const lines = [JSON.stringify(old)];
  for (let i = 0; i < 4000; i += 1) lines.push(JSON.stringify({ id: Z, name: `z${i}`, cwd: '/w'.padEnd(100, 'x'), flags: [], spawnId: null, at: T0 }));
  mkdirSync(dirname(sessionsFile(w.bus)), { recursive: true });
  writeFileSync(sessionsFile(w.bus), `${lines.join('\n')}\n`);
  await done(w.hook(startEv(X, 'startup'), { env: { [FLAGS_ENV]: '[]' } }));
  assert.deepEqual(sessionsOf(w.bus).map((r) => [r.id, r.name]), [[Z, 'z3999'], [X, 'proj-codex']]);
  assert.deepEqual(ls(dirname(sessionsFile(w.bus))).filter((n) => n.includes('codex-sessions')), ['codex-sessions.jsonl'], 'временный файл не остаётся');
});

// --- заголовок окна codex = имя в шине ---

test('agent codex ставит заголовок: stdout начинается с OSC 0 <имя>, в argv -c tui.terminal_title=[]; с --resume то же', async (t) => {
  const w = await world(t);
  const a = agentWorld({ bus: w.bus.dir });
  let r = a.run(['codex', '--name', 'rev', '--', '-a', 'never']);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.startsWith(TITLE('rev')), JSON.stringify(r.out));
  assert.deepEqual(a.stub.calls().at(-1).args, ['--no-daemon', ...NO_TITLE, '-a', 'never', FIRST_PROMPT]);
  await w.enrol(X, CX, 'startup', 'older');
  r = a.run(['codex', '--resume', X]);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.startsWith(TITLE('older')), JSON.stringify(r.out));
  assert.deepEqual(a.stub.calls().at(-1).args, ['resume', X, '--no-daemon', ...NO_TITLE, RESUME_PROMPT]);
});

test('agent codex: имя занято живым участником - номер и в имени для хука, и в заголовке', async (t) => {
  const w = await world(t);
  const a = agentWorld({ bus: w.bus.dir });
  // Живой тёзка - процесс самого теста (обёртка в подпроцессе читает настоящий /proc).
  const me = openBus(a.env).procOf(process.pid);
  await register(w.bus, {
    id: U, tool: 'codex', name: 'proj', cwd: '/w', reason: 'startup', proc: me,
  });
  const r = a.run(['codex']);
  assert.equal(r.code, 0, r.err);
  assert.equal(a.stub.calls().at(-1).env.CLAUDE_WT_AGENT_NAME, 'proj-2');
  assert.ok(r.out.startsWith(TITLE('proj-2')), JSON.stringify(r.out));
  // Хук с этим именем регистрирует его же (номер не растёт).
  await done(w.hook(startEv(X, 'startup'), { env: { CLAUDE_WT_AGENT_NAME: 'proj-2' } }));
  assert.equal(getMember(w.bus, X).name, 'proj-2');
});

test('agent codex: коллизия с живой Claude-сессией в sessionsDir -> -2, мёртвая не мешает', () => {
  const a = agentWorld();
  const sessionsDir = join(a.dir, '.claude', 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const me = openBus(a.env).procOf(process.pid);

  // Живая интерактивная Claude-сессия с именем proj -> proj-2.
  writeFileSync(join(sessionsDir, `${process.pid}.json`), JSON.stringify({
    pid: process.pid, sessionId: X, kind: 'interactive', name: 'proj', cwd: a.proj, procStart: String(me.started),
  }));
  let r = a.run(['codex']);
  assert.equal(r.code, 0, r.err);
  assert.equal(a.stub.calls().at(-1).env.CLAUDE_WT_AGENT_NAME, 'proj-2');
  assert.ok(r.out.startsWith(TITLE('proj-2')), JSON.stringify(r.out));

  // Мёртвая (чужой procStart) и несуществующий pid -> proj без номера.
  writeFileSync(join(sessionsDir, `${process.pid}.json`), JSON.stringify({
    pid: process.pid, sessionId: X, kind: 'interactive', name: 'proj', cwd: a.proj, procStart: '1',
  }));
  writeFileSync(join(sessionsDir, '99999999.json'), JSON.stringify({
    pid: 99999999, sessionId: Z, kind: 'interactive', name: 'proj', cwd: a.proj, procStart: '42',
  }));
  r = a.run(['codex']);
  assert.equal(r.code, 0, r.err);
  assert.equal(a.stub.calls().at(-1).env.CLAUDE_WT_AGENT_NAME, 'proj');
  assert.ok(r.out.startsWith(TITLE('proj')), JSON.stringify(r.out));
});

test('agent codex: управляющие символы в имени не попадают в заголовок', () => {
  const a = agentWorld();
  const r = a.run(['codex', '--name', 'a\x07b\x1b]0;evil']);
  assert.equal(r.code, 0, r.err);
  const name = a.stub.calls().at(-1).env.CLAUDE_WT_AGENT_NAME;
  assert.equal(/[\x00-\x1f\x7f]/.test(name), false);
  assert.ok(r.out.startsWith(TITLE(name)), JSON.stringify(r.out));
});

test('journal: лежит вне каталога шины (~/.ccfzf/codex-sessions.jsonl или CCFZF_CODEX_SESSIONS_FILE), блокировка - рядом с ним', async (t) => {
  const w = await world(t);
  assert.equal(sessionsFile(w.bus), join(w.bus.env.HOME, '.ccfzf', 'codex-sessions.jsonl'));
  assert.equal(sessionsFile({ env: { CCFZF_CODEX_SESSIONS_FILE: '/x/j.jsonl', HOME: '/h' } }), '/x/j.jsonl');
  await done(w.hook(startEv(X, 'startup'), { env: { [FLAGS_ENV]: '[]' } }));
  assert.equal(sessionsOf(w.bus).length, 1);
  assert.equal(existsSync(join(w.bus.dir, 'codex-sessions.jsonl')), false, 'в каталоге шины журнала нет');
  assert.equal(existsSync(join(w.bus.dir, 'locks', 'codex-sessions.lock')), false, 'и блокировки тоже');
  assert.equal(existsSync(join(w.bus.env.HOME, '.ccfzf', 'locks', 'codex-sessions.lock')), true);
});

test('readCodexSessions: movedFrom - объединение по всем строкам id, чистка его сохраняет', async (t) => {
  const w = await world(t);
  mkdirSync(dirname(sessionsFile(w.bus)), { recursive: true });
  writeFileSync(sessionsFile(w.bus), [
    { id: X, name: 'a', cwd: '/w', flags: [], at: 1 },
    { id: N, name: 'b', cwd: '/w', flags: [], at: 2, movedFrom: [X] },
    { id: N, name: 'b', cwd: '/w', flags: [], at: 3 },
    { id: N, name: 'b', cwd: '/w', flags: [], at: 4, movedFrom: 5 },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  assert.deepEqual(readCodexSessions(w.bus).get(N).movedFrom, [X]);
  assert.equal(readCodexSessions(w.bus).get(N).at, 4);
});
