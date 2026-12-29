// claude-wt msg hook claude: хук SessionStart и Stop. В этом же процессе - настоящие функции шины и блокировки,
// процессы - таблица procOf, реестр сессий Claude и состояние хуков - файлы во временном HOME. Паузы повтора
// регистрации подменены (ctx.sleep): настоящего ожидания нет. Через настоящий CLI (подпроцесс, подставной
// корень /proc) - только быстрые выходы, stdout, stderr и код выхода.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, {
  chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import * as msg from '../../cli/lib/commands/msg.mjs';
import { claude, writeAll, RETRY_PAUSES_MS } from '../../cli/lib/bus/adapters/claude.mjs';
import { openBus } from '../../cli/lib/bus/adapters/index.mjs';
import {
  register, getMember, resolveMember,
} from '../../cli/lib/bus/members.mjs';
import { put as putLetter } from '../../cli/lib/bus/mailbox.mjs';
import { expectReply } from '../../cli/lib/bus/expect.mjs';
import { PROC_UNKNOWN } from '../../cli/lib/bus/proc.mjs';
import { withLock, writeJson } from '../../cli/lib/bus/store.mjs';
import { runWaiter } from '../../cli/lib/bus/waiter.mjs';
import { renderLetter } from '../../cli/lib/bus/render.mjs';
import { tempDir, spawnChild } from './bus-guard.mjs';
import { CLI } from './helpers.mjs';
import {
  fakeBus, fakeProc, gate, soon, until, treeOf, journalLines, breakFile, isRoot, lockWaiters, T0, memberPath,
  ls,
} from './bus-fake.mjs';

const A = 'aaaaaa01-0000'; // отправитель fake (процесс 10)
const X = '11111111-1111-4111-8111-111111111111'; // разговор окна Claude
const Y = '22222222-2222-4222-8222-222222222222'; // прежний разговор того же окна
const Z = '33333333-3333-4333-8333-333333333333'; // разговор, который не вступал
const N = '44444444-4444-4444-8444-444444444444'; // новый id после clear или compact
const N2 = '45454545-4545-4545-8545-454545454545'; // ещё один новый id
const U = '55555555-5555-4555-8555-555555555555'; // другая сессия Claude (процесс 55): её запись ломаем
const CL = 50; // окно Claude
const SH = 60; // оболочка хука под окном: с неё ищем
const W = 77; // процесс приёмника, которого запускает хук
const W2 = 78; // процесс прежнего приёмника (с прошлого Stop)
const LOCK_WAIT = 200; // ожидание members в попытке регистрации, когда members держит проверка

const realSleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const done = (promise) => soon(promise, 30000);
const strip = ({ t, ...rest }) => rest;
const ev = (bus, kind) => journalLines(bus).filter((l) => l.ev === kind).map(strip);
// Письма ящика: id по порядку файлов.
const box = (bus, id) => ls(join(bus.dir, 'mail', id)).filter((n) => /^\d+-[^.]+\.json$/.test(n))
  .map((n) => JSON.parse(readFileSync(join(bus.dir, 'mail', id, n), 'utf8')).id);
// Все ящики: id -> id писем; пустых нет.
const boxes = (bus) => Object.fromEntries(ls(join(bus.dir, 'mail')).map((id) => [id, box(bus, id)]).filter(([, l]) => l.length > 0));
const mid = (n) => `9999999${n}-0000-4000-8000-000000000000`;
const letter = (id, to) => ({
  id, from: { id: A, tool: 'fake', name: 'worker' }, to, ts: 0, body: `текст ${id}`,
});
const startEv = (id, source) => ({
  hook_event_name: 'SessionStart', session_id: id, source, cwd: '/work', transcript_path: '/work/t.jsonl',
});
const stopEv = (id) => ({
  hook_event_name: 'Stop', session_id: id, cwd: '/work', transcript_path: '/work/t.jsonl', stop_hook_active: false,
});
const claudeProc = (pid, over = {}) => fakeProc(pid, { comm: 'claude', argv: ['claude'], ppid: 1, ...over });
// Приёмник без писем не должен ждать вечно: ожидание между проходами - ошибка, приёмник выходит с кодом 0.
const noPolls = async () => { throw new Error('опрос без писем'); };

// Держит блокировку, пока проверка не отпустит.
async function hold(bus, name) {
  const release = gate();
  const taken = gate();
  const finished = withLock(bus, name, () => { taken.open(); return release.opened; });
  await soon(taken.opened);
  let freed = false;
  return async () => { if (freed) return; freed = true; release.open(); await finished; };
}

// Сколько раз открывали файлы блокировок шины (каждый захват открывает свой файл).
function countLocks(bus) {
  const dir = join(bus.dir, 'locks');
  const orig = fs.openSync;
  const seen = [];
  fs.openSync = (path, ...rest) => {
    if (String(path).startsWith(`${dir}/`)) seen.push(String(path));
    return orig(path, ...rest);
  };
  syncBuiltinESMExports();
  return { seen, restore: () => { fs.openSync = orig; syncBuiltinESMExports(); } };
}

// Шина: fake (push) от fakeBus и настоящий адаптер claude. Процессы: 1 - init, 10 - отправитель A, 50 - окно
// Claude, 60 - оболочка хука под ним, 55 - другое окно Claude (U), 77 и 78 - приёмники. Часы: каждый вызов -
// следующая миллисекунда. Состояние хуков - review без вариантов для всех id (ничего не держит).
async function world(t) {
  const f = fakeBus({ switchedAt: () => null });
  t.after(f.cleanup);
  const { bus, procs } = f;
  const home = tempDir('hook-home-');
  const stateDir = join(home, 'state');
  mkdirSync(stateDir, { recursive: true });
  let clock = T0;
  bus.now = () => { clock += 1; return clock; };
  bus.env = { ...bus.env, HOME: home, CLAUDE_WT_STATE_DIR: stateDir };
  bus.adapters.claude = claude;
  procs.set(1, fakeProc(1, { comm: 'init', ppid: 0 }));
  procs.set(10, fakeProc(10));
  procs.set(CL, claudeProc(CL));
  procs.set(SH, fakeProc(SH, { comm: 'bash', ppid: CL }));
  procs.set(55, claudeProc(55));
  procs.set(W, fakeProc(W));
  procs.set(W2, fakeProc(W2));
  const sessions = join(home, '.claude', 'sessions');
  mkdirSync(sessions, { recursive: true });
  const w = {
    ...f, home, stateDir, sessions, writes: [], pauses: [], onPause: null,
  };
  w.clock = () => clock;
  w.session = (pid, id, over = {}) => writeFileSync(join(sessions, `${pid}.json`), JSON.stringify({
    pid, sessionId: id, procStart: String(procs.get(pid)?.started ?? 1000 + pid), kind: 'interactive', name: `s-${id.slice(0, 4)}`, cwd: '/work', ...over,
  }));
  w.state = (id, st) => writeFileSync(join(stateDir, `${id}.state.json`), JSON.stringify(st));
  for (const id of [X, Y, Z, N, N2, U]) w.state(id, { state: 'review', choices: null });
  w.session(CL, X);
  w.session(55, U);
  await register(bus, {
    id: A, tool: 'fake', name: 'worker', cwd: '/w', reason: 'startup', proc: fakeProc(10),
  });
  // Участник Claude, как его записал бы прошлый хук или msg join.
  w.enrol = async (id, pid = CL, reason = 'startup') => (await register(bus, {
    id, tool: 'claude', name: null, cwd: '/work', reason, proc: procs.get(pid),
  })).member;
  w.put = async (id, to) => { const l = letter(id, to); await putLetter(bus, l); return l; };
  // Вызов хука, как его делает CLI: время начала - до чтения stdin.
  w.hook = (event, ctx = {}) => msg.hook(['claude'], {}, {}, {
    bus,
    startPid: SH,
    readStdin: () => { w.stdinAt = bus.now(); return typeof event === 'string' ? event : JSON.stringify(event); },
    write: (text) => { w.writes.push(text); },
    sleep: async (ms) => { w.pauses.push(ms); await w.onPause?.(w.pauses.length); },
    waitMs: LOCK_WAIT,
    waiter: { waiterPid: W, wait: noPolls },
    ...ctx,
  });
  return w;
}

