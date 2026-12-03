// Кто вызвал CLI (identity.mjs), адаптер Claude и команды msg от имени сессии - в этом же процессе: настоящие
// функции шины и блокировки, процессы - таблица procOf, реестр сессий Claude - файлы во временном HOME.
// Отказ - код 1, и на диске (ящики, записи, сроки, записи о передаче) ничего не меняется.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, existsSync,
} from 'node:fs';
import { join } from 'node:path';
import * as msg from '../../cli/lib/commands/msg.mjs';
import {
  caller, self, whoAmI, standing,
} from '../../cli/lib/bus/identity.mjs';
import { claude } from '../../cli/lib/bus/adapters/claude.mjs';
import { ADAPTERS, openBus } from '../../cli/lib/bus/adapters/index.mjs';
import {
  register, arrive, getMember, servedBy,
} from '../../cli/lib/bus/members.mjs';
import { put as putLetter } from '../../cli/lib/bus/mailbox.mjs';
import { PROC_UNKNOWN, processState } from '../../cli/lib/bus/proc.mjs';
import { withLock, writeJson } from '../../cli/lib/bus/store.mjs';
import { runWaiter } from '../../cli/lib/bus/waiter.mjs';
import { tempDir } from './bus-guard.mjs';
import {
  fakeBus, fakeProc, gate, soon, until, treeOf, lockWaiters, breakFile, RECORD_BREAKS, LIST_BREAKS, afterRead, journalLines, SHORT_LOCK,
} from './bus-fake.mjs';

const T0 = 1_700_000_000_000;
const A = 'aaaaaa01-0000'; // посторонний участник fake (процесс 10), отправитель писем
const X = '11111111-1111-4111-8111-111111111111'; // разговор окна Claude (процесс 50)
const Y = '22222222-2222-4222-8222-222222222222'; // прежний разговор того же окна
const Z = '33333333-3333-4333-8333-333333333333'; // ещё один разговор
const O = '44444444-4444-4444-8444-444444444444'; // другая сессия Claude (процесс 55)
const CL = 50; // окно Claude
const SH = 60; // bash под окном: с него ищем
const UNREADABLE = 'members unreadable';
const UNKNOWN = /^cannot tell which session this is/;
const CHANGED = 'session changed, run the command again';
const NOT_MEMBER = 'not a member: run claude-wt msg join';
const SERVES = (other, id) => `this window is still registered as ${other}. If this doesn't change, ask the user to close this window and run claude --resume ${id}; then run claude-wt msg join`;
const TAKEN = (id) => `session ${id} is served by another process`;
// Похожий на codex адаптер (сам codex - задача 8): id только из своей переменной, вступает только хуком.
const CDX_NOT_MEMBER = 'not a member: ask the user to start this session with claude-wt agent codex';
const CDX_SERVES = (other, id) => `this window is still registered as ${other}. If this doesn't change, ask the user to close this window and run claude-wt agent codex --resume ${id}`;

const memberPath = (bus, id) => join(bus.dir, 'members', `${id}.json`);
const readRec = (bus, id) => JSON.parse(readFileSync(memberPath(bus, id), 'utf8'));
const letter = (id, to) => ({
  id, from: { id: A, tool: 'fake', name: 'worker' }, to, ts: 0, body: `текст ${id}`,
});
const mid = (n) => `9999999${n}-0000-4000-8000-000000000000`;
const readdirSyncSafe = (dir) => { try { return readdirSync(dir); } catch { return []; } };

// Процесс Claude: comm claude, родитель init.
const claudeProc = (pid, over = {}) => fakeProc(pid, { comm: 'claude', argv: ['claude'], ppid: 1, ...over });
const cdxAdapter = (calls) => ({
  tool: 'cdx',
  wake: 'push',
  deadlines: false,
  nativePeer: null,
  joinsByCommand: false,
  notMember: CDX_NOT_MEMBER,
  servesOther: CDX_SERVES,
  matchProcess(proc) {
    calls?.push(proc.pid);
    if (proc.comm !== 'cdx') return null;
    return proc.argv[1] === 'exec' ? 'other' : 'interactive';
  },
  session: ({ env }) => (env.CDX_THREAD_ID ? { id: env.CDX_THREAD_ID, name: null, cwd: null } : { error: 'cannot tell which session this is' }),
  liveName: () => null,
  hold: () => null,
  deliver: () => ({ ok: true }),
});

