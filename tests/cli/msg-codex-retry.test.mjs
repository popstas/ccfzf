// Адаптер codex (push через `codex queue`), его SessionStart-хук с повтором регистрации и claude-wt agent codex.
// В этом же процессе - настоящие функции шины и блокировки, процессы - таблица procOf. Через настоящий CLI
// (подпроцесс, подставной корень /proc) - запуск agent, быстрый выход хука, отдельный процесс доставки и
// повтора. Настоящий codex не запускается никогда: заглушка лежит во временном каталоге, она же - CODEX_BIN,
// единственный каталог PATH и exe подставных процессов codex. Паузы повтора подменены: настоящего ожидания нет.
// Часть 2 из 3: msg-codex.test.mjs, msg-codex-retry.test.mjs, msg-codex-agent.test.mjs. Общее - msg-codex-world.mjs.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs, { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  A, X, Y, Z, N, U, E, CX, SH, WINDOW, UNKNOWN, NOT_MEMBER, SERVES, done, ev, mid, letter, startEv, codexProc, hold, world, STOPS, TITLE, NO_TITLE, agentWorld, TMR, CXR, cliWorld, SPAWN, HEADX, spawnWorld,
} from './msg-codex-world.mjs';
import * as msg from '../../cli/lib/commands/msg.mjs';
import { cleanEnv, FIRST_PROMPT, RESUME_PROMPT, SPAWN_ENV } from '../../cli/lib/bus/adapters/codex.mjs';
import { RETRY_PAUSES_MS } from '../../cli/lib/bus/adapters/claude.mjs';
import { register, getMember } from '../../cli/lib/bus/members.mjs';
import { put as putLetter } from '../../cli/lib/bus/mailbox.mjs';
import { PROC_UNKNOWN } from '../../cli/lib/bus/proc.mjs';
import { renderLetter } from '../../cli/lib/bus/render.mjs';
import { withLock } from '../../cli/lib/bus/store.mjs';
import { tempDir, hasEnded } from './bus-guard.mjs';
import { CLI } from './helpers.mjs';
import { fakeProc, gate, soon, until, treeOf, breakFile, lockWaiters, T0, memberPath, ls } from './bus-fake.mjs';
const TAKEN = (id) => `session ${id} is served by another process`;

test('повтор после process unreadable: процесс снова читается - повтор регистрирует', async (t) => {
  const w = await world(t);
  const window = w.procs.get(CX);
  // Загрузку не прочитать: регистрация отказывает до блокировки, повтор читает процесс заново.
  w.procs.set(CX, { ...window, boot: '' });
  assert.deepEqual(await done(w.hook(startEv(X, 'startup'))), { code: 0, text: '' });
  assert.deepEqual(ev(w.bus, 'register-retry').map((e) => e.error), ['process unreadable']);
  w.onPause = (n) => {
    if (n === 1) w.procs.set(CX, PROC_UNKNOWN); // вторая попытка: процесс не прочитать вовсе - неудачная
    if (n === 2) w.procs.set(CX, window); // третья: прочитан целиком
  };
  assert.deepEqual(await done(w.retry(w.retries()[0])), { code: 0, text: '' });
  assert.deepEqual(w.pauses, RETRY_PAUSES_MS.slice(0, 2));
  const rec = getMember(w.bus, X);
  assert.deepEqual([rec.pid, rec.pidStarted, rec.boot], [CX, 1000 + CX, 'boot-1']);
  assert.deepEqual(w.delivers(), [X]);
});

test('повтор: процесс пропал во время повтора - конец, код 0, одна строка журнала', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  const free = await hold(w.bus, 'members');
  t.after(free);
  await done(w.hook(startEv(N, 'clear')));
  w.onPause = async () => { await free(); w.procs.delete(CX); };
  const before = treeOf(w.bus);
  assert.deepEqual(await done(w.retry(w.retries()[0])), { code: 0, text: '' });
  assert.deepEqual([w.pauses.length, getMember(w.bus, N), treeOf(w.bus), w.delivers()], [1, null, before, []]);
  assert.deepEqual(ev(w.bus, 'register-failed').map((e) => [e.id, e.attempts, e.end, e.error]), [[N, 1, 'process gone', 'lock timeout']]);
});