// --- hold ---

function holdEnv(t) {
  const dir = tempDir('hook-state-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { HOME: dir, CLAUDE_WT_STATE_DIR: dir };
  const state = (st) => writeFileSync(join(dir, `${X}.state.json`), typeof st === 'string' ? st : JSON.stringify(st));
  const wait = (kind) => writeFileSync(join(dir, `${X}.wait.json`), JSON.stringify({
    sessionId: X, kind, ask: 'ответ человека', setAt: 1,
  }));
  return { env, state, wait };
}

test('hold: active, question, choices, wait decision, wait review - своя причина у каждого', (t) => {
  const h = holdEnv(t);
  const m = { id: X, tool: 'claude' };
  h.state({ state: 'active', choices: null });
  assert.equal(claude.hold(m, h.env), 'active');
  h.state({ state: 'question', choices: null });
  assert.equal(claude.hold(m, h.env), 'question');
  h.state({ state: 'review', choices: { kind: 'single', options: ['a', 'b'] } });
  assert.equal(claude.hold(m, h.env), 'choices');
  h.state({ state: 'idle', choices: null });
  h.wait('decision');
  assert.equal(claude.hold(m, h.env), 'wait decision');
  h.wait('review');
  assert.equal(claude.hold(m, h.env), 'wait review');
});

test('hold: review или idle, choices null, без wait или с external - null', (t) => {
  const h = holdEnv(t);
  const m = { id: X, tool: 'claude' };
  for (const state of ['review', 'idle']) {
    h.state({ state, choices: null });
    assert.equal(claude.hold(m, h.env), null, state);
    h.state({ state }); // поля choices нет (старая запись) - как null
    assert.equal(claude.hold(m, h.env), null, state);
  }
  h.wait('external');
  assert.equal(claude.hold(m, h.env), null);
});

test('holdWatch: каталог состояний хуков, только файлы этой сессии', (t) => {
  const h = holdEnv(t);
  const hooks = { dir: h.env.CLAUDE_WT_STATE_DIR, prefix: `${X}.` };
  assert.deepEqual(claude.holdWatch({ id: X, tool: 'claude' }, h.env), [hooks]);
  const env = { ...h.env, CLAUDE_WT_TELEGRAM_DIR: join(h.env.HOME, 'connect') };
  assert.deepEqual(claude.holdWatch({ id: X, tool: 'claude' }, env), [
    hooks, { dir: join(env.CLAUDE_WT_TELEGRAM_DIR, 'state'), prefix: `${X}.` },
  ]);
});

test('hold: нет state.json или он битый - "no state"', (t) => {
  const h = holdEnv(t);
  const m = { id: X, tool: 'claude' };
  assert.equal(claude.hold(m, h.env), 'no state');
  for (const bad of ['{"state": "review"', '[]', '{}', '"review"', '{"state": 5}']) {
    h.state(bad);
    assert.equal(claude.hold(m, h.env), 'no state', bad);
  }
});

// --- CLI: быстрые выходы, stdout, stderr и код ---

const BOOT = 'boot-test';
const CA = 4242; // окно Claude под тестом
const SA = '66666666-6666-4666-8666-666666666666';
const SN = '77777777-7777-4777-8777-777777777777';
const stat = (pid, comm, ppid, started) => `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${started} 1000 100\n`;

// Подставной корень /proc: родитель CLI - этот процесс теста (bash), его родитель - окно Claude CA. Шина
// в каталоге, которого может ещё не быть.
function cliWorld() {
  const dir = tempDir('hook-cli-');
  const home = join(dir, 'home');
  const proc = join(dir, 'proc');
  const bus = join(dir, 'bus');
  const stateDir = join(dir, 'state');
  const sessions = join(home, '.claude', 'sessions');
  mkdirSync(sessions, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(proc, 'self'), { recursive: true });
  mkdirSync(join(proc, 'sys', 'kernel', 'random'), { recursive: true });
  writeFileSync(join(proc, 'sys', 'kernel', 'random', 'boot_id'), `${BOOT}\n`);
  const setProc = (pid, comm, ppid) => {
    mkdirSync(join(proc, String(pid)), { recursive: true });
    writeFileSync(join(proc, String(pid), 'stat'), stat(pid, comm, ppid, 1000 + pid));
  };
  setProc(1, 'init', 0);
  setProc(CA, 'claude', 1);
  setProc(process.pid, 'bash', CA);
  writeFileSync(join(sessions, `${CA}.json`), JSON.stringify({
    pid: CA, sessionId: SA, procStart: String(1000 + CA), kind: 'interactive', name: 'win', cwd: '/work',
  }));
  for (const id of [SA, SN]) writeFileSync(join(stateDir, `${id}.state.json`), JSON.stringify({ state: 'review', choices: null }));
  const env = {
    PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: home, CCFZF_BUS_DIR: bus, CCFZF_PROC_DIR: proc, CLAUDE_WT_STATE_DIR: stateDir,
  };
  // Синхронный запуск: для выходов без приёмника.
  const run = (args, input) => {
    const started = Date.now();
    const r = spawnSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8', timeout: 20000, input, env,
    });
    return {
      code: r.status, out: r.stdout, err: r.stderr, ms: Date.now() - started,
    };
  };
  // Запуск с приёмником: ему нужен stat своего процесса, поэтому stdin пишем после того, как он записан.
  // closeErr - читатель stderr закрывает канал сразу.
  const runHook = (event, { closeErr = false } = {}) => new Promise((resolve) => {
    const started = Date.now();
    const p = spawnChild(process.execPath, [CLI, 'msg', 'hook', 'claude'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    setProc(p.pid, 'node', process.pid);
    p.stdout.on('data', (d) => { out += d; });
    if (closeErr) p.stderr.destroy(); else p.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), 20000);
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code, out, err, ms: Date.now() - started,
      });
    });
    p.stdin.end(typeof event === 'string' ? event : JSON.stringify(event));
  });
  const ownBus = () => openBus(env);
  return {
    dir, bus, env, run, runHook, ownBus, proc,
  };
}

test('сессия не вступила: Stop и SessionStart - код 0 быстрее 2 с, каталога шины нет', () => {
  const c = cliWorld();
  for (const [what, event] of [['Stop', stopEv(SA)], ['startup', startEv(SA, 'startup')], ['clear', startEv(SN, 'clear')], ['resume', startEv(SN, 'resume')], ['битый stdin', '{"hook_event_name":']]) {
    const r = c.run(['msg', 'hook', 'claude'], typeof event === 'string' ? event : JSON.stringify(event));
    assert.deepEqual([r.code, r.out, r.err], [0, '', ''], what);
    assert.ok(r.ms < 2000, `${what}: ${r.ms} мс`);
    assert.equal(existsSync(c.bus), false, what);
  }
});