// Шина: fake (push) и wait (приёмник) от fakeBus, настоящий claude и похожий на codex cdx. HOME - временный.
// Процессы: 10 - A (fake), 50 - окно Claude, 60 - bash под ним, 1 - init.
async function world(t, { env = {} } = {}) {
  const f = fakeBus({ switchedAt: () => null });
  t.after(f.cleanup);
  const home = tempDir('msg-home-');
  const { bus, procs } = f;
  bus.env = { ...bus.env, HOME: home, ...env };
  bus.adapters.claude = claude;
  bus.adapters.wait = { ...bus.adapters.fake, tool: 'wait', wake: 'waiter' };
  const cdxCalls = [];
  bus.adapters.cdx = cdxAdapter(cdxCalls);
  procs.set(1, fakeProc(1, { comm: 'init', ppid: 0 }));
  procs.set(CL, claudeProc(CL));
  procs.set(SH, fakeProc(SH, { comm: 'bash', ppid: CL }));
  procs.set(10, fakeProc(10));
  const sessions = join(home, '.claude', 'sessions');
  mkdirSync(sessions, { recursive: true });
  const session = (pid, id, over = {}) => writeFileSync(join(sessions, `${pid}.json`), JSON.stringify({
    pid, sessionId: id, procStart: String(procs.get(pid)?.started ?? 1000 + pid), kind: 'interactive', name: `s-${id.slice(0, 4)}`, cwd: '/work', ...over,
  }));
  session(CL, X);
  await register(bus, {
    id: A, tool: 'fake', name: 'worker', cwd: '/w', reason: 'startup', proc: fakeProc(10),
  });
  // Записать участника Claude так, как его записал бы хук: процесс pid этого окна.
  const enrol = async (id, pid = CL, over = {}) => (await register(bus, {
    id, tool: 'claude', name: null, cwd: '/work', reason: 'startup', proc: procs.get(pid), ...over,
  })).member;
  const run = (cmd, rest = [], opts = {}, ctx = {}) => msg[cmd](rest, opts, {}, { bus, startPid: SH, ...ctx });
  return {
    ...f, home, sessions, session, enrol, run, cdxCalls,
  };
}

// Всё, что могла задеть команда: записи, ящики, сроки, записи о передаче, приёмники. Плюс журнал отдельно.
const snap = (bus) => treeOf(bus);

const expectSet = (bus, msgId, owner, ids) => writeJson(join(bus.dir, 'expect', `${msgId}.json`), {
  msgId, owner, waiting: [{ ids }], dueAt: T0 + 60000, minutes: 1,
});

// Держит блокировку, пока проверка не отпустит.
async function hold(bus, name) {
  const release = gate();
  const taken = gate();
  const done = withLock(bus, name, () => { taken.open(); return release.opened; });
  await soon(taken.opened);
  return async () => { release.open(); await done; };
}

// Занять members, начать действие, и когда оно ждёт её, поменять состояние. Решать должно то, что под блокировкой.
async function whileWaiting(bus, start, change) {
  const free = await hold(bus, 'members');
  let action;
  try {
    action = start();
    action.catch(() => {});
    await until(() => lockWaiters(bus, 'members') === 1);
    await change();
  } finally {
    await free();
  }
  return soon(action);
}

// --- caller и адаптер Claude ---

test('claude → bash → cli: участник Claude; унаследованный чужой CLAUDE_CODE_SESSION_ID не даёт чужого имени, возможен отказ', async (t) => {
  // Переменной нет и переменная своя: участник X, имя из реестра, процесс окна.
  for (const env of [{}, { CLAUDE_CODE_SESSION_ID: X }]) {
    const w = await world(t, { env });
    const r = await w.run('join');
    assert.equal(r.code, 0, r.error);
    assert.equal(r.id, X);
    assert.equal(r.name, 's-1111');
    const rec = readRec(w.bus, X);
    assert.deepEqual([rec.tool, rec.pid, rec.pidStarted, rec.boot], ['claude', CL, 1000 + CL, 'boot-1']);
  }
  // Чужая переменная (участник O другой сессии): имя O не берётся, команда отказывает и ничего не меняет.
  const w = await world(t, { env: { CLAUDE_CODE_SESSION_ID: O } });
  w.procs.set(55, claudeProc(55));
  await w.enrol(O, 55);
  const before = snap(w.bus);
  for (const cmd of ['join', 'send', 'read', 'ack', 'leave']) {
    const r = await w.run(cmd, cmd === 'send' ? ['hi'] : cmd === 'ack' ? [mid(1)] : [], cmd === 'send' ? { to: [A] } : {});
    assert.deepEqual([r.code, r.error], [1, CHANGED], cmd);
  }
  assert.deepEqual(snap(w.bus), before);
  // Переменная codex Claude не читает: с ней одной id всё равно из реестра.
  const w2 = await world(t, { env: { CDX_THREAD_ID: Z } });
  assert.equal((await w2.run('join')).id, X);
});

test('claude → codex exec → cli: отказ, а не имя Claude', async (t) => {
  const w = await world(t, { env: { CLAUDE_CODE_SESSION_ID: X, CDX_THREAD_ID: Z } });
  w.procs.set(70, fakeProc(70, { comm: 'cdx', argv: ['cdx', 'exec', 'do it'], ppid: CL }));
  w.procs.set(71, fakeProc(71, { comm: 'bash', ppid: 70 }));
  const before = snap(w.bus);
  assert.match(caller(w.bus, 71).error, UNKNOWN);
  for (const cmd of ['join', 'send']) {
    const r = await w.run(cmd, cmd === 'send' ? ['hi'] : [], cmd === 'send' ? { to: [A] } : {}, { startPid: 71 });
    assert.equal(r.code, 1, cmd);
    assert.match(r.error, UNKNOWN, cmd);
  }
  assert.deepEqual(snap(w.bus), before);
  assert.equal(existsSync(memberPath(w.bus, X)), false);
});