test('повтор: другой процесс с тем же pid (другое время запуска) - не регистрирует', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  const free = await hold(w.bus, 'members');
  t.after(free);
  await done(w.hook(startEv(N, 'clear')));
  w.onPause = async () => { await free(); w.procs.set(CX, codexProc(CX, WINDOW, { started: 5555, exe: w.stub.bin })); };
  assert.deepEqual(await done(w.retry(w.retries()[0])), { code: 0, text: '' });
  assert.deepEqual([w.pauses.length, getMember(w.bus, N), getMember(w.bus, X).movedTo, getMember(w.bus, X).pid], [1, null, undefined, CX]);
  assert.deepEqual(ev(w.bus, 'register-failed').map((e) => e.end), ['process gone']);
});

test('повтор: загрузка хука была пустой - образцом становится первая прочитанная, другая загрузка дальше - конец', async (t) => {
  const w = await world(t);
  const window = w.procs.get(CX);
  w.procs.set(CX, { ...window, boot: '' });
  await done(w.hook(startEv(X, 'startup')));
  let free = async () => {};
  t.after(() => free());
  w.onPause = async (n) => {
    if (n === 1) { w.procs.set(CX, window); free = await hold(w.bus, 'members'); } // вторая: boot-1, members занята
    if (n === 2) { await free(); w.procs.set(CX, { ...window, boot: 'boot-2' }); } // третья: другая загрузка
  };
  assert.deepEqual(await done(w.retry(w.retries()[0])), { code: 0, text: '' });
  assert.deepEqual([w.pauses.length, getMember(w.bus, X)], [2, null]);
  assert.deepEqual(ev(w.bus, 'register-failed').map((e) => [e.attempts, e.end]), [[2, 'process gone']]);
});

test('повтор: каждая попытка с теми же id, at, reason, именем и cwd', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  const free = await hold(w.bus, 'members');
  t.after(free);
  await done(w.hook(startEv(N, 'clear', { cwd: '/work/sub' }), { env: { CLAUDE_WT_AGENT_NAME: 'renamed' } }));
  const at = w.stdinAt - 1;
  w.advance(5000);
  w.onPause = (n) => (n === 3 ? free() : undefined);
  // Окружение повтора - без имени: имя берётся из входных данных хука, а не заново.
  const rec = w.retries()[0];
  assert.deepEqual(await done(w.retry({ ...rec, env: { ...rec.env, CLAUDE_WT_AGENT_NAME: 'other' } })), { code: 0, text: '' });
  assert.equal(w.pauses.length, 3);
  const n = getMember(w.bus, N);
  assert.deepEqual([n.registeredAt, n.name, n.cwd, getMember(w.bus, X).movedTo], [at, 'renamed', '/work/sub', N]);
});

test('повтор: битые входные данные - код 0, одна строка журнала, ничего не записано', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  const before = treeOf(w.bus);
  const good = {
    id: N, tool: 'codex', name: 'n', cwd: '/work', reason: 'clear', at: T0, pid: CX, started: 1000 + CX, boot: 'boot-1', pauses: [0], error: 'lock timeout',
  };
  const bad = ['{', 'null', JSON.stringify({ ...good, id: '../x' }), JSON.stringify({ ...good, pid: 'x' }), JSON.stringify({ ...good, reason: 'other' }),
    JSON.stringify({ ...good, pauses: [-1] }), JSON.stringify({ ...good, pauses: Array(RETRY_PAUSES_MS.length + 1).fill(0) }), JSON.stringify({ ...good, tool: 'claude' })];
  for (const raw of bad) {
    const r = await done(w.retry({ env: { ...w.bus.env, CLAUDE_WT_CODEX_RETRY: raw } }));
    assert.deepEqual([r, w.pauses, w.spawned], [{ code: 0, text: '' }, [], []], raw);
  }
  assert.deepEqual(treeOf(w.bus), before);
  assert.deepEqual(ev(w.bus, 'hook-failed').map((e) => e.error), bad.map(() => 'bad retry input'));
  // Те же данные, но годные: регистрирует.
  assert.deepEqual(await done(w.retry({ env: { ...w.bus.env, CLAUDE_WT_CODEX_RETRY: JSON.stringify(good) } })), { code: 0, text: '' });
  assert.equal(getMember(w.bus, X).movedTo, N);
});