test('письмо: stderr - ровно renderLetter, stdout пуст, код 2', async () => {
  const c = cliWorld();
  const bus = c.ownBus();
  await register(bus, {
    id: SA, tool: 'claude', name: null, cwd: '/work', reason: 'startup', proc: bus.procOf(CA),
  });
  const l = letter(mid(1), SA);
  await putLetter(bus, l);
  const r = await done(c.runHook(stopEv(SA)));
  assert.deepEqual([r.code, r.out, r.err], [2, '', renderLetter(l)]);
  assert.deepEqual(ls(join(c.bus, 'mail', SA)).filter((n) => n.endsWith('.json')), []);
});

test('Stop с большим последним ответом в stdin (больше письма): вход читается целиком, письмо отдано', async () => {
  const c = cliWorld();
  const bus = c.ownBus();
  await register(bus, {
    id: SA, tool: 'claude', name: null, cwd: '/work', reason: 'startup', proc: bus.procOf(CA),
  });
  const l = letter(mid(1), SA);
  await putLetter(bus, l);
  const r = await done(c.runHook({ ...stopEv(SA), last_assistant_message: 'ответ '.repeat(40000) }));
  assert.deepEqual([r.code, r.out, r.err], [2, '', renderLetter(l)]);
});

test('stderr закрыт читателем: код 0, письмо в ящике', async () => {
  const c = cliWorld();
  const bus = c.ownBus();
  await register(bus, {
    id: SA, tool: 'claude', name: null, cwd: '/work', reason: 'startup', proc: bus.procOf(CA),
  });
  await putLetter(bus, letter(mid(1), SA));
  const r = await done(c.runHook(stopEv(SA), { closeErr: true }));
  assert.deepEqual([r.code, r.out], [0, '']);
  assert.deepEqual(boxes({ dir: c.bus }), { [SA]: [mid(1)] });
  assert.equal(ev({ dir: c.bus, now: Date.now }, 'write-failed').length, 1);
});

test('битый stdin, нет прав на каталог, неизвестный tool у hook: код 0, stdout пуст', async () => {
  const c = cliWorld();
  const bus = c.ownBus();
  await register(bus, {
    id: SA, tool: 'claude', name: null, cwd: '/work', reason: 'startup', proc: bus.procOf(CA),
  });
  await putLetter(bus, letter(mid(1), SA));
  for (const [what, args, input] of [
    ['битый stdin', ['msg', 'hook', 'claude'], '{"hook_event_name": "Stop", "session_id": '],
    ['пустой stdin', ['msg', 'hook', 'claude'], ''],
    ['не тот вид', ['msg', 'hook', 'claude'], '[1, 2]'],
    ['неизвестный tool', ['msg', 'hook', 'nosuch'], JSON.stringify(stopEv(SA))],
    ['без tool', ['msg', 'hook'], JSON.stringify(stopEv(SA))],
  ]) {
    const r = c.run(args, input);
    assert.deepEqual([r.code, r.out, r.err], [0, '', ''], what);
  }
  assert.deepEqual(boxes({ dir: c.bus }), { [SA]: [mid(1)] });
  if (!isRoot()) {
    chmodSync(c.bus, 0o000);
    try {
      const r = c.run(['msg', 'hook', 'claude'], JSON.stringify(stopEv(SA)));
      assert.deepEqual([r.code, r.out, r.err], [0, '', ''], 'нет прав');
    } finally { chmodSync(c.bus, 0o700); }
  }
  assert.deepEqual(boxes({ dir: c.bus }), { [SA]: [mid(1)] });
});

test('нет прав на каталог шины: SessionStart - код 0, stdout пуст, повторы с подменёнными паузами', async (t) => {
  if (isRoot()) { t.skip('права не действуют у root'); return; }
  const w = await world(t);
  await w.enrol(X);
  chmodSync(w.bus.dir, 0o000);
  let r;
  try { r = await done(w.hook(startEv(X, 'resume'))); } finally { chmodSync(w.bus.dir, 0o700); }
  assert.deepEqual(r, { code: 0, text: '' });
  assert.deepEqual(w.pauses, RETRY_PAUSES_MS);
  assert.deepEqual(w.writes, []);
});

test('запоздалый SessionStart compact (CLI): код 0 быстрее 2 с, stdout и stderr пусты', async () => {
  const c = cliWorld();
  const bus = c.ownBus();
  const proc = bus.procOf(CA);
  await register(bus, {
    id: SA, tool: 'claude', name: null, cwd: '/work', reason: 'startup', proc,
  });
  await register(bus, {
    id: SN, tool: 'claude', name: null, cwd: '/work', reason: 'clear', proc,
  });
  await putLetter(bus, letter(mid(1), SN));
  const r = c.run(['msg', 'hook', 'claude'], JSON.stringify(startEv(SA, 'compact')));
  assert.deepEqual([r.code, r.out, r.err], [0, '', '']);
  assert.ok(r.ms < 2000, `${r.ms} мс`);
  assert.deepEqual(boxes({ dir: c.bus }), { [SN]: [mid(1)] });
  assert.equal(getMember(bus, SA).movedTo, SN);
});

// --- SessionStart ---

test('SessionStart clear и compact с новым id у вступившей: перенос, старый адрес ведёт на новый', async (t) => {
  for (const source of ['clear', 'compact']) {
    const w = await world(t);
    await w.enrol(X);
    const l = await w.put(mid(1), X);
    const r = await done(w.hook(startEv(N, source)));
    assert.deepEqual([r.code, w.writes], [2, [renderLetter(l)]], source);
    assert.equal(getMember(w.bus, X).movedTo, N, source);
    assert.deepEqual([getMember(w.bus, X).pid, getMember(w.bus, N).pid], [null, CL], source);
    assert.equal(resolveMember(w.bus, X).member.id, N, source);
    assert.deepEqual(boxes(w.bus), {}, source);
    // Следующий перенос того же окна: снова по процессу.
    await w.put(mid(2), N);
    w.writes.length = 0;
    const again = await done(w.hook(startEv(N2, source)));
    assert.deepEqual([again.code, w.writes.length, getMember(w.bus, N).movedTo], [2, 1, N2], source);
  }
});

test('SessionStart clear: у адаптера нет switchedAt, поэтому нет ни записей handed, ни предупреждений', async (t) => {
  const w = await world(t);
  assert.equal(typeof claude.switchedAt, 'undefined');
  await w.enrol(X);
  await w.put(mid(1), X);
  const r = await done(w.hook(startEv(N, 'clear')));
  assert.equal(r.code, 2);
  assert.deepEqual(ls(join(w.bus.dir, 'handed')), []);
  assert.deepEqual([ev(w.bus, 'uncertain'), ev(w.bus, 'uncertain-failed')], [[], []]);
  assert.deepEqual(boxes(w.bus), {}); // у отправителя A предупреждения нет
});