test('окно → exec → cli: отказ; поиск остановился на ближайшем, matchProcess для окна не вызван', async (t) => {
  const w = await world(t, { env: { CDX_THREAD_ID: Z } });
  const claudeCalls = [];
  w.bus.adapters.claude = { ...claude, matchProcess: (p, env) => { claudeCalls.push(p.pid); return claude.matchProcess(p, env); } };
  w.procs.set(72, fakeProc(72, { comm: 'cdx', argv: ['cdx'], ppid: 1 })); // окно
  w.procs.set(71, fakeProc(71, { comm: 'bash', ppid: 72 }));
  w.procs.set(70, fakeProc(70, { comm: 'cdx', argv: ['cdx', 'exec', 'x'], ppid: 71 }));
  w.procs.set(69, fakeProc(69, { comm: 'bash', ppid: 70 }));
  await register(w.bus, {
    id: Z, tool: 'cdx', name: 'window', cwd: '/w', reason: 'startup', proc: w.procs.get(72),
  });
  const before = snap(w.bus);
  const r = await w.run('send', ['hi'], { to: [A] }, { startPid: 69 });
  assert.equal(r.code, 1);
  assert.match(r.error, UNKNOWN);
  assert.deepEqual([...new Set(w.cdxCalls)], [69, 70]);
  assert.equal(claudeCalls.includes(72) || claudeCalls.includes(71), false);
  assert.deepEqual(snap(w.bus), before);
  // Без exec то же окно - участник Z.
  assert.equal(whoAmI(w.bus, 71).id, Z);
});

test('claude -p, kind bg или другой procStart - other', async (t) => {
  const w = await world(t);
  const p = w.procs.get(CL);
  const env = w.bus.env;
  assert.equal(claude.matchProcess(p, env), 'interactive');
  w.session(CL, X, { procStart: p.started }); // число вместо строки - то же значение
  assert.equal(claude.matchProcess(p, env), 'interactive');
  for (const [what, change] of [
    ['claude -p: записи нет', () => rmSync(join(w.sessions, `${CL}.json`))],
    ['kind bg', () => w.session(CL, X, { kind: 'bg' })],
    ['kind нет', () => w.session(CL, X, { kind: undefined })],
    ['другой procStart', () => w.session(CL, X, { procStart: '1' })],
    ['procStart нет', () => w.session(CL, X, { procStart: undefined })],
    ['битый файл', () => writeFileSync(join(w.sessions, `${CL}.json`), '{"pid":')],
    ['sessionId не id', () => w.session(CL, '../x')],
  ]) {
    change();
    assert.equal(claude.matchProcess(p, env), 'other', what);
    assert.match(caller(w.bus, SH).error, UNKNOWN, what);
  }
  assert.equal(claude.matchProcess({ ...p, comm: 'bash' }, env), null);
});

test('вне агента и при нечитаемой цепочке: send, read, ack, join, leave - код 1 с причиной, ничего не записано', async (t) => {
  for (const [what, setup, why] of [
    ['вне агента', (w) => w.procs.set(SH, fakeProc(SH, { comm: 'bash', ppid: 1 })), 'not run from an agent session'],
    ['родитель не читается', (w) => {
      w.procs.set(SH, fakeProc(SH, { comm: 'bash', ppid: 65 }));
      w.procs.set(65, PROC_UNKNOWN);
      w.procs.set(66, fakeProc(66, { comm: 'bash', ppid: CL }));
    }, "a parent process can't be read"],
    ['родитель пропал', (w) => w.procs.set(SH, fakeProc(SH, { comm: 'bash', ppid: 64 })), 'not run from an agent session'],
  ]) {
    const w = await world(t);
    setup(w);
    const before = snap(w.bus);
    for (const [cmd, rest, opts] of [['send', ['hi'], { to: [A] }], ['read', [], {}], ['read', [], { ack: true }], ['ack', [mid(1)], {}], ['join', [], {}], ['leave', [], {}]]) {
      const r = await w.run(cmd, rest, opts);
      assert.deepEqual([r.code, r.error], [1, `cannot tell which session this is: ${why}`], `${what} ${cmd}`);
    }
    assert.deepEqual(snap(w.bus), before, what);
    assert.equal(existsSync(memberPath(w.bus, X)), false, what);
  }
});

test('read: ящик не перечислить - код 1, а не пустой список', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  mkdirSync(join(w.bus.dir, 'mail'), { recursive: true });
  writeFileSync(join(w.bus.dir, 'mail', X), ''); // на месте ящика файл: ENOTDIR
  for (const opts of [{}, { ack: true }]) {
    const r = await w.run('read', [], opts);
    assert.equal(r.code, 1, JSON.stringify(opts));
    assert.match(r.error, /ENOTDIR/);
  }
});

test('openBus: procOf из CCFZF_PROC_DIR как есть - PROC_UNKNOWN остаётся false, объект не копируется', () => {
  const root = tempDir('msg-proc-');
  mkdirSync(join(root, 'self'));
  mkdirSync(join(root, 'sys', 'kernel', 'random'), { recursive: true });
  writeFileSync(join(root, 'sys', 'kernel', 'random', 'boot_id'), 'boot-x\n');
  const stat = (pid, started, nl = '\n') => `${pid} (claude) S 1 ${pid} ${pid} 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${started} 1000 100${nl}`;
  mkdirSync(join(root, '7'));
  writeFileSync(join(root, '7', 'stat'), stat(7, 777));
  mkdirSync(join(root, '8'));
  writeFileSync(join(root, '8', 'stat'), stat(8, 888, '')); // обрезан: времени запуска верить нельзя
  mkdirSync(join(root, '9', 'stat'), { recursive: true }); // EISDIR: не прочитать
  const bus = openBus({ CCFZF_PROC_DIR: root, CCFZF_BUS_DIR: join(root, 'bus'), HOME: root });
  assert.equal(bus.adapters, ADAPTERS);
  assert.equal(bus.adapters.claude, claude);
  assert.equal(bus.procOf(7).started, 777);
  assert.equal(bus.procOf(7).boot, 'boot-x');
  assert.equal(bus.procOf(9), PROC_UNKNOWN);
  assert.equal(bus.procOf(10), null);
  const m = (pid, started) => ({
    pid, pidStarted: started, boot: 'boot-x',
  });
  assert.equal(processState(m(7, 777), bus.procOf), 'alive');
  assert.equal(processState(m(8, 888), bus.procOf), 'unknown');
  assert.equal(processState(m(9, 1), bus.procOf), 'unknown');
  assert.equal(processState(m(10, 1), bus.procOf), 'gone');
  // Без self ENOENT ничего не доказывает.
  rmSync(join(root, 'self'), { recursive: true });
  symlinkSync('/nonexistent-target', join(root, 'self'));
  assert.equal(bus.procOf(10), PROC_UNKNOWN);
  assert.equal(openBus({ CCFZF_BUS_DIR: root }).procOf(process.pid).pid, process.pid);
});