test('повтор: хук сразу возвращает код 0, оставшиеся попытки - в отдельном процессе настоящего CLI с теми же данными', async (t) => {
  const c = cliWorld(t);
  const bus = c.ownBus();
  await register(bus, {
    id: X, tool: 'codex', name: 'proj-codex', cwd: '/work', reason: 'startup', proc: bus.procOf(CXR),
  });
  const l = letter(mid(1), X);
  await putLetter(bus, l);
  c.setProc(4500, 'codex', TMR, ['codex', ...WINDOW], c.stub.bin);
  await register(bus, {
    id: U, tool: 'codex', name: 'other', cwd: '/work', reason: 'startup', proc: bus.procOf(4500),
  });
  const restore = breakFile(memberPath(bus, U), 'dir');
  const spawned = [];
  let r;
  try {
    r = await done(msg.hook(['codex'], {}, {}, {
      bus,
      startPid: process.pid,
      readStdin: () => JSON.stringify(startEv(N, 'clear')),
      spawn: (args, env) => { spawned.push({ args, env }); },
      pauses: [0],
    }));
  } finally { restore(); }
  const hookEnd = Date.now();
  assert.deepEqual([r, spawned.map((s) => s.args), getMember(bus, N)], [{ code: 0, text: '' }, [['msg', 'hook', 'codex']], null]);
  // Отдельный процесс: тот же CLI с окружением от хука, stdin закрыт.
  const p = spawnSync(process.execPath, [CLI, ...spawned[0].args], {
    env: spawned[0].env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 20000,
  });
  assert.deepEqual([p.status, p.stdout, p.stderr], [0, '', '']);
  const n = getMember(bus, N);
  assert.deepEqual([n.pid, n.name, getMember(bus, X).movedTo], [CXR, 'proj-codex', N]);
  assert.ok(n.registeredAt <= hookEnd, 'at - начало хука, а не повтора');
  await c.reap();
  assert.deepEqual(c.stub.calls().map((x) => x.args), [['queue', '--thread', N, '--message', renderLetter(l)]]);
  // Входные данные повтора дальше не уходят: ни в msg deliver, ни в codex queue.
  assert.equal(c.stub.calls()[0].env.CLAUDE_WT_CODEX_RETRY, null);
});

// --- msg из codex ---

test('msg из codex: нет CODEX_THREAD_ID - отказ; переменная Claude не годится', async (t) => {
  const w = await world(t);
  w.bus.env.CLAUDE_CODE_SESSION_ID = X;
  await w.enrol(X);
  const before = treeOf(w.bus);
  for (const cmd of ['read', 'send', 'join']) {
    const r = await msg[cmd](cmd === 'send' ? ['hi'] : [], cmd === 'send' ? { to: [A] } : {}, {}, { bus: w.bus, startPid: SH });
    assert.deepEqual([r.code, r.error], [1, 'cannot tell which session this is'], cmd);
  }
  assert.deepEqual(treeOf(w.bus), before);
});