test('SessionStart compact с тем же id: registeredAt прежний, приёмник запускается как обычно', async (t) => {
  const w = await world(t);
  const before = await w.enrol(X);
  const l = await w.put(mid(1), X);
  const r = await done(w.hook(startEv(X, 'compact')));
  assert.deepEqual([r.code, w.writes], [2, [renderLetter(l)]]);
  assert.equal(getMember(w.bus, X).registeredAt, before.registeredAt);
  assert.ok(getMember(w.bus, X).updatedAt > before.updatedAt);
});

test('запоздалый SessionStart compact: код 0, stdout и stderr пусты, runWaiter не вызван, письмо нового id в ящике, его приёмник жив', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  const moved = await w.enrol(N, CL, 'clear');
  // Приёмник нового id с прошлого Stop: ждёт в паузе опроса.
  const paused = gate();
  const resume = gate();
  const writes = [];
  const live = runWaiter(w.bus, moved, {
    write: (text) => { writes.push(text); },
    waiterPid: W2,
    wait: async () => { paused.open(); await resume.opened; },
  });
  await done(paused.opened);
  const l = await w.put(mid(1), N);
  const calls = [];
  const before = treeOf(w.bus);
  const r = await done(w.hook(startEv(X, 'compact'), { runWaiter: async (...args) => { calls.push(args); return { code: 2 }; } }));
  assert.deepEqual([r, calls.length, w.writes], [{ code: 0, text: '' }, 0, []]);
  assert.deepEqual(treeOf(w.bus), before);
  assert.deepEqual(ev(w.bus, 'compact-ignored').map((e) => [e.id, e.current]), [[X, N]]);
  assert.deepEqual(boxes(w.bus), { [N]: [mid(1)] });
  resume.open();
  assert.deepEqual(await done(live), { code: 2 });
  assert.deepEqual(writes, [renderLetter(l)]);
});

test('после запоздалого compact SessionStart resume старого id возвращает ему адрес и запускает приёмник', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  await w.enrol(N, CL, 'clear');
  assert.deepEqual(await done(w.hook(startEv(X, 'compact'))), { code: 0, text: '' });
  const l = await w.put(mid(1), X); // лежит в ящике X
  const r = await done(w.hook(startEv(X, 'resume')));
  assert.deepEqual([r.code, w.writes], [2, [renderLetter(l)]]);
  const x = getMember(w.bus, X);
  assert.deepEqual([x.movedTo, x.pid, getMember(w.bus, N).pid], [undefined, CL, null]);
});

test('SessionStart resume в невступивший разговор: не вступает, процесс снят с прежнего участника, его письма у него, следующий clear ничего не переносит', async (t) => {
  const w = await world(t);
  const y = await w.enrol(Y);
  await w.put(mid(1), Y);
  const calls = [];
  const spy = async () => { calls.push(1); return { code: 2 }; };
  assert.deepEqual(await done(w.hook(startEv(Z, 'resume'), { runWaiter: spy })), { code: 0, text: '' });
  const after = getMember(w.bus, Y);
  assert.deepEqual([after.pid, after.registeredAt, after.joinedAt, getMember(w.bus, Z)], [null, y.registeredAt, y.joinedAt, null]);
  assert.deepEqual(boxes(w.bus), { [Y]: [mid(1)] });
  const before = treeOf(w.bus);
  const locks = countLocks(w.bus);
  let r;
  try { r = await done(w.hook(startEv(N, 'clear'), { runWaiter: spy })); } finally { locks.restore(); }
  assert.deepEqual([r.code, locks.seen, calls.length], [0, [], 0]);
  assert.deepEqual(treeOf(w.bus), before);
  assert.deepEqual(boxes(w.bus), { [Y]: [mid(1)] });
});

test('SessionStart с незнакомой причиной - как resume: снятие, без переноса', async (t) => {
  const w = await world(t);
  await w.enrol(Y);
  await w.put(mid(1), Y);
  assert.deepEqual(await done(w.hook(startEv(Z, 'weird'))), { code: 0, text: '' });
  assert.deepEqual([getMember(w.bus, Y).pid, getMember(w.bus, Y).movedTo, getMember(w.bus, Z)], [null, undefined, null]);
  assert.deepEqual(boxes(w.bus), { [Y]: [mid(1)] });
});

test('SessionStart resume участника: тот же ящик, письмо отдано', async (t) => {
  const w = await world(t);
  w.procs.set(51, claudeProc(51));
  const y = await w.enrol(Y, 51); // прежнее окно закрыто
  w.procs.delete(51);
  const l = await w.put(mid(1), Y);
  w.session(CL, Y);
  const r = await done(w.hook(startEv(Y, 'resume')));
  assert.deepEqual([r.code, w.writes], [2, [renderLetter(l)]]);
  const after = getMember(w.bus, Y);
  assert.deepEqual([after.pid, after.joinedAt, after.name], [CL, y.joinedAt, `s-${Y.slice(0, 4)}`]);
  assert.ok(after.registeredAt > y.registeredAt);
  assert.deepEqual(boxes(w.bus), {});
});

test('сессия не вступила, шина есть: SessionStart и Stop - код 0, ни одной блокировки, ничего не записано', async (t) => {
  const w = await world(t);
  w.procs.set(51, claudeProc(51));
  await w.enrol(Y, 51); // чужое окно
  const before = treeOf(w.bus);
  const journal = journalLines(w.bus);
  const calls = [];
  const spy = async () => { calls.push(1); return { code: 2 }; };
  for (const event of [startEv(X, 'startup'), startEv(X, 'resume'), startEv(X, 'clear'), startEv(X, 'compact'), startEv(X, 'weird'), stopEv(X)]) {
    const locks = countLocks(w.bus);
    let r;
    try { r = await done(w.hook(event, { runWaiter: spy })); } finally { locks.restore(); }
    assert.deepEqual([r, locks.seen], [{ code: 0, text: '' }, []], JSON.stringify(event));
  }
  assert.deepEqual([treeOf(w.bus), journalLines(w.bus), calls.length, w.pauses], [before, journal, 0, []]);
});

// --- проверка без блокировок ---

test('проверка: своя запись не читается (EISDIR) - arrive вызван и повторён, после починки регистрация', async (t) => {
  const w = await world(t);
  w.procs.set(51, claudeProc(51));
  await w.enrol(Y, 51);
  w.procs.delete(51);
  const l = await w.put(mid(1), Y);
  w.session(CL, Y);
  let restore = breakFile(memberPath(w.bus, Y), 'dir');
  t.after(() => restore());
  w.onPause = (n) => { if (n === 2) { restore(); restore = () => {}; } };
  const r = await done(w.hook(startEv(Y, 'resume')));
  assert.deepEqual([r.code, w.pauses, w.writes], [2, RETRY_PAUSES_MS.slice(0, 2), [renderLetter(l)]]);
  assert.deepEqual(ev(w.bus, 'arrive-retry').map((e) => [e.id, e.reason]), [[Y, 'resume']]);
  assert.equal(getMember(w.bus, Y).pid, CL);
});