// --- Отказы: для каждой команды, на диске ничего не меняется ---

const CMDS = [
  ['send', ['привет'], { to: [A] }],
  ['read', [], {}],
  ['read --ack', [], { ack: true }],
  ['ack', [mid(1)], {}],
  ['leave', [], {}],
  ['join', [], {}],
];
const cmdName = (c) => c.split(' ')[0];

// Ситуация -> [подготовка, ожидаемая ошибка (строка или RegExp), команды, для которых это отказ].
const ALL = CMDS.map((c) => c[0]);
const NO_JOIN = ['read', 'read --ack', 'ack', 'leave'];
const REFUSALS = {
  'переменная другая': [async (w) => { w.bus.env.CLAUDE_CODE_SESSION_ID = Z; await w.enrol(X); }, CHANGED, ALL],
  'переменная пустая': [async (w) => { w.bus.env.CLAUDE_CODE_SESSION_ID = ''; await w.enrol(X); }, CHANGED, ALL],
  'файла нет': [async (w) => { await w.enrol(X); rmSync(join(w.sessions, `${CL}.json`)); }, UNKNOWN, ALL],
  'файл битый': [async (w) => { await w.enrol(X); writeFileSync(join(w.sessions, `${CL}.json`), 'nope'); }, UNKNOWN, ALL],
  'другой procStart': [async (w) => { await w.enrol(X); w.session(CL, X, { procStart: '5' }); }, UNKNOWN, ALL],
  'id есть, записи нет': [async () => {}, NOT_MEMBER, NO_JOIN],
  'запись снята (pid null)': [async (w) => {
    await w.enrol(X);
    writeJson(memberPath(w.bus, X), { ...readRec(w.bus, X), pid: null });
  }, NOT_MEMBER, NO_JOIN],
  'процесс записи закрыт': [async (w) => {
    w.procs.set(57, claudeProc(57));
    await w.enrol(X, 57);
    w.procs.delete(57);
  }, NOT_MEMBER, NO_JOIN],
  'запись другого живого процесса': [async (w) => { w.procs.set(57, claudeProc(57)); await w.enrol(X, 57); }, TAKEN(X), ALL],
  'запись процесса, который не прочитать': [async (w) => {
    w.procs.set(57, claudeProc(57));
    await w.enrol(X, 57);
    w.procs.set(57, PROC_UNKNOWN);
  }, TAKEN(X), ALL],
  'у записи movedTo': [async (w) => {
    w.procs.set(57, claudeProc(57));
    await w.enrol(X, 57);
    await w.enrol(Z, 57, { reason: 'clear' });
  }, `session ${X} has moved to ${Z}`, ALL],
  'процесс обслуживает другой id': [async (w) => { await w.enrol(Y); }, SERVES(Y, X), ALL],
  'процесс обслуживает другой id, своя запись снята': [async (w) => {
    await w.enrol(X);
    await w.enrol(Y, CL, { reason: 'resume' });
  }, SERVES(Y, X), ALL],
};

for (const [what, [setup, error, cmds]] of Object.entries(REFUSALS)) {
  test(`отказ (${what}): код 1, ящики, записи и сроки не меняются`, async (t) => {
    for (const [cmd, rest, opts] of CMDS.filter(([c]) => cmds.includes(c))) {
      const w = await world(t);
      await setup(w);
      // Письма и сроки у всех, у кого есть запись.
      for (const id of [X, Y, Z]) {
        if (existsSync(memberPath(w.bus, id))) await putLetter(w.bus, letter(mid(id === X ? 1 : id === Y ? 2 : 3), id));
      }
      expectSet(w.bus, mid(5), A, [X]);
      const before = snap(w.bus);
      const r = await w.run(cmdName(cmd), rest, opts);
      assert.equal(r.code, 1, `${cmd}: ${JSON.stringify(r)}`);
      if (error instanceof RegExp) assert.match(r.error, error, cmd);
      else assert.equal(r.error, error, cmd);
      assert.deepEqual(snap(w.bus), before, cmd);
    }
  });
}