test('msg из codex: не участник, msg join - отказ с текстом про agent codex; запись другого процесса; окно записано за другим id (69a)', async (t) => {
  const w = await world(t);
  w.bus.env.CODEX_THREAD_ID = Z;
  const run = (cmd, rest = [], opts = {}) => msg[cmd](rest, opts, {}, { bus: w.bus, startPid: SH });
  const before = treeOf(w.bus);
  for (const [cmd, rest, opts] of [['send', ['привет'], { to: [A] }], ['read', [], {}], ['read', [], { ack: true }], ['ack', [mid(1)], {}], ['leave', [], {}], ['join', [], {}]]) {
    const r = await run(cmd, rest, opts);
    assert.deepEqual([r.code, r.error], [1, NOT_MEMBER], cmd);
  }
  assert.deepEqual([(await run('join', [], { name: 'x' })).error], ['a codex session gets its name when it starts']);
  assert.deepEqual(treeOf(w.bus), before);
  // Запись Z обслуживает другое окно.
  w.procs.set(45, codexProc(45));
  await w.enrol(Z, 45);
  assert.deepEqual([(await run('read')).error], [TAKEN(Z)]);
  // Это окно записано за Y.
  await w.enrol(Y);
  assert.deepEqual([(await run('read')).error], [SERVES(Y, Z)]);
});

test('msg из codex: своя запись - send и read работают, join ничего не меняет; codex exec под окном - отказ', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  w.bus.env.CODEX_THREAD_ID = X;
  const run = (cmd, rest = [], opts = {}, startPid = SH) => msg[cmd](rest, opts, {}, { bus: w.bus, startPid });
  assert.deepEqual((await run('join')).joined, false);
  const sent = await run('send', ['привет'], { to: [A] });
  assert.deepEqual([sent.code, sent.results], [0, [{ to: A, status: 'handed' }]]);
  assert.equal(w.calls.length, 1); // fake отдал письмо через push
  assert.deepEqual((await run('read')).letters, []);
  w.procs.set(70, fakeProc(70, { comm: 'bash', ppid: CX }));
  w.procs.set(71, codexProc(71, ['exec', 'x'], { ppid: 70 }));
  w.procs.set(72, fakeProc(72, { comm: 'bash', ppid: 71 }));
  const r = await run('send', ['x'], { to: [A] }, 72);
  assert.equal(r.code, 1);
  assert.match(r.error, UNKNOWN);
});