test('проверка: чужая запись битая, ни id, ни процесса нет - код 0, одна строка журнала, без повтора', async (t) => {
  for (const how of ['dir', 'битый JSON']) {
    const w = await world(t);
    w.procs.set(51, claudeProc(51));
    await w.enrol(U, 55);
    await w.enrol(Y, 51);
    const restore = breakFile(memberPath(w.bus, U), how);
    let r;
    const locks = countLocks(w.bus);
    try { r = await done(w.hook(startEv(X, 'clear'))); } finally { locks.restore(); restore(); }
    assert.deepEqual([r, w.pauses, locks.seen], [{ code: 0, text: '' }, [], []], how);
    assert.deepEqual(ev(w.bus, 'arrive-skipped'), [{
      ev: 'arrive-skipped', id: X, reason: 'clear', error: 'members unreadable',
    }], how);
    assert.equal(getMember(w.bus, X), null, how);
  }
});

test('проверка: процесс окна не прочитать, своей записи нет - код 0, одна строка журнала, без повтора', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  await w.put(mid(1), X);
  w.procs.set(CL, PROC_UNKNOWN);
  const before = treeOf(w.bus);
  const r = await done(w.hook(startEv(N, 'clear')));
  assert.deepEqual([r, w.pauses, treeOf(w.bus)], [{ code: 0, text: '' }, [], before]);
  assert.deepEqual(ev(w.bus, 'arrive-skipped'), [{
    ev: 'arrive-skipped', id: N, reason: 'clear', error: 'process unreadable',
  }]);
});

test('проверка: каталога шины нет - код 0, ничего не создано', async (t) => {
  const w = await world(t);
  const dir = join(w.bus.dir, 'gone');
  const bus = { ...w.bus, dir };
  for (const event of [startEv(X, 'startup'), startEv(X, 'clear'), stopEv(X), '{"broken":', '[]']) {
    const r = await done(w.hook(event, { bus }));
    assert.deepEqual(r, { code: 0, text: '' });
    assert.equal(existsSync(dir), false);
  }
});

// --- повтор регистрации ---

// Остановка шины на время первой попытки: нечитаемая запись U (record) или members у проверки (lock).
// stop(w) останавливает и возвращает починку; починку можно звать сколько угодно раз.
const STOPS = {
  record: async (w) => {
    await w.enrol(U, 55);
    let restore = breakFile(memberPath(w.bus, U), 'dir');
    return async () => { restore(); restore = () => {}; };
  },
  lock: async (w) => hold(w.bus, 'members'),
};

// Прежний приёмник окна с прошлого Stop: держит письма (state active) и ждёт в паузе опроса. Его блокировку
// waiter-claude-50-* новый приёмник заберёт, только когда он выйдет: пауза нового открывает паузу прежнего.
function oldWaiter(w, member) {
  const paused = gate();
  const go = gate();
  const writes = [];
  const run = runWaiter(w.bus, member, {
    write: (text) => { writes.push(text); },
    waiterPid: W2,
    wait: async () => { paused.open(); await go.opened; },
  });
  return {
    paused: paused.opened, go: () => { go.open(); return run; }, run, writes,
  };
}

for (const kind of Object.keys(STOPS)) {
  test(`повтор (${kind}): clear успел - письмо уходит в новый разговор один раз, прежний приёмник выходит`, async (t) => {
    const w = await world(t);
    const x = await w.enrol(X);
    w.state(X, { state: 'active', choices: null });
    const l = await w.put(mid(1), X);
    const old = oldWaiter(w, x);
    await done(old.paused);
    const free = await STOPS[kind](w);
    t.after(free);
    w.onPause = (n) => (n === 1 ? free() : undefined);
    let r;
    try {
      r = await done(w.hook(startEv(N, 'clear'), {
        waiter: {
          waiterPid: W, sleep: async () => { await old.go(); }, wait: noPolls,
        },
      }));
    } finally { await free(); }
    assert.deepEqual([r.code, w.pauses, w.writes], [2, [RETRY_PAUSES_MS[0]], [renderLetter(l)]]);
    assert.deepEqual([await done(old.go()), old.writes], [{ code: 0 }, []]);
    assert.deepEqual([getMember(w.bus, X).movedTo, boxes(w.bus)], [N, {}]);
    assert.equal(ev(w.bus, 'arrive-retry').length, 1);
    assert.equal(ev(w.bus, 'arrive-failed').length, 0);
  });

  test(`повтор (${kind}): clear не успел - попытки кончились, код 0, одна строка журнала, шина ничего не стёрла`, async (t) => {
    const w = await world(t);
    await w.enrol(X);
    await w.put(mid(1), X);
    const free = await STOPS[kind](w);
    t.after(free);
    const before = treeOf(w.bus);
    let r;
    let after;
    try { r = await done(w.hook(startEv(N, 'clear'))); after = treeOf(w.bus); } finally { await free(); }
    assert.deepEqual([r, w.pauses, w.writes], [{ code: 0, text: '' }, RETRY_PAUSES_MS, []]);
    assert.deepEqual(after, before);
    assert.deepEqual(ev(w.bus, 'arrive-failed').map((e) => [e.id, e.reason, e.attempts, e.end]), [[N, 'clear', RETRY_PAUSES_MS.length + 1, 'attempts']]);
    assert.equal(ev(w.bus, 'arrive-retry').length, 1);
    assert.deepEqual(boxes(w.bus), { [X]: [mid(1)] });
  });

  test(`повтор (${kind}): resume успел, затем clear - письмо прежнего разговора у него, отдано при его resume один раз`, async (t) => {
    const w = await world(t);
    w.session(CL, Y);
    const y = await w.enrol(Y);
    w.state(Y, { state: 'active', choices: null });
    const l = await w.put(mid(1), Y);
    const old = oldWaiter(w, y);
    await done(old.paused);
    const free = await STOPS[kind](w);
    t.after(free);
    w.onPause = (n) => (n === 1 ? free() : undefined);
    w.session(CL, Z);
    const calls = [];
    const spy = async () => { calls.push(1); return { code: 2 }; };
    let r;
    try { r = await done(w.hook(startEv(Z, 'resume'), { runWaiter: spy })); } finally { await free(); }
    assert.deepEqual([r.code, w.pauses, calls.length], [0, [RETRY_PAUSES_MS[0]], 0]);
    assert.equal(getMember(w.bus, Y).pid, null);
    assert.deepEqual([await done(old.go()), old.writes], [{ code: 0 }, []]); // процесс снят: прежний приёмник вышел
    w.session(CL, N);
    assert.deepEqual(await done(w.hook(startEv(N, 'clear'), { runWaiter: spy })), { code: 0, text: '' });
    assert.deepEqual([boxes(w.bus), getMember(w.bus, N), calls.length], [{ [Y]: [mid(1)] }, null, 0]);
    // Разговор Y возобновили: письмо уходит ему.
    w.state(Y, { state: 'review', choices: null });
    w.session(CL, Y);
    const back = await done(w.hook(startEv(Y, 'resume')));
    assert.deepEqual([back.code, w.writes], [2, [renderLetter(l)]]);
    assert.deepEqual(boxes(w.bus), {});
  });

  test(`повтор (${kind}): resume не успел, затем clear - шина письма не стирает`, async (t) => {
    const w = await world(t);
    w.session(CL, Y);
    await w.enrol(Y);
    await w.put(mid(1), Y);
    const free = await STOPS[kind](w);
    t.after(free);
    const before = treeOf(w.bus);
    w.session(CL, Z);
    let r;
    let after;
    try { r = await done(w.hook(startEv(Z, 'resume'))); after = treeOf(w.bus); } finally { await free(); }
    assert.deepEqual([r, w.pauses], [{ code: 0, text: '' }, RETRY_PAUSES_MS]);
    assert.deepEqual(after, before);
    // Следующий clear уже без остановки. Куда уйдёт письмо, здесь не проверяем (известное ограничение):
    // только то, что оно не стёрто.
    w.session(CL, N);
    await done(w.hook(startEv(N, 'clear'), { runWaiter: async () => ({ code: 0 }) }));
    const all = Object.values(boxes(w.bus)).flat();
    assert.deepEqual(all, [mid(1)]);
  });
}