test('шина стоит: все команды, кроме members, - members unreadable, ничего не меняется', async (t) => {
  for (const how of RECORD_BREAKS) {
    for (const [cmd, rest, opts] of CMDS) {
      const w = await world(t);
      await w.enrol(X);
      await putLetter(w.bus, letter(mid(1), X));
      // Снимок до поломки и после починки: нечитаемый файл не прочитать и проверке. Испорченный и изменённый
      // файл restore() не вернёт молча, а бросит.
      const before = snap(w.bus);
      const restore = breakFile(memberPath(w.bus, A), how);
      let r;
      try { r = await w.run(cmdName(cmd), rest, opts); } finally { restore(); }
      assert.deepEqual(snap(w.bus), before, `${how} ${cmd}`);
      assert.equal(r.code, 1, `${how} ${cmd}`);
      if (cmd === 'send') assert.deepEqual(r.results, [{ to: A, status: 'rejected', reason: UNREADABLE }]);
      else assert.equal(r.error, UNREADABLE, `${how} ${cmd}`);
    }
  }
});

// --- Проверка под той же members, что и действие ---

test('файл сессии меняется, пока команда ждёт members: отказ, ничего не забрано', async (t) => {
  for (const [cmd, rest, opts] of CMDS) {
    const w = await world(t);
    await w.enrol(X);
    await putLetter(w.bus, letter(mid(1), X));
    const before = snap(w.bus);
    const r = await whileWaiting(w.bus, () => w.run(cmdName(cmd), rest, opts), () => w.session(CL, Z));
    assert.deepEqual([r.code, r.error], [1, CHANGED], cmd);
    assert.deepEqual(snap(w.bus), before, cmd);
  }
});

test('send после вступления проверяет всё заново под members, где сохраняет письмо', async (t) => {
  const w = await world(t);
  // Открытия members.lock: вступление (1), уборка в send (2), сохранение писем (3). Перед третьим разговор сменился.
  const undo = afterRead('openSync', join(w.bus.dir, 'locks', 'members.lock'), (n) => { if (n === 3) w.session(CL, Z); });
  let r;
  try { r = await w.run('send', ['привет'], { to: [A] }); } finally { undo(); }
  assert.deepEqual([r.code, r.error], [1, CHANGED]);
  assert.equal(readRec(w.bus, X).pid, CL); // вступление прошло под своей блокировкой
  assert.equal(existsSync(join(w.bus.dir, 'mail', A)), false); // письма нет
  assert.equal(journalLines(w.bus).some((l) => l.ev === 'send'), false);
});

// --- msg join ---

test('msg join: процесс обслуживает другой id - всегда отказ, раньше остальных правил', async (t) => {
  for (const own of ['нет', 'снята', 'процесс закрыт']) {
    const w = await world(t);
    if (own === 'снята') { await w.enrol(X); writeJson(memberPath(w.bus, X), { ...readRec(w.bus, X), pid: null }); }
    if (own === 'процесс закрыт') { w.procs.set(57, claudeProc(57)); await w.enrol(X, 57); w.procs.delete(57); }
    await w.enrol(Y);
    const before = snap(w.bus);
    const r = await w.run('join', [], { name: 'new' });
    assert.deepEqual([r.code, r.error], [1, SERVES(Y, X)], own);
    assert.deepEqual(snap(w.bus), before, own);
  }
});

test('msg join: записи нет, процесс никого не обслуживает - регистрация с причиной join', async (t) => {
  const w = await world(t);
  w.bus.now = () => T0 + 5;
  const r = await w.run('join', [], { name: 'reviewer' });
  assert.deepEqual([r.code, r.joined, r.id], [0, true, X]);
  const rec = readRec(w.bus, X);
  assert.deepEqual([rec.name, rec.pid, rec.registeredAt, rec.joinedAt, rec.cwd], ['reviewer', CL, T0 + 5, T0 + 5, '/work']);
  // Видимое имя Claude - из реестра (его меняет /rename), сохранённое - запасное.
  assert.equal(r.name, 's-1111');
  // Без --name новая запись берёт имя сессии из реестра.
  const w2 = await world(t);
  await w2.run('join');
  assert.equal(readRec(w2.bus, X).name, 's-1111');
});

test('msg join: своя запись - ничего не теряется, registeredAt прежний, имя меняется только по --name', async (t) => {
  const w = await world(t);
  await w.enrol(X, CL, { name: 'first', at: T0 - 100 });
  await putLetter(w.bus, letter(mid(1), X));
  expectSet(w.bus, mid(5), X, [A]);
  const before = snap(w.bus);
  w.bus.now = () => T0 + 99;
  const r = await w.run('join');
  assert.deepEqual([r.code, r.joined], [0, false]);
  assert.deepEqual(snap(w.bus), before);
  const r2 = await w.run('join', [], { name: 'second' });
  assert.equal(r2.code, 0);
  const rec = readRec(w.bus, X);
  const old = JSON.parse(before[`members/${X}.json`]);
  assert.deepEqual(rec, { ...old, name: 'second', updatedAt: T0 + 99 });
  assert.equal(rec.registeredAt, T0 - 100);
});

test('msg join: запись другого живого процесса или неизвестного - отказ, адрес не забран', async (t) => {
  for (const state of ['alive', 'unknown']) {
    const w = await world(t);
    w.procs.set(57, claudeProc(57));
    await w.enrol(X, 57);
    if (state === 'unknown') w.procs.set(57, PROC_UNKNOWN);
    const before = snap(w.bus);
    const r = await w.run('join');
    assert.deepEqual([r.code, r.error], [1, TAKEN(X)], state);
    assert.deepEqual(snap(w.bus), before, state);
  }
});