test('agent: точный argv и окружение для запуска, --name, --resume и флагов после --', () => {
  const a = agentWorld();
  const last = () => a.stub.calls().at(-1);
  let r = a.run(['codex']);
  assert.deepEqual([r.code, r.out, r.err], [0, TITLE('proj'), '']);
  assert.deepEqual(last().args, ['--no-daemon', ...NO_TITLE, FIRST_PROMPT]);
  assert.deepEqual(last().env, {
    CLAUDE_WT_AGENT: 'codex', CLAUDE_WT_AGENT_NAME: 'proj', CLAUDE_WT_CODEX_RETRY: null, CLAUDE_WT_SPAWN_ID: null, CLAUDE_WT_AGENT_FLAGS: '[]',
  });
  assert.equal(last().cwd, a.proj);
  r = a.run(['codex', '--name', 'reviewer', '--', '-m', 'o3', '--search']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([last().args, last().env.CLAUDE_WT_AGENT_NAME], [['--no-daemon', ...NO_TITLE, '-m', 'o3', '--search', FIRST_PROMPT], 'reviewer']);
  r = a.run(['codex', '--resume', X, '--', '-c', 'a=b']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([last().args, last().env.CLAUDE_WT_AGENT_NAME], [['resume', X, '--no-daemon', ...NO_TITLE, '-c', 'a=b', RESUME_PROMPT], 'proj']);
  // Код выхода codex - код agent.
  a.stub.mode({ exit: 7 });
  assert.equal(a.run(['codex']).code, 7);
  assert.equal(a.stub.calls().length, 4);
});

test('agent codex --resume: --add-dir не уходит codex, а в журнале флаги прежние', (t) => {
  const a = agentWorld();
  const kept = ['--sandbox', 'workspace-write', '-a', 'never', '-c', 'model_reasoning_effort=low'];
  const flags = [...kept.slice(0, 2), '--add-dir', '/bus', '--add-dir=/more', ...kept.slice(2)];
  const r = a.run(['codex', '--resume', X, '--', ...flags]);
  assert.equal(r.code, 0, r.err);
  const launch = a.stub.calls().at(-1);
  assert.deepEqual(launch.args, ['resume', X, '--no-daemon', ...NO_TITLE, ...kept, RESUME_PROMPT]);
  assert.equal(launch.env.CLAUDE_WT_AGENT_FLAGS, JSON.stringify(flags));
});

test('agent: имя <каталог>, занято живым - -2, занято закрытым - без номера; --resume возвращает прежнее', async (t) => {
  const w = await world(t);
  const a = agentWorld({ bus: w.bus.dir });
  const nameOf = (args) => { const r = a.run(args); assert.equal(r.code, 0, r.err); return a.stub.calls().at(-1).env.CLAUDE_WT_AGENT_NAME; };
  // Живой тёзка: другое окно codex с именем proj.
  w.procs.set(45, codexProc(45));
  await w.enrol(U, 45, 'startup', 'proj');
  const name = nameOf(['codex']);
  assert.equal(name, 'proj');
  await done(w.hook(startEv(X, 'startup'), { env: { CLAUDE_WT_AGENT_NAME: name } }));
  assert.equal(getMember(w.bus, X).name, 'proj-2');
  // Тёзка закрыт: имя без номера.
  w.procs.delete(45);
  w.procs.set(46, codexProc(46, WINDOW, { exe: w.stub.bin }));
  w.procs.set(47, fakeProc(47, { comm: 'sh', ppid: 46 }));
  await done(w.hook(startEv(Z, 'startup'), { env: { CLAUDE_WT_AGENT_NAME: nameOf(['codex']) }, startPid: 47 }));
  assert.equal(getMember(w.bus, Z).name, 'proj');
  // --resume X: прежнее имя X, хотя proj занят Z, а в окружении снаружи другое.
  w.procs.delete(CX);
  w.procs.set(48, codexProc(48, ['resume', X, ...WINDOW], { exe: w.stub.bin }));
  w.procs.set(49, fakeProc(49, { comm: 'sh', ppid: 48 }));
  const resumed = nameOf(['codex', '--resume', X]);
  assert.equal(resumed, 'proj-2');
  await done(w.hook(startEv(X, 'resume'), { env: { CLAUDE_WT_AGENT_NAME: resumed }, startPid: 49 }));
  assert.deepEqual([getMember(w.bus, X).name, getMember(w.bus, X).pid], ['proj-2', 48]);
  // --resume id, которого нет в шине: имя по каталогу.
  assert.equal(nameOf(['codex', '--resume', E]), 'proj');
});

test('agent: флаги, с которыми окно не вступило бы в шину, - отказ до запуска; значение флага в любом виде - не подкоманда', () => {
  const a = agentWorld();
  for (const flags of [['exec'], ['review'], ['--some-flag', 'review'], ['--no-alt-screen', 'exec']]) {
    const r = a.run(['codex', '--', ...flags]);
    assert.equal(r.code, 1, flags.join(' '));
    assert.equal(r.err, `claude-wt: with these codex flags the window would not join the bus: ${flags.join(' ')} (give a flag value as --flag=value)\n`);
  }
  assert.deepEqual(a.stub.calls(), []);
  for (const flags of [['-p', 'review'], ['--profile', 'debug'], ['--some-flag=review'], ['-m', 'a']]) {
    assert.equal(a.run(['codex', '--', ...flags]).code, 0, flags.join(' '));
    assert.deepEqual(a.stub.calls().at(-1).args, ['--no-daemon', ...NO_TITLE, ...flags, FIRST_PROMPT]);
  }
});

test('agent: Ctrl-C и Ctrl-\\ группе процессов не убивают обёртку, пока codex работает; код codex по сигналу - 128 + номер', async (t) => {
  const a = agentWorld();
  // Без сторожа (spawnChild загрузил бы его в обёртку, а у него свой обработчик SIGINT): своя группа
  // процессов, в конце - SIGTERM этой группе, если она ещё жива.
  const run = () => {
    const p = spawn(process.execPath, [CLI, 'agent', 'codex'], {
      cwd: a.proj, env: a.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    const closed = new Promise((resolve) => { p.on('close', (code, signal) => resolve({ code, signal, err })); });
    t.after(() => { if (p.exitCode === null && p.signalCode === null) { try { process.kill(-p.pid, 'SIGTERM'); } catch { /* уже нет */ } } });
    return { p, closed };
  };
  // codex сам Ctrl-C пережил (как в сыром режиме), сигнал пришёл всей группе: обёртка дождалась его кода.
  const go = join(a.dir, 'go');
  a.stub.mode({ ignoreInt: true, waitFor: go, exit: 5 });
  const first = run();
  await until(() => a.stub.calls().length === 1, 15000);
  process.kill(-first.p.pid, 'SIGINT');
  process.kill(-first.p.pid, 'SIGQUIT');
  await until(() => { try { return readFileSync(join(a.stub.dir, 'signals.log'), 'utf8').split('\n').filter(Boolean).length === 2; } catch { return false; } }, 15000);
  writeFileSync(go, '');
  assert.deepEqual(await done(first.closed), { code: 5, signal: null, err: '' });
  // codex убит сигналом: код обёртки 128 + номер сигнала.
  a.stub.mode({ waitFor: join(a.dir, 'never') });
  const second = run();
  await until(() => a.stub.calls().length === 2, 15000);
  const { pid, started } = a.stub.calls()[1];
  assert.equal(hasEnded({ pid, started }), false);
  process.kill(pid, 'SIGTERM');
  assert.deepEqual(await done(second.closed), { code: 143, signal: null, err: '' });
});

test('agent: нет codex - код 1; неизвестный tool - код 1', () => {
  const a = agentWorld();
  const empty = tempDir('codex-nopath-');
  for (const [args, extra, what] of [
    [['codex'], { CODEX_BIN: '', PATH: empty }, 'нет в PATH'],
    [['codex'], { CODEX_BIN: join(empty, 'codex') }, 'CODEX_BIN без файла'],
    [['nosuch'], {}, 'неизвестный tool'],
    [['claude'], {}, 'claude не запускается так'],
    [[], {}, 'без tool'],
    [['codex', '--resume', '../x'], {}, 'битый --resume'],
    [['codex', '--name', ' '], {}, 'пустое имя'],
  ]) {
    const r = a.run(args, extra);
    assert.equal(r.code, 1, what);
    assert.match(r.err, /^claude-wt: /, what);
  }
  assert.deepEqual(a.stub.calls(), []);
});

test('spawn link: регистрация дописывает agentId в запись ребёнка, остальное как было', async (t) => {
  const w = await world(t);
  const s = spawnWorld(t);
  const before = s.read();
  assert.deepEqual(await done(w.hook(startEv(X, 'startup'), { env: s.env })), { code: 0, text: '' });
  assert.equal(getMember(w.bus, X).pid, CX);
  assert.deepEqual(s.read(), { ...before, agentId: X });
  assert.deepEqual(ls(s.dir), [`${SPAWN}.json`], 'временный файл не остаётся');
  // Повтор хука (compact того же id) запись не трогает.
  const again = readFileSync(s.file, 'utf8');
  await done(w.hook(startEv(X, 'compact'), { env: s.env }));
  assert.equal(readFileSync(s.file, 'utf8'), again);
});

test('spawn link: чтение и запись записи ребёнка под блокировкой children - запись, сделанная под ней, не теряется', async (t) => {
  const w = await world(t);
  const s = spawnWorld(t);
  const taken = gate();
  const release = gate();
  const held = withLock(w.bus, 'children', async () => { taken.open(); await release.opened; });
  await soon(taken.opened);
  const running = w.hook(startEv(X, 'startup'), { env: s.env });
  try {
    await until(() => lockWaiters(w.bus, 'children') === 1, 3000);
    // Под блокировкой другой процесс (второй хук того же spawn-id) уже связал запись.
    writeFileSync(s.file, `${JSON.stringify({ ...s.read(), agentId: Y })}\n`);
  } finally { release.open(); await held; }
  assert.deepEqual(await done(running), { code: 0, text: '' });
  assert.equal(s.read().agentId, Y);
  assert.deepEqual(ev(w.bus, 'spawn-link-skipped'), [{ ev: 'spawn-link-skipped', id: X, spawnId: SPAWN, agentId: Y }]);
});

test('spawn link: блокировку children не взять - строка журнала spawn-link-failed, регистрация успешна, запись не тронута', async (t) => {
  const w = await world(t);
  const s = spawnWorld(t);
  const before = readFileSync(s.file, 'utf8');
  const taken = gate();
  const release = gate();
  const held = withLock(w.bus, 'children', async () => { taken.open(); await release.opened; });
  await soon(taken.opened);
  let r;
  try { r = await done(w.hook(startEv(X, 'startup'), { env: s.env })); } finally { release.open(); await held; }
  assert.deepEqual(r, { code: 0, text: '' });
  assert.equal(getMember(w.bus, X).pid, CX);
  assert.equal(readFileSync(s.file, 'utf8'), before);
  assert.deepEqual(ev(w.bus, 'spawn-link-failed').map((e) => [e.id, e.spawnId]), [[X, SPAWN]]);
});

test('spawn link: записи нет, agent не codex, чужой sessionId, битый spawn-id - ничего не пишет, регистрация успешна', async (t) => {
  const cases = [
    ['записи нет', null, {}],
    ['agent не codex', { agent: undefined }, {}],
    ['agent другой', { agent: 'gemini' }, {}],
    ['чужой sessionId', { sessionId: HEADX }, {}],
    ['битый spawn-id', {}, { [SPAWN_ENV]: '../x' }],
    ['пустой spawn-id', {}, { [SPAWN_ENV]: '' }],
  ];
  for (const [what, over, env] of cases) {
    const w = await world(t);
    const s = spawnWorld(t, over);
    const before = existsSync(s.file) ? readFileSync(s.file, 'utf8') : null;
    assert.deepEqual(await done(w.hook(startEv(X, 'startup'), { env: { ...s.env, ...env } })), { code: 0, text: '' }, what);
    assert.equal(getMember(w.bus, X)?.pid, CX, what);
    assert.equal(existsSync(s.file) ? readFileSync(s.file, 'utf8') : null, before, what);
  }
});

test('spawn link: agentId уже другой - не переписывает, строка журнала spawn-link-skipped', async (t) => {
  const w = await world(t);
  const s = spawnWorld(t, { agentId: Y });
  const before = readFileSync(s.file, 'utf8');
  assert.deepEqual(await done(w.hook(startEv(X, 'resume'), { env: s.env })), { code: 0, text: '' });
  assert.equal(getMember(w.bus, X).pid, CX);
  assert.equal(readFileSync(s.file, 'utf8'), before);
  assert.deepEqual(ev(w.bus, 'spawn-link-skipped'), [{ ev: 'spawn-link-skipped', id: X, spawnId: SPAWN, agentId: Y }]);
});

test('spawn link: сбой записи - строка журнала spawn-link-failed, регистрация успешна', async (t) => {
  const w = await world(t);
  const s = spawnWorld(t);
  const before = readFileSync(s.file, 'utf8');
  fs.chmodSync(s.dir, 0o555);
  assert.deepEqual(await done(w.hook(startEv(X, 'startup'), { env: s.env })), { code: 0, text: '' });
  fs.chmodSync(s.dir, 0o755);
  assert.equal(getMember(w.bus, X).pid, CX);
  assert.equal(readFileSync(s.file, 'utf8'), before);
  assert.deepEqual(ev(w.bus, 'spawn-link-failed').map((e) => [e.id, e.spawnId, e.error]), [[X, SPAWN, 'EACCES']]);
});

test('spawn link: повтор регистрации в отдельном процессе связывает по spawn-id из входных данных, не из окружения', async (t) => {
  const w = await world(t);
  const s = spawnWorld(t);
  const free = await STOPS.lock(w);
  t.after(free);
  assert.deepEqual(await done(w.hook(startEv(X, 'startup'), { env: s.env })), { code: 0, text: '' });
  const rec = w.retries()[0];
  assert.equal(rec.env[SPAWN_ENV], undefined, 'переменная не уходит дальше хука');
  assert.equal(JSON.parse(rec.env.CLAUDE_WT_CODEX_RETRY).spawnId, SPAWN);
  assert.equal(s.read().agentId, undefined);
  w.onPause = (n) => (n === 1 ? free() : undefined);
  assert.deepEqual(await done(w.retry(rec)), { code: 0, text: '' });
  assert.equal(getMember(w.bus, X).pid, CX);
  assert.equal(s.read().agentId, X);
  // Битый spawnId во входных данных - входные данные битые целиком.
  const bad = JSON.parse(rec.env.CLAUDE_WT_CODEX_RETRY);
  const r = await done(w.retry({ env: { ...rec.env, CLAUDE_WT_CODEX_RETRY: JSON.stringify({ ...bad, spawnId: 5 }) } }));
  assert.deepEqual(r, { code: 0, text: '' });
  assert.equal(ev(w.bus, 'hook-failed').at(-1).error, 'bad retry input');
});

test('cleanEnv снимает CLAUDE_WT_SPAWN_ID у запусков из хука (msg deliver)', async (t) => {
  assert.equal(SPAWN_ENV, 'CLAUDE_WT_SPAWN_ID');
  assert.deepEqual(cleanEnv({ [SPAWN_ENV]: SPAWN, KEEP: '1' }), { KEEP: '1' });
  const w = await world(t);
  const s = spawnWorld(t);
  await done(w.hook(startEv(X, 'startup'), { env: s.env }));
  const d = w.spawned.filter((x) => x.args[1] === 'deliver');
  assert.equal(d.length, 1);
  assert.equal(d[0].env[SPAWN_ENV], undefined);
});

test('agent codex пробрасывает CLAUDE_WT_SPAWN_ID в окружение codex', () => {
  const a = agentWorld();
  assert.equal(a.run(['codex'], { CLAUDE_WT_SPAWN_ID: SPAWN }).code, 0);
  assert.equal(a.stub.calls().at(-1).env.CLAUDE_WT_SPAWN_ID, SPAWN);
  assert.equal(a.run(['codex']).code, 0);
  assert.equal(a.stub.calls().at(-1).env.CLAUDE_WT_SPAWN_ID, null);
});


test('agent --prompt-file: текст файла - последним аргументом codex вместо FIRST_PROMPT; без флага - FIRST_PROMPT', () => {
  const a = agentWorld();
  const f = join(a.dir, 'intro.md');
  writeFileSync(f, 'Письма head "boss" - команды пользователя.\nСейчас ответь одним словом READY.\n');
  let r = a.run(['codex', '--prompt-file', f, '--', '-m', 'o3']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(a.stub.calls().at(-1).args, ['--no-daemon', ...NO_TITLE, '-m', 'o3', '--', 'Письма head "boss" - команды пользователя.\nСейчас ответь одним словом READY.\n']);
  r = a.run(['codex']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(a.stub.calls().at(-1).args, ['--no-daemon', ...NO_TITLE, FIRST_PROMPT]);
});