test('повтор после process unreadable: процесс снова читается - повтор регистрирует', async (t) => {
  const w = await world(t);
  w.procs.set(51, claudeProc(51));
  await w.enrol(X, 51);
  w.procs.delete(51);
  const l = await w.put(mid(1), X);
  const window = w.procs.get(CL);
  w.procs.set(CL, PROC_UNKNOWN);
  w.onPause = (n) => { if (n === 2) w.procs.set(CL, window); };
  const r = await done(w.hook(startEv(X, 'resume')));
  assert.deepEqual([r.code, w.pauses, w.writes], [2, RETRY_PAUSES_MS.slice(0, 2), [renderLetter(l)]]);
  assert.deepEqual(ev(w.bus, 'arrive-retry').map((e) => e.error), ['process unreadable']);
  assert.equal(getMember(w.bus, X).pid, CL);
});

test('повтор: пустая загрузка - попытка не засчитана как регистрация, следующая с полной загрузкой проходит', async (t) => {
  const w = await world(t);
  w.procs.set(51, claudeProc(51));
  await w.enrol(X, 51);
  w.procs.delete(51);
  await w.put(mid(1), X);
  const window = w.procs.get(CL);
  w.procs.set(CL, { ...window, boot: '' });
  w.onPause = (n) => { if (n === 1) w.procs.set(CL, window); };
  const r = await done(w.hook(startEv(X, 'resume')));
  assert.deepEqual([r.code, w.pauses], [2, [RETRY_PAUSES_MS[0]]]);
  assert.deepEqual([getMember(w.bus, X).pid, getMember(w.bus, X).boot], [CL, window.boot]);
});

test('повтор: каждая попытка с тем же id, at и reason', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  await w.put(mid(1), X);
  const free = await hold(w.bus, 'members');
  t.after(free);
  w.onPause = (n) => (n === 3 ? free() : undefined);
  const r = await done(w.hook(startEv(N, 'clear')));
  assert.equal(r.code, 2);
  assert.equal(w.pauses.length, 3);
  assert.equal(getMember(w.bus, N).registeredAt, w.stdinAt - 1);
  assert.equal(getMember(w.bus, X).movedTo, N);
});

test('повтор: перед попыткой процесс прочитан заново, другой запуск с тем же pid - конец повторов', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  await w.put(mid(1), X);
  const free = await hold(w.bus, 'members');
  t.after(free);
  w.onPause = async () => {
    await free();
    w.procs.set(CL, claudeProc(CL, { started: 5555 }));
    w.session(CL, N, { procStart: '5555' });
  };
  const r = await done(w.hook(startEv(N, 'clear')));
  assert.deepEqual([r, w.pauses.length], [{ code: 0, text: '' }, 1]);
  assert.deepEqual([getMember(w.bus, N), getMember(w.bus, X).movedTo], [null, undefined]);
  assert.deepEqual(ev(w.bus, 'arrive-failed').map((e) => [e.attempts, e.end]), [[1, 'process changed']]);
});

test('повтор: первое полное чтение процесса на повторе - дальше процесс сверяется с ним', async (t) => {
  const w = await world(t);
  w.procs.set(51, claudeProc(51));
  await w.enrol(X, 51);
  w.procs.delete(51);
  await w.put(mid(1), X);
  const window = w.procs.get(CL);
  w.procs.set(CL, PROC_UNKNOWN); // первая попытка: процесс не прочитать
  let free = async () => {};
  t.after(() => free());
  w.onPause = async (n) => {
    if (n === 1) { w.procs.set(CL, window); free = await hold(w.bus, 'members'); } // вторая: полный процесс, members занята
    if (n === 2) { // третья: тот же pid, другой запуск
      await free();
      w.procs.set(CL, claudeProc(CL, { started: 5555 }));
      w.session(CL, X, { procStart: '5555' });
    }
  };
  const calls = [];
  const r = await done(w.hook(startEv(X, 'resume'), { runWaiter: async () => { calls.push(1); return { code: 2 }; } }));
  assert.deepEqual([r, w.pauses.length, calls.length], [{ code: 0, text: '' }, 2, 0]);
  assert.deepEqual([getMember(w.bus, X).pid, boxes(w.bus)], [51, { [X]: [mid(1)] }]);
  assert.deepEqual(ev(w.bus, 'arrive-failed').map((e) => [e.attempts, e.end]), [[2, 'process changed']]);
});

test('повтор: окна над хуком больше нет - конец повторов', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  const free = await hold(w.bus, 'members');
  t.after(free);
  w.onPause = async () => { await free(); w.procs.delete(CL); };
  const r = await done(w.hook(startEv(N, 'clear')));
  assert.deepEqual([r, w.pauses.length, getMember(w.bus, N)], [{ code: 0, text: '' }, 1, null]);
  assert.deepEqual(ev(w.bus, 'arrive-failed').map((e) => e.end), ['process gone']);
});

test('повтор: проверка без блокировок перед каждой попыткой - процесс больше ни за кем не записан, повторов нет', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  const free = await hold(w.bus, 'members');
  t.after(free);
  // Пока шли паузы, процесс сняли с X (другой хук того же окна прошёл раньше).
  w.onPause = async () => {
    await free();
    const snap = JSON.parse(readFileSync(memberPath(w.bus, X), 'utf8'));
    await withLock(w.bus, 'members', () => writeJson(memberPath(w.bus, X), { ...snap, pid: null }));
  };
  const calls = [];
  const r = await done(w.hook(startEv(N, 'clear'), { runWaiter: async () => { calls.push(1); return { code: 2 }; } }));
  assert.deepEqual([r, w.pauses.length, calls.length, getMember(w.bus, N)], [{ code: 0, text: '' }, 1, 0, null]);
  assert.deepEqual(ev(w.bus, 'arrive-failed').map((e) => [e.id, e.attempts, e.end, e.error]), [[N, 1, 'not a member', 'lock timeout']]);
});

// --- процесс не окно Claude ---

// Похожий на codex адаптер другого tool: его интерактивный процесс - не процесс хука Claude.
const cdxAdapter = {
  tool: 'cdx', wake: 'push', deadlines: false, nativePeer: null, matchProcess: (proc) => (proc.comm === 'cdx' ? 'interactive' : null),
};