test('msg join: процесс записи закрыт или снят - регистрация с причиной join, письма на месте', async (t) => {
  for (const how of ['gone', 'pid null', 'другой запуск']) {
    const w = await world(t);
    w.procs.set(57, claudeProc(57));
    await w.enrol(X, 57, { name: 'old', at: T0 - 100 });
    if (how === 'gone') w.procs.delete(57);
    if (how === 'pid null') writeJson(memberPath(w.bus, X), { ...readRec(w.bus, X), pid: null });
    if (how === 'другой запуск') w.procs.set(57, claudeProc(57, { started: 1 }));
    await putLetter(w.bus, letter(mid(1), X));
    w.bus.now = () => T0 + 7;
    const r = await w.run('join');
    assert.deepEqual([r.code, r.joined], [0, true], how);
    const rec = readRec(w.bus, X);
    assert.deepEqual([rec.pid, rec.registeredAt, rec.joinedAt, rec.name], [CL, T0 + 7, T0 - 100, 'old'], how);
    assert.deepEqual(readdirSyncSafe(join(w.bus.dir, 'mail', X)).map((n) => n.includes(mid(1))), [true], how);
  }
});

test('у записи movedTo через два шага: и join, и остальные команды называют конец цепочки', async (t) => {
  const w = await world(t);
  w.procs.set(57, claudeProc(57));
  await w.enrol(X, 57);
  await w.enrol(Y, 57, { reason: 'clear' });
  await w.enrol(Z, 57, { reason: 'clear' });
  for (const cmd of ['join', 'read']) assert.equal((await w.run(cmd)).error, `session ${X} has moved to ${Z}`, cmd);
});

test('msg join: у записи movedTo - отказ с нынешним id', async (t) => {
  const w = await world(t);
  w.procs.set(57, claudeProc(57));
  await w.enrol(X, 57);
  await w.enrol(Z, 57, { reason: 'clear' });
  w.procs.delete(57);
  const before = snap(w.bus);
  const r = await w.run('join');
  assert.deepEqual([r.code, r.error], [1, `session ${X} has moved to ${Z}`]);
  assert.deepEqual(snap(w.bus), before);
});

test('msg join своей записи во время работы приёмника (28a): registeredAt прежний, приёмник подтверждает', async (t) => {
  const w = await world(t);
  w.bus.adapters.claude = { ...claude, hold: () => null }; // hold у Claude - задача 7
  const member = await w.enrol(X);
  await putLetter(w.bus, letter(mid(1), X));
  w.procs.set(77, fakeProc(77, { comm: 'node' }));
  let joined;
  const r = await runWaiter(w.bus, member, {
    waiterPid: 77,
    sleep: async () => {},
    write: async () => {
      // Время идёт: новая регистрация дала бы другой registeredAt, и приёмник ничего бы не удалил.
      w.bus.now = () => T0 + 1000;
      joined = await w.run('join', [], { name: 'renamed' });
    },
  });
  assert.equal(joined.code, 0, joined.error);
  assert.equal(r.code, 2);
  assert.deepEqual(readdirSyncSafe(join(w.bus.dir, 'mail', X)), []);
  assert.equal(readRec(w.bus, X).name, 'renamed');
});

test('msg join одновременно с регистрацией хуком: одна запись, её обслуживает окно', async (t) => {
  for (let i = 0; i < 6; i += 1) {
    const w = await world(t);
    const [j, h] = await Promise.all([
      w.run('join'),
      register(w.bus, {
        id: X, tool: 'claude', name: null, cwd: '/work', reason: 'startup', proc: w.procs.get(CL),
      }),
    ]);
    assert.equal(j.code, 0, j.error);
    assert.equal(h.member.id, X);
    const rec = readRec(w.bus, X);
    assert.deepEqual([rec.pid, rec.pidStarted], [CL, 1000 + CL]);
    assert.equal(servedBy(w.bus, 'claude', w.procs.get(CL)).id, X);
  }
});

test('настоящий arrive: resume в невступивший X снимает процесс с Y, msg join в X регистрирует X, письма Y у Y', async (t) => {
  const w = await world(t);
  w.session(CL, Y);
  await w.enrol(Y);
  await putLetter(w.bus, letter(mid(2), Y));
  assert.deepEqual(await arrive(w.bus, {
    id: X, tool: 'claude', name: null, cwd: '/work', reason: 'resume', proc: w.procs.get(CL),
  }), { member: null, released: [Y] });
  w.session(CL, X);
  // До вступления X - не участник; Y больше не за этим окном.
  assert.deepEqual([(await w.run('read', [], { ack: true })).error], [NOT_MEMBER]);
  const r = await w.run('join');
  assert.deepEqual([r.code, r.joined], [0, true]);
  assert.equal(readRec(w.bus, X).pid, CL);
  assert.equal(getMember(w.bus, Y).pid, null);
  assert.deepEqual((await w.run('read', [], { ack: true })).letters, []);
  assert.equal(readdirSyncSafe(join(w.bus.dir, 'mail', Y)).length, 1);
});