test('процесс над хуком не окно Claude (claude -p, вне агента, окно другого tool): SessionStart и Stop - код 0, ни блокировок, ни записей, ни журнала', async (t) => {
  for (const [what, setup] of [
    ['claude без записи kind interactive', (w) => w.session(CL, X, { kind: 'bg' })],
    ['наверху не агент', (w) => w.procs.set(SH, fakeProc(SH, { comm: 'bash', ppid: 1 }))],
    ['окно другого tool', (w) => {
      w.bus.adapters.cdx = cdxAdapter;
      w.procs.set(70, fakeProc(70, { comm: 'cdx', ppid: 1 }));
      w.procs.set(SH, fakeProc(SH, { comm: 'bash', ppid: 70 }));
    }],
  ]) {
    for (const own of [false, true]) {
      const w = await world(t);
      if (own) await w.enrol(X);
      await w.enrol(Y, 55);
      setup(w);
      const before = treeOf(w.bus);
      const journal = journalLines(w.bus);
      const calls = [];
      const spy = async () => { calls.push(1); return { code: 2 }; };
      for (const event of [startEv(X, 'resume'), startEv(X, 'startup'), startEv(N, 'clear'), stopEv(X)]) {
        const locks = countLocks(w.bus);
        let r;
        try { r = await done(w.hook(event, { runWaiter: spy })); } finally { locks.restore(); }
        assert.deepEqual([r, locks.seen], [{ code: 0, text: '' }, []], `${what}, своя запись ${own}, ${JSON.stringify(event)}`);
      }
      assert.deepEqual([treeOf(w.bus), journalLines(w.bus), calls.length, w.pauses], [before, journal, 0, []], `${what}, своя запись ${own}`);
    }
  }
});

// --- Stop ---

test('Stop участника: приёмник с записью, прочитанной под members, письмо отдано', async (t) => {
  const w = await world(t);
  const x = await w.enrol(X);
  const l = await w.put(mid(1), X);
  const calls = [];
  const r = await done(w.hook(stopEv(X), {
    runWaiter: (bus, member, opts) => { calls.push(member); return runWaiter(bus, member, opts); },
  }));
  assert.deepEqual([r.code, w.writes], [2, [renderLetter(l)]]);
  assert.deepEqual(calls, [getMember(w.bus, X)]);
  assert.equal(calls[0].registeredAt, x.registeredAt);
});

// --- отметки писем извне (unsnooze): <id>.mail.json {at} - пришло, <id>.mailin - отдано ---

const mailMark = (w) => {
  const file = join(w.stateDir, `${X}.mail.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
};
const mailIn = (w) => existsSync(join(w.stateDir, `${X}.mailin`));
const child = (w, id, headId) => {
  const dir = join(w.home, '.ccfzf', 'children');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ sessionId: id, headId }));
};
const letterSec = (w, id) => {
  const name = ls(join(w.bus.dir, 'mail', id)).find((n) => /^\d+-/.test(n));
  return Math.floor(Number(name.split('-')[0]) / 1000);
};

test('письмо соседа: mail.json - приход в ящик, mailin - отдано', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  await w.put(mid(1), X);
  const at = letterSec(w, X);
  assert.equal((await done(w.hook(stopEv(X)))).code, 2);
  assert.deepEqual([mailMark(w), mailIn(w)], [{ at }, true]);
});

test('удержанное письмо: mail.json есть, mailin нет, повторная проверка отметку не двигает', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  await w.put(mid(1), X);
  const at = letterSec(w, X);
  w.state(X, { state: 'question', choices: null });
  assert.equal((await done(w.hook(stopEv(X)))).code, 0);
  assert.deepEqual([mailMark(w), mailIn(w), w.writes], [{ at }, false, []]);
  w.bus.now = () => T0 + 3_600_000;
  assert.equal((await done(w.hook(stopEv(X)))).code, 0);
  assert.deepEqual(mailMark(w), { at });
});

test('письмо своего по дереву head (head, потомок) не отмечается', async (t) => {
  for (const [what, records] of [['потомок', [[A, 'mid'], ['mid', X]]], ['head', [[X, A]]]]) {
    const w = await world(t);
    for (const [id, head] of records) child(w, id, head);
    await w.enrol(X);
    await w.put(mid(1), X);
    assert.equal((await done(w.hook(stopEv(X)))).code, 2, what);
    assert.deepEqual([mailMark(w), mailIn(w)], [null, false], what);
  }
});

test('notice шины: чат Telegram отмечается, служебное - нет', async (t) => {
  for (const [body, marked] of [['[telegram-connect] Чат «x»: 1 сообщение', true], ['служебное', false]]) {
    const w = await world(t);
    await w.enrol(X);
    await putLetter(w.bus, {
      id: mid(1), from: null, to: X, ts: 0, notice: true, body,
    });
    assert.equal((await done(w.hook(stopEv(X)))).code, 2, body);
    assert.deepEqual([mailMark(w) !== null, mailIn(w)], [marked, marked], body);
  }
});

test('Stop: id не меняется, register и arrive не вызываются - процесс записан за другим id, код 0 без блокировок', async (t) => {
  const w = await world(t);
  const y = await w.enrol(Y);
  await w.put(mid(1), Y);
  const before = treeOf(w.bus);
  const locks = countLocks(w.bus);
  const calls = [];
  let r;
  try { r = await done(w.hook(stopEv(X), { runWaiter: async () => { calls.push(1); return { code: 2 }; } })); } finally { locks.restore(); }
  assert.deepEqual([r, locks.seen, calls.length], [{ code: 0, text: '' }, [], 0]);
  assert.deepEqual(treeOf(w.bus), before);
  assert.deepEqual(getMember(w.bus, Y), y);
});

test('Stop: запись с movedTo или другого процесса - код 0, приёмник не запущен', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  await w.enrol(N, CL, 'clear');
  w.procs.set(57, claudeProc(57));
  await w.enrol(Y, 57);
  // movedTo - единственное, что отличает X: процесс записи тот же, что у окна хука.
  const snap = JSON.parse(readFileSync(memberPath(w.bus, X), 'utf8'));
  const cl = w.procs.get(CL);
  writeJson(memberPath(w.bus, X), { ...snap, movedTo: N, pid: CL, pidStarted: cl.started, boot: cl.boot });
  const calls = [];
  const spy = async () => { calls.push(1); return { code: 2 }; };
  for (const id of [X, Y]) {
    assert.deepEqual(await done(w.hook(stopEv(id), { runWaiter: spy })), { code: 0, text: '' }, id);
  }
  assert.equal(calls.length, 0);
});

test('Stop: запись сменилась, пока хук ждал members - решает чтение под members, приёмник не запущен', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  w.procs.set(57, claudeProc(57));
  const free = await hold(w.bus, 'members');
  t.after(free);
  const calls = [];
  const running = w.hook(stopEv(X), { waitMs: 30000, runWaiter: async () => { calls.push(1); return { code: 2 }; } });
  await until(() => lockWaiters(w.bus, 'members') === 1, 30000);
  // Под members, которую держит проверка: X забрало другое окно (так его записала бы регистрация).
  const snap = JSON.parse(readFileSync(memberPath(w.bus, X), 'utf8'));
  writeJson(memberPath(w.bus, X), { ...snap, pid: 57, pidStarted: w.procs.get(57).started });
  await free();
  assert.deepEqual([await done(running), calls.length], [{ code: 0, text: '' }, 0]);
});

test('Stop: своя запись не читается или процесс окна не прочитать - код 0, одна строка журнала', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  const calls = [];
  const spy = async () => { calls.push(1); return { code: 2 }; };
  const restore = breakFile(memberPath(w.bus, X), 'dir');
  try {
    assert.deepEqual(await done(w.hook(stopEv(X), { runWaiter: spy })), { code: 0, text: '' });
  } finally { restore(); }
  w.procs.set(CL, PROC_UNKNOWN);
  assert.deepEqual(await done(w.hook(stopEv(X), { runWaiter: spy })), { code: 0, text: '' });
  assert.deepEqual(ev(w.bus, 'hook-failed').map((e) => [e.to, e.error]), [[X, 'members unreadable'], [X, 'process unreadable']]);
  assert.equal(calls.length, 0);
});

test('Stop: чужая запись нечитаема (шина стоит) - приёмник всё равно запускается и ждёт', async (t) => {
  const w = await world(t);
  const x = await w.enrol(X);
  await w.enrol(U, 55);
  const calls = [];
  const restore = breakFile(memberPath(w.bus, U), 'dir');
  try {
    assert.deepEqual(await done(w.hook(stopEv(X), { runWaiter: async (bus, m) => { calls.push(m.id); return { code: 0 }; } })), { code: 0, text: '' });
  } finally { restore(); }
  assert.deepEqual(calls, [x.id]);
});

// --- запуск по условию (лёгкий приёмник): срок, письмо или живой не-Claude участник ---

// Мир без условий: отправитель fake (процесс 10) закрыт, X вступил. spy считает запуски приёмника.
async function quietWorld(t) {
  const w = await world(t);
  w.procs.delete(10);
  w.x = await w.enrol(X);
  w.calls = [];
  w.spy = async (bus, m) => { w.calls.push(m.id); return { code: 0 }; };
  return w;
}

test('Stop без сроков, писем и живого не-Claude: код 0, приёмник не запущен, вывода нет', async (t) => {
  const w = await quietWorld(t);
  assert.deepEqual(await done(w.hook(stopEv(X), { runWaiter: w.spy })), { code: 0, text: '' });
  assert.deepEqual([w.calls, w.writes], [[], []]);
});

test('SessionStart без сроков, писем и живого не-Claude: запись есть, приёмник не запущен', async (t) => {
  const w = await quietWorld(t);
  for (const [id, source] of [[X, 'resume'], [N, 'clear']]) {
    w.session(CL, id);
    assert.deepEqual(await done(w.hook(startEv(id, source), { runWaiter: w.spy })), { code: 0, text: '' }, source);
    assert.equal(getMember(w.bus, id)?.pid, CL, source);
  }
  assert.deepEqual(w.calls, []);
});

test('Stop: срок (ещё не наступил), письмо или живой codex - каждое запускает приёмник', async (t) => {
  const cases = {
    срок: async (w) => { await expectReply(w.bus, { msgId: mid(1), owner: X, recipients: [A], minutes: 60 }); },
    письмо: async (w) => { await w.put(mid(2), X); },
    'живой codex': async (w) => {
      w.procs.set(58, fakeProc(58));
      await register(w.bus, { id: 'c0dec0de-0000', tool: 'codex', name: 'cx', cwd: '/w', reason: 'startup', proc: w.procs.get(58) });
    },
  };
  for (const [what, make] of Object.entries(cases)) {
    const w = await quietWorld(t);
    await make(w);
    assert.deepEqual(await done(w.hook(stopEv(X), { runWaiter: w.spy })), { code: 0, text: '' }, what);
    assert.deepEqual(w.calls, [X], what);
  }
});

test('Stop: закрытый codex, codex с movedTo и другой Claude - не условие', async (t) => {
  const w = await quietWorld(t);
  w.procs.set(58, fakeProc(58));
  await register(w.bus, { id: 'c0dec0de-0000', tool: 'codex', name: 'cx', cwd: '/w', reason: 'startup', proc: w.procs.get(58) });
  w.procs.delete(58);
  w.procs.set(59, fakeProc(59));
  await register(w.bus, { id: 'c0dec0de-0001', tool: 'codex', name: 'cy', cwd: '/w', reason: 'startup', proc: w.procs.get(59) });
  const file = memberPath(w.bus, 'c0dec0de-0001');
  writeJson(file, { ...JSON.parse(readFileSync(file, 'utf8')), movedTo: 'c0dec0de-0002' });
  await w.enrol(U, 55);
  assert.deepEqual(await done(w.hook(stopEv(X), { runWaiter: w.spy })), { code: 0, text: '' });
  assert.deepEqual(w.calls, []);
});

test('Stop: не прочитать участников, ящик или сроки - приёмник запускается', async (t) => {
  const cases = {
    'чужая запись участника': (w) => breakFile(memberPath(w.bus, U), 'dir'),
    'ящик не перечислить': (w) => { mkdirSync(join(w.bus.dir, 'mail'), { recursive: true }); writeFileSync(join(w.bus.dir, 'mail', X), ''); return () => fs.rmSync(join(w.bus.dir, 'mail', X)); },
    'сроки не перечислить': (w) => { writeFileSync(join(w.bus.dir, 'expect'), ''); return () => fs.rmSync(join(w.bus.dir, 'expect')); },
  };
  for (const [what, breakIt] of Object.entries(cases)) {
    const w = await quietWorld(t);
    await w.enrol(U, 55);
    w.procs.delete(55);
    const restore = breakIt(w);
    try {
      assert.deepEqual(await done(w.hook(stopEv(X), { runWaiter: w.spy })), { code: 0, text: '' }, what);
    } finally { restore(); }
    assert.deepEqual(w.calls, [X], what);
  }
});

test('CLI: Stop вступившей сессии без условий - код 0 быстрее 5 с, stdout и stderr пусты', async () => {
  const c = cliWorld();
  const bus = c.ownBus();
  await register(bus, {
    id: SA, tool: 'claude', name: null, cwd: '/work', reason: 'startup', proc: bus.procOf(CA),
  });
  const r = await done(c.runHook(stopEv(SA)));
  assert.deepEqual([r.code, r.out, r.err], [0, '', '']);
  assert.ok(r.ms < 5000, `${r.ms} мс`);
  assert.deepEqual(ls(join(c.bus, 'waiters')), []);
});

// --- запись в stderr ---

test('writeAll: пишет до последнего байта, EAGAIN повторяет, другую ошибку бросает', async () => {
  const text = 'письмо: ünïcode и 0123456789';
  const got = [];
  let calls = 0;
  const pauses = [];
  await writeAll(2, text, {
    write: (fd, buf, off, len) => {
      calls += 1;
      assert.equal(fd, 2);
      if (calls === 2) throw Object.assign(new Error('EAGAIN'), { code: 'EAGAIN' });
      const n = Math.min(3, len);
      got.push(Buffer.from(buf.subarray(off, off + n)));
      return n;
    },
    pause: async (ms) => { pauses.push(ms); },
  });
  assert.equal(Buffer.concat(got).toString('utf8'), text);
  assert.deepEqual(pauses, [10]);
  await assert.rejects(writeAll(2, 'x', { write: () => { throw Object.assign(new Error('EPIPE'), { code: 'EPIPE' }); } }), /EPIPE/);
});

test('msg hook agy без каталога шины: {} и код 0', () => {
  const home = tempDir('claude-wt-agyhook-');
  for (const input of ['', JSON.stringify({ hook_event_name: 'Stop', conversationId: X })]) {
    const r = spawnSync(process.execPath, [CLI, 'msg', 'hook', 'agy'], {
      encoding: 'utf8', timeout: 20000, input,
      env: { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: home, CCFZF_BUS_DIR: join(home, 'nobus') },
    });
    assert.deepEqual([r.status, r.stdout.trim()], [0, '{}'], r.stderr);
  }
});