test('R3: resume не записан (настоящий таймаут members) - команда нового разговора ничего не берёт у прежнего; после повтора работает', async (t) => {
  const w = await world(t, { env: SHORT_LOCK });
  w.session(CL, Y);
  await w.enrol(Y);
  await putLetter(w.bus, letter(mid(2), Y));
  expectSet(w.bus, mid(5), Y, [A]);
  const free = await hold(w.bus, 'members');
  let failed;
  try {
    failed = await soon(arrive(w.bus, {
      id: X, tool: 'claude', name: null, cwd: '/work', reason: 'resume', proc: w.procs.get(CL),
    }).then(() => 'ok', (e) => e.message), 20000);
  } finally { await free(); }
  assert.equal(failed, 'lock timeout');
  w.session(CL, X); // окно уже в разговоре X
  const before = snap(w.bus);
  for (const [cmd, rest, opts] of CMDS) {
    const r = await w.run(cmdName(cmd), rest, opts);
    assert.deepEqual([r.code, r.error], [1, SERVES(Y, X)], cmd);
  }
  assert.deepEqual(snap(w.bus), before);
  // Повтор хука прошёл: Y снят, X вступает и читает только своё.
  await arrive(w.bus, {
    id: X, tool: 'claude', name: null, cwd: '/work', reason: 'resume', proc: w.procs.get(CL),
  });
  assert.equal((await w.run('join')).code, 0);
  assert.deepEqual((await w.run('read', [], { ack: true })).letters, []);
  assert.equal(readdirSyncSafe(join(w.bus.dir, 'mail', Y)).length, 1);
  assert.equal(existsSync(join(w.bus.dir, 'expect', `${mid(5)}.json`)), true);
});

// --- read --wait: проверка на каждом чтении ---

const WAIT_CHANGES = {
  'сменился id': [(w) => w.session(CL, Z), CHANGED],
  'у записи появился movedTo (clear того же окна)': [(w) => w.enrol(Z, CL, { reason: 'clear' }), SERVES(Z, X)],
  'запись забрал другой процесс': [async (w) => { w.procs.set(57, claudeProc(57)); await w.enrol(X, 57); }, TAKEN(X)],
  'запись стала нечитаемой': [(w) => { w.restore = breakFile(memberPath(w.bus, X), 'dir'); }, UNREADABLE],
  'процесс окна не прочитать': [(w) => { w.procs.set(CL, PROC_UNKNOWN); }, 'process unreadable'],
};
for (const [what, [change, error]] of Object.entries(WAIT_CHANGES)) {
  test(`read --wait: ${what} во время ожидания - код 1, письма остаются`, async (t) => {
    const w = await world(t);
    await w.enrol(X);
    let slept = 0;
    let clock = 0;
    let r;
    try {
      r = await w.run('read', [], { wait: true, timeout: '30' }, {
        now: () => clock,
        sleep: async (ms) => {
          slept += 1;
          clock += ms;
          // Письмо пришло, и тут же сменилось то, что проверяет каждое чтение.
          await putLetter(w.bus, letter(mid(1), X));
          await change(w);
        },
      });
      assert.equal(r.code, 1, JSON.stringify(r));
      if (error instanceof RegExp) assert.match(r.error, error); else assert.equal(r.error, error);
    } finally { w.restore?.(); }
    assert.equal(slept, 1);
    const boxes = [X, Z].flatMap((id) => readdirSyncSafe(join(w.bus.dir, 'mail', id)));
    assert.equal(boxes.length, 1);
  });
}

test('read --wait: таймаут members при проверке - код 1, письмо остаётся', async (t) => {
  const w = await world(t, { env: SHORT_LOCK });
  await w.enrol(X);
  let free;
  let r;
  try {
    r = await soon(w.run('read', [], { wait: true, timeout: '30' }, {
      sleep: async () => {
        await putLetter(w.bus, letter(mid(1), X));
        free = await hold(w.bus, 'members');
      },
    }), 20000);
  } finally { await free?.(); }
  assert.deepEqual([r.code, r.error], [1, 'lock timeout']);
  assert.equal(readdirSyncSafe(join(w.bus.dir, 'mail', X)).length, 1);
});

test('read --wait: опрос не чаще раза в секунду, по сроку - пустой список и код 0', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  const sleeps = [];
  let clock = 0;
  const r = await w.run('read', [], { wait: true, timeout: '2.5' }, {
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
  });
  assert.deepEqual([r.code, r.letters, sleeps], [0, [], [1000, 1000, 500]]);
});

// --- похожий на codex адаптер: id только из своей переменной, вступает только хуком ---

test('codex (fake): нет переменной, чужая переменная Claude, запись другого процесса, exec вложенный и прямой', async (t) => {
  const w = await world(t, { env: { CLAUDE_CODE_SESSION_ID: X } });
  w.procs.set(80, fakeProc(80, { comm: 'cdx', argv: ['cdx'], ppid: 1 }));
  w.procs.set(81, fakeProc(81, { comm: 'bash', ppid: 80 }));
  const run = (cmd, rest = [], opts = {}) => w.run(cmd, rest, opts, { startPid: 81 });
  // Нет своей переменной: переменная Claude не годится.
  assert.deepEqual([(await run('read')).error], ['cannot tell which session this is']);
  w.bus.env.CDX_THREAD_ID = Z;
  // Не участник: вступает только хуком, и команда это говорит.
  const before = snap(w.bus);
  for (const [cmd, rest, opts] of CMDS) {
    const r = await run(cmdName(cmd), rest, opts);
    assert.deepEqual([r.code, r.error], [1, CDX_NOT_MEMBER], cmd);
  }
  assert.deepEqual(snap(w.bus), before);
  // Запись другого процесса.
  w.procs.set(90, fakeProc(90, { comm: 'cdx', argv: ['cdx'], ppid: 1 }));
  await register(w.bus, {
    id: Z, tool: 'cdx', name: 'w', cwd: '/w', reason: 'startup', proc: w.procs.get(90),
  });
  assert.deepEqual([(await run('read')).error], [TAKEN(Z)]);
  // Окно обслуживает другой id: свой текст про claude-wt agent codex.
  await register(w.bus, {
    id: Y, tool: 'cdx', name: 'w2', cwd: '/w', reason: 'startup', proc: w.procs.get(80),
  });
  assert.deepEqual([(await run('read')).error], [CDX_SERVES(Y, Z)]);
  // Своя запись: send и read работают, join ничего не меняет.
  w.bus.env.CDX_THREAD_ID = Y;
  assert.deepEqual((await run('join')).joined, false);
  const sent = await run('send', ['привет'], { to: [A] });
  assert.equal(sent.code, 0, sent.error);
  assert.deepEqual((await run('read')).letters, []);
  // Шина стоит: send отказывает каждому адресу, как у Claude.
  const restore = breakFile(memberPath(w.bus, A), 'dir');
  let stopped;
  try { stopped = await run('send', ['x'], { to: [A] }); } finally { restore(); }
  assert.deepEqual([stopped.code, stopped.results], [1, [{ to: A, status: 'rejected', reason: UNREADABLE }]]);
  // exec: прямой (из init) и вложенный (под окном) - other.
  for (const parent of [1, 81]) {
    w.procs.set(82, fakeProc(82, { comm: 'cdx', argv: ['cdx', 'exec'], ppid: parent }));
    w.procs.set(83, fakeProc(83, { comm: 'bash', ppid: 82 }));
    assert.match((await w.run('read', [], {}, { startPid: 83 })).error, UNKNOWN);
  }
});

// --- msg members ---

test('msg members: полный список без числа писем; members/ нет - пусто, код 0; ничего не меняется', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  await putLetter(w.bus, letter(mid(1), X));
  const before = snap(w.bus);
  const lines = journalLines(w.bus).length;
  const r = await w.run('members', [], {}, { startPid: 1 }); // вызывающий не нужен
  assert.equal(r.code, 0);
  assert.deepEqual(r.unreadable, []);
  assert.deepEqual(r.members.map((m) => [m.id, m.tool, m.state]), [[X, 'claude', 'alive'], [A, 'fake', 'alive']].sort());
  for (const m of r.members) assert.deepEqual(Object.keys(m).sort(), ['cwd', 'id', 'name', 'state', 'tool']);
  assert.equal(r.members.find((m) => m.id === X).name, 's-1111');
  assert.deepEqual([snap(w.bus), journalLines(w.bus).length], [before, lines]);
  const empty = fakeBus();
  t.after(empty.cleanup);
  const e = await msg.members([], {}, {}, { bus: empty.bus });
  assert.deepEqual([e.code, e.members, e.unreadable, existsSync(empty.bus.dir) && readdirSyncSafe(empty.bus.dir).length], [0, [], [], 0]);
});

test('msg members: нечитаемые записи отдельно, по причине; текст кончается (incomplete); код 1', async (t) => {
  const reasons = {
    dir: 'EISDIR', mode: 'EACCES', 'битый JSON': 'bad json', 'не та форма': 'wrong shape', 'чужой id': 'other id',
  };
  for (const how of RECORD_BREAKS) {
    const w = await world(t);
    await w.enrol(X);
    const before = snap(w.bus);
    const restore = breakFile(memberPath(w.bus, X), how);
    let r;
    const err = [];
    try { r = await w.run('members', [], {}, { stderr: (s) => err.push(s) }); } finally { restore(); }
    assert.deepEqual(snap(w.bus), before, how);
    assert.equal(r.code, 1, how);
    assert.deepEqual(r.members.map((m) => m.id), [A], how);
    assert.deepEqual(r.unreadable, [{ id: X, reason: reasons[how] }], how);
    assert.equal(r.text.split('\n').at(-1), '(incomplete)');
    assert.deepEqual(err, [`claude-wt: The list is incomplete: 1 member record(s) can't be read: ${X} (${reasons[how]}). The bus is stopped until they are repaired. See docs/agent-review.md\n`]);
    assert.equal(JSON.stringify(r).includes('/work'), r.members.some((m) => m.cwd === '/work'), 'нет содержимого нечитаемой записи');
  }
});

test('msg members: members/ не перечислить - ошибка без списка, код 1', async (t) => {
  for (const [what, spoil] of Object.entries(LIST_BREAKS)) {
    const w = await world(t);
    const undo = spoil(join(w.bus.dir, 'members'));
    let r;
    try { r = await w.run('members'); } finally { undo(); }
    assert.equal(r.code, 1, what);
    assert.match(r.error, /^members unreadable: cannot list members/, what);
    assert.equal(r.members, undefined, what);
  }
});

test('standing и self: интерфейс плана', async (t) => {
  const w = await world(t);
  assert.deepEqual(await self(w.bus, {}, { startPid: SH }), { error: NOT_MEMBER });
  const j = await self(w.bus, { join: true, name: 'n' }, { startPid: SH });
  assert.equal(j.member.id, X);
  assert.equal((await self(w.bus, {}, { startPid: SH })).member.id, X);
  const who = whoAmI(w.bus, SH);
  assert.equal(await withLock(w.bus, 'members', () => standing(w.bus, who).id), X);
});
